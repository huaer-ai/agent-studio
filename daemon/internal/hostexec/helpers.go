package hostexec

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

// Which resolves an executable on the host PATH (or explicit override PATH in env).
func Which(command string, env map[string]*string) (string, error) {
	if strings.Contains(command, "/") {
		if fi, err := os.Stat(command); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
			return command, nil
		}
		return "", os.ErrNotExist
	}
	if env != nil {
		if p, ok := env["PATH"]; ok && p != nil {
			for _, dir := range strings.Split(*p, ":") {
				if dir == "" {
					continue
				}
				cand := dir + "/" + command
				if fi, err := os.Stat(cand); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
					return cand, nil
				}
			}
			return "", os.ErrNotExist
		}
	}
	return exec.LookPath(command)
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

func buildEnv(overrides map[string]*string) []string {
	merged := make(map[string]string)
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			if k == "AGENT_STUDIO_HOST_TOKEN" {
				continue
			}
			merged[k] = v
		}
	}
	for k, v := range overrides {
		if !validEnvKey(k) || k == "AGENT_STUDIO_HOST_TOKEN" {
			continue
		}
		if v == nil {
			delete(merged, k)
		} else {
			merged[k] = *v
		}
	}
	out := make([]string, 0, len(merged))
	for k, v := range merged {
		out = append(out, k+"="+v)
	}
	return out
}

func execContainerPGIDFile(id string) string {
	sum := sha256.Sum256([]byte(id))
	var nonce [6]byte
	_, _ = rand.Read(nonce[:])
	return "/tmp/.as-exec-" + hex.EncodeToString(sum[:8]) + "-" + hex.EncodeToString(nonce[:]) + ".pgid"
}

func wrapExecContainerPGID(pgidFile string, argv []string) []string {
	out := make([]string, 0, len(argv)+5)
	out = append(out, "sh", "-c", `term=0; trap 'term=1' TERM; f=$1; shift; echo "$$" > "$f" 2>/dev/null; if [ "$term" -eq 0 ]; then (trap - TERM; case "$1" in -*) exec env -- "$@" ;; *) exec "$@" ;; esac); rc=$?; else rc=143; fi; rm -f -- "$f" 2>/dev/null || true; exit "$rc"`, "--", pgidFile)
	out = append(out, argv...)
	return out
}

func wrapExecContainerPTYPGID(pgidFile string, argv []string) []string {
	out := make([]string, 0, len(argv)+5)
	out = append(out, "sh", "-c", `echo "$$" > "$1" 2>/dev/null; shift; case "$1" in -*) exec env -- "$@" ;; *) exec "$@" ;; esac`, "--", pgidFile)
	out = append(out, argv...)
	return out
}

var (
	signalExecContainerTreeFn  = signalExecContainerTree
	cleanupExecContainerPGIDFn = cleanupExecContainerPGID
	getPTYForegroundPgidFn     = getPTYForegroundPgid
)

func cleanupExecContainerPGID(dockerHost, containerID, pgidFile string) {
	if containerID == "" || pgidFile == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	args := make([]string, 0, 8)
	if dockerHost != "" {
		args = append(args, "-H", dockerHost)
	}
	args = append(args, "exec", containerID, "rm", "-f", "--", pgidFile)
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Stdin = nil
	_ = cmd.Run()
}

func buildExecContainerSignalScript(cleanup bool) string {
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

func signalExecContainerTree(dockerHost, containerID, pgidFile, sigName string, cleanup bool) {
	if containerID == "" || pgidFile == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	args := make([]string, 0, 10)
	if dockerHost != "" {
		args = append(args, "-H", dockerHost)
	}
	args = append(args, "exec", containerID, "sh", "-c", buildExecContainerSignalScript(cleanup), "--", pgidFile, sigName)
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Stdin = nil
	_ = cmd.Run()
}

const maxKillGraceMs = 30000

func (e *procEntry) markReaped() {
	e.reaped.Store(true)
	if e.reapedCh != nil {
		e.reapedOnce.Do(func() { close(e.reapedCh) })
	}
}

func (m *Manager) killEntry(entry *procEntry, graceMs int) {
	if entry == nil || entry.cmd == nil || entry.pid <= 0 || entry.reaped.Load() {
		return
	}
	pid := entry.pid
	fgPgidFn := getPTYForegroundPgidFn
	readFGPgid := func() int {
		if entry.inContainer || fgPgidFn == nil {
			return 0
		}
		entry.mu.Lock()
		defer entry.mu.Unlock()
		if entry.ptyMaster != nil && !entry.exited.Load() {
			if g, err := fgPgidFn(entry.ptyMaster); err == nil && g > 0 && g != pid {
				return g
			}
		}
		return 0
	}
	fgPgid := readFGPgid()
	useContainerTree := entry.inContainer && entry.containerPGIDFile != ""
	signalFn := signalExecContainerTreeFn
	if useContainerTree {
		// Send SIGTERM only inside the container so host `docker exec` stays alive until the
		// container process exits (or until graceMs elapses and escalates to SIGKILL).
		go signalFn(entry.dockerHost, entry.containerID, entry.containerPGIDFile, "TERM", false)
	} else {
		if fgPgid > 0 && !entry.reaped.Load() {
			_ = syscall.Kill(-fgPgid, syscall.SIGTERM)
		}
		if !entry.reaped.Load() {
			_ = syscall.Kill(-pid, syscall.SIGTERM)
		}
	}
	if graceMs <= 0 {
		graceMs = 1500
	} else if graceMs > maxKillGraceMs {
		graceMs = maxKillGraceMs
	}
	go func() {
		// D-REL-08: Clamp grace_ms and exit immediately when the process is reaped.
		timer := time.NewTimer(time.Duration(graceMs) * time.Millisecond)
		defer timer.Stop()
		if entry.reapedCh != nil {
			select {
			case <-entry.reapedCh:
				return
			case <-timer.C:
			}
		} else {
			<-timer.C
		}
		if !entry.reaped.Load() {
			if useContainerTree {
				signalFn(entry.dockerHost, entry.containerID, entry.containerPGIDFile, "KILL", true)
			}
			// Re-query the current PTY foreground pgid at SIGKILL time instead of signaling a stale t=0 pgid (#226).
			curFGPgid := readFGPgid()
			if curFGPgid > 0 && !entry.reaped.Load() {
				_ = syscall.Kill(-curFGPgid, syscall.SIGKILL)
			}
			if !entry.reaped.Load() {
				_ = syscall.Kill(-pid, syscall.SIGKILL)
			}
		}
	}()
}
