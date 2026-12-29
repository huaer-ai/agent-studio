// Host-side Preview Manager (M5-D1/D3/D4, I10, N2):
// Manages per-environment :ro preview.sock listeners (OS mount-level env_id isolation, zero container tokens)
// and bare-host 127.0.0.1 forwarding with hard gateway/dsh port blocks.
package preview

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/rws"
)

const (
	// ContainerPreviewDir is the dedicated read-only mountpoint inside --network none containers.
	ContainerPreviewDir = "/run/agent-studio-preview"
	// ContainerPreviewSocket is the container-side path to the host-mounted per-env preview UDS.
	ContainerPreviewSocket = "/run/agent-studio-preview/preview.sock"

	defaultChannelIdleTimeout = 60 * time.Second
	defaultMaxChannelStreams  = 64
	studioUnprivilegedGID     = 10001
)

var safeEnvIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)

type centralOpenMeta struct {
	EnvID string `json:"env_id"`
	Kind  string `json:"kind"`
	Port  int    `json:"port"`
}

// ChannelStatus describes the current state of the dedicated host<->central /agent-studio/preview-ws tunnel.
type ChannelStatus struct {
	Connected     bool            `json:"connected"`
	ActiveStreams int             `json:"active_streams"`
	EnvBridges    map[string]bool `json:"env_bridges"`
}

// ManagerConfig wires the host Preview Manager into daemon state, blocked loopback ports, and RWS credentials.
type ManagerConfig struct {
	StateRoot    string
	BlockedPorts func() []int
	RWSConfig    func() (rws.Config, bool)
	MaxStreams   int
}

type envEndpoint struct {
	envID       string
	dirPath     string
	sockPath    string
	usesTempDir bool
	ln          net.Listener
	ownInfo     os.FileInfo

	mu     sync.Mutex
	sess   *MuxSession
	closed bool
}

type envOpLock struct {
	mu   sync.Mutex
	refs int
}

// Manager coordinates per-sandbox preview.sock listeners, bare-host loopback dials, and /agent-studio/preview-ws.
type Manager struct {
	cfg    ManagerConfig
	ctx    context.Context
	cancel context.CancelFunc

	channelOpMu sync.Mutex
	mu          sync.Mutex
	envOpMu     map[string]*envOpLock
	envs        map[string]*envEndpoint
	envStreams  map[string]map[io.Closer]struct{}
	envGen      map[string]uint64
	channel     *MuxSession
	channelIdle time.Duration
	closed      bool
}

// NewManager creates a host-side Preview Manager bound to parent context.
func NewManager(parent context.Context, cfg ManagerConfig) *Manager {
	if cfg.MaxStreams <= 0 {
		cfg.MaxStreams = defaultMaxChannelStreams
	}
	ctx, cancel := context.WithCancel(parent)
	return &Manager{
		cfg:        cfg,
		ctx:        ctx,
		cancel:     cancel,
		envOpMu:    make(map[string]*envOpLock),
		envs:       make(map[string]*envEndpoint),
		envStreams: make(map[string]map[io.Closer]struct{}),
		envGen:     make(map[string]uint64),
	}
}

func (m *Manager) lockEnv(envID string) func() {
	m.mu.Lock()
	el := m.envOpMu[envID]
	if el == nil {
		el = &envOpLock{}
		m.envOpMu[envID] = el
	}
	el.refs++
	m.mu.Unlock()
	el.mu.Lock()
	return func() {
		el.mu.Unlock()
		m.mu.Lock()
		el.refs--
		if el.refs == 0 && m.envOpMu[envID] == el {
			delete(m.envOpMu, envID)
		}
		m.mu.Unlock()
	}
}

