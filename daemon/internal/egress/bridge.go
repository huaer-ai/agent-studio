package egress

import (
	"context"
	"io"
	"net"
	"sync"
	"time"
)

// RunUDSBridge listens on a local TCP loopback address inside a --network none container
// and forwards raw TCP streams into the host-mounted Egress Gateway Unix Domain Socket.
func RunUDSBridge(ctx context.Context, listenAddr, socketPath string) error {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return err
	}
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	for {
		c, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		go func(client net.Conn) {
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
	}
	go pipe(a, b)
	go pipe(b, a)
	wg.Wait()
	_ = a.Close()
	_ = b.Close()
}
