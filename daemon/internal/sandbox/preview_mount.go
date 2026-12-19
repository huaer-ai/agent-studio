package sandbox

import (
	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
)

// WithPreviewHooks wires the host Preview Manager into sandbox create & remove lifecycle (M5-D1, I10).
// prepareDir creates & listens on the per-env preview.sock before `docker run`;
// onRemove tears down the listener and active streams immediately when the container is removed.
func (m *Manager) WithPreviewHooks(prepareDir func(envID string) (string, error), onRemove func(envID string)) *Manager {
	m.previewPrepare = prepareDir
	m.previewRemove = onRemove
	return m
}

func (m *Manager) previewMountArgs(envID string) []string {
	if m.previewPrepare == nil || m.stateRoot == "" {
		return nil
	}
	previewDir, _ := preview.PreviewDirFor(m.stateRoot, envID)
	return []string{
		"-v", previewDir + ":" + preview.ContainerPreviewDir + ":ro",
		"-e", "AGENT_STUDIO_PREVIEW_SOCK=" + preview.ContainerPreviewSocket,
	}
}
