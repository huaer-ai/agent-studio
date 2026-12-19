package rws

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestR5DialRejectsControlCharsInUpgradeHeaders(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.Error(w, "should not be contacted", http.StatusForbidden)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/agent-studio/daemon-ws"
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	badValues := []string{
		"ok\r\nX-Injected: evil",
		"ok\nX-Injected: evil",
		"ok\revil",
		"ok\x00evil",
		"ok\x7fevil",
		"ok\tevil",
	}
	for _, bad := range badValues {
		cases := []struct {
			name string
			cfg  Config
		}{
			{"token", Config{URL: wsURL, Token: bad}},
			{"host_id", Config{URL: wsURL, HostID: bad}},
			{"arch", Config{URL: wsURL, Arch: bad}},
			{"daemon_sha", Config{URL: wsURL, DaemonSHA: bad}},
		}
		for _, tc := range cases {
			conn, err := Dial(ctx, tc.cfg)
			if err == nil {
				_ = conn.Close()
				t.Fatalf("Dial(%s=%q) succeeded, want control-character rejection", tc.name, bad)
			}
			if !strings.Contains(err.Error(), "invalid ws header") {
				t.Fatalf("Dial(%s=%q) unexpected error: %v", tc.name, bad, err)
			}
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("Dial contacted remote server %d times despite invalid header values", hits.Load())
	}
}
