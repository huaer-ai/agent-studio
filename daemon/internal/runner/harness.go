package runner

import (
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

const (
	maxHarnessArgs     = 32
	maxHarnessArgBytes = 512
	maxHarnessEnvKeys  = 32
)

func validHarnessExecutable(exe string) bool {
	if len(exe) == 0 || len(exe) > 128 || strings.HasPrefix(exe, "-") {
		return false
	}
	for i := 0; i < len(exe); i++ {
		c := exe[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == '-' || c == '+' || c == '@' || c == '/'
		if !ok {
			return false
		}
	}
	if strings.Contains(exe, "/") {
		if !strings.HasPrefix(exe, "/") {
			return false
		}
		for _, seg := range strings.Split(exe, "/") {
			if seg == ".." || seg == "." {
				return false
			}
		}
		return path.Clean(exe) == exe
	}
	return exe != "." && exe != ".."
}

func validHarnessFlag(flag string) bool {
	if len(flag) < 2 || len(flag) > 64 || flag[0] != '-' {
		return false
	}
	for i := 1; i < len(flag); i++ {
		c := flag[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !ok {
			return false
		}
	}
	return true
}

func validHarnessArgList(args []string) bool {
	if len(args) > maxHarnessArgs {
		return false
	}
	for _, a := range args {
		if len(a) > maxHarnessArgBytes || strings.ContainsAny(a, "\x00\r\n") {
			return false
		}
	}
	return true
}

func isSecretEnvKey(key string) bool {
	u := strings.ToUpper(key)
	for _, pat := range []string{"API_KEY", "APIKEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "PASSPHRASE", "PRIVATE_KEY", "ACCESS_KEY", "CREDENTIAL"} {
		if strings.Contains(u, pat) {
			return true
		}
	}
	return u == "AUTH" || strings.HasSuffix(u, "_AUTH") || strings.HasPrefix(u, "AUTH_")
}

// ValidateHarnessSpec enforces strict zero-shell safety bounds on a declarative M8 HarnessSpec.
func ValidateHarnessSpec(spec *proto.HarnessSpec, backend proto.BackendName) error {
	isHarness := proto.IsHarnessBackend(backend)
	if !isHarness {
		if spec != nil {
			return errors.New("harness-not-allowed-for-builtin: harness spec requires backend harness:<id>")
		}
		return nil
	}
	if spec == nil {
		return errors.New("missing-harness-spec: harness:<id> backend requires a harness descriptor")
	}
	if !proto.ValidHarnessID(spec.ID) || string(backend) != proto.HarnessBackendPrefix+spec.ID {
		return fmt.Errorf("invalid-harness-id: spec id %q must match backend %s", spec.ID, backend)
	}
	switch spec.Protocol {
	case proto.HarnessProtocolACP, proto.HarnessProtocolNDJSON, proto.HarnessProtocolText:
	default:
		return fmt.Errorf("invalid-harness-protocol: %q", spec.Protocol)
	}
	if !validHarnessExecutable(spec.Executable) {
		return fmt.Errorf("invalid-harness-executable: %q", spec.Executable)
	}
	if !validHarnessArgList(spec.Args) || !validHarnessArgList(spec.PrintArgs) {
		return errors.New("invalid-harness-args: exceeds bounds or contains control characters")
	}
	for _, fl := range []string{spec.ModelFlag, spec.EffortFlag, spec.SessionFlag, spec.PromptFlag} {
		if fl != "" && !validHarnessFlag(fl) {
			return fmt.Errorf("invalid-harness-flag: %q", fl)
		}
	}
	switch spec.PromptMode {
	case "", "acp", "arg", "stdin", "interactive":
	default:
		return fmt.Errorf("invalid-harness-prompt-mode: %q", spec.PromptMode)
	}
	if len(spec.Env) > maxHarnessEnvKeys {
		return errors.New("invalid-harness-env: too many environment variables")
	}
	for k, v := range spec.Env {
		if !validEnvKey(k) || strings.ContainsRune(v, 0) {
			return fmt.Errorf("invalid-harness-env: unsafe key %q", k)
		}
		if isProtectedContainerEnv(k) || isProtectedBareHostManagedKey(k) || isSecretEnvKey(k) {
			return fmt.Errorf("forbidden-harness-env: %q cannot be set in harness env (I10)", k)
		}
	}
	return nil
}

func resolveHarnessArgv(p proto.AgentStartParams, backend proto.BackendName) ([]string, error) {
	if err := ValidateHarnessSpec(p.Harness, backend); err != nil {
		return nil, err
	}
	if strings.TrimSpace(p.PermissionMode) == PermissionReadOnly {
		return nil, fmt.Errorf("permission-mode-unsupported: read_only cannot be mechanically enforced for %s", backend)
	}
	spec := p.Harness
	base := spec.Args
	if p.Prompt != "" && spec.Protocol != proto.HarnessProtocolACP && len(spec.PrintArgs) > 0 {
		base = spec.PrintArgs
	}
	args := make([]string, 0, 1+len(base)+10)
	args = append(args, spec.Executable)
	args = append(args, base...)
	if p.Model != "" && spec.ModelFlag != "" {
		args = append(args, spec.ModelFlag, p.Model)
	}
	if p.ReasoningEffort != "" && spec.EffortFlag != "" {
		args = append(args, spec.EffortFlag, p.ReasoningEffort)
	}
	if p.NativeSessionID != "" && spec.SessionFlag != "" {
		args = append(args, spec.SessionFlag, p.NativeSessionID)
	}
	if p.Prompt != "" && spec.Protocol != proto.HarnessProtocolACP {
		mode := spec.PromptMode
		if mode == "" {
			mode = "arg"
		}
		if mode == "arg" && !promptExceedsArgvLimit(p) {
			if spec.PromptFlag != "" {
				args = append(args, spec.PromptFlag, p.Prompt)
			} else {
				args = append(args, "--", p.Prompt)
			}
		}
	}
	return args, nil
}

func resolvePromptDelivery(p proto.AgentStartParams, backend proto.BackendName, protocol runProtocol) (oneShot, promptInArgv, largePromptStdin bool) {
	if len(p.Argv) > 0 || p.Prompt == "" || backend == proto.BackendDsh || protocol == protocolACP {
		return false, false, false
	}
	if p.Harness != nil {
		switch p.Harness.PromptMode {
		case "interactive", "acp":
			return false, false, false
		case "stdin":
			return true, false, true
		default:
			if promptExceedsArgvLimit(p) {
				return true, false, true
			}
			return true, true, false
		}
	}
	if promptExceedsArgvLimit(p) {
		return true, false, true
	}
	return true, true, false
}

func formatACPInitialPrompt(sessionID, prompt string) (string, bool) {
	if sessionID == "" || prompt == "" {
		return "", false
	}
	raw, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      "acp-prompt-initial",
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": sessionID,
			"prompt":    []map[string]any{{"type": "text", "text": prompt}},
		},
	})
	if err != nil {
		return "", false
	}
	return string(raw) + "\n", true
}
