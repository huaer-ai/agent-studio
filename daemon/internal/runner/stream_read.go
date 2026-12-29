package runner

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// Prompts larger than 64 KiB are fed via stdin to avoid Linux MAX_ARG_STRLEN (128 KiB) E2BIG failures (#39).
	maxArgvPromptBytes   = 64 * 1024
	stdoutMaxLineBytes   = 4 * 1024 * 1024
	stderrMaxLineBytes   = 1024 * 1024
	runnerExitDrainGrace = 1500 * time.Millisecond
)

// attachRunnerPipes connects stdin via StdinPipe and stdout/stderr via explicit os.Pipe pairs so
// cmd.Wait can run concurrently with stream readers and leaked grandchild pipe FDs never block exit (D-REL-09).
func attachRunnerPipes(cmd *exec.Cmd) (io.WriteCloser, *os.File, *os.File, func(), func(), error) {
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, nil, nil, nil, nil, err
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdin.Close()
		return nil, nil, nil, nil, nil, err
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stdin.Close()
		return nil, nil, nil, nil, nil, err
	}
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	closeChild := func() {
		_ = stdoutW.Close()
		_ = stderrW.Close()
	}
	closeAll := func() {
		_ = stdin.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
	}
	return stdin, stdoutR, stderrR, closeChild, closeAll, nil
}

// readStreamLines reads newline-delimited lines from r without stalling or exiting early on lines
// exceeding maxLineBytes (#66). Oversized lines are drained to the next newline, reported via onOversize,
// and reading continues for all subsequent lines until EOF.
func readStreamLines(r io.Reader, maxLineBytes int, onLine func(string), onOversize func(totalBytes int)) {
	br := bufio.NewReaderSize(r, 64*1024)
	buf := make([]byte, 0, 4096)
	for {
		buf = buf[:0]
		total := 0
		oversize := false
		var readErr error
		for {
			frag, err := br.ReadSlice('\n')
			if len(frag) > 0 {
				total += len(frag)
				if !oversize {
					if len(buf)+len(frag) > maxLineBytes {
						oversize = true
						buf = buf[:0]
					} else {
						buf = append(buf, frag...)
					}
				}
			}
			if err == bufio.ErrBufferFull {
				continue
			}
			readErr = err
			break
		}
		if total > 0 {
			if oversize {
				if onOversize != nil {
					onOversize(total)
				}
			} else {
				line := strings.TrimSuffix(string(buf), "\n")
				line = strings.TrimSuffix(line, "\r")
				if onLine != nil {
					onLine(line)
				}
			}
		}
		if readErr != nil {
			return
		}
	}
}

// validEnvKey strictly enforces POSIX ASCII env names (^[A-Za-z_][A-Za-z0-9_]*$) so keys
// containing '=', whitespace, NUL, or control chars can never inject docker exec -e / cmd.Env entries (#225).
func validEnvKey(k string) bool {
	if len(k) == 0 {
		return false
	}
	for i := 0; i < len(k); i++ {
		c := k[i]
		isAlpha := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_'
		isDigit := c >= '0' && c <= '9'
		if i == 0 {
			if !isAlpha {
				return false
			}
		} else if !isAlpha && !isDigit {
			return false
		}
	}
	return true
}

// isProtectedContainerEnv identifies sandbox isolation, egress proxy, Docker, Git, loader/shell, and managed config
// variables that caller-supplied p.Env or Profile.env MUST NOT override inside a container (#52, #225).
func isProtectedContainerEnv(key string) bool {
	u := strings.ToUpper(strings.TrimSpace(key))
	if strings.HasPrefix(u, "DOCKER_") ||
		strings.HasPrefix(u, "OPENCODE_CONFIG") ||
		strings.HasPrefix(u, "GIT_CONFIG") ||
		strings.HasPrefix(u, "AGENT_STUDIO_") ||
		strings.HasPrefix(u, "LD_") {
		return true
	}
	switch u {
	case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
		"CLAUDE_CONFIG_DIR", "CLAUDE_SETTINGS_PATH", "CODEX_HOME",
		"GIT_SSH_COMMAND", "GIT_PROXY_COMMAND", "GIT_ASKPASS",
		"GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_EXTERNAL_DIFF",
		"XDG_CONFIG_HOME",
		"BASH_ENV", "ENV", "NODE_OPTIONS":
		return true
	default:
		return false
	}
}

