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
	"os/user"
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
	"github.com/deepseek-ai/agent-studio-daemon/internal/worktree"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) > 0 && args[0] == "uds-bridge" {
		return runUDSBridge(args[1:])
	}
	if len(args) > 0 && args[0] == "connect-uds" {
		return runConnectUDS(args[1:])
	}

	var (
		stateDir      string
		listenUDS     string
		connectURL    string
		hostID        string
		tokenFile     string
		allowInsecure bool
		showVersion   bool
		showArch      bool
	)
	defaultState := defaultStateDir()
	fs := flag.NewFlagSet("agent-studio-daemon", flag.ContinueOnError)
	fs.StringVar(&stateDir, "state-dir", defaultState, "host daemon isolated state directory")
	fs.StringVar(&listenUDS, "listen-uds", "", "optional Unix Domain Socket path for local/SSH persistent RPC mode")
	fs.StringVar(&connectURL, "connect-url", os.Getenv("AGENT_STUDIO_CONNECT_URL"), "outbound Reverse WebSocket URL of central dsh (/agent-studio/daemon-ws)")
	fs.StringVar(&hostID, "host-id", os.Getenv("AGENT_STUDIO_HOST_ID"), "registered host_id sent in Reverse WebSocket handshake")
	fs.StringVar(&tokenFile, "token-file", os.Getenv("AGENT_STUDIO_TOKEN_FILE"), "path to 0600 file holding persistent Bearer host token")
	fs.BoolVar(&allowInsecure, "allow-insecure", os.Getenv("AGENT_STUDIO_ALLOW_INSECURE") == "1", "explicitly allow non-loopback plaintext ws:// (unsafe; use wss:// in production)")
	fs.BoolVar(&showVersion, "version", false, "print version and exit")
	fs.BoolVar(&showArch, "print-arch", false, "print os/arch and exit")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	if showVersion {
		fmt.Printf("agent-studio-daemon %s (protocol %s, %s/%s)\n", proto.DaemonVersion, proto.ProtocolVersion, runtime.GOOS, runtime.GOARCH)
		return 0
	}
	if showArch {
		fmt.Printf("%s/%s\n", runtime.GOOS, runtime.GOARCH)
		return 0
	}

	// Validate --connect-url token BEFORE touching stateDir or egress.sock so a misconfigured
	// invocation never unlinks or disrupts an active daemon's socket (#225).
	var connectToken string
	if connectURL != "" {
		var tokErr error
		connectToken, tokErr = readToken(tokenFile)
		if tokErr != nil {
			fmt.Fprintf(os.Stderr, "agent-studio-daemon: invalid connect token: %v\n", tokErr)
			return 2
		}
		if connectToken == "" {
			fmt.Fprintln(os.Stderr, "agent-studio-daemon: --connect-url requires --token-file (or AGENT_STUDIO_TOKEN_FILE / AGENT_STUDIO_HOST_TOKEN)")
			return 2
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var stateErr error
	stateDir, stateErr = resolveStateDir(stateDir)
	if stateErr != nil {
		fmt.Fprintf(os.Stderr, "agent-studio-daemon: %v\n", stateErr)
		return 1
	}

	managedDir := filepath.Join(stateDir, "managed")
	egressDir := filepath.Join(stateDir, "egress")
	egressSock := filepath.Join(egressDir, "egress.sock")
	// Keep read-only Verifier socket path shorter than egress/egress.sock so sun_path (108 bytes) never overflows.
	egressRODir := filepath.Join(stateDir, "ro")
	egressROSock := filepath.Join(egressRODir, "egress.sock")

	gw := egress.NewGateway(egressSock).WithReadOnlySocket(egressROSock).WithAuthRoot(filepath.Join(stateDir, "auth"))
	if err := gw.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "agent-studio-daemon: start egress gateway failed: %v\n", err)
		return 1
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = gw.Close(shutCtx)
	}()

	sb := sandbox.NewManager(managedDir, egressDir, stateDir, nil).WithReadOnlyEgressDir(egressRODir)
	// Custom --token-file or --listen-uds may live outside stateDir; sandbox roots must never expose them (#198).
	var protected []string
	for _, raw := range []string{tokenFile, listenUDS} {
		if strings.TrimSpace(raw) != "" {
			if abs, err := filepath.Abs(raw); err == nil {
				protected = append(protected, abs)
			}
		}
	}
	if len(protected) > 0 {
		sb.WithProtectedPaths(protected...)
	}
	wt := worktree.NewManager(stateDir, sb).WithWorktreesRoot(os.Getenv("AGENT_STUDIO_WORKTREES_ROOT"))
	sb.WithManagedWorktreeLookup(wt.ManagedPathFor)
	prevMgr := buildPreviewManager(ctx, stateDir, gw, connectURL, hostID, connectToken, allowInsecure)
	defer prevMgr.Close()
	sb.WithPreviewHooks(prevMgr.EnsureEnvListener, prevMgr.CloseEnv)
	restoreRunningSandboxPreviewListeners(ctx, sb, prevMgr)
	srv := &rpc.Server{
		Gateway:    gw,
		Syncer:     syncer.New(managedDir).WithCacheDir(filepath.Join(stateDir, "plugin-cache")).WithFetcher(syncer.GitFetcher{Timeout: gitFetchTimeout()}),
		Sandbox:    sb,
		Worktree:   wt,
		Preview:    prevMgr,
		Supervisor: runner.NewSupervisor().WithManagedDir(managedDir).WithHostGateway(gw.HostLoopback).WithDockerHost(sb.DockerHost).WithSandboxCodexSetup(sb.EnsureCodexConfig).WithSandboxAgySetup(sb.EnsureAgyTokenProjection).WithSubTokenCheck(gw.HasSubscriptionToken),
		Exec:         hostexec.NewManager().WithDockerHost(sb.DockerHost),
		Uploads:      hostfs.NewUploadManager(),
		BinarySHA256: selfSHA256(),
	}

	if listenUDS != "" || connectURL != "" {
		fmt.Fprintf(os.Stderr, "agent-studio-daemon: starting version=%s arch=%s/%s state_dir=%s uds=%q rws=%t\n",
			proto.DaemonVersion, runtime.GOOS, runtime.GOARCH, stateDir, listenUDS, connectURL != "")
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
			cfg := rws.Config{
				URL:           connectURL,
				HostID:        hostID,
				Token:         connectToken,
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
		fmt.Fprintln(os.Stderr, "agent-studio-daemon: shutdown complete")
		select {
		case err := <-errCh:
			fmt.Fprintf(os.Stderr, "agent-studio-daemon: %v\n", err)
			return 1
		default:
		}
		return 0
	}

	if err := srv.ServeConn(ctx, os.Stdin, os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "agent-studio-daemon: stdio rpc error: %v\n", err)
		return 1
	}
	return 0
}

