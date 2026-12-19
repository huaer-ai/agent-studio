package runner

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

type noopWriteCloser struct{}

func (noopWriteCloser) Write(p []byte) (int, error) { return len(p), nil }
func (noopWriteCloser) Close() error                { return nil }

func TestR5ApprovalOversizedFieldsAndPayloadsBounded(t *testing.T) {
	run := &ManagedProcess{
		id:        "run-r5-bounds",
		backend:   proto.BackendClaudeCode,
		protocol:  protocolCustom,
		status:    proto.RunStatusAt(0),
		buf:       ringbuf.New("run-r5-bounds", 64),
		approvals: make(map[string]string),
	}
	hugeID := strings.Repeat("k", maxApprovalFieldBytes+1)
	hugeMethod := strings.Repeat("m", maxApprovalFieldBytes) + "/requestApproval"
	hugeBody := strings.Repeat("z", 80*1024)

	// 1. Oversized approval_id and method across all ingestion paths MUST be dropped.
	rejectedLines := []string{
		`{"event":"approval_request","approval_id":"` + hugeID + `","tool":"bash"}`,
		`{"event":"approval_request","tool":"bash"}`,
		`{"type":"control_request","request_id":"` + hugeID + `","request":{"subtype":"can_use_tool"}}`,
		`{"type":"item.updated","item":{"type":"approval_request","id":"` + hugeID + `"}}`,
		`{"type":"permission","approval_id":"` + hugeID + `"}`,
		`{"type":"approval_request","id":"` + hugeID + `"}`,
		`{"id":"` + hugeID + `","method":"session/request_permission","params":{}}`,
		`{"id":"rpc-bad-method","method":"` + hugeMethod + `","params":{}}`,
		`{"method":"item/commandExecution/requestApproval","params":{"itemId":"` + hugeID + `"}}`,
	}
	for _, line := range rejectedLines {
		run.ingestLine("stdout", line)
	}
	if len(run.approvals) != 0 || len(run.approvalMeta) != 0 || len(run.pendingApprovalQueue) != 0 {
		t.Fatalf("oversized/empty approval IDs or methods leaked into tables: approvals=%d meta=%d queue=%d",
			len(run.approvals), len(run.approvalMeta), len(run.pendingApprovalQueue))
	}
	if evs, _, _ := run.buf.Replay(0); len(evs) != 0 {
		t.Fatalf("expected zero emitted events for rejected approvals, got %d", len(evs))
	}

	// 2. Oversized payloads on EVERY approval path MUST be truncated by boundedDetails while preserving approval_id.
	largeLines := []struct {
		id   string
		line string
	}{
		{"env-big", `{"event":"approval_request","approval_id":"env-big","blob":"` + hugeBody + `"}`},
		{"ctrl-big", `{"type":"control_request","request_id":"ctrl-big","request":{"blob":"` + hugeBody + `"}}`},
		{"item-big", `{"type":"item.updated","item":{"type":"approval_request","id":"item-big","blob":"` + hugeBody + `"}}`},
		{"perm-big", `{"type":"permission","approval_id":"perm-big","blob":"` + hugeBody + `"}`},
		{"rpc-big", `{"id":"rpc-big","method":"session/request_permission","params":{"options":[{"optionId":"` + hugeID + `","kind":"allow_once"},{"optionId":"ok-allow","kind":"allow_always"}],"toolCall":{"rawInput":"` + hugeBody + `"}}}`},
	}
	for _, tc := range largeLines {
		run.ingestLine("stdout", tc.line)
	}
	evs, _, _ := run.buf.Replay(0)
	if len(evs) != len(largeLines) {
		t.Fatalf("expected %d bounded approval events, got %d", len(largeLines), len(evs))
	}
	for i, ev := range evs {
		if ev.Kind != "approval_request" || ev.Data["approval_id"] != largeLines[i].id {
			t.Fatalf("event %d unexpected kind/id: kind=%q id=%v", i, ev.Kind, ev.Data["approval_id"])
		}
		if ev.Data["details_truncated"] != true {
			t.Fatalf("event %s expected details_truncated=true", largeLines[i].id)
		}
		raw, err := json.Marshal(ev.Data)
		if err != nil || len(raw) > 64*1024 {
			t.Fatalf("event %s exceeded 64 KiB cap: len=%d err=%v", largeLines[i].id, len(raw), err)
		}
	}
	// Oversized allow_once optionId must be ignored so fallback valid allow_always optionId is kept.
	if meta := run.approvalMeta["rpc-big"]; meta.allowOptionID != "ok-allow" {
		t.Fatalf("expected oversized optionId skipped and ok-allow selected, got %+v", meta)
	}
}