func isProtectedAgentStudioStructuralEnv(u string) bool {
	switch u {
	case "AGENT_STUDIO_EGRESS_SOCK", "AGENT_STUDIO_MANAGED_DIR", "AGENT_STUDIO_STATE_DIR",
		"AGENT_STUDIO_HOST_GATEWAY_TOKEN", "AGENT_STUDIO_AGY_CONFIG", "AGENT_STUDIO_DSH_CONFIG",
		"AGENT_STUDIO_CONNECT_URL", "AGENT_STUDIO_HOST_ID", "AGENT_STUDIO_TOKEN_FILE",
		"AGENT_STUDIO_HOST_TOKEN", "AGENT_STUDIO_ALLOW_INSECURE", "AGENT_STUDIO_GIT_FETCH_TIMEOUT_SEC":
		return true
	default:
		return false
	}
}

// isProtectedWhitelistedSecretKey blocks structural AGENT_STUDIO_* and all non-AGENT_STUDIO_ protected vars
// while permitting valid non-HTTP business CredentialRef keys (AGENT_STUDIO_*) declared in Profile.secrets (Q9=A, #59).
func isProtectedWhitelistedSecretKey(key string) bool {
	u := strings.ToUpper(strings.TrimSpace(key))
	if isProtectedAgentStudioStructuralEnv(u) || isProtectedBareHostManagedKey(u) {
		return true
	}
	if strings.HasPrefix(u, "AGENT_STUDIO_") {
		return false
	}
	return isProtectedContainerEnv(u)
}

// isProtectedBareHostManagedKey identifies Studio-managed config/token keys that caller p.Env
// must not clobber on bare-host runs (defence-in-depth alongside schema.mjs, #52).
func isProtectedBareHostManagedKey(key string) bool {
	switch strings.ToUpper(strings.TrimSpace(key)) {
	case "AGENT_STUDIO_MANAGED_DIR", "AGENT_STUDIO_HOST_GATEWAY_TOKEN",
		"AGENT_STUDIO_AGY_CONFIG", "AGENT_STUDIO_DSH_CONFIG",
		"CLAUDE_SETTINGS_PATH", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT":
		return true
	default:
		return false
	}
}

// SetWhitelistedSecrets replaces the in-memory map of non-HTTP business secrets declared in Profile.secrets (Q9=A, #59).
func (s *Supervisor) SetWhitelistedSecrets(secrets map[string]string) {
	if s == nil {
		return
	}
	cp := make(map[string]string, len(secrets))
	for k, v := range secrets {
		if validEnvKey(k) && v != "" {
			cp[k] = v
		}
	}
	s.mu.Lock()
	s.whitelistedSecrets = cp
	s.mu.Unlock()
}

func (s *Supervisor) snapshotWhitelistedSecrets() map[string]string {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if len(s.whitelistedSecrets) == 0 {
		return nil
	}
	cp := make(map[string]string, len(s.whitelistedSecrets))
	for k, v := range s.whitelistedSecrets {
		cp[k] = v
	}
	return cp
}

