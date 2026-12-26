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
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/rws"
)

type runningSandboxLister interface {
	List(ctx context.Context) (proto.SandboxListResult, error)
}

type previewListenerEnsurer interface {
	EnsureEnvListener(envID string) (string, error)
}

const startupPreviewRestoreTimeout = 2 * time.Second

// restoreRunningSandboxPreviewListeners re-binds per-env preview.sock listeners for already-running
// managed sandboxes at daemon startup (before RPC serving begins), so surviving --network none
// containers automatically reconnect their reverse preview bridge after daemon restarts.
func restoreRunningSandboxPreviewListeners(ctx context.Context, sb runningSandboxLister, pm previewListenerEnsurer) int {
	if sb == nil || pm == nil {
		return 0
	}
	listCtx, cancel := context.WithTimeout(ctx, startupPreviewRestoreTimeout)
	defer cancel()
	res, err := sb.List(listCtx)
	if err != nil {
		return 0
	}
	restored := 0
	seen := make(map[string]struct{}, len(res.Containers))
	for _, c := range res.Containers {
		if !c.Running {
			continue
		}
		envID := strings.TrimSpace(c.EnvID)
		if envID == "" {
			continue
		}
		if _, dup := seen[envID]; dup {
			continue
		}
		seen[envID] = struct{}{}
		if _, err := pm.EnsureEnvListener(envID); err == nil {
			restored++
		}
	}
	return restored
}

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
				PingPeriod:    20 * time.Second,
				ReadTimeout:   75 * time.Second,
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
