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
	if proto.IsHarnessBackend(backend) && p.Harness != nil {
		if p.Harness.Protocol == proto.HarnessProtocolACP {
			return protocolACP
		}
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

func effectiveEnvValue(key string, explicitEnv, managedEnv map[string]string) string {
	if v, ok := explicitEnv[key]; ok {
		return v
	}
	if v, ok := managedEnv[key]; ok {
		return v
	}
	return os.Getenv(key)
}

func hasConfiguredProxy(out, explicitEnv map[string]string) bool {
	for _, key := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"} {
		if strings.TrimSpace(effectiveEnvValue(key, explicitEnv, out)) != "" {
			return true
		}
	}
	return false
}

func mergeLoopbackNoProxyValue(cur string) (string, bool) {
	var hasStar, hasLoopbackIP, hasLocalhost bool
	for _, part := range strings.Split(cur, ",") {
		switch strings.ToLower(strings.TrimSpace(part)) {
		case "*":
			hasStar = true
		case "127.0.0.1":
			hasLoopbackIP = true
		case "localhost":
			hasLocalhost = true
		}
	}
	if hasStar {
		return cur, false
	}
	var missing []string
	if !hasLoopbackIP {
		missing = append(missing, "127.0.0.1")
	}
	if !hasLocalhost {
		missing = append(missing, "localhost")
	}
	trimmed := strings.TrimRight(strings.TrimSpace(cur), ",")
	if len(missing) == 0 {
		return trimmed, false
	}
	if trimmed == "" {
		return strings.Join(missing, ","), true
	}
	return trimmed + "," + strings.Join(missing, ","), true
}

func appendLoopbackNoProxy(out map[string]string, explicitEnv map[string]string) {
	if !hasConfiguredProxy(out, explicitEnv) {
		return
	}
	_, upperExplicit := explicitEnv["NO_PROXY"]
	_, lowerExplicit := explicitEnv["no_proxy"]
	if upperExplicit || lowerExplicit {
		return
	}
	readVal := func(k string) string {
		if v, ok := out[k]; ok {
			return v
		}
		return os.Getenv(k)
	}
	upper, lower := strings.TrimSpace(readVal("NO_PROXY")), strings.TrimSpace(readVal("no_proxy"))
	if upper != "" && lower != "" {
		if v, changed := mergeLoopbackNoProxyValue(upper); changed {
			out["NO_PROXY"] = v
		}
		if v, changed := mergeLoopbackNoProxyValue(lower); changed {
			out["no_proxy"] = v
		}
		return
	}
	single := upper
	if single == "" {
		single = lower
	}
	if single == "" {
		out["NO_PROXY"] = "127.0.0.1,localhost"
		out["no_proxy"] = "127.0.0.1,localhost"
		return
	}
	if v, changed := mergeLoopbackNoProxyValue(single); changed {
		out["NO_PROXY"] = v
		out["no_proxy"] = v
	}
}

func buildCommand(ctx context.Context, p proto.AgentStartParams, backend proto.BackendName, argv []string, managedDir, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, dockerHost DockerHostFunc) (*exec.Cmd, error) {
	cmd, _, _, err := buildCommandWithRoute(ctx, ctx, p, backend, argv, managedDir, selectedRoute, upstreamModel, hostGW, dockerHost, nil, "")
	return cmd, err
}

