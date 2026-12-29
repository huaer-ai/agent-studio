package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/rpc"
)

var udsWriteTimeout = 15 * time.Second

type deadlineConn struct {
	net.Conn
	writeTimeout time.Duration
}

func (c *deadlineConn) Write(p []byte) (int, error) {
	wt := c.writeTimeout
	if wt <= 0 {
		wt = udsWriteTimeout
	}
	if wt > 0 {
		_ = c.Conn.SetWriteDeadline(time.Now().Add(wt))
	}
	n, err := c.Conn.Write(p)
	if err != nil {
		_ = c.Conn.Close()
	}
	return n, err
}

func serveUDS(ctx context.Context, path string, srv *rpc.Server) error {
	parentDir := filepath.Dir(path)
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		return err
	}
	if _, statErr := os.Lstat(path); statErr == nil {
		if probe, dialErr := net.DialTimeout("unix", path, 500*time.Millisecond); dialErr == nil {
			_ = probe.Close()
			return fmt.Errorf("uds socket %s is already served by an active daemon", path)
		}
		_ = os.Remove(path)
	}
	// DAEMON-SEC-14: Bind to a sibling temp socket, chmod 0600, then atomically rename to avoid post-Listen permission race.
	tmpPath := filepath.Join(parentDir, fmt.Sprintf(".%s.tmp-%d", filepath.Base(path), os.Getpid()))
	var ln net.Listener
	var err error
	if len(tmpPath) < 100 {
		_ = os.Remove(tmpPath)
		ln, err = net.Listen("unix", tmpPath)
		if err == nil {
			if ul, ok := ln.(*net.UnixListener); ok {
				ul.SetUnlinkOnClose(false)
			}
			if cerr := os.Chmod(tmpPath, 0o600); cerr != nil {
				_ = ln.Close()
				_ = os.Remove(tmpPath)
				return cerr
			}
			if rerr := os.Rename(tmpPath, path); rerr != nil {
				_ = ln.Close()
				_ = os.Remove(tmpPath)
				return rerr
			}
		}
	}
	if ln == nil {
		ln, err = net.Listen("unix", path)
		if err != nil {
			return err
		}
		if ul, ok := ln.(*net.UnixListener); ok {
			ul.SetUnlinkOnClose(false)
		}
		if err := os.Chmod(path, 0o600); err != nil {
			_ = ln.Close()
			_ = os.Remove(path)
			return err
		}
	}
	ownInfo, _ := os.Lstat(path)
	var connWG sync.WaitGroup
	defer func() {
		_ = ln.Close()
		if curInfo, statErr := os.Lstat(path); statErr == nil && ownInfo != nil && os.SameFile(ownInfo, curInfo) {
			_ = os.Remove(path)
		}
	}()
	defer connWG.Wait()
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			fmt.Fprintf(os.Stderr, "agent-studio-daemon: transient uds accept error: %v\n", err)
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(50 * time.Millisecond):
			}
			continue
		}
		connWG.Add(1)
		go func(c net.Conn) {
			defer connWG.Done()
			dc := &deadlineConn{Conn: c, writeTimeout: udsWriteTimeout}
			defer func() { _ = dc.Close() }()
			_ = srv.ServeConn(ctx, dc, dc)
		}(conn)
	}
}

// runConnectUDS bridges SSH stdin/stdout to a persistent host-side agent-studio-daemon Unix socket
// so disconnecting SSH closes only this tunnel while the host daemon & AgentRuns survive (I11).
func runConnectUDS(args []string) int {
	fs := flag.NewFlagSet("connect-uds", flag.ContinueOnError)
	sock := fs.String("socket", "", "path to persistent daemon.sock")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	if *sock == "" {
		fmt.Fprintln(os.Stderr, "connect-uds: --socket is required")
		return 2
	}
	conn, err := net.DialTimeout("unix", *sock, 5*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "connect-uds: dial %s failed: %v\n", *sock, err)
		return 1
	}
	defer func() { _ = conn.Close() }()
	bridgeUDSStream(conn, os.Stdin, os.Stdout)
	return 0
}

func bridgeUDSStream(conn net.Conn, in io.Reader, out io.Writer) {
	readDone := make(chan struct{})
	go func() {
		_, _ = io.Copy(conn, in)
		if uc, ok := conn.(interface{ CloseWrite() error }); ok {
			_ = uc.CloseWrite()
		}
	}()
	go func() {
		_, _ = io.Copy(out, conn)
		close(readDone)
	}()
	<-readDone
}
