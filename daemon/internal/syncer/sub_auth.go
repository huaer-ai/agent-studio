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

// AgyProjectedTokenPath returns the host path inside managedDir holding the stripped
// short-lived Antigravity OAuth access token (mounted :ro at /etc/agent-studio/managed inside sandboxes).
func AgyProjectedTokenPath(managedDir string) string {
	return filepath.Join(managedDir, "runtime-auth", "agy", "antigravity-oauth-token")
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
// (never refresh_token) into <managedDir>/runtime-auth/agy/antigravity-oauth-token, or removes it on revoke.
func (s *Syncer) SyncSubscriptionTokens(tokens map[string]proto.SubscriptionTokenProjection) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(s.managedDir) == "" {
		return nil
	}
	targetPath := AgyProjectedTokenPath(s.managedDir)
	proj, ok := lookupAgyProjection(tokens)
	if !ok {
		if err := os.Remove(targetPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("revoke projected agy token: %w", err)
		}
		return nil
	}

	dirMode := s.effectiveDirMode()
	fileMode := os.FileMode(0o600)
	if dirMode == 0o750 {
		fileMode = 0o640
	}
	if err := ensureDirMode(filepath.Dir(targetPath), dirMode); err != nil {
		return fmt.Errorf("prepare managed agy runtime-auth dir: %w", err)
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
