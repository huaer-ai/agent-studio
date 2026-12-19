package preview

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/rws"
)

func TestValidatePreviewPortBlocksEgressAndPrivileged(t *testing.T) {
	for _, bad := range []int{-1, 0, 22, 80, 443, 1023, 18080, 65536} {
		if err := ValidatePreviewPort(bad); !errors.Is(err, ErrPortForbidden) {
			t.Fatalf("port %d expected ErrPortForbidden, got %v", bad, err)
		}
	}
	if err := ValidatePreviewPort(41234, 41234, 51234); !errors.Is(err, ErrPortForbidden) {
		t.Fatalf("extra blocked port expected ErrPortForbidden, got %v", err)
	}
	for _, okPort := range []int{1024, 3000, 5173, 8080, 65535} {
		if err := ValidatePreviewPort(okPort, 41234); err != nil {
			t.Fatalf("port %d unexpected error: %v", okPort, err)
		}
	}
	if p := ExtractLoopbackPort("http://127.0.0.1:43123/agent-studio/daemon-ws"); p != 43123 {
		t.Fatalf("ExtractLoopbackPort loopback got %d, want 43123", p)
	}
	if p := ExtractLoopbackPort("https://studio.example.com:8443/agent-studio/daemon-ws"); p != 0 {
		t.Fatalf("ExtractLoopbackPort non-loopback got %d, want 0", p)
	}
}

func TestMuxSessionConcurrentStreamsBackpressureAndQuota(t *testing.T) {
	c1, c2 := net.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Server echoes payload slowly to exercise WINDOW_UPDATE flow control (> 256 KiB per stream).
	server := NewMuxSession(ctx, c2, false, 8, func(_ context.Context, st *Stream, _ []byte) error {
		if err := st.AcceptOpen(); err != nil {
			return err
		}
		go func() {
			defer func() { _ = st.Close() }()
			buf := make([]byte, 16*1024)
			for {
				n, err := st.Read(buf)
				if n > 0 {
					if _, werr := st.Write(buf[:n]); werr != nil {
						return
					}
				}
				if err != nil {
					_ = st.CloseWrite()
					return
				}
			}
		}()
		return nil
	})
	defer func() { _ = server.Close() }()

	client := NewMuxSession(ctx, c1, true, 8, nil)
	defer func() { _ = client.Close() }()

	// Quota enforcement: open 8 concurrent streams, 9th MUST fail with ErrQuotaExceeded.
	held := make([]*Stream, 0, 8)
	for i := 0; i < 8; i++ {
		st, err := client.Open(ctx, []byte("{}"))
		if err != nil {
			t.Fatalf("open stream %d: %v", i, err)
		}
		held = append(held, st)
	}
	if _, err := client.Open(ctx, []byte("{}")); !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("expected ErrQuotaExceeded on 9th stream, got %v", err)
	}
	for _, st := range held {
		_ = st.Close()
	}

	// Flow control & concurrency: 4 concurrent streams each transferring 400 KiB (> initial 256 KiB window).
	payload := bytes.Repeat([]byte("agent-studio-m5-preview-"), 17000) // ~408 KiB
	wantSum := sha256.Sum256(payload)
	var wg sync.WaitGroup
	errCh := make(chan error, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st, err := client.Open(ctx, []byte("{}"))
			if err != nil {
				errCh <- err
				return
			}
			defer func() { _ = st.Close() }()
			go func() {
				_, _ = st.Write(payload)
				_ = st.CloseWrite()
			}()
			got, err := io.ReadAll(st)
			if err != nil {
				errCh <- err
				return
			}
			if sha256.Sum256(got) != wantSum {
				errCh <- fmt.Errorf("checksum mismatch: got %d bytes want %d", len(got), len(payload))
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("stream transfer failed: %v", err)
	}
}

