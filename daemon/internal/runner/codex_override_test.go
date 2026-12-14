package runner

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func TestCodexExplicitOverrideDisjointFromProfileRouteNamedOverrideAndEmptyKey(t *testing.T) {
	tmp := t.TempDir()
	managedDir := filepath.Join(tmp, "managed")
	cleanHome := filepath.Join(tmp, "clean-home")
	_ = os.MkdirAll(cleanHome, 0o700)

	var mu sync.Mutex
	var profileHits, externalHits []string
	writeSSE := func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		for _, ev := range []string{
			"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"status\":\"in_progress\"}}\n\n",
			"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"OK\"}]}]}}\n\n",
		} {
			_, _ = w.Write([]byte(ev))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		}
	}
	profileUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		profileHits = append(profileHits, r.Method+" "+r.URL.Path+"|"+r.Header.Get("Authorization"))
		mu.Unlock()
		writeSSE(w)
	}))
	defer profileUpstream.Close()

	externalUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		externalHits = append(externalHits, r.Method+" "+r.URL.Path+"|"+r.Header.Get("Authorization"))
		mu.Unlock()
		writeSSE(w)
	}))
	defer externalUpstream.Close()

	gw := egress.NewGateway(filepath.Join(testutil.SocketDir(t), "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	// Legitimate Profile route literally named "override" (produces [model_providers.agent_studio_override]
	// with env_key="AGENT_STUDIO_HOST_GATEWAY_TOKEN" in bare-host config.toml!).
	content := proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1/32", Action: "direct"}, {Match: "*", Action: "direct"}},
		ModelConfig: &proto.ModelConfig{Providers: map[string]proto.ModelProviderSpec{
			"override": {API: "openai-responses", BaseURL: profileUpstream.URL, APIKeyRef: "AGENT_STUDIO_OV_K", Models: []any{"gpt-5-codex"}},
		}},
		MCPServers: map[string]proto.MCPServerSpec{
			"docs": {Transport: "http", URL: profileUpstream.URL + "/mcp"},
		},
	}
	gw.UpdatePolicy(egress.BuildPolicy(content, map[string]string{"AGENT_STUDIO_OV_K": "sk-profile-override-route"}))
	if _, _, err := syncer.New(managedDir).Sync("p-ov-name", "d1", content); err != nil {
		t.Fatal(err)
	}

	sup := NewSupervisor().WithManagedDir(managedDir).WithHostGateway(gw.HostLoopback)
	_, gwToken := gw.HostLoopback()

	// Explicit OPENAI_BASE_URL + explicitly cleared OPENAI_API_KEY="" MUST use a disjoint provider ID
	// and MUST NOT inherit env_key=AGENT_STUDIO_HOST_GATEWAY_TOKEN from [model_providers.agent_studio_override]!
	ctx1, cancel1 := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel1()
	cmd1, err := sup.BuildCommand(ctx1, proto.AgentStartParams{
		Backend: proto.BackendCodex,
		Model:   "override/gpt-5-codex",
		Prompt:  "say ok",
		Env: map[string]string{
			"HOME":            cleanHome,
			"OPENAI_BASE_URL": externalUpstream.URL,
			"OPENAI_API_KEY":  "",
			"NO_PROXY":        "127.0.0.1,localhost",
			"no_proxy":        "127.0.0.1,localhost",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	argsJoined := strings.Join(cmd1.Args, " ")
	if strings.Contains(argsJoined, syncer.CodexProviderID("override")) {
		t.Fatalf("explicit override collided with managed provider ID %q: %s", syncer.CodexProviderID("override"), argsJoined)
	}
	if strings.Contains(argsJoined, "env_key") {
		t.Fatalf("explicit empty OPENAI_API_KEY must not set env_key: %s", argsJoined)
	}

	if codexBin, lookErr := exec.LookPath("codex"); lookErr == nil {
		// 1. Real Codex with explicit URL + empty OPENAI_API_KEY succeeds anonymously and NEVER leaks gwToken!
		cmd1.Path = codexBin
		if out, runErr := cmd1.CombinedOutput(); runErr != nil {
			t.Fatalf("real codex anonymous explicit override failed (did it inherit env_key?): %s (%v)", string(out), runErr)
		}
		mu.Lock()
		gotExt := append([]string(nil), externalHits...)
		gotProf := append([]string(nil), profileHits...)
		mu.Unlock()
		if len(gotExt) == 0 {
			t.Fatal("external override upstream received zero requests")
		}
		for _, h := range gotExt {
			if strings.Contains(h, gwToken) || !strings.HasSuffix(h, "|") {
				t.Fatalf("anonymous explicit override leaked Authorization header (gwToken=%q): %q", gwToken, h)
			}
		}
		for _, h := range gotProf {
			if strings.Contains(h, "/responses") {
				t.Fatalf("profile LLM upstream should not receive /responses during explicit override: %v", gotProf)
			}
		}

		// 2. Real Codex without explicit override targeting Profile route "override" still routes through gateway!
		ctx2, cancel2 := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel2()
		cmd2, err := sup.BuildCommand(ctx2, proto.AgentStartParams{
			Backend: proto.BackendCodex,
			Model:   "override/gpt-5-codex",
			Prompt:  "say ok",
			Env:     map[string]string{"HOME": cleanHome, "NO_PROXY": "127.0.0.1,localhost", "no_proxy": "127.0.0.1,localhost"},
		})
		if err != nil {
			t.Fatal(err)
		}
		cmd2.Path = codexBin
		if out, runErr := cmd2.CombinedOutput(); runErr != nil {
			t.Fatalf("real codex routed to profile 'override' failed: %s (%v)", string(out), runErr)
		}
		mu.Lock()
		gotProf2 := append([]string(nil), profileHits...)
		mu.Unlock()
		var sawProfileLLM bool
		for _, h := range gotProf2 {
			if h == "POST /responses|Bearer sk-profile-override-route" {
				sawProfileLLM = true
			}
		}
		if !sawProfileLLM {
			t.Fatalf("profile route named 'override' did not receive injected key: %v", gotProf2)
		}
	}
}
