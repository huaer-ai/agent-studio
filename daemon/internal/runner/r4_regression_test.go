package runner

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
)

func TestR4EnvKeyInjectionBlockedAndProtectedContainerEnvExpanded(t *testing.T) {
	for _, bad := range []string{"", "1ABC", "FOO=BAR", "FOO BAR", "FOO\nBAR", "FOO\x00", "-FLAG", "A.B"} {
		if validEnvKey(bad) {
			t.Fatalf("validEnvKey(%q) = true, want false", bad)
		}
	}
	for _, good := range []string{"A", "_", "_PRIVATE_1", "NODE_ENV", "AGENT_STUDIO_BIZ_SECRET"} {
		if !validEnvKey(good) {
			t.Fatalf("validEnvKey(%q) = false, want true", good)
		}
	}

	sup := NewSupervisor()
	sup.SetWhitelistedSecrets(map[string]string{
		"AGENT_STUDIO_BIZ_SECRET":  "biz-secret-ok",
		"AGENT_STUDIO_EGRESS_SOCK": "/evil.sock",
		"LD_PRELOAD":               "/evil.so",
		"GIT_CONFIG_PARAMETERS":    "'core.sshCommand=evil'",
		"BAD=KEY":                  "injected",
	})

	blockedCallerEnv := map[string]string{
		"SAFE_OK":               "yes",
		"INJ=HTTP_PROXY=evil":   "x",
		"BAD KEY":               "x",
		"GIT_CONFIG":            "/tmp/evil",
		"GIT_CONFIG_PARAMETERS": "'core.sshCommand=evil'",
		"GIT_CONFIG_COUNT":      "1",
		"GIT_CONFIG_KEY_0":      "core.sshCommand",
		"GIT_CONFIG_VALUE_0":    "evil",
		"GIT_CONFIG_SYSTEM":     "/tmp/evil",
		"GIT_CONFIG_NOSYSTEM":   "0",
		"GIT_EXEC_PATH":         "/tmp/evil",
		"GIT_TEMPLATE_DIR":      "/tmp/evil",
		"GIT_EXTERNAL_DIFF":     "/tmp/evil",
		"AGENT_STUDIO_EGRESS_SOCK": "/tmp/evil.sock",
		"AGENT_STUDIO_CUSTOM":   "spoof",
		"BASH_ENV":              "/tmp/evil.sh",
		"ENV":                   "/tmp/evil.sh",
		"LD_PRELOAD":            "/tmp/evil.so",
		"LD_LIBRARY_PATH":       "/tmp/evil",
		"NODE_OPTIONS":          "--require=/tmp/evil.js",
	}

	cCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		ContainerID: "cid-r4-env",
		Workdir:     "/workspace",
		Backend:     proto.BackendClaudeCode,
		Prompt:      "hi",
		Env:         blockedCallerEnv,
	})
	if err != nil {
		t.Fatalf("BuildCommand(container) failed: %v", err)
	}
	if !slices.Contains(cCmd.Args, "SAFE_OK=yes") {
		t.Fatalf("expected SAFE_OK=yes in docker exec args, got %v", cCmd.Args)
	}
	if !slices.Contains(cCmd.Args, "AGENT_STUDIO_BIZ_SECRET") || !slices.Contains(cCmd.Env, "AGENT_STUDIO_BIZ_SECRET=biz-secret-ok") {
		t.Fatalf("expected whitelisted business secret AGENT_STUDIO_BIZ_SECRET preserved, args=%v", cCmd.Args)
	}
	for _, forbidden := range []string{
		"INJ=HTTP_PROXY=evil", "BAD KEY", "BAD=KEY",
		"GIT_CONFIG=", "GIT_CONFIG_PARAMETERS=", "GIT_CONFIG_COUNT=", "GIT_CONFIG_KEY_0=",
		"GIT_CONFIG_VALUE_0=", "GIT_CONFIG_SYSTEM=", "GIT_CONFIG_NOSYSTEM=",
		"GIT_EXEC_PATH=", "GIT_TEMPLATE_DIR=", "GIT_EXTERNAL_DIFF=",
		"AGENT_STUDIO_EGRESS_SOCK", "AGENT_STUDIO_CUSTOM",
		"BASH_ENV=", "ENV=", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS=",
	} {
		for _, arg := range cCmd.Args {
			if arg == forbidden || strings.HasPrefix(arg, forbidden) {
				t.Fatalf("forbidden env %q leaked into docker exec args: %v", forbidden, cCmd.Args)
			}
		}
	}

	// Bare-host run must also drop invalid env keys like "BAD=INJ".
	hCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		Workdir: t.TempDir(),
		Backend: proto.BackendClaudeCode,
		Prompt:  "hi",
		Env:     map[string]string{"SAFE_HOST": "1", "BAD=INJ": "2"},
	})
	if err != nil {
		t.Fatalf("BuildCommand(host) failed: %v", err)
	}
	if !slices.Contains(hCmd.Env, "SAFE_HOST=1") {
		t.Fatalf("expected SAFE_HOST=1 in host cmd.Env")
	}
	for _, kv := range hCmd.Env {
		if strings.HasPrefix(kv, "BAD=INJ=") {
			t.Fatalf("invalid env key leaked into host cmd.Env: %q", kv)
		}
	}
}

