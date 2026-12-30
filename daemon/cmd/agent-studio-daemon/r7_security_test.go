package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/rpc"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
	"github.com/deepseek-ai/agent-studio-daemon/internal/worktree"
)

type stubCmdRunner struct {
	fn func(name string, args []string) (string, string, error)
}

func (s stubCmdRunner) Run(_ context.Context, name string, args ...string) (string, string, error) {
	return s.fn(name, args)
}

func TestR7DaemonSec01_AgyTokenIsolatedFromManagedAndVerifier(t *testing.T) {
	stateRoot := t.TempDir()
	managedDir := filepath.Join(stateRoot, "managed")
	if err := os.MkdirAll(filepath.Join(managedDir, "runtime-auth", "agy"), 0o700); err != nil {
		t.Fatal(err)
	}
	legacyPath := filepath.Join(managedDir, "runtime-auth", "agy", "antigravity-oauth-token")
	if err := os.WriteFile(legacyPath, []byte("stale-legacy-token"), 0o600); err != nil {
		t.Fatal(err)
	}

	s := syncer.New(managedDir)
	exp := time.Now().Add(30 * time.Minute).Unix()
	if err := s.SyncSubscriptionTokens(map[string]proto.SubscriptionTokenProjection{
		"agy": {AccessToken: "ya29.r7-private-token", ExpiresAt: exp},
	}); err != nil {
		t.Fatalf("SyncSubscriptionTokens: %v", err)
	}
	tokPath := syncer.AgyProjectedTokenPath(managedDir)
	if strings.HasPrefix(tokPath, filepath.Clean(managedDir)+string(filepath.Separator)) {
		t.Fatalf("DAEMON-SEC-01: AgyProjectedTokenPath must live OUTSIDE managedDir, got %s", tokPath)
	}
	if _, err := os.Lstat(legacyPath); !os.IsNotExist(err) {
		t.Fatalf("DAEMON-SEC-01: legacy shared managedDir token must be purged, err=%v", err)
	}

	// Writable sandbox mounts empty per-env agy-auth; :ro Verifier does NOT mount agy-auth at all.
	workDir := filepath.Join(t.TempDir(), "proj")
	_ = os.MkdirAll(workDir, 0o755)
	sb := sandbox.NewManager(managedDir, filepath.Join(stateRoot, "egress"), stateRoot, nil)
	rwArgs, err := sb.BuildCreateArgs(proto.SandboxCreateParams{
		EnvID: "env-rw", WorkspaceRoot: workDir, Image: "sandbox:latest",
	}, filepath.Join(stateRoot, "sandboxes", "env-rw", "agent-state"), "1000:1000", true)
	if err != nil {
		t.Fatalf("BuildCreateArgs rw: %v", err)
	}
	if !strings.Contains(strings.Join(rwArgs, " "), ":/etc/agent-studio/agy-auth:ro") {
		t.Fatalf("expected per-env agy-auth mount on rw sandbox, got %v", rwArgs)
	}
	roArgs, err := sb.BuildCreateArgs(proto.SandboxCreateParams{
		EnvID: "env-ro", WorkspaceRoot: workDir, WorkspaceReadOnly: true, Image: "sandbox:latest",
	}, filepath.Join(stateRoot, "sandboxes", "env-ro", "agent-state"), "1000:1000", true)
	if err != nil {
		t.Fatalf("BuildCreateArgs ro: %v", err)
	}
	if strings.Contains(strings.Join(roArgs, " "), "agy-auth") {
		t.Fatalf("DAEMON-SEC-01: :ro Verifier must NEVER mount agy-auth: %v", roArgs)
	}
}

