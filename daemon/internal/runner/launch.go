package runner

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"syscall"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type runProtocol string

const (
	protocolClaudeStream   runProtocol = "claude-stream"
	protocolCodexAppServer runProtocol = "codex-app-server"
	protocolACP            runProtocol = "acp"
	protocolAgyStream      runProtocol = "agy-stream"
	protocolDsh            runProtocol = "dsh"
	protocolCustom         runProtocol = "custom"
)

func resolveProtocol(p proto.AgentStartParams, backend proto.BackendName, argv []string) runProtocol {
	if len(p.Argv) > 0 {
		return protocolCustom
	}
	switch backend {
	case proto.BackendClaudeCode:
		return protocolClaudeStream
	case proto.BackendCodex:
		return protocolCodexAppServer
	case proto.BackendOpencode:
		if p.Prompt == "" {
			return protocolACP
		}
		return protocolCustom
	case proto.BackendAgy:
		if len(argv) >= 2 && argv[1] == "acp" {
			return protocolACP
		}
		return protocolAgyStream
	default:
		return protocolDsh
	}
}

func appendLoopbackNoProxy(out map[string]string, explicitEnv map[string]string) {
	if os.Getenv("HTTP_PROXY") == "" && os.Getenv("http_proxy") == "" && os.Getenv("HTTPS_PROXY") == "" && os.Getenv("https_proxy") == "" {
		return
	}
	for _, key := range []string{"NO_PROXY", "no_proxy"} {
		if _, set := explicitEnv[key]; set {
			continue
		}
		cur := os.Getenv(key)
		if cur == "" {
			out[key] = "127.0.0.1,localhost"
		} else if !strings.Contains(cur, "127.0.0.1") {
			out[key] = cur + ",127.0.0.1,localhost"
		}
	}
}

func resolveArgv(p proto.AgentStartParams, backend proto.BackendName) []string {
	argv, _ := resolveArgvForManaged(p, backend, "", "", nil)
	return argv
}

func promptExceedsArgvLimit(p proto.AgentStartParams) bool {
	return len(p.Prompt) > maxArgvPromptBytes
}

