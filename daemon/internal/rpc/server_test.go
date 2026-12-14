package rpc

import (
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func TestRPCServerInfoSyncAndSurvivingRunAcrossReconnect(t *testing.T) {
	root := testutil.SocketDir(t)
	gw := egress.NewGateway(filepath.Join(root, "egress", "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("gateway start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	srv := &Server{
		Gateway:    gw,
		Syncer:     syncer.New(filepath.Join(root, "managed")),
		Sandbox:    sandbox.NewManager(filepath.Join(root, "managed"), filepath.Join(root, "egress"), root, nil),
		Supervisor: runner.NewSupervisor(),
	}

	call := func(reqs ...string) []proto.Response {
		in := strings.NewReader(strings.Join(reqs, "\n") + "\n")
		var out bytes.Buffer
		if err := srv.ServeConn(context.Background(), in, &out); err != nil {
			t.Fatalf("ServeConn failed: %v", err)
		}
		var resps []proto.Response
		for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
			if line == "" {
				continue
			}
			var r proto.Response
			if err := json.Unmarshal([]byte(line), &r); err == nil && len(r.ID) > 0 {
				resps = append(resps, r)
			}
		}
		return resps
	}

	// Session 1: daemon.info + profile.sync + start long-lived agent, then DISCONNECT!
	t.Cleanup(func() { _, _ = srv.Supervisor.Cancel(proto.AgentCancelParams{RunID: "r-survive", Force: true}) })
	resps1 := call(
		`{"jsonrpc":"2.0","id":1,"method":"daemon.info"}`,
		`{"jsonrpc":"2.0","id":2,"method":"profile.sync","params":{"profile_id":"p1","digest":"abc","content":{"egress_rules":[{"match":"github.com","action":"direct"}]}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"agent.start","params":{"run_id":"r-survive","env_id":"ws-1","backend":"opencode","workdir":"`+root+`","argv":["/bin/sh","-c","echo hello-world; sleep 30"]}}`,
	)
	if len(resps1) != 3 {
		t.Fatalf("expected 3 responses, got %d", len(resps1))
	}
	for _, r := range resps1 {
		if r.Error != nil {
			t.Fatalf("unexpected RPC error on id %s: %+v", string(r.ID), r.Error)
		}
	}

	// Session 2 (simulated central reconnect): agent.list still sees running process, agent.attach replays missed events (I11)!
	resps2 := call(
		`{"jsonrpc":"2.0","id":4,"method":"agent.list"}`,
		`{"jsonrpc":"2.0","id":5,"method":"agent.attach","params":{"run_id":"r-survive","last_seq":0}}`,
		`{"jsonrpc":"2.0","id":6,"method":"agent.cancel","params":{"run_id":"r-survive","force":true}}`,
	)
	if len(resps2) != 3 {
		t.Fatalf("expected 3 reconnect responses, got %d", len(resps2))
	}
	rawList, _ := json.Marshal(resps2[0].Result)
	if !strings.Contains(string(rawList), `"r-survive"`) || !strings.Contains(string(rawList), `"running"`) {
		t.Fatalf("expected surviving running agent after disconnect, got: %s", string(rawList))
	}
}
