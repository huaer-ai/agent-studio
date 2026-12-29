package syncer

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type projectedAgyTokenInner struct {
	AccessToken string `json:"access_token"`
	TokenType   string `json:"token_type"`
	ExpiresIn   int64  `json:"expires_in"`
	Expiry      string `json:"expiry"`
}

// projectedAgyTokenFile intentionally omits refresh_token so --network none sandboxes
// only ever see a short-lived read-only access_token under /etc/agent-studio/managed.
type projectedAgyTokenFile struct {
	AuthMethod   string                 `json:"auth_method"`
	IDTokenEmail string                 `json:"id_token_email,omitempty"`
	Token        projectedAgyTokenInner `json:"token"`
}

// AgyProjectedTokenPath returns the host-private path OUTSIDE managedDir holding the stripped
// short-lived Antigravity OAuth access token (never exposed under /etc/agent-studio/managed; DAEMON-SEC-01).
func AgyProjectedTokenPath(managedDir string) string {
	return filepath.Join(filepath.Dir(filepath.Clean(managedDir)), "runtime-auth-private", "agy", "antigravity-oauth-token")
}

// AgyPrivateAuthDir returns the host-private directory holding the short-lived Antigravity OAuth token.
func AgyPrivateAuthDir(managedDir string) string {
	return filepath.Dir(AgyProjectedTokenPath(managedDir))
}

func legacySharedAgyTokenPath(managedDir string) string {
	return filepath.Join(managedDir, "runtime-auth", "agy", "antigravity-oauth-token")
}

// syncExistingPerEnvAgyProjections updates or removes ONLY already-projected per-sandbox agy token files
// under <stateRoot>/sandboxes/*/agy-auth/antigravity-oauth-token without ever creating tokens for non-agy sandboxes.
func syncExistingPerEnvAgyProjections(managedDir string, raw []byte, fileMode os.FileMode) error {
	stateRoot := filepath.Dir(filepath.Clean(managedDir))
	sandboxesDir := filepath.Join(stateRoot, "sandboxes")
	entries, err := os.ReadDir(sandboxesDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	var firstErr error
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		envTokenPath := filepath.Join(sandboxesDir, entry.Name(), "agy-auth", "antigravity-oauth-token")
		if _, stErr := os.Lstat(envTokenPath); stErr != nil {
			continue
		}
		if len(raw) == 0 {
			if rmErr := os.Remove(envTokenPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) && firstErr == nil {
				firstErr = rmErr
			}
			continue
		}
		if wErr := writeProjectedTokenAtomic(envTokenPath, raw, fileMode); wErr != nil && firstErr == nil {
			firstErr = wErr
		}
	}
	return firstErr
}

func writeProjectedTokenAtomic(targetPath string, raw []byte, fileMode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(targetPath), ".antigravity-oauth-token.tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err = tmp.Write(raw); err == nil {
		err = tmp.Chmod(fileMode)
	}
	if err == nil && syncerIsRoot() {
		_ = chownFileGroupFn(tmp, managedGroupID)
	}
	err = errors.Join(err, tmp.Close())
	if err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func lookupAgyProjection(tokens map[string]proto.SubscriptionTokenProjection) (proto.SubscriptionTokenProjection, bool) {
	for _, key := range []string{"agy:default", "agy", "__sub_agy"} {
		if p, ok := tokens[key]; ok && strings.TrimSpace(p.AccessToken) != "" {
			return p, true
		}
	}
	return proto.SubscriptionTokenProjection{}, false
}

// SyncSubscriptionTokens atomically writes ONLY the stripped short-lived Antigravity access_token
// (never refresh_token) into the private host path outside managedDir, purges any legacy shared path,
// and refreshes or revokes any existing per-sandbox agy projections (DAEMON-SEC-01).
func (s *Syncer) SyncSubscriptionTokens(tokens map[string]proto.SubscriptionTokenProjection) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(s.managedDir) == "" {
		return nil
	}
	// Purge legacy global path inside managedDir so upgraded daemons never leak tokens via /etc/agent-studio/managed.
	_ = os.Remove(legacySharedAgyTokenPath(s.managedDir))

	targetPath := AgyProjectedTokenPath(s.managedDir)
	proj, ok := lookupAgyProjection(tokens)
	if !ok {
		var err error
		if rmErr := os.Remove(targetPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			err = fmt.Errorf("revoke projected agy token: %w", rmErr)
		}
		if envErr := syncExistingPerEnvAgyProjections(s.managedDir, nil, 0o600); envErr != nil && err == nil {
			err = fmt.Errorf("revoke per-sandbox agy token: %w", envErr)
		}
		return err
	}

	dirMode := s.effectiveDirMode()
	fileMode := os.FileMode(0o600)
	if dirMode == 0o750 {
		fileMode = 0o640
	}
	if err := ensureDirMode(filepath.Dir(targetPath), dirMode); err != nil {
		return fmt.Errorf("prepare private agy runtime-auth dir: %w", err)
	}

	authMethod := strings.TrimSpace(proj.AuthMethod)
	if authMethod == "" {
		authMethod = "oauth-personal"
	}
	tokType := strings.TrimSpace(proj.TokenType)
	if tokType == "" {
		tokType = "Bearer"
	}
	expTime := time.Now().Add(55 * time.Minute).UTC()
	expIn := int64(3300)
	if proj.ExpiresAt > 0 {
		expTime = time.Unix(proj.ExpiresAt, 0).UTC()
		rem := int64(time.Until(expTime).Seconds())
		if rem < 1 {
			rem = 1
		}
		expIn = rem
	}
	doc := projectedAgyTokenFile{
		AuthMethod:   authMethod,
		IDTokenEmail: strings.TrimSpace(proj.Email),
		Token: projectedAgyTokenInner{
			AccessToken: strings.TrimSpace(proj.AccessToken),
			TokenType:   tokType,
			ExpiresIn:   expIn,
			Expiry:      expTime.Format(time.RFC3339),
		},
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')

	if err := writeProjectedTokenAtomic(targetPath, raw, fileMode); err != nil {
		return err
	}
	if err := syncExistingPerEnvAgyProjections(s.managedDir, raw, fileMode); err != nil {
		return fmt.Errorf("refresh per-sandbox agy token: %w", err)
	}
	return nil
}
