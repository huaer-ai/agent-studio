// Package rws implements a zero-dependency RFC 6455 Reverse WebSocket client using only Go stdlib.
// It lets a host-side Go Host Daemon connect outbound to central dsh (/agent-studio/daemon-ws),
// eliminating any inbound SSH or NAT forwarding requirement while preserving I11 reconnect survival.
package rws

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	wsGUID              = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	maxFrameSize        = 16 * 1024 * 1024
	defaultWriteTimeout = 15 * time.Second
)

// Config defines outbound connection parameters for Reverse WebSocket mode.
type Config struct {
	URL           string
	HostID        string
	Token         string
	Arch          string
	DaemonSHA     string
	AllowInsecure bool
	MinBackoff    time.Duration
	MaxBackoff    time.Duration
	PingPeriod    time.Duration
	ReadTimeout   time.Duration
	WriteTimeout  time.Duration
}

// Conn is a full-duplex RFC 6455 text-message WebSocket client connection.
type Conn struct {
	raw          net.Conn
	br           *bufio.Reader
	readTimeout  time.Duration
	writeTimeout time.Duration
	writeMu      sync.Mutex
	closed       atomic.Bool
}

func isLoopbackHost(hostPort string) bool {
	h := hostPort
	if parsedHost, _, err := net.SplitHostPort(hostPort); err == nil {
		h = parsedHost
	}
	h = strings.ToLower(strings.Trim(strings.TrimSpace(h), "[]"))
	if h == "localhost" {
		return true
	}
	addr, err := netip.ParseAddr(h)
	return err == nil && addr.Unmap().IsLoopback()
}

// Dial performs an RFC 6455 HTTP 101 WebSocket upgrade with Bearer authentication.
func Dial(ctx context.Context, cfg Config) (*Conn, error) {
	u, err := url.Parse(cfg.URL)
	if err != nil {
		return nil, fmt.Errorf("invalid ws url: %w", err)
	}
	var secure bool
	switch strings.ToLower(u.Scheme) {
	case "ws", "http":
		secure = false
	case "wss", "https":
		secure = true
	default:
		return nil, fmt.Errorf("unsupported ws scheme %q", u.Scheme)
	}
	host := u.Host
	if !strings.Contains(host, ":") {
		if secure {
			host += ":443"
		} else {
			host += ":80"
		}
	}
	if !secure && !cfg.AllowInsecure && !isLoopbackHost(host) {
		return nil, fmt.Errorf("insecure-transport-refused: plaintext %s:// to non-loopback %q requires wss:// or --allow-insecure", u.Scheme, u.Host)
	}
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	var raw net.Conn
	if secure {
		serverName, _, _ := net.SplitHostPort(host)
		tlsDialer := &tls.Dialer{NetDialer: dialer, Config: &tls.Config{ServerName: serverName, MinVersion: tls.VersionTLS12}}
		raw, err = tlsDialer.DialContext(ctx, "tcp", host)
	} else {
		raw, err = dialer.DialContext(ctx, "tcp", host)
	}
	if err != nil {
		return nil, err
	}

	keyBytes := make([]byte, 16)
	if _, err := rand.Read(keyBytes); err != nil {
		_ = raw.Close()
		return nil, err
	}
	secKey := base64.StdEncoding.EncodeToString(keyBytes)
	path := u.RequestURI()
	if path == "" {
		path = "/"
	}

	var reqBuf strings.Builder
	fmt.Fprintf(&reqBuf, "GET %s HTTP/1.1\r\n", path)
	fmt.Fprintf(&reqBuf, "Host: %s\r\n", u.Host)
	reqBuf.WriteString("Upgrade: websocket\r\n")
	reqBuf.WriteString("Connection: Upgrade\r\n")
	fmt.Fprintf(&reqBuf, "Sec-WebSocket-Key: %s\r\n", secKey)
	reqBuf.WriteString("Sec-WebSocket-Version: 13\r\n")
	if cfg.Token != "" {
		fmt.Fprintf(&reqBuf, "Authorization: Bearer %s\r\n", cfg.Token)
	}
	if cfg.HostID != "" {
		fmt.Fprintf(&reqBuf, "X-Agent-Studio-Host-Id: %s\r\n", cfg.HostID)
	}
	if cfg.Arch != "" {
		fmt.Fprintf(&reqBuf, "X-Agent-Studio-Arch: %s\r\n", cfg.Arch)
	}
	if cfg.DaemonSHA != "" {
		fmt.Fprintf(&reqBuf, "X-Agent-Studio-Daemon-Sha: %s\r\n", cfg.DaemonSHA)
	}
	reqBuf.WriteString("\r\n")

	_ = raw.SetDeadline(time.Now().Add(15 * time.Second))
	if _, err := io.WriteString(raw, reqBuf.String()); err != nil {
		_ = raw.Close()
		return nil, err
	}
	br := bufio.NewReaderSize(raw, 64*1024)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	_ = raw.SetDeadline(time.Time{})
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = raw.Close()
		return nil, fmt.Errorf("websocket upgrade rejected: HTTP %d", resp.StatusCode)
	}
	wantAccept := computeAccept(secKey)
	if resp.Header.Get("Sec-WebSocket-Accept") != wantAccept {
		_ = raw.Close()
		return nil, errors.New("websocket accept key mismatch")
	}
	wt := cfg.WriteTimeout
	if wt <= 0 {
		wt = defaultWriteTimeout
	}
	return &Conn{raw: raw, br: br, readTimeout: cfg.ReadTimeout, writeTimeout: wt}, nil
}

