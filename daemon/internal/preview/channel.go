// Dedicated outbound /agent-studio/preview-ws binary WebSocket tunnel & idle reaper (M5-D3, N2).
package preview

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/rws"
)

// DerivePreviewWSURL converts a control-plane /agent-studio/daemon-ws URL into /agent-studio/preview-ws,
// optionally validating an explicit overrideURL stays on the exact same scheme & authority.
func DerivePreviewWSURL(daemonURL, overrideURL string) (string, error) {
	base, err := url.Parse(strings.TrimSpace(daemonURL))
	if err != nil || base.Host == "" {
		return "", ErrRequiresReverseWS
	}
	if strings.TrimSpace(overrideURL) != "" {
		ov, err := url.Parse(strings.TrimSpace(overrideURL))
		if err != nil || !strings.EqualFold(ov.Scheme, base.Scheme) || !strings.EqualFold(ov.Host, base.Host) {
			return "", fmt.Errorf("%w: preview ws override must match daemon authority", ErrPortForbidden)
		}
		return ov.String(), nil
	}
	p := base.Path
	if strings.HasSuffix(p, "/daemon-ws") {
		p = strings.TrimSuffix(p, "/daemon-ws") + "/preview-ws"
	} else {
		p = strings.TrimRight(p, "/") + "/agent-studio/preview-ws"
	}
	base.Path = p
	base.RawQuery = ""
	base.Fragment = ""
	return base.String(), nil
}

// ChannelOpen ensures the dedicated outbound /agent-studio/preview-ws binary WebSocket tunnel is connected (M5-D3).
func (m *Manager) ChannelOpen(ctx context.Context, overrideURL string, idleTimeoutSec int) (ChannelStatus, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return ChannelStatus{}, errors.New("preview manager closed")
	}
	existing := m.channel
	m.mu.Unlock()
	if existing != nil && !existing.IsClosed() {
		pingErrCh := make(chan error, 1)
		go func() { pingErrCh <- existing.Ping() }()
		select {
		case perr := <-pingErrCh:
			if perr == nil && !existing.IsClosed() {
				return m.Status(), nil
			}
		case <-time.After(3 * time.Second):
		case <-ctx.Done():
			return ChannelStatus{}, ctx.Err()
		}
		_ = existing.Close()
		m.mu.Lock()
		if m.channel == existing {
			m.channel = nil
		}
		m.mu.Unlock()
	}

	if m.cfg.RWSConfig == nil {
		return ChannelStatus{}, ErrRequiresReverseWS
	}
	baseCfg, ok := m.cfg.RWSConfig()
	if !ok || strings.TrimSpace(baseCfg.URL) == "" {
		return ChannelStatus{}, ErrRequiresReverseWS
	}
	targetURL, err := DerivePreviewWSURL(baseCfg.URL, overrideURL)
	if err != nil {
		return ChannelStatus{}, err
	}
	dialCfg := baseCfg
	dialCfg.URL = targetURL
	ws, err := rws.Dial(ctx, dialCfg)
	if err != nil {
		return ChannelStatus{}, err
	}
	idle := defaultChannelIdleTimeout
	if idleTimeoutSec > 0 && idleTimeoutSec <= 3600 {
		idle = time.Duration(idleTimeoutSec) * time.Second
	}
	sess := NewMuxSession(m.ctx, NewWSBinaryConn(ws), false, m.cfg.MaxStreams, m.handleCentralOpen)

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = sess.Close()
		return ChannelStatus{}, errors.New("preview manager closed")
	}
	if m.channel != nil && !m.channel.IsClosed() {
		m.mu.Unlock()
		_ = sess.Close()
		return m.Status(), nil
	}
	m.channel = sess
	m.channelIdle = idle
	m.mu.Unlock()

	go m.watchChannelIdle(sess, idle)
	return m.Status(), nil
}

func (m *Manager) watchChannelIdle(sess *MuxSession, idle time.Duration) {
	checkEvery := idle / 3
	if checkEvery < 50*time.Millisecond {
		checkEvery = 50 * time.Millisecond
	}
	if checkEvery > 10*time.Second {
		checkEvery = 10 * time.Second
	}
	ticker := time.NewTicker(checkEvery)
	defer ticker.Stop()
	for {
		select {
		case <-sess.Done():
			m.mu.Lock()
			if m.channel == sess {
				m.channel = nil
			}
			m.mu.Unlock()
			return
		case <-ticker.C:
			if sess.ActiveStreams() == 0 && time.Since(sess.LastActivity()) >= idle {
				_ = sess.Close()
				return
			}
		}
	}
}

func (m *Manager) handleCentralOpen(ctx context.Context, st *Stream, meta []byte) error {
	var req centralOpenMeta
	if err := json.Unmarshal(meta, &req); err != nil {
		return fmt.Errorf("%w: malformed preview open payload", ErrPortForbidden)
	}
	target, err := m.OpenStream(ctx, req.EnvID, req.Kind, req.Port)
	if err != nil {
		return err
	}
	if err := st.AcceptOpen(); err != nil {
		_ = target.Close()
		return err
	}
	untrackSt := m.trackEnvStream(req.EnvID, st)
	untrackTarget := m.trackEnvStream(req.EnvID, target)
	go func() {
		defer untrackSt()
		defer untrackTarget()
		pumpRW(st, target)
	}()
	return nil
}

func pumpRW(a *Stream, b io.ReadWriteCloser) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(b, a)
		if cw, ok := b.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(a, b)
		_ = a.CloseWrite()
	}()
	wg.Wait()
	_ = b.Close()
	_ = a.Close()
}
