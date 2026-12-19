// Adapts an RFC 6455 binary WebSocket connection (*rws.Conn) to an io.ReadWriteCloser for preview.MuxSession.
package preview

import (
	"io"
	"sync"

	"github.com/deepseek-ai/agent-studio-daemon/internal/rws"
)

type wsBinaryConn struct {
	ws  *rws.Conn
	mu  sync.Mutex
	buf []byte
}

// NewWSBinaryConn wraps a connected *rws.Conn so MuxSession frames ride cleanly inside RFC 6455 binary messages.
func NewWSBinaryConn(ws *rws.Conn) io.ReadWriteCloser {
	return &wsBinaryConn{ws: ws}
}

func (c *wsBinaryConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for len(c.buf) == 0 {
		msg, err := c.ws.ReadMessage()
		if err != nil {
			return 0, err
		}
		c.buf = msg
	}
	n := copy(p, c.buf)
	c.buf = c.buf[n:]
	return n, nil
}

func (c *wsBinaryConn) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if err := c.ws.WriteBinary(p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (c *wsBinaryConn) Close() error {
	return c.ws.Close()
}
