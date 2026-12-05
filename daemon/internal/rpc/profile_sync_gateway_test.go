package rpc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func initTestGitRepo(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "plugin.js"), []byte("export default 1;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.email", "t@agent-studio.local"},
		{"config", "user.name", "Test"},
		{"add", "."},
		{"commit", "-m", "init"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s (%v)", args, string(out), err)
		}
	}
}

func TestProfileSyncTightensGatewayOnRevocationCleanupFailureAndKeepsV1OnPreCommitFailure(t *testing.T) {
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "priv-repo")
	initTestGitRepo(t, repo)

	upstreamLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("LLM_V1_OK"))
	}))
	defer upstreamLLM.Close()

	gw := egress.NewGateway(filepath.Join(tmp, "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatalf("start gateway: %v", err)
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	managedDir := filepath.Join(tmp, "managed")
	sy := syncer.New(managedDir).WithCacheDir(filepath.Join(tmp, "cache")).WithFetcher(syncer.GitFetcher{Timeout: 10 * time.Second})
	srv := &Server{Gateway: gw, Syncer: sy}

	callSync := func(p proto.ProfileSyncParams) *proto.RPCError {
		reqRaw, err := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "profile.sync",
			"params":  p,
		})
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if err := srv.ServeConn(context.Background(), bytes.NewReader(append(reqRaw, '\n')), &out); err != nil {
			t.Fatalf("ServeConn failed: %v", err)
		}
		var resp proto.Response
		if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &resp); err != nil {
			t.Fatalf("unmarshal RPC response (%s): %v", out.String(), err)
		}
		return resp.Error
	}
	probeOldRoute := func() int {
		baseURL, tok := gw.HostLoopback()
		req, _ := http.NewRequest(http.MethodGet, baseURL+"/_llm/v1-only/v1/models", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		client := &http.Client{Transport: &http.Transport{Proxy: nil}}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("probe loopback failed: %v", err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}

	// 1. Sync v1: LLM route "v1-only" + plugin "priv-plug".
	v1 := proto.ProfileSyncParams{
		ProfileID: "p-sync-gw",
		Digest:    "digest-v1",
		Content: proto.ProfileContent{
			EgressRules: []proto.EgressRule{{Match: "*", Action: "direct"}},
			ModelConfig: &proto.ModelConfig{
				Providers: map[string]proto.ModelProviderSpec{
					"v1-only": {API: "openai-responses", BaseURL: upstreamLLM.URL, APIKeyRef: "AGENT_STUDIO_K1"},
				},
			},
			Plugins: []proto.PluginSpec{
				{Name: "priv-plug", Backend: "opencode", SourceKind: "git", Source: "file://" + repo, Ref: "main"},
			},
		},
		ResolvedSecrets: map[string]string{"AGENT_STUDIO_K1": "sk-v1-secret"},
	}
	if rpcErr := callSync(v1); rpcErr != nil {
		t.Fatalf("v1 profile.sync failed: %+v", rpcErr)
	}
	if code := probeOldRoute(); code != http.StatusOK {
		t.Fatalf("expected v1-only route 200 after v1 sync, got %d", code)
	}

	// 2. Pre-commit failure (blocked plugins.json) on v2 removing v1-only -> disk stays v1 AND Gateway stays v1!
	v2 := proto.ProfileSyncParams{
		ProfileID: "p-sync-gw",
		Digest:    "digest-v2",
		Content:   proto.ProfileContent{EgressRules: []proto.EgressRule{{Match: "*", Action: "deny"}}},
	}
	pluginsJSON := filepath.Join(managedDir, "plugins.json")
	_ = os.Remove(pluginsJSON)
	if err := os.MkdirAll(filepath.Join(pluginsJSON, "blocker"), 0o700); err != nil {
		t.Fatal(err)
	}
	if rpcErr := callSync(v2); rpcErr == nil {
		t.Fatal("expected pre-commit failure when plugins.json is blocked")
	}
	if code := probeOldRoute(); code != http.StatusOK {
		t.Fatalf("pre-commit failure must leave Gateway on v1 (200), got %d", code)
	}
	_ = os.RemoveAll(pluginsJSON)

	// 3. Post-commit revocation cleanup failure on v2: disk commits v2, RPC returns ErrRevocationIncomplete,
	// AND BEFORE ANY RETRY the Gateway MUST ALREADY be tightened to v2 (v1-only returns 403)!
	storeAssetDir := filepath.Join(managedDir, "plugin-store", "priv-plug")
	sy.WithRemoveAll(func(p string) error {
		if p == storeAssetDir {
			return errors.New("simulated EBUSY on plugin-store")
		}
		return os.RemoveAll(p)
	})
	rpcErr := callSync(v2)
	if rpcErr == nil || !strings.Contains(rpcErr.Message, "plugin-revocation-incomplete") {
		t.Fatalf("expected plugin-revocation-incomplete RPC error, got %+v", rpcErr)
	}
	if raw, _ := os.ReadFile(filepath.Join(managedDir, "manifest.json")); !strings.Contains(string(raw), `"digest-v2"`) {
		t.Fatalf("expected disk manifest committed to digest-v2, got %s", string(raw))
	}
	if code := probeOldRoute(); code != http.StatusForbidden {
		t.Fatalf("BEFORE retry, Gateway MUST already reject removed v1-only route (403), got %d", code)
	}

	// 4. Retry once fault clears -> succeeds, plugin store removed, Gateway stays tightened on v2.
	sy.WithRemoveAll(nil)
	if rpcErr := callSync(v2); rpcErr != nil {
		t.Fatalf("retry v2 profile.sync failed: %+v", rpcErr)
	}
	if _, err := os.Lstat(storeAssetDir); !os.IsNotExist(err) {
		t.Fatalf("expected plugin-store/priv-plug removed after retry: %v", err)
	}
	if code := probeOldRoute(); code != http.StatusForbidden {
		t.Fatalf("expected Gateway to keep rejecting v1-only (403) after retry, got %d", code)
	}
}
