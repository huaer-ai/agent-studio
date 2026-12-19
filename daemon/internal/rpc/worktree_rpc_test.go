package rpc

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/worktree"
)

type rpcTestSandbox struct{}

func (rpcTestSandbox) ValidateWorkspaceRoot(rawRoot, _ string, _ ...string) (string, error) {
	return filepath.EvalSymlinks(filepath.Clean(rawRoot))
}
func (rpcTestSandbox) HasRunningContainerForEnv(_ context.Context, _ string) (string, bool, error) {
	return "", false, nil
}
func (rpcTestSandbox) ExecInContainer(_ context.Context, _ string, _ []string, _ ...string) (string, string, error) {
	return "", "", nil
}
func (rpcTestSandbox) Probe(_ context.Context) proto.DockerInfo {
	return proto.DockerInfo{Available: true, Rootless: true}
}

func initRPCTestRepo(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Tester",
			"GIT_AUTHOR_EMAIL=tester@example.com",
			"GIT_COMMITTER_NAME=Tester",
			"GIT_COMMITTER_EMAIL=tester@example.com",
			"GIT_CONFIG_NOSYSTEM=1",
			"GIT_CONFIG_GLOBAL=/dev/null",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, string(out))
		}
	}
	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "app.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", "app.txt")
	run("commit", "-m", "init")
	run("remote", "add", "origin", "https://github.com/acme/demo.git")
}

func sendRPC(t *testing.T, srv *Server, method string, params any) proto.Response {
	t.Helper()
	rawParams, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	reqLine, err := json.Marshal(proto.Request{
		JSONRPC: "2.0",
		ID:      json.RawMessage(`1`),
		Method:  method,
		Params:  rawParams,
	})
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := srv.ServeConn(context.Background(), bytes.NewReader(append(reqLine, '\n')), &out); err != nil {
		t.Fatalf("ServeConn(%s) failed: %v", method, err)
	}
	var resp proto.Response
	if err := json.Unmarshal([]byte(strings.TrimSpace(out.String())), &resp); err != nil {
		t.Fatalf("unmarshal response for %s failed: %v (raw=%q)", method, err, out.String())
	}
	return resp
}

func TestWorktreeRPCEndToEndLifecycleAndStructuredErrorCodes(t *testing.T) {
	tmp := t.TempDir()
	repoDir := filepath.Join(tmp, "repo")
	initRPCTestRepo(t, repoDir)

	wt := worktree.NewManager(filepath.Join(tmp, "state"), rpcTestSandbox{}).WithWorktreesRoot(filepath.Join(tmp, "wt"))
	srv := &Server{Worktree: wt}

	// 1. Disallowed upstream host yields structured worktree_code = worktree-upstream-host-not-allowed.
	badResp := sendRPC(t, srv, "worktree.create", proto.WorktreeCreateParams{
		EnvID:               "env-rpc-bad",
		RepoRoot:            repoDir,
		Branch:              "task/bad",
		Mode:                proto.WorktreeModeSandboxClone,
		AllowedGitHosts:     []string{"gitlab.example.com"},
		EnforceAllowedHosts: true,
	})
	if badResp.Error == nil {
		t.Fatal("expected error for disallowed upstream host")
	}
	dataMap, _ := badResp.Error.Data.(map[string]any)
	if dataMap["worktree_code"] != "worktree-upstream-host-not-allowed" {
		t.Fatalf("expected worktree_code=worktree-upstream-host-not-allowed, got %#v", badResp.Error)
	}

	// 2. Create sandbox-clone via RPC.
	createResp := sendRPC(t, srv, "worktree.create", proto.WorktreeCreateParams{
		EnvID:               "env-rpc-1",
		RepoRoot:            repoDir,
		Branch:              "task/rpc-1",
		Mode:                proto.WorktreeModeSandboxClone,
		AllowedGitHosts:     []string{"github.com"},
		EnforceAllowedHosts: true,
	})
	if createResp.Error != nil {
		t.Fatalf("worktree.create error: %+v", createResp.Error)
	}
	rawCreated, _ := json.Marshal(createResp.Result)
	var created proto.WorktreeCreateResult
	_ = json.Unmarshal(rawCreated, &created)
	if created.EnvID != "env-rpc-1" || !created.HasUpstream || created.UpstreamURL != "https://github.com/acme/demo.git" {
		t.Fatalf("unexpected create result: %+v", created)
	}

	// 3. Make copy dirty -> status reports dirty=true and non-force remove yields worktree-dirty-or-unpushed.
	if err := os.WriteFile(filepath.Join(created.Path, "dirty.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	stResp := sendRPC(t, srv, "worktree.status", proto.WorktreeStatusParams{EnvID: "env-rpc-1"})
	if stResp.Error != nil {
		t.Fatalf("worktree.status error: %+v", stResp.Error)
	}
	rawSt, _ := json.Marshal(stResp.Result)
	var st proto.WorktreeStatusResult
	_ = json.Unmarshal(rawSt, &st)
	if !st.Dirty || st.Untracked != 1 {
		t.Fatalf("expected dirty status, got %+v", st)
	}

	dirtyRem := sendRPC(t, srv, "worktree.remove", proto.WorktreeRemoveParams{EnvID: "env-rpc-1", Force: false})
	if dirtyRem.Error == nil {
		t.Fatal("expected dirty remove to fail without force")
	}
	dMap, _ := dirtyRem.Error.Data.(map[string]any)
	if dMap["worktree_code"] != "worktree-dirty-or-unpushed" {
		t.Fatalf("expected worktree-dirty-or-unpushed, got %#v", dirtyRem.Error)
	}

	// 4. List returns our record; force remove cleans it up with git_invoked=false.
	listResp := sendRPC(t, srv, "worktree.list", map[string]any{})
	if listResp.Error != nil {
		t.Fatalf("worktree.list error: %+v", listResp.Error)
	}
	rawList, _ := json.Marshal(listResp.Result)
	var listed proto.WorktreeListResult
	_ = json.Unmarshal(rawList, &listed)
	if len(listed.Records) != 1 || listed.Records[0].EnvID != "env-rpc-1" {
		t.Fatalf("unexpected worktree.list result: %+v", listed)
	}

	forceRem := sendRPC(t, srv, "worktree.remove", proto.WorktreeRemoveParams{EnvID: "env-rpc-1", Force: true})
	if forceRem.Error != nil {
		t.Fatalf("force worktree.remove error: %+v", forceRem.Error)
	}
	rawRem, _ := json.Marshal(forceRem.Result)
	var rem proto.WorktreeRemoveResult
	_ = json.Unmarshal(rawRem, &rem)
	if !rem.Removed || rem.GitInvoked {
		t.Fatalf("expected removed=true git_invoked=false, got %+v", rem)
	}
}
