package runner

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

const containerManagedRoot = "/etc/agent-studio/managed"
const containerCodexHome = "/var/lib/agent-studio/state/.codex"

type managedManifestPlugin struct {
	Name      string `json:"name"`
	Backend   string `json:"backend,omitempty"`
	LocalPath string `json:"local_path,omitempty"`
	Enabled   bool   `json:"enabled"`
}

func loadManagedManifestPlugins(managedDir string) []managedManifestPlugin {
	if managedDir == "" {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(managedDir, "manifest.json"))
	if err != nil {
		return nil
	}
	var doc struct {
		Plugins []managedManifestPlugin `json:"plugins,omitempty"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil
	}
	return doc.Plugins
}

func atomicSymlink(target, linkPath string) error {
	if cur, err := os.Readlink(linkPath); err == nil && cur == target {
		return nil
	}
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return err
	}
	tmpLink := filepath.Join(filepath.Dir(linkPath), ".link-"+hex.EncodeToString(buf[:]))
	if err := os.Symlink(target, tmpLink); err != nil {
		return err
	}
	if err := os.Rename(tmpLink, linkPath); err != nil {
		_ = os.Remove(tmpLink)
		return err
	}
	return nil
}

// ensureManagedCodexHome returns a writable CODEX_HOME directory whose config.toml links to
// the generated non-secret managed Codex projection, without mutating the user's ~/.codex
// and without forcing Codex to write session state into the read-only managedDir mount.
func ensureManagedCodexHome(managedDir string, inContainer bool) (string, error) {
	if managedDir == "" {
		return "", nil
	}
	hostCfg := filepath.Join(managedDir, "backends", "codex", "config.toml")
	if _, err := os.Stat(hostCfg); err != nil {
		return "", nil
	}
	if inContainer {
		return containerCodexHome, nil
	}
	absCfg, err := filepath.Abs(hostCfg)
	if err != nil {
		absCfg = hostCfg
	}
	codexHome := filepath.Join(filepath.Dir(filepath.Clean(managedDir)), "runtime", "codex-home")
	if err := os.MkdirAll(codexHome, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(codexHome, 0o700); err != nil {
		return "", err
	}
	if err := atomicSymlink(absCfg, filepath.Join(codexHome, "config.toml")); err != nil {
		return "", err
	}
	return codexHome, nil
}

func managedClaudeSettingsPath(managedDir string, inContainer bool) string {
	if managedDir == "" {
		return ""
	}
	hostPath := filepath.Join(managedDir, "backends", "claude-code", "settings.json")
	if _, err := os.Stat(hostPath); err != nil {
		return ""
	}
	if inContainer {
		return containerManagedRoot + "/backends/claude-code/settings.json"
	}
	return hostPath
}

// claudeManagedFlags returns the native Claude Code CLI flags (--settings and repeatable --plugin-dir)
// required for Claude 2.1.x to honor managed enabledPlugins switches and discover synced local Git plugins.
func claudeManagedFlags(managedDir string, inContainer bool) []string {
	if managedDir == "" {
		return nil
	}
	var flags []string
	if settingsPath := managedClaudeSettingsPath(managedDir, inContainer); settingsPath != "" {
		flags = append(flags, "--settings", settingsPath)
	}
	seen := make(map[string]struct{})
	const prefix = containerManagedRoot + "/"
	for _, pl := range loadManagedManifestPlugins(managedDir) {
		if !pl.Enabled || pl.LocalPath == "" {
			continue
		}
		if pl.Backend != "" && proto.NormalizeBackend(proto.BackendName(pl.Backend)) != proto.BackendClaudeCode {
			continue
		}
		if !strings.HasPrefix(pl.LocalPath, prefix) {
			continue
		}
		rel := strings.TrimPrefix(pl.LocalPath, prefix)
		hostPluginDir := filepath.Join(managedDir, filepath.FromSlash(rel))
		if st, err := os.Stat(hostPluginDir); err != nil || !st.IsDir() {
			continue
		}
		effective := hostPluginDir
		if inContainer {
			effective = pl.LocalPath
		}
		if _, dup := seen[effective]; dup {
			continue
		}
		seen[effective] = struct{}{}
		flags = append(flags, "--plugin-dir", effective)
	}
	return flags
}
