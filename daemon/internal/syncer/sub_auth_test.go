package syncer

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestSyncSubscriptionTokensAgyProjectionAndRevoke(t *testing.T) {
	managedDir := t.TempDir()
	s := New(managedDir)
	exp := time.Now().Add(45 * time.Minute).Unix()
	if err := s.SyncSubscriptionTokens(map[string]proto.SubscriptionTokenProjection{
		"agy": {
			AccessToken: "ya29.short-lived-1",
			TokenType:   "Bearer",
			ExpiresAt:   exp,
			Email:       "dev@example.com",
			AuthMethod:  "oauth-personal",
		},
	}); err != nil {
		t.Fatalf("SyncSubscriptionTokens failed: %v", err)
	}
	tokPath := AgyProjectedTokenPath(managedDir)
	raw, err := os.ReadFile(tokPath)
	if err != nil {
		t.Fatalf("read projected agy token failed: %v", err)
	}
	if strings.Contains(string(raw), "refresh_token") {
		t.Fatalf("projected agy token must NEVER contain refresh_token: %s", string(raw))
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	tokObj := parsed["token"].(map[string]any)
	if tokObj["access_token"] != "ya29.short-lived-1" {
		t.Fatalf("unexpected access_token: %v", tokObj["access_token"])
	}
	if parsed["id_token_email"] != "dev@example.com" {
		t.Fatalf("unexpected email: %v", parsed["id_token_email"])
	}

	// Atomic rotation updates token in-place.
	if err := s.SyncSubscriptionTokens(map[string]proto.SubscriptionTokenProjection{
		"agy:default": {AccessToken: "ya29.short-lived-2", ExpiresAt: exp + 600},
	}); err != nil {
		t.Fatalf("rotation failed: %v", err)
	}
	raw2, _ := os.ReadFile(tokPath)
	if !strings.Contains(string(raw2), "ya29.short-lived-2") {
		t.Fatalf("expected rotated token, got %s", string(raw2))
	}

	// Empty map removes projected token immediately (revocation).
	if err := s.SyncSubscriptionTokens(nil); err != nil {
		t.Fatalf("revoke failed: %v", err)
	}
	if _, err := os.Lstat(tokPath); !os.IsNotExist(err) {
		t.Fatalf("expected projected token removed after revoke, err=%v", err)
	}
}