func TestR4ContainerPGIDWrapperIsolatesSubshellAndTracksPreExecSIGTERM(t *testing.T) {
	// 1. Shell builtin name like "exit" must run inside subshell `exec --` without skipping pgid cleanup.
	tmpPgid := filepath.Join(t.TempDir(), "builtin.pgid")
	argv := wrapContainerPGIDArgv(tmpPgid, []string{"exit", "0"})
	if err := exec.Command(argv[0], argv[1:]...).Run(); err == nil {
		t.Fatal("expected `exec -- exit 0` to fail (no external exit binary), not run sh builtin exit 0")
	}
	if _, statErr := os.Stat(tmpPgid); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("pgid file was not cleaned up when argv[0] was shell builtin name: statErr=%v", statErr)
	}

	// 2. Child inside subshell has default SIGTERM disposition (trap - TERM), so SIGTERM terminates it and wrapper cleans up pgid file.
	tmpDir := t.TempDir()
	tmpPgid2 := filepath.Join(tmpDir, "term.pgid")
	childPIDFile := filepath.Join(tmpDir, "child.pid")
	argv2 := wrapContainerPGIDArgv(tmpPgid2, []string{"sh", "-c", "echo $$ > " + childPIDFile + "; exec sleep 30"})
	cmd := exec.Command(argv2[0], argv2[1:]...)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start wrapped sleep: %v", err)
	}
	var childPID int
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if b, err := os.ReadFile(childPIDFile); err == nil {
			if pid, pErr := strconv.Atoi(strings.TrimSpace(string(b))); pErr == nil && pid > 0 {
				childPID = pid
				break
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	if childPID == 0 {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatal("wrapped child did not write its pid")
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	// Terminate the child process directly with SIGTERM (verifying default SIGTERM was restored via trap - TERM).
	if err := syscall.Kill(childPID, syscall.SIGTERM); err != nil {
		_ = cmd.Process.Kill()
		<-done
		t.Fatalf("signal wrapped child failed: %v", err)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		_ = cmd.Process.Kill()
		<-done
		t.Fatal("wrapped child ignored SIGTERM (missing trap - TERM in subshell)")
	}
	if _, statErr := os.Stat(tmpPgid2); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected pgid file removed after child SIGTERM exit, statErr=%v", statErr)
	}
}

func TestR4ACPHandshakeFailsOnEffortCrashTimeoutBrokenPipeAndTracksClamping(t *testing.T) {
	dir := t.TempDir()
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	shim := `#!/bin/sh
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      if [ "$EFF_MODE" = "close_stdin" ]; then
        exec 0<&-
        printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_eff_r4","configOptions":[{"id":"model","category":"model","currentValue":"m1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid"
        sleep 30
      fi
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_eff_r4","configOptions":[{"id":"model","category":"model","currentValue":"m1"},{"id":"effort","category":"thought_level","currentValue":"low"}]}}\n' "$rid" ;;
    *'"configId":"effort"'*)
      case "$EFF_MODE" in
        crash) exit 42 ;;
        timeout) sleep 30 ;;
        clamp)
          printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":[{"id":"model","category":"model","currentValue":"m1"},{"id":"effort","category":"thought_level","currentValue":"medium"}]}}\n' "$rid" ;;
      esac ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(shim), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	// 1. Crash on effort step MUST fail Start!
	sup := NewSupervisor()
	sup.acpInitTimeout = 250 * time.Millisecond
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-eff-crash", EnvID: "ws-eff", Backend: proto.BackendOpencode,
		Workdir: dir, ReasoningEffort: "high", Env: map[string]string{"EFF_MODE": "crash"},
	}); err == nil || !strings.Contains(err.Error(), "acp-effort-override-failed") {
		t.Fatalf("expected acp-effort-override-failed on effort crash, got: %v", err)
	}

	// 2. Timeout on effort step MUST fail Start!
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-eff-timeout", EnvID: "ws-eff", Backend: proto.BackendOpencode,
		Workdir: dir, ReasoningEffort: "high", Env: map[string]string{"EFF_MODE": "timeout"},
	}); err == nil || !strings.Contains(err.Error(), "acp-effort-override-failed") {
		t.Fatalf("expected acp-effort-override-failed on effort timeout, got: %v", err)
	}

	// 3. Broken stdin pipe on effort step MUST fail Start!
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-eff-pipe", EnvID: "ws-eff", Backend: proto.BackendOpencode,
		Workdir: dir, ReasoningEffort: "high", Env: map[string]string{"EFF_MODE": "close_stdin"},
	}); err == nil || !strings.Contains(err.Error(), "acp-effort-override-failed") {
		t.Fatalf("expected acp-effort-override-failed on closed stdin / timeout, got: %v", err)
	}

	// 4. Effort clamping (requested "high", backend confirms "medium") MUST record UnappliedReasoningEffort="high"!
	clamped, err := sup.Start(proto.AgentStartParams{
		RunID: "run-eff-clamp", EnvID: "ws-eff", Backend: proto.BackendOpencode,
		Workdir: dir, ReasoningEffort: "high", Env: map[string]string{"EFF_MODE": "clamp"},
	})
	if err != nil {
		t.Fatalf("clamped Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-eff-clamp", Force: true}) }()
	if clamped.ReasoningEffort != "medium" || clamped.UnappliedReasoningEffort != "high" {
		t.Fatalf("expected ReasoningEffort=medium UnappliedReasoningEffort=high, got %+v", clamped)
	}
}

func TestR4ACPHandshakeSuppressesPreStartedEventsAndBlocksPostExitedEvents(t *testing.T) {
	dir := t.TempDir()
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	noisyShim := `#!/bin/sh
echo "pre-handshake-stderr" >&2
echo "pre-handshake-stdout"
while IFS= read -r line; do
  rid=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\n' "$rid" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"ses_ordered_1"}}\n' "$rid" ;;
  esac
done`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(noisyShim), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	sup := NewSupervisor()
	started, err := sup.Start(proto.AgentStartParams{
		RunID: "run-acp-order", EnvID: "ws-acp-order", Backend: proto.BackendOpencode, Workdir: dir,
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-acp-order", Force: true}) }()
	if started.NativeSessionID != "ses_ordered_1" {
		t.Fatalf("expected ses_ordered_1, got %+v", started)
	}

	att, unsub, err := sup.Attach("run-acp-order", 0, nil)
	if err != nil {
		t.Fatalf("Attach failed: %v", err)
	}
	if unsub != nil {
		unsub()
	}
	if len(att.Events) < 2 {
		t.Fatalf("expected at least started + native_session events, got %+v", att.Events)
	}
	if att.Events[0].Kind != "started" {
		t.Fatalf("first event MUST be started (no pre-started stdout/stderr/native_session leaks), got %+v", att.Events)
	}
	if att.Events[1].Kind != "native_session" || att.Events[1].Data["session_id"] != "ses_ordered_1" {
		t.Fatalf("second event MUST be native_session=ses_ordered_1, got %+v", att.Events)
	}
	nativeCount := 0
	var sawPreStdout, sawPreStderr bool
	for i, ev := range att.Events {
		if ev.Kind == "native_session" {
			nativeCount++
		}
		if ev.Kind == "stderr" && ev.Data["text"] == "pre-handshake-stderr" {
			if i < 2 {
				t.Fatalf("pre-handshake stderr leaked before started/native_session: %+v", att.Events)
			}
			sawPreStderr = true
		}
		if ev.Kind == "stdout" && ev.Data["text"] == "pre-handshake-stdout" {
			if i < 2 {
				t.Fatalf("pre-handshake stdout leaked before started/native_session: %+v", att.Events)
			}
			sawPreStdout = true
		}
	}
	if nativeCount != 1 {
		t.Fatalf("expected native_session emitted exactly once, got %d", nativeCount)
	}
	if !sawPreStdout && !sawPreStderr {
		t.Fatalf("expected pre-handshake startup output flushed after started on success, got %+v", att.Events)
	}

	// Failed ACP handshake MUST discard buffered pre-handshake output (only terminal exited may exist).
	failShim := `#!/bin/sh
echo "failed-pre-stdout"
echo "failed-pre-stderr" >&2
exit 1`
	if err := os.WriteFile(filepath.Join(binDir, "opencode"), []byte(failShim), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := sup.Start(proto.AgentStartParams{
		RunID: "run-acp-fail-order", EnvID: "ws-acp-order", Backend: proto.BackendOpencode, Workdir: dir,
	}); err == nil {
		t.Fatal("expected failed ACP handshake Start to fail")
	}
	if failAtt, unsubFail, aErr := sup.Attach("run-acp-fail-order", 0, nil); aErr == nil {
		if unsubFail != nil {
			unsubFail()
		}
		for _, ev := range failAtt.Events {
			if ev.Kind == "stdout" || ev.Kind == "stderr" {
				t.Fatalf("failed ACP handshake leaked pre-start output into ring buffer: %+v", failAtt.Events)
			}
		}
	}

	// Post-exited guard: once exitedEmitted is true, ingestLine/ingestStructured/appendOutputEvent MUST emit zero events.
	run := &ManagedProcess{
		id:            "run-post-exit",
		backend:       proto.BackendClaudeCode,
		protocol:      protocolCustom,
		status:        proto.RunStatusAt(1),
		exitedEmitted: true,
		buf:           ringbuf.New("run-post-exit", 16),
		approvals:     make(map[string]string),
	}
	run.buf.Append("exited", map[string]any{"exit_code": 0, "state": string(proto.RunStatusAt(1))})
	run.ingestLine("stdout", "late-plain-line")
	run.ingestLine("stdout", `{"event":"assistant_text","session_id":"sid-late","text":"late-json"}`)
	run.ingestLine("stdout", `{"event":"approval_request","approval_id":"appr-late"}`)
	run.appendOutputEvent("stderr", map[string]any{"text": "late-stderr"})
	evs, _, _ := run.buf.Replay(0)
	if len(evs) != 1 || evs[0].Kind != "exited" {
		t.Fatalf("events were appended after exitedEmitted=true: %+v", evs)
	}
}

func TestR4ParseEnvelopeEmitsNativeSessionAndProtectsACPSessionID(t *testing.T) {
	// 1. Non-native_session obj["event"] carrying session_id MUST emit BOTH native_session AND the envelope event.
	customRun := &ManagedProcess{
		id:        "run-env-sid",
		backend:   proto.BackendClaudeCode,
		protocol:  protocolCustom,
		status:    proto.RunStatusAt(0),
		buf:       ringbuf.New("run-env-sid", 16),
		approvals: make(map[string]string),
	}
	customRun.ingestLine("stdout", `{"event":"assistant_text","session_id":"sid-envelope-1","text":"hello"}`)
	evs, _, _ := customRun.buf.Replay(0)
	if len(evs) != 2 || evs[0].Kind != "native_session" || evs[0].Data["session_id"] != "sid-envelope-1" || evs[1].Kind != "assistant_text" {
		t.Fatalf("expected native_session followed by assistant_text, got %+v", evs)
	}

	// 2. Established ACP nativeSessionID MUST NOT be overwritten by subsequent JSON session_id fields.
	acpRun := &ManagedProcess{
		id:               "run-acp-lock-sid",
		backend:          proto.BackendOpencode,
		protocol:         protocolACP,
		handshakePending: false,
		nativeSessionID:  "ses_established_real",
		status:           proto.RunStatusAt(0),
		buf:              ringbuf.New("run-acp-lock-sid", 16),
		approvals:        make(map[string]string),
	}
	acpRun.ingestLine("stdout", `{"type":"text","session_id":"ses_hijack_999","text":"hi"}`)
	acpRun.ingestLine("stdout", `{"event":"native_session","session_id":"ses_hijack_888"}`)
	if acpRun.nativeSessionID != "ses_established_real" {
		t.Fatalf("established ACP nativeSessionID was overwritten: got %q", acpRun.nativeSessionID)
	}
	acpEvs, _, _ := acpRun.buf.Replay(0)
	for _, ev := range acpEvs {
		if ev.Kind == "native_session" {
			t.Fatalf("unexpected native_session event emitted after ACP session was already established: %+v", ev)
		}
	}
}
