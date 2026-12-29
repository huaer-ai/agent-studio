// Package preview implements Phase B · M5 zero-hole sandbox & bare-host port preview tunneling (I10, N2).
// Zero third-party dependencies; strictly pure Go stdlib.
package preview

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	// MinPreviewPort is the lowest non-privileged application port permitted for preview forwarding.
	MinPreviewPort = 1024
	// MaxPreviewPort is the highest TCP port number.
	MaxPreviewPort = 65535
	// DefaultEgressBridgePort is the container PID 1 uds-bridge port that MUST NEVER be reachable via preview.
	DefaultEgressBridgePort = 18080
)

var (
	// ErrPortForbidden indicates a disallowed preview target port (e.g. privileged port, 18080, or host gateway port).
	ErrPortForbidden = errors.New("preview-port-forbidden")
	// ErrPortUnreachable indicates nothing accepted a TCP connection on 127.0.0.1:<port>.
	ErrPortUnreachable = errors.New("preview-port-unreachable")
	// ErrBridgeUnsupported indicates a sandbox container has not established a reverse preview.sock bridge (legacy image).
	ErrBridgeUnsupported = errors.New("preview-bridge-unsupported")
	// ErrQuotaExceeded indicates concurrent stream limits on the preview channel or session were exceeded.
	ErrQuotaExceeded = errors.New("preview-quota-exceeded")
	// ErrRequiresReverseWS indicates the host daemon is not running in Reverse WebSocket mode.
	ErrRequiresReverseWS = errors.New("preview-requires-reverse-ws")
)

var defaultInfraBlockedPorts = map[int]struct{}{
	2375:  {}, // Docker unencrypted TCP API
	2376:  {}, // Docker TLS TCP API
	3306:  {}, // MySQL
	5432:  {}, // PostgreSQL
	6379:  {}, // Redis
	9200:  {}, // Elasticsearch
	11211: {}, // Memcached
	18080: {}, // Sandbox Egress UDS bridge
	18081: {}, // Auxiliary Egress / admin bridge
	27017: {}, // MongoDB
}

// ValidatePreviewPort enforces the hard M5 security boundary against EgressGateway / loopback bounce attacks:
// only non-privileged TCP ports (1024..65535) are permitted, and 18080, common host infrastructure ports,
// plus any explicitly supplied daemon/gateway/dsh loopback ports are unconditionally rejected (DAEMON-SEC-11).
func ValidatePreviewPort(port int, extraBlocked ...int) error {
	if port < MinPreviewPort || port > MaxPreviewPort {
		return fmt.Errorf("%w: port %d outside allowed range %d..%d", ErrPortForbidden, port, MinPreviewPort, MaxPreviewPort)
	}
	if port == DefaultEgressBridgePort {
		return fmt.Errorf("%w: port %d is reserved for sandbox egress bridge", ErrPortForbidden, port)
	}
	if _, infra := defaultInfraBlockedPorts[port]; infra {
		return fmt.Errorf("%w: port %d is reserved infrastructure port", ErrPortForbidden, port)
	}
	for _, blocked := range extraBlocked {
		if blocked > 0 && port == blocked {
			return fmt.Errorf("%w: port %d is reserved by host infrastructure", ErrPortForbidden, port)
		}
	}
	return nil
}

// ExtractPort parses a TCP port number from a host:port address or http(s)/ws(s) URL. Returns 0 if absent/invalid.
func ExtractPort(raw string) int {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	if strings.Contains(s, "://") {
		u, err := url.Parse(s)
		if err != nil {
			return 0
		}
		p, err := strconv.Atoi(u.Port())
		if err != nil || p < 1 || p > MaxPreviewPort {
			return 0
		}
		return p
	}
	_, portStr, err := net.SplitHostPort(s)
	if err != nil {
		return 0
	}
	p, err := strconv.Atoi(portStr)
	if err != nil || p < 1 || p > MaxPreviewPort {
		return 0
	}
	return p
}

// ExtractLoopbackPort returns the port from a URL or host:port ONLY when the host resolves to a loopback literal.
func ExtractLoopbackPort(raw string) int {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	var host string
	if strings.Contains(s, "://") {
		u, err := url.Parse(s)
		if err != nil {
			return 0
		}
		host = u.Hostname()
	} else {
		h, _, err := net.SplitHostPort(s)
		if err != nil {
			return 0
		}
		host = h
	}
	host = strings.TrimRight(strings.ToLower(strings.Trim(host, "[]")), ".")
	isLoopback := host == "localhost" || strings.HasSuffix(host, ".localhost")
	if !isLoopback {
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			isLoopback = true
		}
	}
	if !isLoopback {
		return 0
	}
	return ExtractPort(s)
}

// PreviewDirFor returns the deterministic per-env host directory holding preview.sock.
// Prefers <stateRoot>/sandboxes/<envID>/preview, falling back to a short deterministic path under os.TempDir()
// whenever the full socket path would approach Linux's 108-byte sockaddr_un.sun_path limit.
func PreviewDirFor(stateRoot, envID string) (dirPath string, usesTempDir bool) {
	preferred := filepath.Join(stateRoot, "sandboxes", envID, "preview")
	if len(filepath.Join(preferred, "preview.sock")) < 100 {
		return preferred, false
	}
	sum := sha256.Sum256([]byte(filepath.Clean(stateRoot) + "|" + envID))
	short := hex.EncodeToString(sum[:8])
	return filepath.Join(os.TempDir(), "as-pv-"+short), true
}
