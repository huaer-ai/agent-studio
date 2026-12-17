package hostexec

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func TestExecContainerSignalScriptPreservesArgsAndWorkspaceFiles(t *testing.T) {
	workDir := t.TempDir()
	for _, name := range []string{"S", "R", "Z"} {
		if err := os.WriteFile(filepath.Join(workDir, name), []byte("ok-"+name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	victim := exec.Command("sh", "-c", "sleep 30 & wait")
	victim.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := victim.Start(); err != nil {
		t.Fatalf("start victim: %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- victim.Wait() }()
	t.Cleanup(func() { _ = syscall.Kill(-victim.Process.Pid, syscall.SIGKILL) })

	pgidFile := filepath.Join(t.TempDir(), ".as-exec-test.pgid")
	if err := os.WriteFile(pgidFile, []byte(strconv.Itoa(victim.Process.Pid)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("sh", "-c", buildExecContainerSignalScript(true), "--", pgidFile, "TERM")
	cmd.Dir = workDir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("exec signal script failed: %v (%s)", err, string(out))
	}
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("victim process group survived TERM")
	}
	if _, err := os.Stat(pgidFile); !os.IsNotExist(err) {
		t.Fatalf("expected pgidFile removed, err=%v", err)
	}
	for _, name := range []string{"S", "R", "Z"} {
		if raw, err := os.ReadFile(filepath.Join(workDir, name)); err != nil || string(raw) != "ok-"+name {
			t.Fatalf("workspace file %s clobbered: err=%v raw=%q", name, err, string(raw))
		}
	}
}
