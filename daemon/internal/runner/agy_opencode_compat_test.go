package runner

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestAgyPrintArgvModes(t *testing.T) {
	oneShot := resolveArgv(proto.AgentStartParams{Prompt: "hello world", Model: "gemini-helium-medium"}, proto.BackendAgy)
	wantOne := []string{"agy", "--output-format", "stream-json", "--model", "gemini-helium-medium", "--print=hello world"}
	if !slices.Equal(oneShot, wantOne) {
		t.Fatalf("one-shot agy argv got %v, want %v", oneShot, wantOne)
	}
	inter := resolveArgv(proto.AgentStartParams{Model: "gemini-helium-high"}, proto.BackendAgy)
	wantInter := []string{"agy", "--output-format", "stream-json", "--input-format", "stream-json", "--model", "gemini-helium-high", "--print="}
	if !slices.Equal(inter, wantInter) {
		t.Fatalf("interactive agy argv got %v, want %v", inter, wantInter)
	}
	big := strings.Repeat("x", maxArgvPromptBytes+10)
	large := resolveArgv(proto.AgentStartParams{Prompt: big, Model: "gemini-helium-medium"}, proto.BackendAgy)
	wantLarge := []string{"agy", "--output-format", "stream-json", "--model", "gemini-helium-medium", "--print=-"}
	if !slices.Equal(large, wantLarge) {
		t.Fatalf("large-prompt agy argv got %v, want %v", large, wantLarge)
	}
}

func TestOpencodeBuiltinFreeModelsPreservedAlongsideGatewayModels(t *testing.T) {
	managed := t.TempDir()
	modelsJSON := `{"hroze":{"api":"anthropic-messages","baseURL":"http://127.0.0.1:18080/_llm/hroze","models":["deepseek-v4.1-flash"]}}`
	if err := os.WriteFile(filepath.Join(managed, "models.json"), []byte(modelsJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	route, upstream, eff, _, err := selectModelRoute(managed, proto.BackendOpencode, "opencode/deepseek-v4.1-flash-free", "")
	if err != nil || route != "" || upstream != "opencode/deepseek-v4.1-flash-free" || eff != "opencode/deepseek-v4.1-flash-free" {
		t.Fatalf("expected opencode built-in passthrough, got route=%q upstream=%q eff=%q err=%v", route, upstream, eff, err)
	}
	route2, upstream2, _, _, err := selectModelRoute(managed, proto.BackendOpencode, "hroze/deepseek-v4.1-flash", "")
	if err != nil || route2 != "hroze" || upstream2 != "hroze/deepseek-v4.1-flash" {
		t.Fatalf("expected managed route hroze, got route=%q upstream=%q err=%v", route2, upstream2, err)
	}
	if _, _, _, _, err := selectModelRoute(managed, proto.BackendClaudeCode, "opencode/deepseek-v4.1-flash-free", ""); err == nil {
		t.Fatalf("expected claude-code to reject unknown route opencode")
	}
	if _, _, _, _, err := selectModelRoute(managed, proto.BackendOpencode, "typo/foo", ""); err == nil {
		t.Fatalf("expected opencode to reject unknown route typo")
	}
}