const maxTokenFileBytes = 64 * 1024

func hasASCIIControl(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func readToken(path string) (string, error) {
	if path != "" {
		f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err != nil {
			return "", fmt.Errorf("open token file %q: %w", path, err)
		}
		defer func() { _ = f.Close() }()
		fi, err := f.Stat()
		if err != nil {
			return "", fmt.Errorf("stat token file %q: %w", path, err)
		}
		if !fi.Mode().IsRegular() {
			return "", fmt.Errorf("token file %q must be a regular file", path)
		}
		if fi.Mode().Perm()&0o077 != 0 {
			return "", fmt.Errorf("token file %q has insecure permissions %04o (must not be group/world accessible, use 0600)", path, fi.Mode().Perm())
		}
		raw, err := io.ReadAll(io.LimitReader(f, maxTokenFileBytes+1))
		if err != nil {
			return "", fmt.Errorf("read token file %q: %w", path, err)
		}
		if len(raw) > maxTokenFileBytes {
			return "", fmt.Errorf("token file %q exceeds maximum size", path)
		}
		tok := strings.TrimSpace(string(raw))
		if tok == "" {
			return "", fmt.Errorf("token file %q is empty", path)
		}
		if hasASCIIControl(tok) {
			return "", fmt.Errorf("token file %q contains forbidden control characters", path)
		}
		return tok, nil
	}
	tok := strings.TrimSpace(os.Getenv("AGENT_STUDIO_HOST_TOKEN"))
	if tok != "" && hasASCIIControl(tok) {
		return "", errors.New("AGENT_STUDIO_HOST_TOKEN contains forbidden control characters")
	}
	return tok, nil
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

func defaultStateDir() string {
	home := strings.TrimSpace(os.Getenv("HOME"))
	if home == "" {
		if uh, err := os.UserHomeDir(); err == nil {
			home = strings.TrimSpace(uh)
		}
	}
	if home == "" {
		if u, err := user.Current(); err == nil {
			home = strings.TrimSpace(u.HomeDir)
		}
	}
	if home == "" {
		return ".agent-studio-daemon"
	}
	return filepath.Join(home, ".agent-studio-daemon")
}

func resolveStateDir(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		s = defaultStateDir()
	}
	abs, err := filepath.Abs(s)
	if err != nil {
		return "", fmt.Errorf("resolve --state-dir %q: %w", raw, err)
	}
	return filepath.Clean(abs), nil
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
	if ul, ok := ln.(*net.UnixListener); ok {
		ul.SetUnlinkOnClose(false)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(path)
		return err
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
