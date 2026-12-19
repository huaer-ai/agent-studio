package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
	"github.com/deepseek-ai/agent-studio-daemon/internal/rws"
)

func buildPreviewManager(ctx context.Context, stateDir string, gw *egress.Gateway, connectURL, hostID, connectToken string, allowInsecure bool) *preview.Manager {
	return preview.NewManager(ctx, preview.ManagerConfig{
		StateRoot: stateDir,
		BlockedPorts: func() []int {
			var blocked []int
			if gw != nil {
				if addr, _ := gw.HostLoopback(); addr != "" {
					if p := preview.ExtractPort(addr); p > 0 {
						blocked = append(blocked, p)
					}
				}
			}
			// If central dsh runs on the same machine via loopback URL, block its port on bare-host preview too.
			if p := preview.ExtractLoopbackPort(connectURL); p > 0 {
				blocked = append(blocked, p)
			}
			return blocked
		},
		RWSConfig: func() (rws.Config, bool) {
			if strings.TrimSpace(connectURL) == "" {
				return rws.Config{}, false
			}
			return rws.Config{
				URL:           connectURL,
				HostID:        hostID,
				Token:         connectToken,
				Arch:          runtime.GOOS + "/" + runtime.GOARCH,
				DaemonSHA:     selfSHA256(),
				AllowInsecure: allowInsecure,
			}, true
		},
	})
}

func runUDSBridge(args []string) int {
	fs := flag.NewFlagSet("uds-bridge", flag.ContinueOnError)
	listen := fs.String("listen", "127.0.0.1:18080", "container loopback TCP address")
	sock := fs.String("socket", "/run/agent-studio/egress.sock", "host-mounted Egress Gateway UDS")
	previewSock := fs.String("preview-socket", os.Getenv("AGENT_STUDIO_PREVIEW_SOCK"), "optional host-mounted per-env :ro preview UDS")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if strings.TrimSpace(*previewSock) != "" {
		var blocked []int
		if p := preview.ExtractPort(*listen); p > 0 {
			blocked = append(blocked, p)
		}
		go preview.RunPreviewBridge(ctx, strings.TrimSpace(*previewSock), blocked...)
	}
	if err := egress.RunUDSBridge(ctx, *listen, *sock); err != nil {
		fmt.Fprintf(os.Stderr, "uds-bridge error: %v\n", err)
		return 1
	}
	return 0
}
