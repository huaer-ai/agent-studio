// Container PID 1 reverse preview bridge (M5-D1, I10):
// Connects outbound from inside a --network none container to the host-mounted per-env :ro preview.sock
// and dials strictly 127.0.0.1:<port> inside the container while hard-blocking port 18080 and privileged ports.
package preview

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"sync"
	"time"
)

type containerOpenMeta struct {
	Port int `json:"port"`
}

const (
	bridgeDialTimeout    = 5 * time.Second
	bridgeMinBackoff     = 200 * time.Millisecond
	bridgeMaxBackoff     = 3 * time.Second
	bridgeHalfCloseGrace = 15 * time.Second
)

// RunPreviewBridge runs inside sandbox PID 1 alongside egress.RunUDSBridge.
// If socketPath is not mounted (e.g. legacy host daemon), it waits gracefully without affecting egress.
func RunPreviewBridge(ctx context.Context, socketPath string, blockedPorts ...int) {
	if socketPath == "" {
		return
	}
	backoff := bridgeMinBackoff
	for {
		if ctx.Err() != nil {
			return
		}
		if _, err := os.Stat(socketPath); err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			backoff = nextBackoff(backoff)
			continue
		}
		conn, err := (&net.Dialer{Timeout: bridgeDialTimeout}).DialContext(ctx, "unix", socketPath)
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			backoff = nextBackoff(backoff)
			continue
		}
		backoff = bridgeMinBackoff
		serveContainerBridgeConn(ctx, conn, blockedPorts)
	}
}

func nextBackoff(cur time.Duration) time.Duration {
	cur *= 2
	if cur > bridgeMaxBackoff {
		return bridgeMaxBackoff
	}
	return cur
}

func serveContainerBridgeConn(ctx context.Context, conn net.Conn, blockedPorts []int) {
	sess := NewMuxSession(ctx, conn, false, DefaultMaxStreams, func(sctx context.Context, st *Stream, meta []byte) error {
		var req containerOpenMeta
		if err := json.Unmarshal(meta, &req); err != nil {
			return fmt.Errorf("%w: malformed open payload", ErrPortForbidden)
		}
		if err := ValidatePreviewPort(req.Port, blockedPorts...); err != nil {
			return err
		}
		// Strictly literal 127.0.0.1 target — never DNS, never other interfaces.
		addr := "127.0.0.1:" + strconv.Itoa(req.Port)
		target, err := (&net.Dialer{Timeout: bridgeDialTimeout}).DialContext(sctx, "tcp", addr)
		if err != nil {
			return fmt.Errorf("%w: %v", ErrPortUnreachable, err)
		}
		if err := st.AcceptOpen(); err != nil {
			_ = target.Close()
			return err
		}
		go pumpBiDir(st, target)
		return nil
	})
	stopClose := context.AfterFunc(ctx, func() { _ = sess.Close() })
	defer stopClose()
	<-sess.Done()
}

func pumpBiDir(stream *Stream, conn net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if _, err := io.Copy(conn, stream); err != nil {
			_ = conn.Close()
			_ = stream.Close()
			return
		}
		if tc, ok := conn.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
		_ = conn.SetReadDeadline(time.Now().Add(bridgeHalfCloseGrace))
	}()
	go func() {
		defer wg.Done()
		if _, err := io.Copy(stream, conn); err != nil {
			_ = stream.Close()
			_ = conn.Close()
			return
		}
		_ = stream.CloseWrite()
		_ = stream.SetReadDeadline(time.Now().Add(bridgeHalfCloseGrace))
	}()
	wg.Wait()
	_ = conn.Close()
	_ = stream.Close()
}
