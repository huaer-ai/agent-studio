package runner

import (
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestR6AppendLoopbackNoProxyPreservesSingleCaseRulesStarAndOverrides(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://proxy.corp:8080")
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("http_proxy", "")
	t.Setenv("https_proxy", "")
	t.Setenv("ALL_PROXY", "")
	t.Setenv("all_proxy", "")

	// 1. Uppercase NO_PROXY only: both NO_PROXY and no_proxy receive the SAME merged bypass list.
	t.Setenv("NO_PROXY", "git.corp.internal,.corp.local")
	t.Setenv("no_proxy", "")
	out := map[string]string{}
	appendLoopbackNoProxy(out, nil)
	want := "git.corp.internal,.corp.local,127.0.0.1,localhost"
	if out["NO_PROXY"] != want || out["no_proxy"] != want {
		t.Fatalf("expected both NO_PROXY and no_proxy=%q, got NO_PROXY=%q no_proxy=%q", want, out["NO_PROXY"], out["no_proxy"])
	}

	// 2. Uppercase NO_PROXY=* only: must NOT synthesize lowercase no_proxy="127.0.0.1,localhost".
	t.Setenv("NO_PROXY", "*")
	t.Setenv("no_proxy", "")
	outStar := map[string]string{}
	appendLoopbackNoProxy(outStar, nil)
	if _, hasUpper := outStar["NO_PROXY"]; hasUpper {
		t.Fatalf("unexpected NO_PROXY override on *: %q", outStar["NO_PROXY"])
	}
	if _, hasLower := outStar["no_proxy"]; hasLower {
		t.Fatalf("must not synthesize lowercase no_proxy when NO_PROXY=*, got %q", outStar["no_proxy"])
	}

	// 3. Lowercase no_proxy only: both cases get merged bypass list so Go clients also preserve rules.
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "git.corp.internal")
	outLower := map[string]string{}
	appendLoopbackNoProxy(outLower, nil)
	wantLower := "git.corp.internal,127.0.0.1,localhost"
	if outLower["NO_PROXY"] != wantLower || outLower["no_proxy"] != wantLower {
		t.Fatalf("expected both NO_PROXY and no_proxy=%q, got NO_PROXY=%q no_proxy=%q", wantLower, outLower["NO_PROXY"], outLower["no_proxy"])
	}

	// 4. Explicit caller override on one case must NOT synthesize the opposite-case key.
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")
	outExplicit := map[string]string{}
	appendLoopbackNoProxy(outExplicit, map[string]string{"NO_PROXY": "corp.internal"})
	if len(outExplicit) != 0 {
		t.Fatalf("explicit NO_PROXY must suppress opposite-case synthesis, got %+v", outExplicit)
	}
}

func TestR6ApprovalRequestIgnoredAfterCancelDuringGracePeriod(t *testing.T) {
	prevGrace := cancelGracePeriod
	cancelGracePeriod = 2 * time.Second
	t.Cleanup(func() { cancelGracePeriod = prevGrace })

	sup := NewSupervisor()
	script := `trap 'sleep 0.08; printf "{\"event\":\"approval_request\",\"approval_id\":\"late-after-cancel\"}\n"; sleep 0.08; exit 0' TERM; echo ready; while true; do sleep 0.05; done`
	if _, err := sup.Start(proto.AgentStartParams{
		RunID:   "run-r6-cancel-appr",
		EnvID:   "ws-r6",
		Backend: proto.BackendClaudeCode,
		Workdir: t.TempDir(),
		Argv:    []string{"/bin/sh", "-c", script},
	}); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	t.Cleanup(func() { _, _ = sup.Cancel(proto.AgentCancelParams{RunID: "run-r6-cancel-appr", Force: true}) })

	// Wait until child installs TERM trap and prints ready.
	deadline := time.Now().Add(2 * time.Second)
	ready := false
	for time.Now().Before(deadline) {
		att, unsub, err := sup.Attach("run-r6-cancel-appr", 0, nil)
		if unsub != nil {
			unsub()
		}
		if err == nil {
			for _, ev := range att.Events {
				if ev.Kind == "stdout" && ev.Data["text"] == "ready" {
					ready = true
					break
				}
			}
		}
		if ready {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !ready {
		t.Fatal("child did not emit ready")
	}

	if _, err := sup.Cancel(proto.AgentCancelParams{RunID: "run-r6-cancel-appr", Force: false}); err != nil {
		t.Fatalf("Cancel failed: %v", err)
	}

	// Wait until the run emits exited after handling TERM.
	exitDeadline := time.Now().Add(3 * time.Second)
	var finalAtt proto.AgentAttachResult
	sawExit := false
	for time.Now().Before(exitDeadline) {
		att, unsub, err := sup.Attach("run-r6-cancel-appr", 0, nil)
		if unsub != nil {
			unsub()
		}
		if err == nil {
			finalAtt = att
			for _, ev := range att.Events {
				if ev.Kind == "exited" {
					sawExit = true
					break
				}
			}
		}
		if sawExit {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !sawExit {
		t.Fatalf("expected run to exit after TERM trap, events=%+v", finalAtt.Events)
	}
	if finalAtt.PendingApprovalID != "" {
		t.Fatalf("canceled run must not retain pending_approval_id, got %q", finalAtt.PendingApprovalID)
	}
	for _, ev := range finalAtt.Events {
		if ev.Kind == "approval_request" {
			t.Fatalf("canceled run must ignore late approval_request during grace period, got %+v", ev)
		}
	}
}
