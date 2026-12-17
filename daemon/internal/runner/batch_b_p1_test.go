package runner

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

func TestContainerSignalScriptPreservesArgsKillsProcessTreeAndNeverDeletesWorkspaceFiles(t *testing.T) {
	workDir := t.TempDir()
	for _, name := range []string{"S", "R", "Z", "T", "D"} {
		if err := os.WriteFile(filepath.Join(workDir, name), []byte("keep-"+name), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Launch a real process group with a child process so /proc walk + kill -TERM -pgid is exercised end-to-end.
	victim := exec.Command("sh", "-c", "sleep 30 & wait")
	victim.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := victim.Start(); err != nil {
		t.Fatalf("start victim: %v", err)
	}
	victimDone := make(chan error, 1)
	go func() { victimDone <- victim.Wait() }()
	t.Cleanup(func() { _ = syscall.Kill(-victim.Process.Pid, syscall.SIGKILL) })

	pgidFile := filepath.Join(t.TempDir(), ".as-run-test.pgid")
	if err := os.WriteFile(pgidFile, []byte(strconv.Itoa(victim.Process.Pid)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	killer := exec.Command("sh", "-c", buildContainerSignalScript(true), "--", pgidFile, "TERM")
	killer.Dir = workDir
	if out, err := killer.CombinedOutput(); err != nil {
		t.Fatalf("signal script failed: %v (%s)", err, string(out))
	}

	select {
	case <-victimDone:
	case <-time.After(3 * time.Second):
		t.Fatal("victim process group survived TERM — $2 was clobbered by set -- $rest")
	}

	if _, err := os.Stat(pgidFile); !os.IsNotExist(err) {
		t.Fatalf("expected pgidFile %s to be removed on cleanup, stat err=%v", pgidFile, err)
	}
	for _, name := range []string{"S", "R", "Z", "T", "D"} {
		raw, err := os.ReadFile(filepath.Join(workDir, name))
		if err != nil || string(raw) != "keep-"+name {
			t.Fatalf("workspace file %s was clobbered or deleted: err=%v raw=%q", name, err, string(raw))
		}
	}

	// Malicious pgidFile values ("1", "1 -1", "abc") must be rejected safely while still removing the pgidFile.
	for _, bad := range []string{"1", "0", "1 -1", "abc", ""} {
		badFile := filepath.Join(t.TempDir(), ".as-run-bad.pgid")
		if err := os.WriteFile(badFile, []byte(bad+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("sh", "-c", buildContainerSignalScript(true), "--", badFile, "TERM")
		cmd.Dir = workDir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("bad pgid %q script error: %v (%s)", bad, err, string(out))
		}
		if _, err := os.Stat(badFile); !os.IsNotExist(err) {
			t.Fatalf("bad pgid %q file was not cleaned up", bad)
		}
	}
}

type blockingStdin struct {
	entered chan struct{}
	release chan struct{}
	failErr error
}

func (b *blockingStdin) Write(p []byte) (int, error) {
	select {
	case b.entered <- struct{}{}:
	default:
	}
	<-b.release
	if b.failErr != nil {
		return 0, b.failErr
	}
	return len(p), nil
}

func (b *blockingStdin) Close() error { return nil }

func TestApproveAndSwitchDoNotHoldRunMutexAcrossBlockingStdinWrite(t *testing.T) {
	sup := NewSupervisor()
	bs := &blockingStdin{entered: make(chan struct{}, 1), release: make(chan struct{})}
	run := &ManagedProcess{
		id:        "run-blocked-stdin",
		envID:     "env-1",
		backend:   proto.BackendName("claude-code"),
		protocol:  protocolClaudeStream,
		status:    proto.RunStatusAt(0),
		stdin:     bs,
		buf:       ringbuf.New("run-blocked-stdin", 64),
		approvals: map[string]string{"ap-1": "pending"},
		approvalMeta: map[string]approvalMetaEntry{
			"ap-1": {method: "control_request"},
		},
		pendingApprovalQueue: []string{"ap-1"},
		pendingApprovalID:    "ap-1",
	}
	sup.runs[run.id] = run

	approveDone := make(chan error, 1)
	go func() {
		_, err := sup.Approve(proto.AgentApproveParams{RunID: run.id, ApprovalID: "ap-1", Decision: "allow"})
		approveDone <- err
	}()

	<-bs.entered

	// While Approve is blocked in stdin.Write, Supervisor.List and concurrent Approve MUST NOT deadlock!
	listDone := make(chan int, 1)
	go func() { listDone <- len(sup.List("").Runs) }()
	select {
	case n := <-listDone:
		if n != 1 {
			t.Fatalf("expected 1 run in List, got %d", n)
		}
	case <-time.After(500 * time.Millisecond):
		close(bs.release)
		t.Fatal("Supervisor.List deadlocked while Approve was blocked in stdin.Write")
	}

	// Duplicate Approve during in-flight write must fail cleanly without deadlocking.
	dupErrCh := make(chan error, 1)
	go func() {
		_, err := sup.Approve(proto.AgentApproveParams{RunID: run.id, ApprovalID: "ap-1", Decision: "allow"})
		dupErrCh <- err
	}()
	select {
	case err := <-dupErrCh:
		if err == nil || !strings.Contains(err.Error(), "approval-in-progress") {
			t.Fatalf("expected approval-in-progress, got %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		close(bs.release)
		t.Fatal("duplicate Approve deadlocked while first Approve was blocked in stdin.Write")
	}

	// Fail the write and verify rollback to pending.
	bs.failErr = errors.New("broken pipe")
	close(bs.release)
	if err := <-approveDone; err == nil || !strings.Contains(err.Error(), "approval-write-failed") {
		t.Fatalf("expected approval-write-failed, got %v", err)
	}
	run.mu.Lock()
	gotState := run.approvals["ap-1"]
	run.mu.Unlock()
	if gotState != "pending" {
		t.Fatalf("expected failed Approve write to roll back state to pending, got %q", gotState)
	}

	// Also verify sendSwitchAndWait releases run.mu before writing stdin.
	bs2 := &blockingStdin{entered: make(chan struct{}, 1), release: make(chan struct{}), failErr: errors.New("pipe full")}
	run.mu.Lock()
	run.stdin = bs2
	run.stdinClosed = false
	run.mu.Unlock()
	swDone := make(chan error, 1)
	go func() {
		_, _, err := run.sendSwitchAndWait("sw-1", []byte(`{"id":"sw-1"}`), &pendingSwitch{ch: make(chan switchAck, 1), kind: "model"}, time.Second)
		swDone <- err
	}()
	<-bs2.entered
	listDone2 := make(chan int, 1)
	go func() { listDone2 <- len(sup.List("").Runs) }()
	select {
	case <-listDone2:
	case <-time.After(500 * time.Millisecond):
		close(bs2.release)
		t.Fatal("Supervisor.List deadlocked while sendSwitchAndWait was blocked in stdin.Write")
	}
	close(bs2.release)
	if err := <-swDone; err == nil || !strings.Contains(err.Error(), "model-switch-write-failed") {
		t.Fatalf("expected model-switch-write-failed, got %v", err)
	}
}