func computeAccept(key string) string {
	h := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(h[:])
}

// WriteText sends one masked RFC 6455 text frame (safe for concurrent callers).
func (c *Conn) WriteText(payload []byte) error {
	return c.writeFrame(0x1, payload)
}

// WritePing sends a masked RFC 6455 ping frame.
func (c *Conn) WritePing(payload []byte) error {
	return c.writeFrame(0x9, payload)
}

func (c *Conn) writeFrame(opcode byte, payload []byte) error {
	if c.closed.Load() {
		return net.ErrClosed
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed.Load() {
		return net.ErrClosed
	}
	var mask [4]byte
	if _, err := rand.Read(mask[:]); err != nil {
		return err
	}
	n := len(payload)
	header := make([]byte, 0, 14)
	header = append(header, 0x80|opcode)
	switch {
	case n < 126:
		header = append(header, 0x80|byte(n))
	case n < 65536:
		header = append(header, 0x80|126, byte(n>>8), byte(n))
	default:
		header = append(header, 0x80|127)
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		header = append(header, ext[:]...)
	}
	header = append(header, mask[:]...)
	masked := make([]byte, n)
	for i := 0; i < n; i++ {
		masked[i] = payload[i] ^ mask[i%4]
	}
	wt := c.writeTimeout
	if wt <= 0 {
		wt = defaultWriteTimeout
	}
	_ = c.raw.SetWriteDeadline(time.Now().Add(wt))
	if _, err := c.raw.Write(header); err != nil {
		return err
	}
	if n > 0 {
		if _, err := c.raw.Write(masked); err != nil {
			return err
		}
	}
	return nil
}

// ReadText reads the next complete text message, automatically replying to Ping control frames.
// If readTimeout > 0, each frame read refreshes the socket read deadline so silent NAT drops fail fast.
func (c *Conn) ReadText() ([]byte, error) {
	var msg []byte
	for {
		if c.readTimeout > 0 {
			_ = c.raw.SetReadDeadline(time.Now().Add(c.readTimeout))
		}
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return nil, err
		}
		fin := (hdr[0] & 0x80) != 0
		opcode := hdr[0] & 0x0F
		masked := (hdr[1] & 0x80) != 0
		length := uint64(hdr[1] & 0x7F)
		if length == 126 {
			var b [2]byte
			if _, err := io.ReadFull(c.br, b[:]); err != nil {
				return nil, err
			}
			length = uint64(binary.BigEndian.Uint16(b[:]))
		} else if length == 127 {
			var b [8]byte
			if _, err := io.ReadFull(c.br, b[:]); err != nil {
				return nil, err
			}
			length = binary.BigEndian.Uint64(b[:])
		}
		if length > maxFrameSize {
			_ = c.Close()
			return nil, fmt.Errorf("websocket frame too large: %d", length)
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(c.br, mask[:]); err != nil {
				return nil, err
			}
		}
		payload := make([]byte, length)
		if length > 0 {
			if _, err := io.ReadFull(c.br, payload); err != nil {
				return nil, err
			}
			if masked {
				for i := range payload {
					payload[i] ^= mask[i%4]
				}
			}
		}
		switch opcode {
		case 0x8: // Close
			_ = c.writeFrame(0x8, nil)
			return nil, io.EOF
		case 0x9: // Ping
			_ = c.writeFrame(0xA, payload)
			continue
		case 0xA: // Pong
			continue
		case 0x1, 0x2, 0x0:
			msg = append(msg, payload...)
			if len(msg) > maxFrameSize {
				_ = c.Close()
				return nil, errors.New("websocket message exceeded max size")
			}
			if fin {
				return msg, nil
			}
		default:
			return nil, fmt.Errorf("unsupported websocket opcode %d", opcode)
		}
	}
}