func TestPerEnvIsolationLegacyFallbackAndBridgeBounceBlock(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Start a real local HTTP app server inside "sandbox A".
	appSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = fmt.Fprintf(w, "hello-from-sandbox:%s", r.URL.Path)
	}))
	defer appSrv.Close()
	appPort := ExtractPort(appSrv.URL)

	// Start a dummy "custom bridge listen port" to prove container PID 1 blocks its own --listen port too.
	blockedLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = blockedLn.Close() }()
	blockedBridgePort := blockedLn.Addr().(*net.TCPAddr).Port

	mgr := NewManager(ctx, ManagerConfig{StateRoot: dir})
	defer mgr.Close()

	dirA, err := mgr.EnsureEnvListener("env-a")
	if err != nil {
		t.Fatalf("EnsureEnvListener env-a: %v", err)
	}
	if _, err := mgr.EnsureEnvListener("env-b"); err != nil {
		t.Fatalf("EnsureEnvListener env-b: %v", err)
	}

	// Legacy image check: env-b has no connected PID 1 bridge -> ErrBridgeUnsupported.
	if _, err := mgr.OpenStream(ctx, "env-b", "sandbox", appPort); !errors.Is(err, ErrBridgeUnsupported) {
		t.Fatalf("expected ErrBridgeUnsupported on env-b, got %v", err)
	}

	// Launch container PID 1 reverse bridge for env-a ONLY.
	sockA := filepath.Join(dirA, "preview.sock")
	go RunPreviewBridge(ctx, sockA, blockedBridgePort)

	deadline := time.Now().Add(3 * time.Second)
	for !mgr.HasBridge("env-a") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if !mgr.HasBridge("env-a") {
		t.Fatal("env-a preview bridge failed to connect")
	}
	if mgr.HasBridge("env-b") {
		t.Fatal("env-b must NOT inherit env-a bridge")
	}

	// Hard security line: port 18080 blocked at host manager AND customBridgePort blocked at container PID 1 bridge.
	if _, err := mgr.OpenStream(ctx, "env-a", "sandbox", 18080); !errors.Is(err, ErrPortForbidden) {
		t.Fatalf("port 18080 expected ErrPortForbidden, got %v", err)
	}
	if _, err := mgr.OpenStream(ctx, "env-a", "sandbox", blockedBridgePort); err == nil || !strings.Contains(err.Error(), ErrPortForbidden.Error()) {
		t.Fatalf("custom bridge listen port expected preview-port-forbidden from container bridge, got %v", err)
	}

	// Valid appPort through env-a preview.sock succeeds end-to-end!
	st, err := mgr.OpenStream(ctx, "env-a", "sandbox", appPort)
	if err != nil {
		t.Fatalf("OpenStream env-a:%d failed: %v", appPort, err)
	}
	_, _ = io.WriteString(st, "GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
	respBytes, err := io.ReadAll(st)
	_ = st.Close()
	if err != nil || !strings.Contains(string(respBytes), "hello-from-sandbox:/ping") {
		t.Fatalf("unexpected proxied HTTP response: err=%v body=%q", err, string(respBytes))
	}

	// Instant Fail-Closed teardown on CloseEnv("env-a").
	mgr.CloseEnv("env-a")
	if mgr.HasBridge("env-a") {
		t.Fatal("env-a bridge should be gone after CloseEnv")
	}
}

