package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

const agyTokenExpirySkew = 15 * time.Second

// SandboxAgySetupFunc projects the read-only managed Antigravity short-lived token into a sandbox state dir.
type SandboxAgySetupFunc func(ctx context.Context, envID string) error

// HasSubTokenFunc reports whether the Host Daemon holds an active centrally pushed OAuth token for route.
type HasSubTokenFunc func(route string) bool

type launchSubOpts struct {
	sandboxAgySetup   SandboxAgySetupFunc
	hasSubToken       HasSubTokenFunc
	readOnlyContainer bool
}

func validateProjectedAgyToken(managedDir string, now time.Time) (string, error) {
	if strings.TrimSpace(managedDir) == "" {
		return "", errors.New("subscription-auth-missing:agy: no centrally synced Antigravity short-lived token available")
	}
	tokPath := syncer.AgyProjectedTokenPath(managedDir)
	raw, err := os.ReadFile(tokPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", errors.New("subscription-auth-missing:agy: no centrally synced Antigravity short-lived token available")
		}
		return "", fmt.Errorf("subscription-auth-missing:agy: %w", err)
	}
	var doc struct {
		Token struct {
			AccessToken string `json:"access_token"`
			Expiry      string `json:"expiry"`
		} `json:"token"`
	}
	if json.Unmarshal(raw, &doc) != nil || strings.TrimSpace(doc.Token.AccessToken) == "" {
		return "", errors.New("subscription-auth-invalid:agy: projected Antigravity token file is invalid")
	}
	if expRaw := strings.TrimSpace(doc.Token.Expiry); expRaw != "" {
		if exp, pErr := time.Parse(time.RFC3339, expRaw); pErr == nil && !exp.After(now.Add(agyTokenExpirySkew)) {
			return "", errors.New("subscription-token-expired:agy: Antigravity short-lived token expired; refresh subscription")
		}
	}
	return tokPath, nil
}

func prepareSandboxAgyAuth(ctx context.Context, managedDir, envID string, setup SandboxAgySetupFunc) error {
	if _, err := validateProjectedAgyToken(managedDir, time.Now()); err != nil {
		return err
	}
	if setup != nil && strings.TrimSpace(envID) != "" {
		return setup(ctx, envID)
	}
	return nil
}

func prepareBareHostAgySubEnv(out map[string]string, managedDir string, explicitEnv map[string]string) error {
	if strings.TrimSpace(managedDir) == "" {
		return nil
	}
	tokPath := syncer.AgyProjectedTokenPath(managedDir)
	if _, err := os.Stat(tokPath); err != nil {
		return nil
	}
	if _, err := validateProjectedAgyToken(managedDir, time.Now()); err != nil {
		return err
	}
	if _, overridden := explicitEnv["HOME"]; overridden {
		return nil
	}
	agyHome := filepath.Join(filepath.Dir(filepath.Clean(managedDir)), "runtime", "agy-home")
	cliDir := filepath.Join(agyHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		return err
	}
	linkPath := filepath.Join(cliDir, "antigravity-oauth-token")
	if cur, err := os.Readlink(linkPath); err != nil || cur != tokPath {
		// D-REL-05: Atomic temp symlink + rename avoids concurrent bare-host EEXIST/ENOENT races.
		tmpLink := fmt.Sprintf("%s.tmp-%d-%d", linkPath, os.Getpid(), time.Now().UnixNano())
		if err := os.Symlink(tokPath, tmpLink); err != nil {
			return err
		}
		if err := os.Rename(tmpLink, linkPath); err != nil {
			_ = os.Remove(tmpLink)
			if cur2, rerr := os.Readlink(linkPath); rerr != nil || cur2 != tokPath {
				return err
			}
		}
	}
	out["HOME"] = agyHome
	if _, hasGitCfg := explicitEnv["GIT_CONFIG_GLOBAL"]; !hasGitCfg && strings.TrimSpace(os.Getenv("GIT_CONFIG_GLOBAL")) == "" {
		if realHome := strings.TrimSpace(os.Getenv("HOME")); realHome != "" {
			gitCfg := filepath.Join(realHome, ".gitconfig")
			if st, err := os.Stat(gitCfg); err == nil && !st.IsDir() {
				out["GIT_CONFIG_GLOBAL"] = gitCfg
			}
		}
	}
	return nil
}

func applyBareHostSubAuth(
	out map[string]string,
	managedDir string,
	backend proto.BackendName,
	selectedRoute string,
	hostGW HostGatewayFunc,
	hasSubToken HasSubTokenFunc,
	explicitEnv map[string]string,
) (bool, error) {
	if !isSubscriptionRoute(selectedRoute) {
		return false, nil
	}
	if (backend == proto.BackendClaudeCode || backend == proto.BackendCodex) && hasSubToken != nil && hasSubToken(selectedRoute) && hostGW != nil {
		baseURL, token := hostGW()
		baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
		if baseURL != "" && token != "" {
			if backend == proto.BackendClaudeCode {
				out["ANTHROPIC_BASE_URL"] = baseURL + "/_llm/" + selectedRoute
				out["ANTHROPIC_API_KEY"] = token
			} else {
				out["OPENAI_BASE_URL"] = baseURL + "/_llm/" + selectedRoute
				out["OPENAI_API_KEY"] = token
			}
			appendLoopbackNoProxy(out, explicitEnv)
			return true, nil
		}
	}
	if backend == proto.BackendAgy {
		if err := prepareBareHostAgySubEnv(out, managedDir, explicitEnv); err != nil {
			return true, err
		}
		return true, nil
	}
	applyBareHostSubscriptionAuthEnv(out, managedDir, backend, selectedRoute, explicitEnv)
	return true, nil
}

func codexHostLoopbackSubscriptionFlags(route, baseURL string) []string {
	cleanBase := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if cleanBase == "" || !strings.HasPrefix(route, "__sub_codex") {
		return nil
	}
	return []string{
		"-c", "model_provider=" + syncer.QuoteTOMLString(codexSubscriptionProviderID),
		"-c", "model_providers." + codexSubscriptionProviderID + `.name="subscription"`,
		"-c", "model_providers." + codexSubscriptionProviderID + ".base_url=" + syncer.QuoteTOMLString(cleanBase+"/_llm/"+route),
		"-c", "model_providers." + codexSubscriptionProviderID + `.wire_api="responses"`,
		"-c", "model_providers." + codexSubscriptionProviderID + `.env_key="OPENAI_API_KEY"`,
	}
}

// enforceContainerGuard verifies managed container ownership, --network none, egress mount,
// and forces read_only permission mode on :ro Verifier containers (DAEMON-SEC-02/03).
func (s *Supervisor) enforceContainerGuard(ctx context.Context, launchParams *proto.AgentStartParams) (bool, error) {
	if launchParams.ContainerID == "" || s.containerGuard == nil {
		return false, nil
	}
	ro, err := s.containerGuard(ctx, launchParams.ContainerID, launchParams.EnvID)
	if err != nil {
		return false, err
	}
	if ro {
		if strings.TrimSpace(launchParams.PermissionMode) == "" {
			launchParams.PermissionMode = PermissionReadOnly
		} else if strings.TrimSpace(launchParams.PermissionMode) != PermissionReadOnly {
			return false, fmt.Errorf("verifier-permission-mode-forbidden: read-only verifier container requires permission_mode=read_only")
		}
	}
	return ro, nil
}
