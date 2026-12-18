package hostexec

import (
	"bufio"
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func strPtr(s string) *string { return &s }

func TestR4EnvKeyValidationBlocksInjectionInContainerAndHost(t *testing.T) {
	for _, bad := range []string{"", "1BAD", "FOO=BAR", "FOO BAR", "FOO\nBAR", "FOO\x00"} {
		if validEnvKey(bad) {
			t.Fatalf("validEnvKey(%q) = true, want false", bad)
		}
	}
	mgr := NewManager()
	env := map[string]*string{
		"GOOD_KEY":   strPtr("ok"),
		"BAD=INJECT": strPtr("evil"),
		"BAD SPACE":  strPtr("evil"),
		"1DIGIT":     strPtr("evil"),
	}

	cCmd, err := mgr.BuildCommand(StartParams{
		ID:          "ex-c-env",
		ContainerID: "cid-r4-env",
		Argv:        []string{"env"},
		Env:         env,
	})
	if err != nil {
		t.Fatalf("BuildCommand(container) failed: %v", err)
	}
	if !slices.Contains(cCmd.Args, "GOOD_KEY=ok") {
		t.Fatalf("expected GOOD_KEY=ok in docker exec args, got %v", cCmd.Args)
	}
	for _, arg := range cCmd.Args {
		if strings.Contains(arg, "BAD=INJECT") || strings.Contains(arg, "BAD SPACE") || strings.Contains(arg, "1DIGIT") {
			t.Fatalf("invalid env key leaked into docker exec args: %v", cCmd.Args)
		}
	}

	hCmd, err := mgr.BuildCommand(StartParams{
		ID:   "ex-h-env",
		Argv: []string{"env"},
		Env:  env,
	})
	if err != nil {
		t.Fatalf("BuildCommand(host) failed: %v", err)
	}
	if !slices.Contains(hCmd.Env, "GOOD_KEY=ok") {
		t.Fatalf("expected GOOD_KEY=ok in host cmd.Env")
	}
	for _, kv := range hCmd.Env {
		if strings.HasPrefix(kv, "BAD=INJECT=") || strings.HasPrefix(kv, "BAD SPACE=") || strings.HasPrefix(kv, "1DIGIT=") {
			t.Fatalf("invalid env key leaked into host cmd.Env: %q", kv)
		}
	}
}

func TestR4ContainerPGIDWrapperSubshellAndPTYCleanupHook(t *testing.T) {
	// 1. Non-PTY wrapper isolates argv in subshell `exec --` so shell builtin names cannot skip pgid cleanup.
	tmpPgid := filepath.Join(t.TempDir(), "exec-builtin.pgid")
	argv := wrapExecContainerPGID(tmpPgid, []string{"exit", "0"})
	if err := exec.Command(argv[0], argv[1:]...).Run(); err == nil {
		t.Fatal("expected `exec -- exit 0` to fail instead of executing shell builtin exit 0")
	}
	if _, statErr := os.Stat(tmpPgid); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("exec pgid file not removed when argv[0] was shell builtin name: statErr=%v", statErr)
	}

	// 2. PTY wrapper avoids exec flag injection on `-*` and container PTY exit triggers best-effort async pgid cleanup hook.
	ptyArgv := wrapExecContainerPTYPGID("/tmp/.as-exec-test.pgid", []string{"/bin/sh"})
	if !slices.Contains(ptyArgv, `echo "$$" > "$1" 2>/dev/null; shift; case "$1" in -*) exec env -- "$@" ;; *) exec "$@" ;; esac`) {
		t.Fatalf("unexpected PTY wrapper argv: %v", ptyArgv)
	}

	dir := t.TempDir()
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeDocker := "#!/bin/sh\necho pty-done\nexit 0\n"
	if err := os.WriteFile(filepath.Join(binDir, "docker"), []byte(fakeDocker), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	type cleanupCall struct{ host, cid, pgidFile string }
	cleanupCh := make(chan cleanupCall, 1)
	prevCleanup := cleanupExecContainerPGIDFn
	cleanupExecContainerPGIDFn = func(host, cid, pgidFile string) {
		cleanupCh <- cleanupCall{host: host, cid: cid, pgidFile: pgidFile}
	}
	t.Cleanup(func() { cleanupExecContainerPGIDFn = prevCleanup })

	mgr := NewManager()
	exitCh := make(chan struct{}, 1)
	if _, err := mgr.Start(StartParams{
		ID:          "pty-cleanup-r4",
		ContainerID: "cid-pty-cleanup",
		PTY:         true,
		Argv:        []string{"sh"},
	}, func(ev Event) {
		if ev.Kind == "exit" {
			select {
			case exitCh <- struct{}{}:
			default:
			}
		}
	}); err != nil {
		t.Fatalf("Start container PTY failed: %v", err)
	}
	select {
	case <-exitCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for fake container PTY exit")
	}
	select {
	case call := <-cleanupCh:
		if call.cid != "cid-pty-cleanup" || !strings.HasPrefix(call.pgidFile, "/tmp/.as-exec-") {
			t.Fatalf("unexpected PTY pgid cleanup call: %+v", call)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected cleanupExecContainerPGIDFn to be invoked on container PTY exit")
	}
}

func TestR4KillEntryRequeriesFGPgidAfterGrace(t *testing.T) {
	spawnTrapSleep := func(t *testing.T) (*exec.Cmd, <-chan struct{}) {
		t.Helper()
		cmd := exec.Command("/bin/sh", "-c", "trap '' TERM; echo ready; exec sleep 30")
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		doneCh := make(chan struct{})
		go func() {
			_ = cmd.Wait()
			close(doneCh)
		}()
		t.Cleanup(func() {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			<-doneCh
		})
		line, err := bufio.NewReader(stdout).ReadString('\n')
		if err != nil || !strings.Contains(line, "ready") {
			t.Fatalf("helper failed to report ready: line=%q err=%v", line, err)
		}
		return cmd, doneCh
	}

	// proc1 is the stale t=0 foreground pgid; proc2 becomes foreground before graceMs expires.
	proc1, _ := spawnTrapSleep(t)
	proc2, proc2Done := spawnTrapSleep(t)

	var queryCount atomic.Int32
	prevFG := getPTYForegroundPgidFn
	getPTYForegroundPgidFn = func(_ *os.File) (int, error) {
		n := queryCount.Add(1)
		if n == 1 {
			return proc1.Process.Pid, nil
		}
		return proc2.Process.Pid, nil
	}
	t.Cleanup(func() { getPTYForegroundPgidFn = prevFG })

	mgr := NewManager()
	readyCh := make(chan struct{}, 1)
	exitCh := make(chan struct{}, 1)
	var outMu sync.Mutex
	var outBuf strings.Builder
	if _, err := mgr.Start(StartParams{
		ID:   "pty-requery-fg",
		Argv: []string{"/bin/sh", "-c", "trap '' TERM; echo ready; exec sleep 30"},
		Cwd:  t.TempDir(),
		PTY:  true,
	}, func(ev Event) {
		if ev.Kind == "stdout" {
			raw, _ := base64.StdEncoding.DecodeString(ev.DataB64)
			outMu.Lock()
			outBuf.Write(raw)
			if strings.Contains(outBuf.String(), "ready") {
				select {
				case readyCh <- struct{}{}:
				default:
				}
			}
			outMu.Unlock()
		}
		if ev.Kind == "exit" {
			select {
			case exitCh <- struct{}{}:
			default:
			}
		}
	}); err != nil {
		t.Fatalf("Start PTY failed: %v", err)
	}
	select {
	case <-readyCh:
	case <-time.After(2 * time.Second):
		t.Fatal("PTY process did not become ready")
	}

	if err := mgr.Kill("pty-requery-fg", 80); err != nil {
		t.Fatalf("Kill failed: %v", err)
	}
	select {
	case <-exitCh:
	case <-time.After(2 * time.Second):
		t.Fatal("PTY process did not exit after grace escalation")
	}
	select {
	case <-proc2Done:
	case <-time.After(2 * time.Second):
		t.Fatal("fresh foreground pgid (proc2) was NOT killed at grace timeout")
	}
	if got := queryCount.Load(); got < 2 {
		t.Fatalf("expected getPTYForegroundPgidFn to be queried at t=0 and re-queried after graceMs, got %d calls", got)
	}
	// Stale t=0 pgid (proc1) ignored SIGTERM and MUST still be alive (NOT sent SIGKILL after graceMs!).
	if err := syscall.Kill(proc1.Process.Pid, 0); err != nil {
		t.Fatalf("stale t=0 pgid (proc1) was unexpectedly killed: %v", err)
	}
}