func TestDedicatedPreviewWebSocketEndToEndAndIdleReap(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	appSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ws-preview-ok")
	}))
	defer appSrv.Close()
	appPort := ExtractPort(appSrv.URL)

	gatewayLoopbackPort := 44180
	const wantToken = "host-tok-secret"
	centralReady := make(chan *MuxSession, 1)

	// Minimal pure-stdlib RFC 6455 binary WebSocket test server simulating central /agent-studio/preview-ws.
	wsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agent-studio/preview-ws" {
			http.Error(w, "wrong path", http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+wantToken || r.Header.Get("X-Agent-Studio-Host-Id") != "h-m5" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", http.StatusInternalServerError)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		key := r.Header.Get("Sec-WebSocket-Key")
		sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		accept := base64.StdEncoding.EncodeToString(sum[:])
		_, _ = io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+accept+"\r\n\r\n")
		srvRW := &testServerWSConn{raw: conn, br: rw.Reader}
		centralReady <- NewMuxSession(ctx, srvRW, true, DefaultMaxStreams, nil)
	}))
	defer wsSrv.Close()

	daemonURL := "ws" + strings.TrimPrefix(wsSrv.URL, "http") + "/agent-studio/daemon-ws"
	mgr := NewManager(ctx, ManagerConfig{
		StateRoot:    dir,
		BlockedPorts: func() []int { return []int{gatewayLoopbackPort} },
		RWSConfig: func() (rws.Config, bool) {
			return rws.Config{URL: daemonURL, HostID: "h-m5", Token: wantToken, AllowInsecure: true}, true
		},
	})
	defer mgr.Close()

	envDir, err := mgr.EnsureEnvListener("env-ws")
	if err != nil {
		t.Fatal(err)
	}
	go RunPreviewBridge(ctx, filepath.Join(envDir, "preview.sock"))
	for deadline := time.Now().Add(3 * time.Second); !mgr.HasBridge("env-ws") && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}

	// Open dedicated /agent-studio/preview-ws with 1s idle timeout.
	st, err := mgr.ChannelOpen(ctx, "", 1)
	if err != nil || !st.Connected {
		t.Fatalf("ChannelOpen failed: st=%+v err=%v", st, err)
	}
	central := <-centralReady
	defer func() { _ = central.Close() }()

	// 1) Sandbox stream via WS -> Host Manager -> preview.sock -> RunPreviewBridge -> appSrv.
	metaSandbox, _ := json.Marshal(centralOpenMeta{EnvID: "env-ws", Kind: "sandbox", Port: appPort})
	s1, err := central.Open(ctx, metaSandbox)
	if err != nil {
		t.Fatalf("central open sandbox stream: %v", err)
	}
	_, _ = io.WriteString(s1, "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
	b1, err := io.ReadAll(s1)
	_ = s1.Close()
	if err != nil || !strings.Contains(string(b1), "ws-preview-ok") {
		t.Fatalf("sandbox ws preview mismatch: err=%v body=%q", err, string(b1))
	}

	// 2) Bare-host (M5-D4) stream via WS -> Host Manager -> host 127.0.0.1:<appPort>.
	metaHost, _ := json.Marshal(centralOpenMeta{EnvID: "env-host", Kind: "host", Port: appPort})
	s2, err := central.Open(ctx, metaHost)
	if err != nil {
		t.Fatalf("central open host stream: %v", err)
	}
	_, _ = io.WriteString(s2, "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
	b2, err := io.ReadAll(s2)
	_ = s2.Close()
	if err != nil || !strings.Contains(string(b2), "ws-preview-ok") {
		t.Fatalf("host ws preview mismatch: err=%v body=%q", err, string(b2))
	}

	// 3) Bare-host attempt against host EgressGateway loopback port MUST be blocked!
	metaBad, _ := json.Marshal(centralOpenMeta{EnvID: "env-host", Kind: "host", Port: gatewayLoopbackPort})
	if _, err := central.Open(ctx, metaBad); err == nil || !strings.Contains(err.Error(), ErrPortForbidden.Error()) {
		t.Fatalf("expected preview-port-forbidden on gateway loopback port, got %v", err)
	}

	// 4) Idle reaper closes /agent-studio/preview-ws automatically after ~1s with 0 active streams.
	reapDeadline := time.Now().Add(4 * time.Second)
	for mgr.Status().Connected && time.Now().Before(reapDeadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if mgr.Status().Connected {
		t.Fatal("expected idle /agent-studio/preview-ws channel to auto-close")
	}
}

// testServerWSConn implements minimal server-side RFC 6455 binary framing for unit tests.
type testServerWSConn struct {
	raw     net.Conn
	br      *bufio.Reader
	writeMu sync.Mutex
	readMu  sync.Mutex
	buf     []byte
}

func (c *testServerWSConn) Read(p []byte) (int, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
	for len(c.buf) == 0 {
		msg, err := c.readFrame()
		if err != nil {
			return 0, err
		}
		c.buf = msg
	}
	n := copy(p, c.buf)
	c.buf = c.buf[n:]
	return n, nil
}

func (c *testServerWSConn) readFrame() ([]byte, error) {
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return nil, err
		}
		op := hdr[0] & 0x0f
		masked := (hdr[1] & 0x80) != 0
		n := uint64(hdr[1] & 0x7f)
		if n == 126 {
			var b [2]byte
			if _, err := io.ReadFull(c.br, b[:]); err != nil {
				return nil, err
			}
			n = uint64(binary.BigEndian.Uint16(b[:]))
		} else if n == 127 {
			var b [8]byte
			if _, err := io.ReadFull(c.br, b[:]); err != nil {
				return nil, err
			}
			n = binary.BigEndian.Uint64(b[:])
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(c.br, mask[:]); err != nil {
				return nil, err
			}
		}
		payload := make([]byte, n)
		if n > 0 {
			if _, err := io.ReadFull(c.br, payload); err != nil {
				return nil, err
			}
			if masked {
				for i := range payload {
					payload[i] ^= mask[i%4]
				}
			}
		}
		if op == 0x8 {
			return nil, io.EOF
		}
		if op == 0x9 {
			_ = c.writeFrame(0xA, payload)
			continue
		}
		if op == 0xA {
			continue
		}
		return payload, nil
	}
}

func (c *testServerWSConn) Write(p []byte) (int, error) {
	if err := c.writeFrame(0x2, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (c *testServerWSConn) writeFrame(op byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	hdr := []byte{0x80 | op}
	n := len(payload)
	switch {
	case n < 126:
		hdr = append(hdr, byte(n))
	case n < 65536:
		hdr = append(hdr, 126, byte(n>>8), byte(n))
	default:
		hdr = append(hdr, 127)
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		hdr = append(hdr, ext[:]...)
	}
	if _, err := c.raw.Write(hdr); err != nil {
		return err
	}
	if n > 0 {
		if _, err := c.raw.Write(payload); err != nil {
			return err
		}
	}
	return nil
}

func (c *testServerWSConn) Close() error { return c.raw.Close() }

// Ensure unused strconv import stays clean.
var _ = strconv.Itoa