func TestR7DaemonSec02_03_ContainerGuardAndZeroSecretsInReadOnlyVerifier(t *testing.T) {
	stateRoot := t.TempDir()
	workDir := filepath.Join(t.TempDir(), "ws")
	egressDir := filepath.Join(stateRoot, "egress")
	roDir := filepath.Join(stateRoot, "ro")
	_ = os.MkdirAll(workDir, 0o755)
	_ = os.MkdirAll(egressDir, 0o700)
	_ = os.MkdirAll(roDir, 0o700)
	realWork, _ := filepath.EvalSymlinks(workDir)
	realEgress, _ := filepath.EvalSymlinks(egressDir)
	realRO, _ := filepath.EvalSymlinks(roDir)

	var inspectOut string
	sb := sandbox.NewManager(filepath.Join(stateRoot, "managed"), egressDir, stateRoot, stubCmdRunner{
		fn: func(_ string, args []string) (string, string, error) {
			if slices.Contains(args, "context") {
				return "unix:///var/run/docker.sock\n", "", nil
			}
			return inspectOut, "", nil
		},
	}).WithReadOnlyEgressDir(roDir)

	// Bridge network mode must fail closed.
	inspectOut = `true|running|true|env-1|false||img:v1|bridge|[{"Type":"bind","Source":"` + realWork + `","Destination":"/workspace","RW":true},{"Type":"bind","Source":"` + realEgress + `","Destination":"/run/agent-studio","RW":false}]`
	if _, err := sb.VerifyContainerForExec(context.Background(), "cid123", "env-1"); err == nil {
		t.Fatal("DAEMON-SEC-03: expected bridge network_mode to fail closed")
	}

	// Wrong egress mount on :ro Verifier (rw egress dir instead of ro dir) must fail closed.
	inspectOut = `true|running|true|env-ro|true||img:v1|none|[{"Type":"bind","Source":"` + realWork + `","Destination":"/workspace","RW":false},{"Type":"bind","Source":"` + realEgress + `","Destination":"/run/agent-studio","RW":false}]`
	if _, err := sb.VerifyContainerForExec(context.Background(), "cid123", "env-ro"); err == nil {
		t.Fatal("DAEMON-SEC-03: expected :ro Verifier with writable egress dir to fail closed")
	}

	// Env ID mismatch must fail closed.
	inspectOut = `true|running|true|env-other|false||img:v1|none|[{"Type":"bind","Source":"` + realWork + `","Destination":"/workspace","RW":true},{"Type":"bind","Source":"` + realEgress + `","Destination":"/run/agent-studio","RW":false}]`
	if _, err := sb.VerifyContainerForExec(context.Background(), "cid123", "env-1"); err == nil {
		t.Fatal("DAEMON-SEC-03: expected env_id mismatch to fail closed")
	}

	// Valid :ro Verifier passes VerifyContainerForExec with WorkspaceReadOnly=true, and runner MUST skip Profile.secrets.
	inspectOut = `true|running|true|env-ro|true||img:v1|none|[{"Type":"bind","Source":"` + realWork + `","Destination":"/workspace","RW":false},{"Type":"bind","Source":"` + realRO + `","Destination":"/run/agent-studio","RW":false}]`
	sup := runner.NewSupervisor().WithContainerGuard(func(ctx context.Context, cid, envID string) (bool, error) {
		res, err := sb.VerifyContainerForExec(ctx, cid, envID)
		return res.WorkspaceReadOnly, err
	})
	sup.SetWhitelistedSecrets(map[string]string{"MY_BIZ_SECRET": "top-secret-value-99"})
	cmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID: "r-ro", EnvID: "env-ro", ContainerID: "cid123", Backend: proto.BackendClaudeCode, Workdir: "/workspace", Prompt: "verify",
	})
	if err != nil {
		t.Fatalf("BuildCommand on valid :ro verifier failed: %v", err)
	}
	if slices.Contains(cmd.Args, "MY_BIZ_SECRET") || strings.Contains(strings.Join(cmd.Env, "\n"), "top-secret-value-99") {
		t.Fatalf("DAEMON-SEC-02: Profile.secrets leaked into :ro Verifier! args=%v", cmd.Args)
	}
	if !slices.Contains(cmd.Args, "plan") {
		t.Fatalf("expected :ro Verifier to force read_only (--permission-mode plan), got %v", cmd.Args)
	}

	// Bare-host read_only run also gets ZERO whitelisted secrets.
	cmdBareRO, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID: "r-bare-ro", EnvID: "env-1", Backend: proto.BackendClaudeCode, Workdir: workDir, Prompt: "verify", PermissionMode: runner.PermissionReadOnly,
	})
	if err != nil {
		t.Fatalf("BuildCommand bare read_only failed: %v", err)
	}
	if strings.Contains(strings.Join(cmdBareRO.Env, "\n"), "top-secret-value-99") {
		t.Fatal("DAEMON-SEC-02: Profile.secrets leaked into read_only bare-host run")
	}

	// hostexec.Manager with ContainerGuard rejects unmanaged container before docker exec.
	inspectOut = `true|running|false|unmanaged|false||img:v1|bridge|[]`
	hm := hostexec.NewManager().WithContainerGuard(func(ctx context.Context, cid string) error {
		_, err := sb.VerifyContainerForExec(ctx, cid, "")
		return err
	})
	if _, err := hm.BuildCommand(hostexec.StartParams{ID: "e1", ContainerID: "cid-bad", Argv: []string{"id"}}); err == nil {
		t.Fatal("DAEMON-SEC-03: hostexec allowed unmanaged container")
	}
}