func buildCommandWithRoute(setupCtx, runCtx context.Context, p proto.AgentStartParams, backend proto.BackendName, argv []string, managedDir, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, dockerHost DockerHostFunc, sandboxCodexSetup SandboxCodexSetupFunc, pgidFile string) (*exec.Cmd, string, string, error) {
	return buildCommandWithSub(setupCtx, runCtx, p, backend, argv, managedDir, selectedRoute, upstreamModel, hostGW, dockerHost, sandboxCodexSetup, launchSubOpts{}, pgidFile)
}
func buildCommandWithSub(setupCtx, runCtx context.Context, p proto.AgentStartParams, backend proto.BackendName, argv []string, managedDir, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, dockerHost DockerHostFunc, sandboxCodexSetup SandboxCodexSetupFunc, subOpts launchSubOpts, pgidFile string) (*exec.Cmd, string, string, error) {
	inContainer := p.ContainerID != ""
	// The container id is placed before argv in `docker exec`; a value starting with "-" would be read as a flag.
	if inContainer && !proto.ValidContainerID(p.ContainerID) {
		return nil, "", "", errors.New("invalid-container-id")
	}
	sanitizedExplicit := make(map[string]string, len(p.Env))
	if p.Harness != nil {
		for k, v := range p.Harness.Env {
			if validEnvKey(k) && !isSecretEnvKey(k) && !(inContainer && isProtectedContainerEnv(k)) && !(!inContainer && isProtectedBareHostManagedKey(k)) {
				sanitizedExplicit[k] = v
			}
		}
	}
	for k, v := range p.Env {
		if !validEnvKey(k) || isInternalRoleGuardKey(k) {
			continue
		}
		if inContainer && isProtectedContainerEnv(k) {
			continue
		}
		sanitizedExplicit[k] = v
	}
	managedEnv, err := managedEnvForBackendSub(setupCtx, managedDir, backend, inContainer, p.EnvID, selectedRoute, upstreamModel, hostGW, sandboxCodexSetup, subOpts, sanitizedExplicit)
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
	if backend == proto.BackendOpencode {
		if permJSON, ok := opencodePermissionEnv(p.PermissionMode, p.Prompt != ""); ok {
			// DAEMON-SEC-09: read_only MUST override any caller-supplied OPENCODE_PERMISSION to prevent bypass.
			if strings.TrimSpace(p.PermissionMode) == PermissionReadOnly {
				merged["OPENCODE_PERMISSION"] = permJSON
			} else if _, explicit := sanitizedExplicit["OPENCODE_PERMISSION"]; !explicit {
				merged["OPENCODE_PERMISSION"] = permJSON
			}
		}
		applyOpencodeRoleToolGuard(merged, p.PermissionMode, p.Env, managedDir)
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
			if validEnvKey(k) {
				keys = append(keys, k)
			}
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
	// DAEMON-SEC-10: Always build a scrubbed env for bare-host children so AGENT_STUDIO_HOST_TOKEN is never inherited.
	base := os.Environ()
	env := make([]string, 0, len(base)+len(merged))
	for _, kv := range base {
		k, _, _ := strings.Cut(kv, "=")
		if k == "AGENT_STUDIO_HOST_TOKEN" {
			continue
		}
		if _, overridden := merged[k]; !overridden {
			env = append(env, kv)
		}
	}
	keys := make([]string, 0, len(merged))
	for k := range merged {
		if validEnvKey(k) && k != "AGENT_STUDIO_HOST_TOKEN" {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		env = append(env, k+"="+merged[k])
	}
	cmd.Env = env
	return cmd, boundRoute, "", nil
}

func managedEnvForBackend(managedDir string, backend proto.BackendName, inContainer bool, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, explicitEnv map[string]string) (map[string]string, error) {
	return managedEnvForBackendWithSetup(context.Background(), managedDir, backend, inContainer, "", selectedRoute, upstreamModel, hostGW, nil, explicitEnv)
}

func managedEnvForBackendWithSetup(ctx context.Context, managedDir string, backend proto.BackendName, inContainer bool, envID, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, sandboxCodexSetup SandboxCodexSetupFunc, explicitEnv map[string]string) (map[string]string, error) {
	return managedEnvForBackendSub(ctx, managedDir, backend, inContainer, envID, selectedRoute, upstreamModel, hostGW, sandboxCodexSetup, launchSubOpts{}, explicitEnv)
}
func managedEnvForBackendSub(ctx context.Context, managedDir string, backend proto.BackendName, inContainer bool, envID, selectedRoute, upstreamModel string, hostGW HostGatewayFunc, sandboxCodexSetup SandboxCodexSetupFunc, subOpts launchSubOpts, explicitEnv map[string]string) (map[string]string, error) {
	out := make(map[string]string)
	if managedDir == "" {
		if inContainer && isSubscriptionRoute(selectedRoute) {
			if backend == proto.BackendAgy {
				if subOpts.readOnlyContainer {
					return nil, errors.New("unsafe-sandbox-agy-auth: refusing agy OAuth token projection in read-only verifier")
				}
				return nil, prepareSandboxAgyAuth(ctx, "", envID, subOpts.sandboxAgySetup)
			}
			if subEntry, ok := subscriptionManagedEntry(selectedRoute); ok { applyModelRouteEnv(out, subEntry, true) }
		} else if !inContainer && isSubscriptionRoute(selectedRoute) {
			if _, err := applyBareHostSubAuth(out, "", backend, selectedRoute, hostGW, subOpts.hasSubToken, explicitEnv); err != nil { return nil, err }
		}
		return out, nil
	}
	root := managedDir
	if inContainer {
		root = "/etc/agent-studio/managed"
	}
	mf := loadManagedManifest(managedDir)
	for k, v := range mf.Env {
		if !validEnvKey(k) || (inContainer && isProtectedContainerEnv(k)) || (!inContainer && isProtectedBareHostManagedKey(k)) {
			continue
		}
		out[k] = v
	}
	models := loadManagedModels(managedDir)
	if !inContainer {
		out["AGENT_STUDIO_MANAGED_DIR"] = managedDir
		var selectedHostEntry *managedModelEntry
		bareSub, subErr := applyBareHostSubAuth(out, managedDir, backend, selectedRoute, hostGW, subOpts.hasSubToken, explicitEnv)
		if subErr != nil { return nil, subErr }
		if selectedRoute != "" && !bareSub {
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
					appendLoopbackNoProxy(out, explicitEnv)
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
		if backend == proto.BackendCodex && !bareSub {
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
	if isSubscriptionRoute(selectedRoute) {
		if subEntry, ok := subscriptionManagedEntry(selectedRoute); ok {
			applyModelRouteEnv(out, subEntry, true)
		}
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
		if isSubscriptionRoute(selectedRoute) {
			if subOpts.readOnlyContainer {
				return nil, errors.New("unsafe-sandbox-agy-auth: refusing agy OAuth token projection in read-only verifier")
			}
			if err := prepareSandboxAgyAuth(ctx, managedDir, envID, subOpts.sandboxAgySetup); err != nil { return nil, err }
		}
		if _, stErr := os.Stat(filepath.Join(managedDir, "backends", "agy", "config.json")); stErr == nil { out["AGENT_STUDIO_AGY_CONFIG"] = root + "/backends/agy/config.json" }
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
