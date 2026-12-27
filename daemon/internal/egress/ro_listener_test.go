package egress

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func roUdsHTTPClient(sockPath string) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sockPath)
			},
		},
	}
}

func TestReadOnlyVerifierEgressSocketBlocksWritesAndMCP(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "ok:"+r.URL.Path)
	}))
	defer upstream.Close()
	upURL, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatalf("parse upstream url: %v", err)
	}

	root := testutil.SocketDir(t)
	rwSock := filepath.Join(root, "egress", "egress.sock")
	roSock := filepath.Join(root, "ro", "egress.sock")
	gw := NewGateway(rwSock).WithReadOnlySocket(roSock)
	if err := gw.Start(); err != nil {
		t.Fatalf("gateway start failed: %v", err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	pol := BuildPolicy(proto.ProfileContent{
		EgressRules: []proto.EgressRule{{Match: "127.0.0.1", Action: "direct"}},
	}, nil)
	pol.LLMRoutes["llm1"] = GatewayRoute{TargetBase: upURL, Headers: map[string]string{"Authorization": "Bearer secret"}}
	pol.MCPRoutes["mcp1"] = GatewayRoute{TargetBase: upURL, Headers: map[string]string{"X-API-Key": "mcp-secret"}}
	pol.GitRoutes["git1"] = GatewayRoute{TargetBase: upURL, Headers: map[string]string{"Authorization": "Bearer git-secret"}}
	gw.UpdatePolicy(pol)

	roClient := roUdsHTTPClient(roSock)
	// 1) /_llm/ allowed on :ro socket
	resp, err := roClient.Get("http://unix/_llm/llm1/v1/models")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("expected /_llm/ 200 on ro socket, got status=%v err=%v", resp, err)
	}
	_ = resp.Body.Close()

	// 2) /_mcp/ MUST be 403 blocked on :ro socket
	resp, err = roClient.Get("http://unix/_mcp/mcp1/tools")
	if err != nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected /_mcp/ 403 on ro socket, got status=%v err=%v", resp, err)
	}
	_ = resp.Body.Close()

	// 3) git-receive-pack MUST be 403 blocked on :ro socket (GET info/refs & POST)
	resp, err = roClient.Get("http://unix/_git/git1/org/repo.git/info/refs?service=git-receive-pack")
	if err != nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected git-receive-pack discovery 403 on ro socket, got status=%v err=%v", resp, err)
	}
	_ = resp.Body.Close()

	resp, err = roClient.Post("http://unix/_git/git1/org/repo.git/git-receive-pack", "application/x-git-receive-pack-request", strings.NewReader("pack"))
	if err != nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected git-receive-pack POST 403 on ro socket, got status=%v err=%v", resp, err)
	}
	_ = resp.Body.Close()

	// 4) git-upload-pack read-only fetch IS allowed on :ro socket
	resp, err = roClient.Get("http://unix/_git/git1/org/repo.git/info/refs?service=git-upload-pack")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("expected git-upload-pack 200 on ro socket, got status=%v err=%v", resp, err)
	}
	_ = resp.Body.Close()

	// 5) SEC-P2-2 SSRF ranges: AWS IPv6 IMDS, Aliyun IMDS, 6to4, Teredo, site-local
	for _, blocked := range []string{"fd00:ec2::254", "100.100.100.200", "2002:0102:0304::1", "2001:0000:4136::1", "fec0::1"} {
		if ip := net.ParseIP(blocked); ip == nil || !isPrivateOrSpecialIP(ip) {
			t.Fatalf("expected IP %s to be blocked by SSRF guard", blocked)
		}
	}
}