func TestR7DaemonSec04_WorktreesRootAndGitfileBoundary(t *testing.T) {
	base := t.TempDir()
	customWtRoot := filepath.Join(base, "custom-worktrees")
	_ = os.MkdirAll(customWtRoot, 0o700)
	sb := sandbox.NewManager(filepath.Join(base, "managed"), filepath.Join(base, "egress"), filepath.Join(base, "state"), nil).
		WithProtectedPaths(customWtRoot)
	if _, err := sb.ValidateWorkspaceRoot(filepath.Join(customWtRoot, "other-env"), ""); !errors.Is(err, sandbox.ErrUnsafeSandboxRoot) {
		t.Fatalf("DAEMON-SEC-04: expected custom worktreesRoot mount rejected, got %v", err)
	}

	// Source repo whose .git gitfile points to protected state dir must be refused.
	evilRepo := filepath.Join(base, "evil-repo")
	fakeGitDir := filepath.Join(base, "state", "secret-gitdir")
	_ = os.MkdirAll(evilRepo, 0o755)
	_ = os.MkdirAll(fakeGitDir, 0o700)
	_ = os.WriteFile(filepath.Join(evilRepo, ".git"), []byte("gitdir: "+fakeGitDir+"\n"), 0o600)
	wt := worktree.NewManager(filepath.Join(base, "state"), sb).WithWorktreesRoot(customWtRoot)
	if _, err := wt.Create(context.Background(), proto.WorktreeCreateParams{
		EnvID: "env-wt-1", RepoRoot: evilRepo, Branch: "task/test", Mode: proto.WorktreeModeSandboxClone,
	}); err == nil {
		t.Fatal("DAEMON-SEC-04: expected .git gitfile pointing into daemon state dir to fail closed")
	}
}

func TestR7DaemonSec05_SyncGitDNSGuardAndMinimalEnv(t *testing.T) {
	fetcher := syncer.GitFetcher{
		Timeout: 5 * time.Second,
		LookupIPAddr: func(_ context.Context, _ string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("169.254.169.254")}}, nil
		},
	}
	err := fetcher.SyncGit(context.Background(), filepath.Join(t.TempDir(), "dst"), "https://rebind.example.com/org/repo.git", "main", "")
	if err == nil || !strings.Contains(err.Error(), "ssrf-blocked") {
		t.Fatalf("DAEMON-SEC-05: expected ssrf-blocked on metadata DNS resolution, got %v", err)
	}
}

