package runner

import (
	"encoding/json"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type acpConfigOption struct {
	ID           string
	Category     string
	CurrentValue string
}

func normalizeACPEffortValue(v string) string {
	s := strings.TrimSpace(v)
	if strings.EqualFold(s, "default") {
		return ""
	}
	return s
}

func findACPConfigOption(opts []acpConfigOption, id, category string) (acpConfigOption, bool) {
	for _, opt := range opts {
		if (id != "" && opt.ID == id) || (category != "" && opt.Category == category) {
			return opt, true
		}
	}
	return acpConfigOption{}, false
}

func (r *ManagedProcess) updateACPConfigOptionsLocked(opts []acpConfigOption) {
	if opt, ok := findACPConfigOption(opts, "model", "model"); ok && opt.ID != "" {
		r.acpModelConfigID = opt.ID
		r.acpModelAdvertised = true
	}
	if opt, ok := findACPConfigOption(opts, "effort", "thought_level"); ok && opt.ID != "" {
		r.acpEffortConfigID = opt.ID
	}
}

func (r *ManagedProcess) applyACPModelValueLocked(managedDir, curModel string) string {
	if curModel == "" {
		return r.model
	}
	r.model = curModel
	if managedDir != "" {
		models := loadManagedModels(managedDir)
		if r.backend != proto.BackendOpencode && r.providerRoute != "" {
			if entry, ok := models[r.providerRoute]; ok && modelEntryHasID(entry.Models, curModel) {
				return r.model
			}
		}
		if prefix, bare, hasSlash := strings.Cut(curModel, "/"); hasSlash && prefix != "" && bare != "" {
			if entry, ok := models[prefix]; ok && backendCompatibleAPI(r.backend, entry.API) {
				r.providerRoute = prefix
				return r.model
			}
			// OpenCode qualifies every model with "<provider>/": an unknown provider prefix (e.g. "local-native/third")
			// means the session is on an unmanaged external provider, NOT the profile's default managed route.
			if r.backend == proto.BackendOpencode {
				r.providerRoute = ""
				return r.model
			}
		}
		if r.providerRoute != "" {
			return r.model
		}
		if resolvedRoute, _, _, _, err := selectModelRoute(managedDir, r.backend, curModel, ""); err == nil && resolvedRoute != "" {
			r.providerRoute = resolvedRoute
			return r.model
		}
		if len(models) > 0 {
			return r.model
		}
	}
	if idx := strings.IndexByte(curModel, '/'); idx > 0 {
		r.providerRoute = curModel[:idx]
	}
	return r.model
}

func (r *ManagedProcess) extractACPModelFromAckLocked(ack switchAck) string {
	if ack.currentModel != "" {
		return ack.currentModel
	}
	if ack.hasConfigOpts {
		if opt, ok := findACPConfigOption(ack.configOptions, r.acpModelConfigID, "model"); ok && opt.CurrentValue != "" {
			return opt.CurrentValue
		}
	}
	return ""
}

func (r *ManagedProcess) applyACPModelFromAckLocked(managedDir string, ack switchAck) string {
	return r.applyACPModelValueLocked(managedDir, r.extractACPModelFromAckLocked(ack))
}

func resolvePostModelACPEffort(ack switchAck, effortConfigID, prevEffort string, modelChanged bool) string {
	if ack.hasConfigOpts {
		if opt, ok := findACPConfigOption(ack.configOptions, effortConfigID, "thought_level"); ok {
			return normalizeACPEffortValue(opt.CurrentValue)
		}
		return ""
	}
	if modelChanged {
		return ""
	}
	return normalizeACPEffortValue(prevEffort)
}

func formatSwitchModelPayload(backend proto.BackendName, reqID, sessionID, model, effort string) []byte {
	switch backend {
	case proto.BackendClaudeCode:
		b, _ := json.Marshal(map[string]any{
			"type":       "control_request",
			"request_id": reqID,
			"request": map[string]any{
				"subtype": "set_model",
				"model":   model,
			},
		})
		return b
	case proto.BackendAgy, proto.BackendOpencode:
		return formatACPSetConfigOptionPayload(reqID, sessionID, "model", model)
	default:
		b, _ := json.Marshal(map[string]any{
			"type":             "switch_model",
			"request_id":       reqID,
			"model":            model,
			"reasoning_effort": effort,
		})
		return b
	}
}

func formatLegacyACPSetModelPayload(reqID, sessionID, model string) []byte {
	b, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      reqID,
		"method":  "session/set_model",
		"params": map[string]any{
			"sessionId": sessionID,
			"modelId":   model,
		},
	})
	return b
}

func formatACPSetConfigOptionPayload(reqID, sessionID, configID, value string) []byte {
	b, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      reqID,
		"method":  "session/set_config_option",
		"params": map[string]any{
			"sessionId": sessionID,
			"configId":  configID,
			"value":     value,
		},
	})
	return b
}
