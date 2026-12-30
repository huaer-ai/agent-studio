package rpc

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func callDaemonRPC(t *testing.T, srv *Server, method string, params any) json.RawMessage {
	t.Helper()
	reqObj := map[string]any{"jsonrpc": "2.0", "id": 1, "method": method}
	if params != nil {
		reqObj["params"] = params
	}
	rawReq, err := json.Marshal(reqObj)
	if err != nil {
		t.Fatalf("marshal %s: %v", method, err)
	}
	var out bytes.Buffer
	if err := srv.ServeConn(context.Background(), bytes.NewReader(append(rawReq, '\n')), &out); err != nil {
		t.Fatalf("ServeConn %s: %v", method, err)
	}
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		var resp struct {
			ID     any             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *proto.RPCError `json:"error"`
		}
		if err := json.Unmarshal([]byte(line), &resp); err == nil && resp.ID != nil {
			if resp.Error != nil {
				t.Fatalf("RPC %s returned error: %+v", method, resp.Error)
			}
			return resp.Result
		}
	}
	t.Fatalf("RPC %s produced no response: %s", method, out.String())
	return nil
}

// Real behavioral Daemon subsystem kernel acceptance suite (E1-E6, I1-I3, QA-P0-8).
func TestDaemonKernelAcceptanceE1ToE6(t *testing.T) {
	root := testutil.SocketDir(t)
	managedDir := filepath.Join(root, "managed")
	egressDir := filepath.Join(root, "egress")
	roDir := filepath.Join(root, "ro")
	gw := egress.NewGateway(filepath.Join(egressDir, "egress.sock")).WithReadOnlySocket(filepath.Join(roDir, "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("gateway start: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	var gotAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer upstream.Close()

	srv := &Server{
		Gateway:    gw,
		Syncer:     syncer.New(managedDir),
		Sandbox:    sandbox.NewManager(managedDir, egressDir, root, nil).WithReadOnlyEgressDir(roDir),
		Supervisor: runner.NewSupervisor().WithManagedDir(managedDir).WithHostGateway(gw.HostLoopback),
	}

	t.Run("E1_serveDaemonRpc_info_advertises_ro_support", func(t *testing.T) {
		raw := callDaemonRPC(t, srv, "daemon.info", nil)
		var info proto.DaemonInfoResult
		if err := json.Unmarshal(raw, &info); err != nil {
			t.Fatalf("decode daemon.info: %v", err)
		}
		if !info.SandboxReadOnlySupport || info.ManagedConfigDir != managedDir || info.EgressSocket == "" {
			t.Fatalf("unexpected daemon.info: %+v", info)
		}
	})

	t.Run("E2_reloadEgressRules_injects_secrets_blocks_ssrf_and_enforces_ro_socket", func(t *testing.T) {
		callDaemonRPC(t, srv, "profile.sync", proto.ProfileSyncParams{
			ProfileID: "p-acc", Digest: "d-acc",
			Content: proto.ProfileContent{
				EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}},
				ModelConfig: &proto.ModelConfig{
					Providers: map[string]proto.ModelProviderSpec{
						"p1": {API: "openai-responses", BaseURL: upstream.URL, APIKeyRef: "AGENT_STUDIO_K"},
					},
				},
				MCPServers: map[string]proto.MCPServerSpec{
					"m1": {Transport: "http", URL: upstream.URL, Credentials: map[string]string{"Authorization": "AGENT_STUDIO_K"}},
				},
			},
			ResolvedSecrets: map[string]string{"AGENT_STUDIO_K": "sk-host-only-accept"},
		})
		dialUDS := func(sock string) *http.Client {
			return &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			}}}
		}
		resp, err := dialUDS(filepath.Join(egressDir, "egress.sock")).Get("http://unix/_llm/p1/v1/models")
		if err != nil || resp.StatusCode != http.StatusOK || gotAuth != "Bearer sk-host-only-accept" {
			t.Fatalf("expected /_llm/ secret injection 200, got resp=%v auth=%q err=%v", resp, gotAuth, err)
		}
		_ = resp.Body.Close()
		// :ro verifier socket must reject /_mcp/
		roResp, err := dialUDS(filepath.Join(roDir, "egress.sock")).Get("http://unix/_mcp/m1/tools")
		if err != nil || roResp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected ro socket /_mcp/ 403, got resp=%v err=%v", roResp, err)
		}
		_ = roResp.Body.Close()
		// Proxy requests to cloud IMDS (IPv4 + IPv6) must be 403 SSRF-blocked even over egress.sock
		proxyClient := &http.Client{Transport: &http.Transport{
			Proxy: func(*http.Request) (*url.URL, error) { return url.Parse("http://unix") },
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(egressDir, "egress.sock"))
			},
		}}
		for _, imds := range []string{"http://169.254.169.254/latest/meta-data", "http://[fd00:ec2::254]/latest/meta-data"} {
			r, err := proxyClient.Get(imds)
			if err != nil || r.StatusCode != http.StatusForbidden {
				t.Fatalf("expected IMDS %s blocked 403, got resp=%v err=%v", imds, r, err)
			}
			_ = r.Body.Close()
		}
	})

	t.Run("E3_manageSandbox_blocks_unsafe_root_and_enforces_ro", func(t *testing.T) {
		if _, err := srv.Sandbox.ValidateWorkspaceRootForSandbox(proto.SandboxCreateParams{
			WorkspaceRoot: "/etc", WorkspaceReadOnly: true,
		}, ""); err == nil {
			t.Fatal("expected unsafe root /etc to be rejected")
		}
		proj := t.TempDir()
		args, err := srv.Sandbox.BuildCreateArgs(proto.SandboxCreateParams{
			EnvID: "v-e3", Owner: "owner", Generation: 1, WorkspaceRoot: proj, WorkspaceReadOnly: true, Image: "img:v1",
		}, filepath.Join(root, "as"), "1000:1000", true)
		if err != nil {
			t.Fatalf("BuildCreateArgs :ro failed: %v", err)
		}
		joined := strings.Join(args, " ")
		if !strings.Contains(joined, ":/workspace:ro") || !strings.Contains(joined, roDir+":/run/agent-studio:ro") {
			t.Fatalf("expected :ro workspace and ro egress mount in args: %s", joined)
		}
	})

	t.Run("E4_runManagedAgent_monotonic_seq_ringbuf", func(t *testing.T) {
		callDaemonRPC(t, srv, "agent.start", proto.AgentStartParams{
			RunID: "acc-run-1", EnvID: "env-e4", Backend: proto.BackendCodex, Workdir: t.TempDir(),
			Argv: []string{"/bin/sh", "-c", "echo acc-line-1; echo acc-line-2"},
		})
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			raw := callDaemonRPC(t, srv, "agent.attach", proto.AgentAttachParams{RunID: "acc-run-1", LastSeq: 0})
			var att proto.AgentAttachResult
			if err := json.Unmarshal(raw, &att); err == nil && att.State.IsTerminal() {
				if att.LastSeq < 2 || len(att.Events) < 2 {
					t.Fatalf("expected >=2 replayed events, got %+v", att)
				}
				var prev uint64
				for _, ev := range att.Events {
					if ev.Seq <= prev {
						t.Fatalf("non-monotonic seq: prev=%d cur=%d", prev, ev.Seq)
					}
					prev = ev.Seq
				}
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatal("acc-run-1 did not reach terminal state in time")
	})

	t.Run("E5_tunnelPreviewStream_blocks_egress_port_18080_and_isolates_env_sockets", func(t *testing.T) {
		if err := preview.ValidatePreviewPort(18080); err == nil {
			t.Fatal("port 18080 must be hard-blocked")
		}
		if err := preview.ValidatePreviewPort(3000); err != nil {
			t.Fatalf("port 3000 should be allowed: %v", err)
		}
		pm := preview.NewManager(context.Background(), preview.ManagerConfig{StateRoot: filepath.Join(root, "pv")})
		defer pm.Close()
		s1, err := pm.EnsureEnvListener("env-a")
		if err != nil || s1 == "" {
			t.Fatalf("EnsureEnvListener env-a failed: %v", err)
		}
		s2, err := pm.EnsureEnvListener("env-b")
		if err != nil || s2 == "" || s2 == s1 {
			t.Fatalf("per-env preview.sock must be distinct: s1=%q s2=%q err=%v", s1, s2, err)
		}
	})

	t.Run("E6_runManagedAgent_harness_acp_and_validation", func(t *testing.T) {
		if err := runner.ValidateHarnessSpec(&proto.HarnessSpec{
			ID: "bad-cli", Protocol: proto.HarnessProtocolText, Executable: "sh;id",
		}, proto.BackendName("harness:bad-cli")); err == nil {
			t.Fatal("shell metacharacter harness executable must be rejected")
		}
		if err := runner.ValidateHarnessSpec(&proto.HarnessSpec{
			ID: "muse-code", Protocol: proto.HarnessProtocolACP, Executable: "muse", Args: []string{"acp"},
		}, proto.BackendName("harness:muse-code")); err != nil {
			t.Fatalf("valid ACP harness should pass: %v", err)
		}
	})
}
