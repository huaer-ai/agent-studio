package runner

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func resolveArgv(p proto.AgentStartParams, backend proto.BackendName) []string {
	if len(p.Argv) > 0 {
		return p.Argv
	}
	switch backend {
	case proto.BackendClaudeCode:
		// Verified against real claude 2.1.x: --output-format stream-json requires --print (-p) + --verbose.
		args := []string{"claude", "-p", "--output-format", "stream-json", "--verbose"}
		if p.Prompt == "" {
			args = append(args, "--input-format", "stream-json")
		}
		if p.Model != "" {
			args = append(args, "--model", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "--effort", p.ReasoningEffort)
		}
		if p.NativeSessionID != "" {
			args = append(args, "--resume", p.NativeSessionID)
		}
		if p.Prompt != "" {
			args = append(args, p.Prompt)
		}
		return args

	case proto.BackendCodex:
		// Verified against real codex-cli 0.173.x: non-interactive turns use `codex exec [--json]`, interactive uses `codex app-server`.
		if p.Prompt == "" {
			return []string{"codex", "app-server"}
		}
		args := []string{"codex", "exec"}
		if p.NativeSessionID != "" {
			args = append(args, "resume", p.NativeSessionID)
		} else {
			args = append(args, "--skip-git-repo-check")
		}
		args = append(args, "--json")
		if p.Model != "" {
			args = append(args, "-m", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "-c", "model_reasoning_effort="+p.ReasoningEffort)
		}
		args = append(args, p.Prompt)
		return args

	case proto.BackendAgy:
		// Verified against real agy 1.5.x: print mode takes --output-format stream-json / --model / --effort / --conversation; ACP mode is `agy acp`.
		if p.Prompt == "" {
			return []string{"agy", "acp"}
		}
		args := []string{"agy", "--print", "--output-format", "stream-json"}
		if p.Model != "" {
			args = append(args, "--model", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "--effort", p.ReasoningEffort)
		}
		if p.NativeSessionID != "" {
			args = append(args, "--conversation", p.NativeSessionID)
		}
		args = append(args, p.Prompt)
		return args

	case proto.BackendOpencode:
		// Verified against real opencode 1.18.x / 2.0: non-interactive uses `opencode run --format json [-m] [--variant] [-s]`, stdio ACP uses `opencode acp`.
		if p.Prompt == "" {
			return []string{"opencode", "acp"}
		}
		args := []string{"opencode", "run", "--format", "json"}
		if p.Model != "" {
			args = append(args, "-m", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "--variant", p.ReasoningEffort)
		}
		if p.NativeSessionID != "" {
			args = append(args, "-s", p.NativeSessionID)
		}
		args = append(args, p.Prompt)
		return args

	default:
		return []string{"dsh"}
	}
}

func buildCommand(ctx context.Context, p proto.AgentStartParams, backend proto.BackendName, argv []string, managedDir, selectedRoute string) *exec.Cmd {
	merged := managedEnvForBackend(managedDir, backend, p.ContainerID != "", selectedRoute)
	for k, v := range p.Env {
		merged[k] = v
	}
	if p.ContainerID != "" {
		args := []string{"exec", "-i"}
		if p.Workdir != "" {
			args = append(args, "-w", p.Workdir)
		}
		keys := make([]string, 0, len(merged))
		for k := range merged {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			args = append(args, "-e", k+"="+merged[k])
		}
		args = append(args, p.ContainerID)
		args = append(args, argv...)
		return exec.CommandContext(ctx, "docker", args...)
	}
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	if p.Workdir != "" {
		cmd.Dir = p.Workdir
	}
	if len(merged) > 0 {
		env := append([]string{}, os.Environ()...)
		for k, v := range merged {
			env = append(env, k+"="+v)
		}
		cmd.Env = env
	}
	return cmd
}

type managedManifestEnv struct {
	Env map[string]string `json:"env"`
}

type managedModelEntry struct {
	API               string `json:"api"`
	BaseURL           string `json:"baseURL"`
	PlaceholderAPIKey string `json:"placeholderApiKey"`
	Models            []any  `json:"models,omitempty"`
}

func loadManagedModels(managedDir string) map[string]managedModelEntry {
	if managedDir == "" {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(managedDir, "models.json"))
	if err != nil {
		return nil
	}
	var models map[string]managedModelEntry
	if json.Unmarshal(raw, &models) != nil {
		return nil
	}
	return models
}

func modelEntryHasID(models []any, want string) bool {
	for _, item := range models {
		switch v := item.(type) {
		case string:
			if v == want {
				return true
			}
		case map[string]any:
			if id, ok := v["id"].(string); ok && id == want {
				return true
			}
		}
	}
	return false
}

func backendCompatibleAPI(backend proto.BackendName, api string) bool {
	switch backend {
	case proto.BackendClaudeCode:
		return api == "anthropic-messages"
	case proto.BackendCodex:
		return api == "openai-responses" || api == "openai-completions"
	default:
		return true
	}
}