func TestR5ApprovalPendingQueueAndHistoryCapsAndMetaCleanup(t *testing.T) {
	// 1. Pending queue is strictly capped at maxPendingApprovals (64).
	floodRun := &ManagedProcess{
		id:        "run-r5-pending-cap",
		backend:   proto.BackendClaudeCode,
		protocol:  protocolCustom,
		status:    proto.RunStatusAt(0),
		buf:       ringbuf.New("run-r5-pending-cap", 256),
		approvals: make(map[string]string),
	}
	for i := 0; i < maxPendingApprovals+40; i++ {
		floodRun.ingestLine("stdout", fmt.Sprintf(`{"event":"approval_request","approval_id":"p-%d"}`, i))
	}
	if len(floodRun.pendingApprovalQueue) != maxPendingApprovals {
		t.Fatalf("pendingApprovalQueue len = %d, want %d", len(floodRun.pendingApprovalQueue), maxPendingApprovals)
	}
	if len(floodRun.approvals) != maxPendingApprovals || len(floodRun.approvalMeta) != maxPendingApprovals {
		t.Fatalf("expected approvals=%d meta=%d, got approvals=%d meta=%d",
			maxPendingApprovals, maxPendingApprovals, len(floodRun.approvals), len(floodRun.approvalMeta))
	}

	// 2. Resolving approvals deletes approvalMeta and evicts oldest resolved history at maxApprovalHistory (512).
	sup := NewSupervisor()
	run := &ManagedProcess{
		id:              "run-r5-history-cap",
		envID:           "ws-r5",
		backend:         proto.BackendOpencode,
		protocol:        protocolACP,
		status:          proto.RunStatusAt(0),
		buf:             ringbuf.New("run-r5-history-cap", 64),
		stdin:           noopWriteCloser{},
		approvals:       make(map[string]string),
		approvalMeta:    make(map[string]approvalMetaEntry),
		pendingSwitches: make(map[string]*pendingSwitch),
		cancel:          func() {},
	}
	sup.mu.Lock()
	sup.runs[run.id] = run
	sup.mu.Unlock()

	total := maxApprovalHistory + 50
	for i := 0; i < total; i++ {
		idStr := fmt.Sprintf("%d", i+1)
		run.ingestLine("stdout", fmt.Sprintf(`{"id":%d,"method":"session/request_permission","params":{"options":[{"optionId":"allow_once","kind":"allow_once"}]}}`, i+1))
		if _, ok := run.approvalMeta[idStr]; !ok {
			t.Fatalf("iteration %d: expected approvalMeta present before Approve", i)
		}
		if res, err := sup.Approve(proto.AgentApproveParams{RunID: run.id, ApprovalID: idStr, Decision: "allow"}); err != nil || !res.Applied {
			t.Fatalf("iteration %d: Approve failed: res=%+v err=%v", i, res, err)
		}
		if _, still := run.approvalMeta[idStr]; still {
			t.Fatalf("iteration %d: approvalMeta[%s] leaked after Approve", i, idStr)
		}
		if len(run.approvals) > maxApprovalHistory {
			t.Fatalf("iteration %d: approvals table exceeded cap: %d > %d", i, len(run.approvals), maxApprovalHistory)
		}
	}
	if len(run.approvals) != maxApprovalHistory {
		t.Fatalf("final approvals len = %d, want %d", len(run.approvals), maxApprovalHistory)
	}
	if len(run.approvalMeta) != 0 {
		t.Fatalf("expected empty approvalMeta after all approvals resolved, got %d", len(run.approvalMeta))
	}
	// Oldest resolved ID ("1") should have been evicted FIFO while newest ("562") remains.
	if _, ok := run.approvals["1"]; ok {
		t.Fatalf("expected oldest resolved approval 1 to be evicted")
	}
	if got := run.approvals[fmt.Sprintf("%d", total)]; got != "allow" {
		t.Fatalf("expected newest resolved approval %d=allow, got %q", total, got)
	}

	// 3. If table is full of non-evictable entries, refuse new inserts without exceeding maxApprovalHistory.
	lockedRun := &ManagedProcess{
		id:        "run-r5-full-unresolved",
		backend:   proto.BackendClaudeCode,
		protocol:  protocolCustom,
		status:    proto.RunStatusAt(0),
		buf:       ringbuf.New("run-r5-full-unresolved", 16),
		approvals: make(map[string]string, maxApprovalHistory),
	}
	for i := 0; i < maxApprovalHistory; i++ {
		lockedRun.approvals[fmt.Sprintf("r-%d", i)] = "resolving"
	}
	lockedRun.ingestLine("stdout", `{"event":"approval_request","approval_id":"overflow-1"}`)
	if len(lockedRun.approvals) != maxApprovalHistory {
		t.Fatalf("expected approvals to remain capped at %d, got %d", maxApprovalHistory, len(lockedRun.approvals))
	}
	if _, exists := lockedRun.approvals["overflow-1"]; exists {
		t.Fatalf("overflow approval must be refused when no resolved entries can be evicted")
	}
}

