package egress

import (
	"context"
	"io"
	"log"
	"net"
	"sync"
	"time"
)

const (
	maxBridgeConns     = 256
	bridgeHalfCloseTTL = 30 * time.Second
)

// RunUDSBridge listens on a local TCP loopback address inside a --network none container
// and forwards raw TCP streams into the host-mounted Egress Gateway Unix Domain Socket.
// Transient Accept() errors (such as EMFILE/ENFILE) back off instead of exiting container PID 1 (#58).
func RunUDSBridge(ctx context.Context, listenAddr, socketPath string) error {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return err
	}
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	sem := make(chan struct{}, maxBridgeConns)
	for {
		c, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			log.Printf("uds-bridge accept error (backing off): %v", err)
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(50 * time.Millisecond):
			}
			continue
		}
		select {
		case sem <- struct{}{}:
		default:
			_ = c.Close()
			continue
		}
		go func(client net.Conn) {
			defer func() { <-sem }()
			up, err := net.DialTimeout("unix", socketPath, 10*time.Second)
			if err != nil {
				_ = client.Close()
				return
			}
			tunnel(client, up)
		}(c)
	}
}

func tunnel(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	pipe := func(dst, src net.Conn) {
		defer wg.Done()
		_, _ = io.Copy(dst, src)
		if tc, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
		// Bound how long a peer can hang in half-closed state holding FDs (#58).
		_ = dst.SetReadDeadline(time.Now().Add(bridgeHalfCloseTTL))
	}
	go pipe(a, b)
	go pipe(b, a)
	wg.Wait()
	_ = a.Close()
	_ = b.Close()
}