// applyWhitelistedSecrets injects Profile.secrets strictly in process RAM without touching disk or
// exposing secret values in `docker exec` argv (using `-e KEY` so Docker CLI reads from cmd.Env, Q9=A, #59).
func applyWhitelistedSecrets(cmd *exec.Cmd, containerID string, secrets map[string]string) {
	if cmd == nil || len(secrets) == 0 {
		return
	}
	keys := make([]string, 0, len(secrets))
	for k, v := range secrets {
		if !validEnvKey(k) || v == "" || isProtectedWhitelistedSecretKey(k) {
			continue
		}
		keys = append(keys, k)
	}
	if len(keys) == 0 {
		return
	}
	sort.Strings(keys)
	if containerID != "" {
		insertAt := -1
		for i := 1; i < len(cmd.Args); i++ {
			switch cmd.Args[i] {
			case "-H", "-w", "-e", "-u", "--user", "--workdir", "--env":
				i++
			default:
				if cmd.Args[i] == containerID {
					insertAt = i
				}
			}
			if insertAt > 0 {
				break
			}
		}
		if insertAt > 0 {
			extra := make([]string, 0, len(keys)*2)
			for _, k := range keys {
				extra = append(extra, "-e", k)
			}
			args := make([]string, 0, len(cmd.Args)+len(extra))
			args = append(args, cmd.Args[:insertAt]...)
			args = append(args, extra...)
			args = append(args, cmd.Args[insertAt:]...)
			cmd.Args = args
		}
	}
	base := cmd.Env
	if len(base) == 0 {
		base = os.Environ()
	}
	override := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		override[k] = struct{}{}
	}
	env := make([]string, 0, len(base)+len(keys))
	for _, kv := range base {
		k, _, _ := strings.Cut(kv, "=")
		if k == "AGENT_STUDIO_HOST_TOKEN" {
			continue
		}
		if _, drop := override[k]; !drop {
			env = append(env, kv)
		}
	}
	for _, k := range keys {
		env = append(env, k+"="+secrets[k])
	}
	cmd.Env = env
}

func containerPGIDFile(runID string) string {
	sum := sha256.Sum256([]byte(runID))
	var nonce [6]byte
	_, _ = rand.Read(nonce[:])
	return "/tmp/.as-run-" + hex.EncodeToString(sum[:8]) + "-" + hex.EncodeToString(nonce[:]) + ".pgid"
}

func wrapContainerPGIDArgv(pgidFile string, argv []string) []string {
	out := make([]string, 0, len(argv)+5)
	out = append(out, "sh", "-c", `term=0; trap 'term=1' TERM; f=$1; shift; echo "$$" > "$f" 2>/dev/null; if [ "$term" -eq 0 ]; then (trap - TERM; case "$1" in -*) exec env -- "$@" ;; *) exec "$@" ;; esac); rc=$?; else rc=143; fi; rm -f -- "$f" 2>/dev/null || true; exit "$rc"`, "--", pgidFile)
	out = append(out, argv...)
	return out
}

// buildContainerSignalScript returns a POSIX sh script that saves $1/$2 before `set -- $rest`
// clobbers positional parameters (#185), validates the recorded pgid (>1 numeric), signals the
// process group and descendants, and removes only the original pgidFile when cleanup is requested.
func buildContainerSignalScript(cleanup bool) string {
	script := `pgid_file=$1
sig=$2
p=""
for _w in 1 2 3 4; do
  p=$(cat "$pgid_file" 2>/dev/null)
  case "$p" in
    ''|*[!0-9]*|0|1) sleep 0.05 2>/dev/null || break ;;
    *) break ;;
  esac
done
case "$p" in
  ''|*[!0-9]*|0|1) `
	if cleanup {
		script += `rm -f -- "$pgid_file" 2>/dev/null || true; `
	}
	script += `exit 0 ;;
esac
targets=" $p "
for _pass in 1 2 3; do
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}
    [ "$pid" = "$$" ] || [ "$pid" = "1" ] && continue
    s=$(cat "$d/stat" 2>/dev/null) || continue
    rest=${s##*) }
    set -- $rest
    ppid=$2; pgrp=$3
    case "$targets" in
      *" $ppid "*|*" $pgrp "*)
        case "$targets" in *" $pid "*) ;; *) targets="$targets$pid " ;; esac ;;
    esac
  done
done
kill -"$sig" -"$p" 2>/dev/null || true
for pid in $targets; do kill -"$sig" "$pid" 2>/dev/null || true; done`
	if cleanup {
		script += "\nrm -f -- \"$pgid_file\" 2>/dev/null || true"
	}
	return script
}