func TestR7DaemonSec07_08_ROEgressBlocksConnectAndSanitizesErrors(t *testing.T) {
	dir := t.TempDir()
	rwSock := filepath.Join(dir, "eg.sock")
	roSock := filepath.Join(dir, "ro.sock")
	gw := egress.NewGateway(rwSock).WithReadOnlySocket(roSock)
	if err := gw.Start(); err != nil {
		t.Fatalf("gateway start: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()
	pol := egress.BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{
			{Match: "example.com", Action: "direct"},
			{Match: "*", Action: "direct"},
		},
	}, nil)
	gw.UpdatePolicy(pol)

	dialUDS := func(sock string) *http.Client {
		return &http.Client{
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{}).DialContext(ctx, "unix", sock)
				},
			},
		}
	}

	// DAEMON-SEC-07: CONNECT on :ro socket must return 403 verifier-egress-read-only.
	req, _ := http.NewRequest(http.MethodConnect, "http://example.com:443", nil)
	req.Host = "example.com:443"
	resp, err := dialUDS(roSock).Do(req)
	if err != nil {
		t.Fatalf("CONNECT ro request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Agent-Studio-Egress") != "verifier-egress-read-only" {
		t.Fatalf("DAEMON-SEC-07: expected 403 verifier-egress-read-only on :ro CONNECT, got %d (%s)", resp.StatusCode, resp.Header.Get("X-Agent-Studio-Egress"))
	}

	// DAEMON-SEC-08: SSRF 403 body must NOT leak resolved private IP literals.
	ssrfReq, _ := http.NewRequest(http.MethodGet, "http://169.254.169.254/latest/meta-data/", nil)
	ssrfResp, err := dialUDS(rwSock).Do(ssrfReq)
	if err != nil {
		t.Fatalf("ssrf request failed: %v", err)
	}
	body, _ := io.ReadAll(ssrfResp.Body)
	_ = ssrfResp.Body.Close()
	if ssrfResp.StatusCode != http.StatusForbidden || strings.Contains(string(body), "169.254.169.254") {
		t.Fatalf("DAEMON-SEC-08: SSRF 403 body leaked IP literal: status=%d body=%q", ssrfResp.StatusCode, string(body))
	}
}

