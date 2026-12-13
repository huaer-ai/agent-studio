// agent-studio-daemon: zero-dependency static Go Host Daemon & container-external Egress Gateway (Q10=A, N3).
// Primary transport: outbound Reverse WebSocket (--connect-url) with zero SSH & zero Node.js on host.
// Also supports persistent local UDS (--listen-uds) and stdio / connect-uds for optional SSH fallback.
// Supports linux/amd64 and linux/arm64 static compilation (CGO_ENABLED=0).
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostfs"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/rpc"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/rws"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "uds-bridge" {
		runUDSBridge(os.Args[2:])
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "connect-uds" {
		runConnectUDS(os.Args[2:])
		return
	}

	var (
		stateDir    string
		listenUDS   string
		connectURL  string
		hostID        string
		tokenFile     string
		allowInsecure bool
		showVersion   bool
		showArch      bool
	)
	defaultState := filepath.Join(os.Getenv("HOME"), ".agent-studio-daemon")
	flag.StringVar(&stateDir, "state-dir", defaultState, "host daemon isolated state directory")
	flag.StringVar(&listenUDS, "listen-uds", "", "optional Unix Domain Socket path for local/SSH persistent RPC mode")
	flag.StringVar(&connectURL, "connect-url", os.Getenv("AGENT_STUDIO_CONNECT_URL"), "outbound Reverse WebSocket URL of central dsh (/agent-studio/daemon-ws)")
	flag.StringVar(&hostID, "host-id", os.Getenv("AGENT_STUDIO_HOST_ID"), "registered host_id sent in Reverse WebSocket handshake")
	flag.StringVar(&tokenFile, "token-file", os.Getenv("AGENT_STUDIO_TOKEN_FILE"), "path to 0600 file holding persistent Bearer host token")
	flag.BoolVar(&allowInsecure, "allow-insecure", os.Getenv("AGENT_STUDIO_ALLOW_INSECURE") == "1", "explicitly allow non-loopback plaintext ws:// (unsafe; use wss:// in production)")
	flag.BoolVar(&showVersion, "version", false, "print version and exit")
	flag.BoolVar(&showArch, "print-arch", false, "print os/arch and exit")
	flag.Parse()

	if showVersion {
		fmt.Printf("agent-studio-daemon %s (protocol %s, %s/%s)\n", proto.DaemonVersion, proto.ProtocolVersion, runtime.GOOS, runtime.GOARCH)
		return
	}
	if showArch {
		fmt.Printf("%s/%s\n", runtime.GOOS, runtime.GOARCH)
		return
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	managedDir := filepath.Join(stateDir, "managed")
	egressDir := filepath.Join(stateDir, "egress")
	egressSock := filepath.Join(egressDir, "egress.sock")

	gw := egress.NewGateway(egressSock)
	if err := gw.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "agent-studio-daemon: start egress gateway failed: %v\n", err)
		os.Exit(1)
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	sb := sandbox.NewManager(managedDir, egressDir, stateDir, nil)
	// #83: sandbox workspace roots may never overlap the token file or the daemon binary.
	sb.WithProtectedPaths(absOrEmpty(tokenFile), selfExecutable())
	srv := &rpc.Server{
		Gateway:    gw,
		Syncer:     syncer.New(managedDir).WithCacheDir(filepath.Join(stateDir, "plugin-cache")).WithFetcher(syncer.GitFetcher{Timeout: gitFetchTimeout()}),
		Sandbox:    sb,
		Supervisor: runner.NewSupervisor().WithManagedDir(managedDir).WithHostGateway(gw.HostLoopback).WithDockerHost(sb.DockerHost).WithSandboxCodexSetup(sb.EnsureCodexConfig),
		Exec:       hostexec.NewManager().WithDockerHost(sb.DockerHost),
		Uploads:    hostfs.NewUploadManager(),
	}

	if listenUDS != "" || connectURL != "" {
		var wg sync.WaitGroup
		errCh := make(chan error, 2)
		if listenUDS != "" {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := serveUDS(ctx, listenUDS, srv); err != nil {
					errCh <- fmt.Errorf("uds server: %w", err)
					stop()
				}
			}()
		}
		if connectURL != "" {
			token := readToken(tokenFile)
			if token == "" {
				fmt.Fprintln(os.Stderr, "agent-studio-daemon: --connect-url requires --token-file (or AGENT_STUDIO_TOKEN_FILE / AGENT_STUDIO_HOST_TOKEN)")
				os.Exit(2)
			}
			cfg := rws.Config{
				URL:           connectURL,
				HostID:        hostID,
				Token:         token,
				Arch:          runtime.GOOS + "/" + runtime.GOARCH,
				DaemonSHA:     selfSHA256(),
				AllowInsecure: allowInsecure,
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				rws.ConnectLoop(ctx, cfg, srv.ServeConn)
			}()
		}
		wg.Wait()
		select {
		case err := <-errCh:
			fmt.Fprintf(os.Stderr, "agent-studio-daemon: %v\n", err)
			os.Exit(1)
		default:
		}
		return
	}

	if err := srv.ServeConn(ctx, os.Stdin, os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "agent-studio-daemon: stdio rpc error: %v\n", err)
		os.Exit(1)
	}
}