// signalContainerProcessTree terminates the recorded root process and all its descendants inside
// a Docker sandbox container without depending on pkill/setsid (#57.2, #185).
func signalContainerProcessTree(dockerHost, containerID, pgidFile, sigName string, cleanup bool) {
	if containerID == "" || pgidFile == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	args := make([]string, 0, 10)
	if dockerHost != "" {
		args = append(args, "-H", dockerHost)
	}
	args = append(args, "exec", containerID, "sh", "-c", buildContainerSignalScript(cleanup), "--", pgidFile, sigName)
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Stdin = nil
	_ = cmd.Run()
}

func signalHostProcessGroup(pid int, sig syscall.Signal) {
	if pid <= 0 {
		return
	}
	_ = syscall.Kill(-pid, sig)
	_ = syscall.Kill(pid, sig)
}

func (s *Supervisor) monitor(run *ManagedProcess, stdout, stderr io.ReadCloser) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		readStreamLines(stdout, stdoutMaxLineBytes,
			func(line string) { run.ingestLine("stdout", line) },
			func(total int) {
				run.appendOutputEvent("error", map[string]any{
					"code":    "output-line-too-large",
					"stream":  "stdout",
					"bytes":   total,
					"limit":   stdoutMaxLineBytes,
					"message": fmt.Sprintf("stdout line (%d bytes) exceeded %d-byte limit and was skipped", total, stdoutMaxLineBytes),
				})
			})
	}()
	go func() {
		defer wg.Done()
		readStreamLines(stderr, stderrMaxLineBytes,
			func(line string) { run.appendOutputEvent("stderr", map[string]any{"text": line}) },
			func(total int) {
				run.appendOutputEvent("error", map[string]any{
					"code":    "output-line-too-large",
					"stream":  "stderr",
					"bytes":   total,
					"limit":   stderrMaxLineBytes,
					"message": fmt.Sprintf("stderr line (%d bytes) exceeded %d-byte limit and was skipped", total, stderrMaxLineBytes),
				})
			})
	}()

	readersDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(readersDone)
	}()

	err := run.cmd.Wait()
	run.processWaitDone.Store(true)
	if run.waitDoneCh != nil {
		run.waitDoneOnce.Do(func() { close(run.waitDoneCh) })
	}

	// Drain remaining buffered output briefly after exit; close read ends on grace timeout so leaked
	// grandchild pipe FDs cannot prevent terminal exit emission (D-REL-09).
	timer := time.NewTimer(runnerExitDrainGrace)
	select {
	case <-readersDone:
		timer.Stop()
	case <-timer.C:
		_ = stdout.Close()
		_ = stderr.Close()
		<-readersDone
	}
	_ = stdout.Close()
	_ = stderr.Close()

	run.mu.Lock()
	if run.exitedEmitted {
		run.mu.Unlock()
		return
	}
	code := 0
	exitErrMsg := ""
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		} else {
			code = -1
		}
		exitErrMsg = err.Error()
	}
	if run.handshakePending {
		// Handshake/startup path owns terminal state & failure reason until handshake succeeds.
		run.processExited = true
		run.processExitCode = code
		run.processExitErr = exitErrMsg
		run.failPendingSwitchesLocked("process exited before completing ACP handshake")
		run.mu.Unlock()
		return
	}
	notifyExit := s.finishProcessLocked(run, code, exitErrMsg)
	run.mu.Unlock()
	if notifyExit != nil {
		notifyExit()
	}
}