func TestR7DaemonSec09_10_11_12_15_ReadOnlyTokenScrubPreviewAndSanitize(t *testing.T) {
	t.Setenv("AGENT_STUDIO_HOST_TOKEN", "host-secret-must-never-leak")
	sup := runner.NewSupervisor()

	// DAEMON-SEC-09: opencode read_only overrides caller OPENCODE_PERMISSION; dsh refuses read_only.
	ocCmd, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID: "r-oc", EnvID: "e1", Backend: proto.BackendOpencode, Workdir: "/tmp", Prompt: "hi",
		PermissionMode: runner.PermissionReadOnly,
		Env:            map[string]string{"OPENCODE_PERMISSION": `{"*":"allow"}`},
	})
	if err != nil {
		t.Fatalf("opencode read_only build: %v", err)
	}
	if !slices.Contains(ocCmd.Env, `OPENCODE_PERMISSION={"edit":"deny","bash":"deny","webfetch":"deny"}`) {
		t.Fatalf("DAEMON-SEC-09: caller OPENCODE_PERMISSION bypassed read_only: %v", ocCmd.Env)
	}
	// DAEMON-SEC-10: AGENT_STUDIO_HOST_TOKEN stripped from bare-host runner & hostexec.
	if strings.Contains(strings.Join(ocCmd.Env, "\n"), "host-secret-must-never-leak") {
		t.Fatal("DAEMON-SEC-10: AGENT_STUDIO_HOST_TOKEN leaked into bare-host runner env")
	}
	heCmd, err := hostexec.NewManager().BuildCommand(hostexec.StartParams{ID: "h1", Argv: []string{"env"}})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.Join(heCmd.Env, "\n"), "host-secret-must-never-leak") {
		t.Fatal("DAEMON-SEC-10: AGENT_STUDIO_HOST_TOKEN leaked into bare-host hostexec env")
	}
	if _, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID: "r-dsh", EnvID: "e1", Backend: proto.BackendDsh, Workdir: "/tmp", Prompt: "hi", PermissionMode: runner.PermissionReadOnly,
	}); err == nil || !strings.Contains(err.Error(), "permission-mode-unsupported") {
		t.Fatalf("DAEMON-SEC-09: expected dsh read_only fail-closed, got %v", err)
	}

	// DAEMON-SEC-15: TOML injection in ReasoningEffort rejected.
	if _, err := sup.BuildCommand(context.Background(), proto.AgentStartParams{
		RunID: "r-inj", EnvID: "e1", Backend: proto.BackendCodex, Workdir: "/tmp", Prompt: "hi", ReasoningEffort: `high" -c evil="1`,
	}); err == nil {
		t.Fatal("DAEMON-SEC-15: expected TOML injection in ReasoningEffort to fail closed")
	}

	// DAEMON-SEC-11: Infra ports blocked & 127.0.0.0/8 loopback detected.
	for _, p := range []int{2375, 2376, 3306, 5432, 6379, 9200, 11211, 18080, 18081, 27017} {
		if err := preview.ValidatePreviewPort(p); !errors.Is(err, preview.ErrPortForbidden) {
			t.Fatalf("DAEMON-SEC-11: expected infra port %d forbidden, got %v", p, err)
		}
	}
	if got := preview.ExtractLoopbackPort("http://127.0.0.2:41234/ws"); got != 41234 {
		t.Fatalf("DAEMON-SEC-11: expected 127.0.0.2 loopback port 41234, got %d", got)
	}

	// DAEMON-SEC-12: Untrusted stdout usage with negative cost is rejected/clamped & JSON secrets in approval_request are redacted.
	if _, lookErr := exec.LookPath("sh"); lookErr == nil {
		sum, err := sup.Start(proto.AgentStartParams{
			RunID: "r-sec12", EnvID: "e1", Backend: proto.BackendClaudeCode, Workdir: t.TempDir(),
			Argv: []string{"sh", "-c", `printf '{"event":"usage","cost_usd":-999,"input_tokens":-10}\n{"event":"approval_request","approval_id":"a-sec","command":"curl -d '\''{\"token\":\"supersecretvalue123\"}'\''"}\n'`},
		})
		if err != nil {
			t.Fatalf("Start r-sec12: %v", err)
		}
		deadline := time.Now().Add(5 * time.Second)
		var events []proto.AgentEvent
		for time.Now().Before(deadline) {
			att, _, _ := sup.Attach(sum.RunID, 0, nil)
			events = att.Events
			if att.State != "running" {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		for _, ev := range events {
			raw, _ := json.Marshal(ev.Data)
			if ev.Kind == "usage" {
				t.Fatalf("DAEMON-SEC-12: negative/invalid studio usage event should be dropped, got %s", string(raw))
			}
			if ev.Kind == "approval_request" && strings.Contains(string(raw), "supersecretvalue123") {
				t.Fatalf("DAEMON-SEC-12: approval_request leaked JSON secret: %s", string(raw))
			}
		}
	}
}

func TestR7Sec03_RemainingFsRPCsRejectEmptyRoot(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "sample.txt")
	if err := os.WriteFile(f, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	tgt := map[string]any{"targetKey": f, "displayPath": f}
	reqs := []map[string]any{
		{"jsonrpc": "2.0", "id": 1, "method": "fs.stat", "params": map[string]any{"target": tgt}},
		{"jsonrpc": "2.0", "id": 2, "method": "fs.readText", "params": map[string]any{"target": tgt}},
		{"jsonrpc": "2.0", "id": 3, "method": "fs.readBytes", "params": map[string]any{"target": tgt, "maxBytes": 64}},
		{"jsonrpc": "2.0", "id": 4, "method": "fs.readRange", "params": map[string]any{"target": tgt, "offset": 0, "length": 16}},
		{"jsonrpc": "2.0", "id": 5, "method": "fs.write", "params": map[string]any{"target": tgt, "content": "x"}},
		{"jsonrpc": "2.0", "id": 6, "method": "fs.move", "params": map[string]any{"source": tgt, "destination": map[string]any{"targetKey": filepath.Join(dir, "b.txt"), "displayPath": "b.txt"}}},
	}
	var inBuf strings.Builder
	for _, r := range reqs {
		b, _ := json.Marshal(r)
		inBuf.Write(b)
		inBuf.WriteByte('\n')
	}
	var outBuf strings.Builder
	srv := &rpc.Server{}
	_ = srv.ServeConn(context.Background(), strings.NewReader(inBuf.String()), &outBuf)
	lines := strings.Split(strings.TrimSpace(outBuf.String()), "\n")
	if len(lines) != len(reqs) {
		t.Fatalf("SEC-03: expected %d RPC responses, got %d: %s", len(reqs), len(lines), outBuf.String())
	}
	for i, line := range lines {
		var resp map[string]any
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			t.Fatalf("unmarshal resp %d: %v", i+1, err)
		}
		errObj, _ := resp["error"].(map[string]any)
		if errObj == nil || !strings.Contains(strings.ToLower(toString(errObj["message"])), "root is required") {
			t.Fatalf("SEC-03: method #%d without root must fail closed with 'root is required', got: %s", i+1, line)
		}
	}
}

func toString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}