// Close immediately closes the underlying TCP socket without waiting on writeMu so any
// Write blocked by a silent NAT blackhole unblocks immediately (#57).
func (c *Conn) Close() error {
	if c.closed.Swap(true) {
		return nil
	}
	return c.raw.Close()
}

// NewNDJSONStreams adapts a WebSocket Conn to line-delimited io.Reader and io.Writer
// so rpc.Server.ServeConn can serve directly over Reverse WebSocket with zero code duplication.
func (c *Conn) NewNDJSONStreams() (io.Reader, io.Writer) {
	pr, pw := io.Pipe()
	go func() {
		defer func() { _ = pw.Close() }()
		for {
			msg, err := c.ReadText()
			if err != nil {
				return
			}
			if len(msg) == 0 {
				continue
			}
			if msg[len(msg)-1] != '\n' {
				msg = append(msg, '\n')
			}
			if _, err := pw.Write(msg); err != nil {
				return
			}
		}
	}()
	return pr, &wsLineWriter{conn: c}
}

type wsLineWriter struct {
	conn *Conn
}

func (w *wsLineWriter) Write(p []byte) (int, error) {
	trimmed := strings.TrimSpace(string(p))
	if trimmed == "" {
		return len(p), nil
	}
	if err := w.conn.WriteText([]byte(trimmed)); err != nil {
		return 0, err
	}
	return len(p), nil
}

// ConnectLoop keeps a persistent outbound Reverse WebSocket session alive with exponential backoff,
// ping keepalive, and Pong read-deadline detection against silent NAT/firewall blackholes.
func ConnectLoop(ctx context.Context, cfg Config, serve func(context.Context, io.Reader, io.Writer) error) {
	minB := cfg.MinBackoff
	if minB <= 0 {
		minB = time.Second
	}
	maxB := cfg.MaxBackoff
	if maxB <= 0 {
		maxB = 30 * time.Second
	}
	pingPeriod := cfg.PingPeriod
	if pingPeriod <= 0 {
		pingPeriod = 15 * time.Second
	}
	if cfg.ReadTimeout <= 0 {
		cfg.ReadTimeout = pingPeriod * 3
	}
	backoff := minB

	for {
		if ctx.Err() != nil {
			return
		}
		conn, err := Dial(ctx, cfg)
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
				backoff *= 2
				if backoff > maxB {
					backoff = maxB
				}
				continue
			}
		}
		connectedAt := time.Now()
		connCtx, cancel := context.WithCancel(ctx)
		go func() {
			ticker := time.NewTicker(pingPeriod)
			defer ticker.Stop()
			for {
				select {
				case <-connCtx.Done():
					return
				case <-ticker.C:
					if err := conn.WritePing([]byte("ping")); err != nil {
						_ = conn.Close()
						return
					}
				}
			}
		}()
		go func() {
			<-connCtx.Done()
			_ = conn.Close()
		}()
		r, w := conn.NewNDJSONStreams()
		_ = serve(connCtx, r, w)
		cancel()
		_ = conn.Close()
		if time.Since(connectedAt) >= 10*time.Second {
			backoff = minB
		} else {
			backoff *= 2
			if backoff > maxB {
				backoff = maxB
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}