// selectModelRoute maps a selected "<route>/<model>" or bare "<model>" against managedDir/models.json
// so requests always target the chosen provider route rather than the alphabetically first one.
func selectModelRoute(managedDir string, backend proto.BackendName, rawModel string) (selectedRoute, upstreamModel string, err error) {
	if rawModel == "" {
		return "", "", nil
	}
	models := loadManagedModels(managedDir)
	if len(models) == 0 {
		return "", rawModel, nil
	}
	if route, bare, hasSlash := strings.Cut(rawModel, "/"); hasSlash && route != "" {
		if entry, ok := models[route]; ok {
			if bare == "" {
				return "", "", fmt.Errorf("empty model id for provider route %q", route)
			}
			if !backendCompatibleAPI(backend, entry.API) {
				return "", "", fmt.Errorf("provider %q (%s) is incompatible with backend %s", route, entry.API, backend)
			}
			if backend == proto.BackendOpencode {
				return route, rawModel, nil
			}
			return route, bare, nil
		}
	}
	names := make([]string, 0, len(models))
	for k := range models {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		if backendCompatibleAPI(backend, models[k].API) && modelEntryHasID(models[k].Models, rawModel) {
			if backend == proto.BackendOpencode {
				return k, k + "/" + rawModel, nil
			}
			return k, rawModel, nil
		}
	}
	if route, _, hasSlash := strings.Cut(rawModel, "/"); hasSlash && route != "" {
		return "", "", fmt.Errorf("unknown model provider route %q", route)
	}
	return "", rawModel, nil
}

func applyModelRouteEnv(out map[string]string, entry managedModelEntry, overwrite bool) {
	key := entry.PlaceholderAPIKey
	if key == "" {
		key = "agent-studio-egress-managed"
	}
	switch entry.API {
	case "anthropic-messages":
		if _, ok := out["ANTHROPIC_BASE_URL"]; overwrite || !ok {
			out["ANTHROPIC_BASE_URL"] = entry.BaseURL
			out["ANTHROPIC_API_KEY"] = key
		}
	case "openai-responses", "openai-completions":
		if _, ok := out["OPENAI_BASE_URL"]; overwrite || !ok {
			out["OPENAI_BASE_URL"] = entry.BaseURL
			out["OPENAI_API_KEY"] = key
		}
	case "google-generative-ai":
		if _, ok := out["GEMINI_API_BASE_URL"]; overwrite || !ok {
			out["GEMINI_API_BASE_URL"] = entry.BaseURL
			out["GEMINI_API_KEY"] = key
		}
	}
}

func managedEnvForBackend(managedDir string, backend proto.BackendName, inContainer bool, selectedRoute string) map[string]string {
	out := make(map[string]string)
	if managedDir == "" {
		return out
	}
	root := managedDir
	if inContainer {
		root = "/etc/agent-studio/managed"
	}
	if raw, err := os.ReadFile(filepath.Join(managedDir, "manifest.json")); err == nil {
		var mf managedManifestEnv
		if json.Unmarshal(raw, &mf) == nil {
			for k, v := range mf.Env {
				out[k] = v
			}
		}
	}
	if !inContainer {
		out["AGENT_STUDIO_MANAGED_DIR"] = managedDir
		return out
	}
	if _, err := os.Stat(filepath.Join(managedDir, "gitconfig")); err == nil {
		out["GIT_CONFIG_GLOBAL"] = root + "/gitconfig"
	}
	if models := loadManagedModels(managedDir); len(models) > 0 {
		if selectedRoute != "" {
			if entry, ok := models[selectedRoute]; ok {
				applyModelRouteEnv(out, entry, true)
			}
		}
		names := make([]string, 0, len(models))
		for k := range models {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			applyModelRouteEnv(out, models[k], false)
		}
	}
	switch backend {
	case proto.BackendOpencode:
		out["OPENCODE_CONFIG"] = root + "/backends/opencode/opencode.json"
	case proto.BackendClaudeCode:
		out["CLAUDE_SETTINGS_PATH"] = root + "/backends/claude-code/settings.json"
	}
	return out
}

func (s *Supervisor) monitor(run *ManagedProcess, stdout, stderr io.ReadCloser) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
		for sc.Scan() {
			run.ingestLine("stdout", sc.Text())
		}
	}()
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(stderr)
		sc.Buffer(make([]byte, 0, 16*1024), 1024*1024)
		for sc.Scan() {
			run.buf.Append("stderr", map[string]any{"text": sc.Text()})
		}
	}()

	wg.Wait()
	err := run.cmd.Wait()

	run.mu.Lock()
	code := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		} else {
			code = -1
		}
		run.errMsg = err.Error()
	}
	run.exitCode = &code
	run.pendingApprovalID = ""
	if run.status != proto.RunStatusAt(2) {
		if code == 0 {
			run.status = proto.RunStatusAt(1)
		} else {
			run.status = proto.RunStatusAt(3)
		}
	}
	finalStatus := run.status
	run.mu.Unlock()

	run.buf.Append("exited", map[string]any{"exit_code": code, "state": string(finalStatus)})
}