// EnsureEnvListener creates and starts the per-env preview.sock listener (auto-shortening if >100 bytes for Linux sockaddr_un).
// Returns the host directory path to bind-mount :ro into the sandbox container at ContainerPreviewDir.
func (m *Manager) EnsureEnvListener(envID string) (string, error) {
	if !safeEnvIDRe.MatchString(envID) {
		return "", errors.New("invalid env_id")
	}
	if m.cfg.StateRoot == "" {
		return "", errors.New("preview state root not configured")
	}
	unlock := m.lockEnv(envID)
	defer unlock()
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return "", errors.New("preview manager closed")
	}
	if existing, ok := m.envs[envID]; ok {
		m.mu.Unlock()
		return existing.dirPath, nil
	}
	m.mu.Unlock()

	dirMode := os.FileMode(0o700)
	sockMode := os.FileMode(0o600)
	if os.Geteuid() == 0 {
		dirMode = 0o750
		sockMode = 0o660
	}
	previewDir, usesTmp := PreviewDirFor(m.cfg.StateRoot, envID)
	if err := os.MkdirAll(previewDir, dirMode); err != nil {
		return "", err
	}
	// DAEMON-SEC-06: Refuse pre-created symlinks or foreign-owned directories in /tmp fallback before Chmod/Listen.
	if err := verifyPreviewDirOwner(previewDir); err != nil {
		return "", err
	}
	if err := os.Chmod(previewDir, dirMode); err != nil {
		return "", err
	}
	if os.Geteuid() == 0 {
		_ = os.Chown(previewDir, 0, studioUnprivilegedGID)
	}
	sockPath := filepath.Join(previewDir, "preview.sock")
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return "", err
	}
	if ul, ok := ln.(*net.UnixListener); ok {
		ul.SetUnlinkOnClose(false)
	}
	ownInfo, _ := os.Lstat(sockPath)
	if err := os.Chmod(sockPath, sockMode); err != nil {
		_ = ln.Close()
		if cur, lerr := os.Lstat(sockPath); lerr == nil && ownInfo != nil && os.SameFile(ownInfo, cur) {
			_ = os.Remove(sockPath)
		}
		return "", err
	}
	if os.Geteuid() == 0 {
		_ = os.Chown(sockPath, 0, studioUnprivilegedGID)
	}
	ep := &envEndpoint{envID: envID, dirPath: previewDir, sockPath: sockPath, usesTempDir: usesTmp, ln: ln, ownInfo: ownInfo}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = ln.Close()
		if cur, lerr := os.Lstat(sockPath); lerr == nil && ownInfo != nil && os.SameFile(ownInfo, cur) {
			_ = os.Remove(sockPath)
		}
		return "", errors.New("preview manager closed")
	}
	if prev, ok := m.envs[envID]; ok {
		m.mu.Unlock()
		_ = ln.Close()
		if cur, lerr := os.Lstat(sockPath); lerr == nil && ownInfo != nil && os.SameFile(ownInfo, cur) {
			_ = os.Remove(sockPath)
		}
		return prev.dirPath, nil
	}
	m.envs[envID] = ep
	m.mu.Unlock()

	go m.acceptEnvLoop(ep)
	return previewDir, nil
}

func (m *Manager) acceptEnvLoop(ep *envEndpoint) {
	for {
		conn, err := ep.ln.Accept()
		if err != nil {
			return
		}
		if !verifyPreviewPeer(conn) {
			_ = conn.Close()
			continue
		}
		ep.mu.Lock()
		if ep.closed {
			ep.mu.Unlock()
			_ = conn.Close()
			return
		}
		// DAEMON-SEC-06: Refuse hijacking an already-live healthy container bridge from a second rogue process.
		if ep.sess != nil && !ep.sess.IsClosed() {
			ep.mu.Unlock()
			_ = conn.Close()
			continue
		}
		sess := NewMuxSession(m.ctx, conn, true, DefaultMaxStreams, nil)
		ep.sess = sess
		ep.mu.Unlock()
	}
}

// HasBridge reports whether envID's sandbox PID 1 currently has a live reverse preview bridge connected.
func (m *Manager) HasBridge(envID string) bool {
	m.mu.Lock()
	ep := m.envs[envID]
	m.mu.Unlock()
	if ep == nil {
		return false
	}
	ep.mu.Lock()
	defer ep.mu.Unlock()
	return ep.sess != nil && !ep.sess.IsClosed()
}

// CloseEnv immediately closes envID's preview.sock listener, container bridge, and all active preview streams (Fail-Closed),
// and removes any temporary host preview directory created for that environment.
func (m *Manager) CloseEnv(envID string) {
	m.closeEnv(envID, true)
}

func (m *Manager) closeEnv(envID string, removeTempDir bool) {
	unlock := m.lockEnv(envID)
	defer unlock()
	m.mu.Lock()
	// D-REL-03: Advance per-env generation fence under m.mu so concurrent opens fail closed.
	m.envGen[envID]++
	ep := m.envs[envID]
	delete(m.envs, envID)
	closers := make([]io.Closer, 0, len(m.envStreams[envID]))
	for c := range m.envStreams[envID] {
		closers = append(closers, c)
	}
	delete(m.envStreams, envID)
	m.mu.Unlock()

	// D-REL-02: Close listener & underlying mux session FIRST so stream closes never block on a wedged bridge.
	if ep != nil {
		ep.mu.Lock()
		ep.closed = true
		sess := ep.sess
		ep.sess = nil
		ep.mu.Unlock()
		_ = ep.ln.Close()
		if sess != nil {
			_ = sess.Close()
		}
		if cur, err := os.Lstat(ep.sockPath); err == nil && ep.ownInfo != nil && os.SameFile(ep.ownInfo, cur) {
			_ = os.Remove(ep.sockPath)
		}
		if removeTempDir && ep.usesTempDir {
			_ = os.RemoveAll(ep.dirPath)
		}
	}
	for _, c := range closers {
		_ = c.Close()
	}
}