func resolveArgvForManaged(p proto.AgentStartParams, backend proto.BackendName, managedDir, selectedRoute string, hostGW HostGatewayFunc) ([]string, error) {
	if len(p.Argv) > 0 {
		return p.Argv, nil
	}
	largePrompt := promptExceedsArgvLimit(p)
	switch backend {
	case proto.BackendClaudeCode:
		// Verified against real claude 2.1.x: --output-format stream-json requires --print (-p) + --verbose,
		// and managed MCP/settings/local Git plugins must be passed explicitly via --mcp-config, --settings, and --plugin-dir.
		args := []string{"claude", "-p", "--output-format", "stream-json", "--verbose"}
		managedFlags, _, _, err := claudeManagedFlags(managedDir, p.ContainerID != "", hostGW)
		if err != nil {
			return nil, err
		}
		args = append(args, managedFlags...)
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
		// Always separate prompt with "--" so leading "-" prompts are never parsed as flags (#39);
		// oversized prompts (>64 KiB) are omitted from argv and streamed via stdin instead.
		if p.Prompt != "" && !largePrompt {
			args = append(args, "--", p.Prompt)
		}
		return args, nil

	case proto.BackendCodex:
		// Verified against real codex-cli 0.173.x: non-interactive turns use `codex exec [--json]`, interactive uses `codex app-server [-c model=...]`.
		providerFlags := codexProviderFlags(managedDir, selectedRoute, p.ContainerID != "", hostGW, p.Env)
		if p.Prompt == "" {
			args := []string{"codex", "app-server"}
			args = append(args, providerFlags...)
			if p.Model != "" {
				args = append(args, "-c", fmt.Sprintf("model=%q", p.Model))
			}
			if p.ReasoningEffort != "" {
				args = append(args, "-c", fmt.Sprintf("model_reasoning_effort=%q", p.ReasoningEffort))
			}
			return args, nil
		}
		args := []string{"codex", "exec"}
		if p.NativeSessionID != "" {
			args = append(args, "resume")
		}
		args = append(args, "--skip-git-repo-check", "--json")
		args = append(args, providerFlags...)
		if p.Model != "" {
			args = append(args, "-m", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "-c", "model_reasoning_effort="+p.ReasoningEffort)
		}
		if largePrompt {
			if p.NativeSessionID != "" {
				args = append(args, "--", p.NativeSessionID, "-")
			} else {
				args = append(args, "-")
			}
			return args, nil
		}
		args = append(args, "--")
		if p.NativeSessionID != "" {
			args = append(args, p.NativeSessionID)
		}
		args = append(args, p.Prompt)
		return args, nil

	case proto.BackendAgy:
		// Verified against real agy 1.5.x: print mode takes --output-format stream-json / --input-format stream-json / --model / --effort / --conversation; ACP mode is `agy acp`.
		if p.Prompt == "" {
			if p.Model == "" && p.ReasoningEffort == "" && p.NativeSessionID == "" {
				return []string{"agy", "acp"}, nil
			}
			args := []string{"agy", "--print", "--output-format", "stream-json", "--input-format", "stream-json"}
			if p.Model != "" {
				args = append(args, "--model", p.Model)
			}
			if p.ReasoningEffort != "" {
				args = append(args, "--effort", p.ReasoningEffort)
			}
			if p.NativeSessionID != "" {
				args = append(args, "--conversation", p.NativeSessionID)
			}
			return args, nil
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
		if !largePrompt {
			args = append(args, "--", p.Prompt)
		}
		return args, nil

	case proto.BackendOpencode:
		// Verified against real opencode 1.18.x / 2.0: non-interactive uses `opencode run --format json [-m] [--variant] [-s]`, stdio ACP uses `opencode acp`.
		if p.Prompt == "" {
			return []string{"opencode", "acp"}, nil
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
		if !largePrompt {
			args = append(args, "--", p.Prompt)
		}
		return args, nil

	default:
		return []string{"dsh"}, nil
	}
}

func buildCommand(ctx context.Context, p proto.AgentStartParams, backend proto.BackendName, argv []string, managedDir, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, dockerHost DockerHostFunc) (*exec.Cmd, error) {
	cmd, _, _, err := buildCommandWithRoute(ctx, ctx, p, backend, argv, managedDir, selectedRoute, upstreamModel, hostGW, dockerHost, nil, "")
	return cmd, err
}

func buildCommandWithRoute(setupCtx, runCtx context.Context, p proto.AgentStartParams, backend proto.BackendName, argv []string, managedDir, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, dockerHost DockerHostFunc, sandboxCodexSetup SandboxCodexSetupFunc, pgidFile string) (*exec.Cmd, string, string, error) {
	inContainer := p.ContainerID != ""
	// The container id is placed before argv in `docker exec`; a value starting with "-" would be read as a flag.
	if inContainer && !proto.ValidContainerID(p.ContainerID) {
		return nil, "", "", errors.New("invalid-container-id")
	}
	var sanitizedExplicit map[string]string
	if inContainer {
		sanitizedExplicit = make(map[string]string, len(p.Env))
		for k, v := range p.Env {
			if !isProtectedContainerEnv(k) {
				sanitizedExplicit[k] = v
			}
		}
	} else {
		sanitizedExplicit = p.Env
	}
	managedEnv, err := managedEnvForBackendWithSetup(setupCtx, managedDir, backend, inContainer, p.EnvID, selectedRoute, upstreamModel, hostGW, sandboxCodexSetup, sanitizedExplicit)
	if err != nil {
		return nil, "", "", err
	}
	merged := make(map[string]string, len(managedEnv)+len(sanitizedExplicit))
	if inContainer {
		// In sandbox containers, managed isolation env takes precedence over caller p.Env (#52).
		for k, v := range sanitizedExplicit {
			merged[k] = v
		}
		for k, v := range managedEnv {
			merged[k] = v
		}
	} else {
		for k, v := range managedEnv {
			merged[k] = v
		}
		for k, v := range sanitizedExplicit {
			if !isProtectedBareHostManagedKey(k) {
				merged[k] = v
			}
		}
	}
	boundRoute := resolveEffectiveBoundRoute(managedDir, backend, inContainer, selectedRoute, merged, hostGW)
	if inContainer {
		args := make([]string, 0, 16+len(argv))
		resolvedDockerHost := ""
		if dockerHost != nil {
			host, hostErr := dockerHost(setupCtx)
			if hostErr != nil {
				return nil, "", "", hostErr
			}
			if host != "" {
				resolvedDockerHost = host
				args = append(args, "-H", host)
			}
		}
		args = append(args, "exec", "-i")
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
		if pgidFile != "" {
			args = append(args, wrapContainerPGIDArgv(pgidFile, argv)...)
		} else {
			args = append(args, argv...)
		}
		return exec.CommandContext(runCtx, "docker", args...), boundRoute, resolvedDockerHost, nil
	}
	cmd := exec.CommandContext(runCtx, argv[0], argv[1:]...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if p.Workdir != "" {
		cmd.Dir = p.Workdir
	}
	if len(merged) > 0 {
		base := os.Environ()
		env := make([]string, 0, len(base)+len(merged))
		for _, kv := range base {
			k, _, _ := strings.Cut(kv, "=")
			if _, overridden := merged[k]; !overridden {
				env = append(env, kv)
			}
		}
		keys := make([]string, 0, len(merged))
		for k := range merged {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			env = append(env, k+"="+merged[k])
		}
		cmd.Env = env
	}
	return cmd, boundRoute, "", nil
}

func managedEnvForBackend(managedDir string, backend proto.BackendName, inContainer bool, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, explicitEnv map[string]string) (map[string]string, error) {
	return managedEnvForBackendWithSetup(context.Background(), managedDir, backend, inContainer, "", selectedRoute, upstreamModel, hostGW, nil, explicitEnv)
}

func managedEnvForBackendWithSetup(ctx context.Context, managedDir string, backend proto.BackendName, inContainer bool, envID, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, sandboxCodexSetup SandboxCodexSetupFunc, explicitEnv map[string]string) (map[string]string, error) {
	out := make(map[string]string)
	if managedDir == "" {
		return out, nil
	}
	root := managedDir
	if inContainer {
		root = "/etc/agent-studio/managed"
	}
	mf := loadManagedManifest(managedDir)
	for k, v := range mf.Env {
		out[k] = v
	}
	models := loadManagedModels(managedDir)
	if !inContainer {
		out["AGENT_STUDIO_MANAGED_DIR"] = managedDir
		var selectedHostEntry *managedModelEntry
		if selectedRoute != "" {
			if entry, ok := models[selectedRoute]; ok {
				hostEntry := entry
				explicitURL, explicitKey := explicitProtocolEndpoint(explicitEnv, entry.API)
				if explicitURL != "" {
					// Honor caller's explicit endpoint override while still projecting OpenCode custom provider & default model.
					hostEntry.BaseURL = explicitURL
					if explicitKey != "" {
						hostEntry.PlaceholderAPIKey = explicitKey
					}
				} else {
					var baseURL, token string
					if hostGW != nil {
						baseURL, token = hostGW()
					}
					if baseURL == "" {
						return nil, fmt.Errorf("host-route-unavailable: bare-host execution cannot reach provider route %q without an active host egress loopback gateway", selectedRoute)
					}
					hostEntry.BaseURL = strings.TrimRight(baseURL, "/") + "/_llm/" + selectedRoute
					if token != "" {
						hostEntry.PlaceholderAPIKey = token
					}
					applyModelRouteEnv(out, hostEntry, true)
				}
				selectedHostEntry = &hostEntry
			}
		}
		if backend == proto.BackendOpencode {
			cfg, cfgErr := buildManagedOpencodeConfigJSON(managedDir, false, selectedRoute, selectedHostEntry, upstreamModel, hostGW)
			if cfgErr != nil {
				return nil, cfgErr
			}
			if cfg != "" {
				out["OPENCODE_CONFIG_CONTENT"] = cfg
			}
			appendLoopbackNoProxy(out, explicitEnv)
		}
		if backend == proto.BackendCodex {
			if _, overridden := explicitEnv["CODEX_HOME"]; !overridden {
				codexHome, gwTok, err := prepareManagedCodexHome(ctx, managedDir, false, envID, hostGW, sandboxCodexSetup)
				if err != nil {
					return nil, err
				}
				if codexHome != "" {
					out["CODEX_HOME"] = codexHome
				}
				if gwTok != "" {
					out[hostGatewayTokenEnv] = gwTok
					appendLoopbackNoProxy(out, explicitEnv)
				}
			}
		} else if backend == proto.BackendClaudeCode {
			if settingsPath := managedClaudeSettingsPath(managedDir, false); settingsPath != "" {
				out["CLAUDE_SETTINGS_PATH"] = settingsPath
			}
			if claudeNeedsHostMCPGateway(managedDir) && hostGW != nil {
				if _, tok := hostGW(); tok != "" {
					out[hostGatewayTokenEnv] = tok
				}
			}
			appendLoopbackNoProxy(out, explicitEnv)
		} else if backend == proto.BackendAgy {
			agyCfg := filepath.Join(managedDir, "backends", "agy", "config.json")
			if _, stErr := os.Stat(agyCfg); stErr == nil {
				out["AGENT_STUDIO_AGY_CONFIG"] = agyCfg
			}
		} else if backend == proto.BackendDsh {
			dshCfg := filepath.Join(managedDir, "backends", "dsh", "config.json")
			if _, stErr := os.Stat(dshCfg); stErr == nil {
				out["AGENT_STUDIO_DSH_CONFIG"] = dshCfg
			}
		}
		return out, nil
	}
	if _, err := os.Stat(filepath.Join(managedDir, "gitconfig")); err == nil {
		out["GIT_CONFIG_GLOBAL"] = root + "/gitconfig"
	}
	if len(models) > 0 {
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
		if selectedRoute != "" {
			if entry, ok := models[selectedRoute]; ok {
				cfg, cfgErr := buildManagedOpencodeConfigJSON(managedDir, true, selectedRoute, &entry, upstreamModel, nil)
				if cfgErr != nil {
					return nil, cfgErr
				}
				if cfg != "" {
					out["OPENCODE_CONFIG_CONTENT"] = cfg
				}
			}
		}
	case proto.BackendClaudeCode:
		out["CLAUDE_SETTINGS_PATH"] = root + "/backends/claude-code/settings.json"
	case proto.BackendAgy:
		if _, stErr := os.Stat(filepath.Join(managedDir, "backends", "agy", "config.json")); stErr == nil {
			out["AGENT_STUDIO_AGY_CONFIG"] = root + "/backends/agy/config.json"
		}
	case proto.BackendDsh:
		if _, stErr := os.Stat(filepath.Join(managedDir, "backends", "dsh", "config.json")); stErr == nil {
			out["AGENT_STUDIO_DSH_CONFIG"] = root + "/backends/dsh/config.json"
		}
	case proto.BackendCodex:
		if _, overridden := explicitEnv["CODEX_HOME"]; !overridden {
			codexHome, _, err := prepareManagedCodexHome(ctx, managedDir, true, envID, hostGW, sandboxCodexSetup)
			if err != nil {
				return nil, err
			}
			if codexHome != "" {
				out["CODEX_HOME"] = codexHome
			}
		}
	}
	return out, nil
}
