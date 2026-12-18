package sandbox

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// sandboxListFormat queries each managed label directly via Docker's per-label template helper
// so arbitrary OCI image labels or commas inside owner values can never spoof agent-studio.* metadata (#215).
const sandboxListFormat = `{"id":{{json .ID}},"state":{{json .State}},"env_id":{{json (.Label "agent-studio.env_id")}},"owner":{{json (.Label "agent-studio.owner")}},"generation":{{json (.Label "agent-studio.generation")}}}`

// List enumerates all Docker containers labeled agent-studio.managed=true using explicit per-label JSON output (#58, #215, Q3=B, E12).
func (m *Manager) List(ctx context.Context) (proto.SandboxListResult, error) {
	host, _ := m.resolveDockerHost(ctx)
	out, stderr, err := m.runner.Run(
		ctx,
		m.dockerBin,
		m.dockerArgs(host, "",
			"ps", "-a",
			"--filter", "label=agent-studio.managed=true",
			"--format", sandboxListFormat,
		)...,
	)
	if err != nil {
		return proto.SandboxListResult{}, fmt.Errorf("docker ps failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	entries := make([]proto.SandboxListEntry, 0)
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if entry, ok := parseSandboxListLine(line); ok {
			entries = append(entries, entry)
		}
	}
	return proto.SandboxListResult{Containers: entries}, nil
}

func parseSandboxListLine(line string) (proto.SandboxListEntry, bool) {
	if strings.HasPrefix(line, "{") {
		var raw map[string]json.RawMessage
		if json.Unmarshal([]byte(line), &raw) == nil {
			if _, hasLowerID := raw["id"]; hasLowerID {
				var doc struct {
					ID         string `json:"id"`
					State      string `json:"state"`
					EnvID      string `json:"env_id"`
					Owner      string `json:"owner"`
					Generation string `json:"generation"`
				}
				if json.Unmarshal([]byte(line), &doc) == nil && strings.TrimSpace(doc.ID) != "" {
					status := strings.TrimSpace(doc.State)
					entry := proto.SandboxListEntry{
						ContainerID: strings.TrimSpace(doc.ID),
						EnvID:       strings.TrimSpace(doc.EnvID),
						Running:     strings.EqualFold(status, "running"),
						Status:      status,
						Owner:       strings.TrimSpace(doc.Owner),
					}
					if gen, parseErr := strconv.Atoi(strings.TrimSpace(doc.Generation)); parseErr == nil {
						entry.Generation = gen
					}
					return entry, true
				}
			} else if _, hasUpperID := raw["ID"]; hasUpperID {
				// Backward-compatible fallback for legacy fake-docker unit tests returning {{json .}}.
				var doc struct {
					ID     string `json:"ID"`
					State  string `json:"State"`
					Labels string `json:"Labels"`
				}
				if json.Unmarshal([]byte(line), &doc) == nil && strings.TrimSpace(doc.ID) != "" {
					labels := parseDockerLabelsCSV(doc.Labels)
					status := strings.TrimSpace(doc.State)
					entry := proto.SandboxListEntry{
						ContainerID: strings.TrimSpace(doc.ID),
						EnvID:       labels["agent-studio.env_id"],
						Running:     strings.EqualFold(status, "running"),
						Status:      status,
						Owner:       labels["agent-studio.owner"],
					}
					if gen, parseErr := strconv.Atoi(labels["agent-studio.generation"]); parseErr == nil {
						entry.Generation = gen
					}
					return entry, true
				}
			}
		}
	}
	parts := strings.Split(line, "|")
	if len(parts) < 3 {
		return proto.SandboxListEntry{}, false
	}
	status := strings.TrimSpace(parts[2])
	entry := proto.SandboxListEntry{
		ContainerID: strings.TrimSpace(parts[0]),
		EnvID:       strings.TrimSpace(parts[1]),
		Running:     strings.EqualFold(status, "running"),
		Status:      status,
	}
	if len(parts) >= 4 {
		entry.Owner = strings.TrimSpace(parts[3])
	}
	if len(parts) >= 5 {
		if gen, parseErr := strconv.Atoi(strings.TrimSpace(parts[4])); parseErr == nil {
			entry.Generation = gen
		}
	}
	return entry, true
}

func parseDockerLabelsCSV(raw string) map[string]string {
	out := make(map[string]string)
	for _, pair := range strings.Split(raw, ",") {
		if k, v, ok := strings.Cut(pair, "="); ok {
			out[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return out
}