func readToken(path string) string {
	if path != "" {
		if raw, err := os.ReadFile(path); err == nil {
			if tok := strings.TrimSpace(string(raw)); tok != "" {
				return tok
			}
		}
	}
	return strings.TrimSpace(os.Getenv("AGENT_STUDIO_HOST_TOKEN"))
}

func selfSHA256() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	f, err := os.Open(exe)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func gitFetchTimeout() time.Duration {
	if raw := strings.TrimSpace(os.Getenv("AGENT_STUDIO_GIT_FETCH_TIMEOUT_SEC")); raw != "" {
		if sec, err := strconv.Atoi(raw); err == nil && sec >= 1 && sec <= 600 {
			return time.Duration(sec) * time.Second
		}
	}
	return 60 * time.Second
}

func serveUDS(ctx context.Context, path string, srv *rpc.Server) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if _, statErr := os.Lstat(path); statErr == nil {
		if probe, dialErr := net.DialTimeout("unix", path, 500*time.Millisecond); dialErr == nil {
			_ = probe.Close()
			return fmt.Errorf("uds socket %s is already served by an active daemon", path)
		}
		_ = os.Remove(path)
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(path)
		return err
	}
	ownInfo, _ := os.Lstat(path)
	defer func() {
		_ = ln.Close()
		if curInfo, statErr := os.Lstat(path); statErr == nil && ownInfo != nil && os.SameFile(ownInfo, curInfo) {
			_ = os.Remove(path)
		}
	}()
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
		go func(c net.Conn) {
			defer func() { _ = c.Close() }()
			_ = srv.ServeConn(ctx, c, c)
		}(conn)
	}
}

func runUDSBridge(args []string) {
	fs := flag.NewFlagSet("uds-bridge", flag.ExitOnError)
	listen := fs.String("listen", "127.0.0.1:18080", "container loopback TCP address")
	sock := fs.String("socket", "/run/agent-studio/egress.sock", "host-mounted Egress Gateway UDS")
	_ = fs.Parse(args)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := egress.RunUDSBridge(ctx, *listen, *sock); err != nil {
		fmt.Fprintf(os.Stderr, "uds-bridge error: %v\n", err)
		os.Exit(1)
	}
}

// runConnectUDS bridges SSH stdin/stdout to a persistent host-side agent-studio-daemon Unix socket
// so disconnecting SSH closes only this tunnel while the host daemon & AgentRuns survive (I11).
func runConnectUDS(args []string) {
	fs := flag.NewFlagSet("connect-uds", flag.ExitOnError)
	sock := fs.String("socket", "", "path to persistent daemon.sock")
	_ = fs.Parse(args)
	if *sock == "" {
		fmt.Fprintln(os.Stderr, "connect-uds: --socket is required")
		os.Exit(2)
	}
	conn, err := net.DialTimeout("unix", *sock, 5*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "connect-uds: dial %s failed: %v\n", *sock, err)
		os.Exit(1)
	}
	defer func() { _ = conn.Close() }()
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(conn, os.Stdin)
		if uc, ok := conn.(*net.UnixConn); ok {
			_ = uc.CloseWrite()
		}
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(os.Stdout, conn)
		done <- struct{}{}
	}()
	<-done
}

// absOrEmpty returns an absolute form of a configured path, or "" when unset.
func absOrEmpty(p string) string {
	if strings.TrimSpace(p) == "" {
		return ""
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return ""
	}
	return abs
}

// selfExecutable returns the running daemon binary's path, or "" when it cannot be determined.
func selfExecutable() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return exe
}