func TestR5LoopbackNoProxyAllFiveBackendsAndTokenParsing(t *testing.T) {
	managed := t.TempDir()
	content := proto.ProfileContent{
		ModelConfig: &proto.ModelConfig{
			Providers: map[string]proto.ModelProviderSpec{
				"corp": {API: "openai-responses", BaseURL: "https://corp.example/v1", Models: []any{"m1"}},
			},
		},
	}
	if _, _, err := syncer.New(managed).Sync("p-r5-noproxy", "d-r5-noproxy", content); err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	hostGW := func() (string, string) { return "http://127.0.0.1:29999", "gw-tok" }

	// Clear host proxy vars initially.
	for _, k := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(k, "")
	}

	// 1. ALL 5 bare-host backends (including codex with custom CODEX_HOME, agy, dsh) get loopback NO_PROXY when ALL_PROXY is set.
	t.Setenv("ALL_PROXY", "http://corp-proxy.internal:8080")
	t.Setenv("NO_PROXY", "127.0.0.10,internal.corp")
	t.Setenv("no_proxy", "127.0.0.10")
	backends := []struct {
		name     proto.BackendName
		explicit map[string]string
	}{
		{proto.BackendDsh, nil},
		{proto.BackendClaudeCode, nil},
		{proto.BackendCodex, map[string]string{"CODEX_HOME": "/tmp/custom-codex"}},
		{proto.BackendAgy, nil},
		{proto.BackendOpencode, nil},
	}
	for _, tc := range backends {
		env, err := managedEnvForBackend(managed, tc.name, false, "corp", "m1", hostGW, tc.explicit)
		if err != nil {
			t.Fatalf("backend %s failed: %v", tc.name, err)
		}
		for _, key := range []string{"NO_PROXY", "no_proxy"} {
			val := env[key]
			if !strings.Contains(","+val+",", ",127.0.0.1,") || !strings.Contains(","+val+",", ",localhost,") {
				t.Fatalf("backend %s missing loopback tokens in %s=%q (127.0.0.10 must not suppress 127.0.0.1)", tc.name, key, val)
			}
		}
	}

	// 2. Proxy set only in explicitEnv or manifest env also triggers appendLoopbackNoProxy.
	t.Setenv("ALL_PROXY", "")
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")
	outExplicit := map[string]string{}
	appendLoopbackNoProxy(outExplicit, map[string]string{"https_proxy": "http://explicit:8080"})
	if outExplicit["NO_PROXY"] != "127.0.0.1,localhost" || outExplicit["no_proxy"] != "127.0.0.1,localhost" {
		t.Fatalf("explicit https_proxy did not populate loopback NO_PROXY: %+v", outExplicit)
	}
	outManifest := map[string]string{"all_proxy": "socks5://manifest:1080", "NO_PROXY": "LOCALHOST"}
	appendLoopbackNoProxy(outManifest, nil)
	if outManifest["NO_PROXY"] != "LOCALHOST,127.0.0.1" {
		t.Fatalf("manifest all_proxy with LOCALHOST should add only 127.0.0.1, got %q", outManifest["NO_PROXY"])
	}

	// 3. Wildcard "*" and already-complete token list remain untouched; no proxy leaves map untouched.
	t.Setenv("HTTP_PROXY", "http://host-proxy:8080")
	t.Setenv("NO_PROXY", "*")
	t.Setenv("no_proxy", " 127.0.0.1 , LOCALHOST ")
	outSkip := map[string]string{}
	appendLoopbackNoProxy(outSkip, nil)
	if _, set := outSkip["NO_PROXY"]; set {
		t.Fatalf("wildcard NO_PROXY=* should not be overwritten: %+v", outSkip)
	}
	if _, set := outSkip["no_proxy"]; set {
		t.Fatalf("already-complete no_proxy should not be overwritten: %+v", outSkip)
	}

	t.Setenv("HTTP_PROXY", "")
	outNone := map[string]string{}
	appendLoopbackNoProxy(outNone, nil)
	if len(outNone) != 0 {
		t.Fatalf("expected no NO_PROXY injected when no proxy configured, got %+v", outNone)
	}
}