// Close terminates all environment listeners, active streams, and any open /agent-studio/preview-ws channel.
// It preserves per-env temp mount directories (removing only preview.sock) so surviving --network none
// sandbox containers keep a valid bind-mount inode and auto-reconnect after daemon restart.
func (m *Manager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	envIDs := make([]string, 0, len(m.envs))
	for id := range m.envs {
		envIDs = append(envIDs, id)
	}
	var allStreams []io.Closer
	for id, set := range m.envStreams {
		for c := range set {
			allStreams = append(allStreams, c)
		}
		delete(m.envStreams, id)
	}
	ch := m.channel
	m.channel = nil
	m.mu.Unlock()

	m.cancel()
	if ch != nil {
		_ = ch.Close()
	}
	for _, c := range allStreams {
		_ = c.Close()
	}
	for _, id := range envIDs {
		m.closeEnv(id, false)
	}
}

func (m *Manager) blockedPorts() []int {
	if m.cfg.BlockedPorts == nil {
		return nil
	}
	return m.cfg.BlockedPorts()
}

func (m *Manager) envGeneration(envID string) (uint64, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.envGen[envID], m.closed
}

func (m *Manager) trackEnvStreamGen(envID string, expectedGen uint64, c io.Closer) (func(), bool) {
	m.mu.Lock()
	if m.closed || m.envGen[envID] != expectedGen {
		m.mu.Unlock()
		return func() {}, false
	}
	if m.envStreams[envID] == nil {
		m.envStreams[envID] = make(map[io.Closer]struct{})
	}
	m.envStreams[envID][c] = struct{}{}
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		if set := m.envStreams[envID]; set != nil {
			delete(set, c)
			if len(set) == 0 {
				delete(m.envStreams, envID)
			}
		}
		m.mu.Unlock()
	}, true
}

// OpenStream dials a validated preview target port either inside a sandbox (via per-env preview.sock)
// or directly on host 127.0.0.1 (for kind="host"), enforcing M5-I14 blocked ports on both paths.
func (m *Manager) OpenStream(ctx context.Context, envID, kind string, port int) (io.ReadWriteCloser, error) {
	if !safeEnvIDRe.MatchString(envID) {
		return nil, fmt.Errorf("%w: invalid env_id", ErrPortForbidden)
	}
	if err := ValidatePreviewPort(port, m.blockedPorts()...); err != nil {
		return nil, err
	}
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "", "sandbox":
		m.mu.Lock()
		ep := m.envs[envID]
		m.mu.Unlock()
		if ep == nil {
			return nil, ErrBridgeUnsupported
		}
		ep.mu.Lock()
		sess := ep.sess
		ep.mu.Unlock()
		if sess == nil || sess.IsClosed() {
			return nil, ErrBridgeUnsupported
		}
		meta, err := json.Marshal(containerOpenMeta{Port: port})
		if err != nil {
			return nil, err
		}
		return sess.Open(ctx, meta)
	case "host":
		addr := "127.0.0.1:" + strconv.Itoa(port)
		conn, err := (&net.Dialer{Timeout: bridgeDialTimeout}).DialContext(ctx, "tcp", addr)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrPortUnreachable, err)
		}
		return conn, nil
	default:
		return nil, fmt.Errorf("%w: unsupported environment kind %q", ErrPortForbidden, kind)
	}
}

// Status returns the current preview channel and per-environment bridge connection status.
func (m *Manager) Status() ChannelStatus {
	m.mu.Lock()
	ch := m.channel
	bridges := make(map[string]bool, len(m.envs))
	for id, ep := range m.envs {
		ep.mu.Lock()
		bridges[id] = ep.sess != nil && !ep.sess.IsClosed()
		ep.mu.Unlock()
	}
	m.mu.Unlock()
	connected := ch != nil && !ch.IsClosed()
	active := 0
	if connected {
		active = ch.ActiveStreams()
	}
	return ChannelStatus{Connected: connected, ActiveStreams: active, EnvBridges: bridges}
}
