package rpc

import (
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
)

func TestPreviewRPCHandlersAndSandboxMount(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	pm := preview.NewManager(ctx, preview.ManagerConfig{StateRoot: dir})
	defer pm.Close()

	// 1) Verify sandbox.Manager mounts per-env :ro preview dir + AGENT_STUDIO_PREVIEW_SOCK when hooks are wired.
	sb := sandbox.NewManager(filepath.Join(dir, "managed"), filepath.Join(dir, "egress"), dir, nil).
		WithPreviewHooks(pm.EnsureEnvListener, pm.CloseEnv)
	workDir := t.TempDir()
	args, err := sb.BuildCreateArgs(proto.SandboxCreateParams{
		EnvID:         "env-m5",
		WorkspaceRoot: workDir,
		Image:         "agent-studio-sandbox:latest",
	}, filepath.Join(dir, "sandboxes", "env-m5", "agent-state"), "0:0", true)
	if err != nil {
		t.Fatalf("BuildCreateArgs failed: %v", err)
	}
	joined := strings.Join(args, " ")
	wantDir, _ := preview.PreviewDirFor(dir, "env-m5")
	wantMount := wantDir + ":" + preview.ContainerPreviewDir + ":ro"
	if !strings.Contains(joined, wantMount) {
		t.Fatalf("expected per-env :ro preview mount %q in args: %s", wantMount, joined)
	}
	if !strings.Contains(joined, "AGENT_STUDIO_PREVIEW_SOCK="+preview.ContainerPreviewSocket) {
		t.Fatalf("expected AGENT_STUDIO_PREVIEW_SOCK env var in args: %s", joined)
	}

	// 2) Exercise preview.status, preview.channel_open (without RWS -> typed preview-requires-reverse-ws), and preview.close_env.
	// Execute sequentially because ServeConn dispatches requests on the same stream concurrently,
	// so preview.close_env could otherwise race ahead of preview.status or reorder response lines.
	if _, err := pm.EnsureEnvListener("env-m5"); err != nil {
		t.Fatalf("EnsureEnvListener: %v", err)
	}
	srv := &Server{Preview: pm}
	callOne := func(req string) (string, struct {
		ID     int             `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  *proto.RPCError `json:"error"`
	}) {
		var out bytes.Buffer
		if err := srv.ServeConn(ctx, strings.NewReader(req+"\n"), &out); err != nil {
			t.Fatalf("ServeConn(%s) failed: %v", req, err)
		}
		line := strings.TrimSpace(out.String())
		var resp struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *proto.RPCError `json:"error"`
		}
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			t.Fatalf("unmarshal response %q: %v", line, err)
		}
		return line, resp
	}

	line1, r1 := callOne(`{"jsonrpc":"2.0","id":1,"method":"preview.status"}`)
	if r1.Error != nil || !strings.Contains(string(r1.Result), `"env-m5":false`) {
		t.Fatalf("unexpected preview.status response: %s", line1)
	}
	line2, r2 := callOne(`{"jsonrpc":"2.0","id":2,"method":"preview.channel_open","params":{}}`)
	if r2.Error == nil || r2.Error.Data == nil {
		t.Fatalf("expected typed error from preview.channel_open without RWS, got: %s", line2)
	}
	dataMap, _ := r2.Error.Data.(map[string]any)
	if dataMap["preview_code"] != "preview-requires-reverse-ws" {
		t.Fatalf("expected preview_code=preview-requires-reverse-ws, got %#v", dataMap)
	}
	line3, r3 := callOne(`{"jsonrpc":"2.0","id":3,"method":"preview.close_env","params":{"env_id":"env-m5"}}`)
	if r3.Error != nil || !strings.Contains(string(r3.Result), `"closed":true`) {
		t.Fatalf("unexpected preview.close_env response: %s", line3)
	}
}
