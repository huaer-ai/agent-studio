package rws

import (
	"context"
	"io"
	"time"
)

// ConnectLoop keeps a persistent outbound Reverse WebSocket session alive with exponential backoff,
// ping keepalive, and Pong read-deadline detection against silent NAT/firewall blackholes.
func ConnectLoop(ctx context.Context, cfg Config, serve func(context.Context, io.Reader, io.Writer) error) {
	minB := cfg.MinBackoff
	if minB <= 0 {
		minB = time.Second
	}
	maxB := cfg.MaxBackoff
	if maxB <= 0 {
		maxB = 30 * time.Second
	}
	pingPeriod := cfg.PingPeriod
	if pingPeriod <= 0 {
		pingPeriod = 15 * time.Second
	}
	if cfg.ReadTimeout <= 0 {
		cfg.ReadTimeout = pingPeriod * 3
	}
	backoff := minB

	for {
		if ctx.Err() != nil {
			return
		}
		conn, err := Dial(ctx, cfg)
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
				backoff *= 2
				if backoff > maxB {
					backoff = maxB
				}
				continue
			}
		}
		connectedAt := time.Now()
		connCtx, cancel := context.WithCancel(ctx)
		go func() {
			ticker := time.NewTicker(pingPeriod)
			defer ticker.Stop()
			for {
				select {
				case <-connCtx.Done():
					return
				case <-ticker.C:
					if err := conn.WritePing([]byte("ping")); err != nil {
						_ = conn.Close()
						return
					}
				}
			}
		}()
		go func() {
			<-connCtx.Done()
			_ = conn.Close()
		}()
		r, w := conn.newNDJSONStreams(cancel)
		_ = serve(connCtx, r, w)
		cancel()
		if rc, ok := r.(io.Closer); ok {
			_ = rc.Close()
		}
		_ = conn.Close()
		if time.Since(connectedAt) >= 10*time.Second {
			backoff = minB
		} else {
			backoff *= 2
			if backoff > maxB {
				backoff = maxB
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}
