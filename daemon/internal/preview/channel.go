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
	m.channelOpMu.Lock()
	defer m.channelOpMu.Unlock()
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return ChannelStatus{}, errors.New("preview manager closed")
	}
	existing := m.channel
	m.mu.Unlock()
	if existing != nil && !existing.IsClosed() {
		pingCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		perr := existing.PingContext(pingCtx)
		cancel()
		if perr == nil && !existing.IsClosed() {
			return m.Status(), nil
		}
		if ctx.Err() != nil {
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
	if dialCfg.PingPeriod > 0 {
		go m.keepaliveChannel(sess, dialCfg.PingPeriod)
	}
	return m.Status(), nil
}

func (m *Manager) keepaliveChannel(sess *MuxSession, period time.Duration) {
	ticker := time.NewTicker(period)
	defer ticker.Stop()
	for {
		select {
		case <-sess.Done():
			return
		case <-ticker.C:
			pctx, cancel := context.WithTimeout(m.ctx, 5*time.Second)
			err := sess.PingContext(pctx)
			cancel()
			if err != nil {
				_ = sess.Close()
				return
			}
		}
	}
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
	gen, closed := m.envGeneration(req.EnvID)
	if closed {
		return errors.New("preview manager closed")
	}
	target, err := m.OpenStream(ctx, req.EnvID, req.Kind, req.Port)
	if err != nil {
		return err
	}
	untrackSt, okSt := m.trackEnvStreamGen(req.EnvID, gen, st)
	if !okSt {
		_ = target.Close()
		return errors.New("preview environment closed")
	}
	untrackTarget, okTarget := m.trackEnvStreamGen(req.EnvID, gen, target)
	if !okTarget {
		untrackSt()
		_ = target.Close()
		return errors.New("preview environment closed")
	}
	if err := st.AcceptOpen(); err != nil {
		untrackTarget()
		untrackSt()
		_ = target.Close()
		return err
	}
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
		if _, err := io.Copy(b, a); err != nil {
			_ = b.Close()
			_ = a.Close()
			return
		}
		if cw, ok := b.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
		if rd, ok := b.(interface{ SetReadDeadline(time.Time) error }); ok {
			_ = rd.SetReadDeadline(time.Now().Add(bridgeHalfCloseGrace))
		}
	}()
	go func() {
		defer wg.Done()
		if _, err := io.Copy(a, b); err != nil {
			_ = a.Close()
			_ = b.Close()
			return
		}
		_ = a.CloseWrite()
		_ = a.SetReadDeadline(time.Now().Add(bridgeHalfCloseGrace))
	}()
	wg.Wait()
	_ = b.Close()
	_ = a.Close()
}
