package rws

import (
	"context"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"strings"
	"time"
)

func jitteredBackoff(minB, cur, maxB time.Duration) time.Duration {
	if cur < minB {
		cur = minB
	}
	high := cur * 3
	if high > maxB {
		high = maxB
	}
	if high <= minB {
		return minB
	}
	return minB + time.Duration(rand.Int64N(int64(high-minB)+1))
}

func redactRWSLogErr(err error) string {
	if err == nil {
		return ""
	}
	s := strings.ReplaceAll(strings.ReplaceAll(err.Error(), "\n", " "), "\r", " ")
	if idx := strings.Index(strings.ToLower(s), "bearer "); idx >= 0 {
		s = s[:idx] + "Bearer <redacted>"
	}
	if len(s) > 180 {
		s = s[:180] + "..."
	}
	return s
}

// ConnectLoop keeps a persistent outbound Reverse WebSocket session alive with decorrelated jittered backoff,
// rate-limited redacted stderr logging (Ops-P0-9, DistSys-P1-7), ping keepalive, and Pong read-deadline detection.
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
	var lastErrLog time.Time
	var suppressedErrs int

	logDialErr := func(err error, wait time.Duration) {
		now := time.Now()
		if !lastErrLog.IsZero() && now.Sub(lastErrLog) < 30*time.Second {
			suppressedErrs++
			return
		}
		if suppressedErrs > 0 {
			_, _ = fmt.Fprintf(os.Stderr, "agent-studio-rws: dial failed host_id=%s retry_in=%s suppressed=%d err=%q\n", cfg.HostID, wait.Round(time.Millisecond), suppressedErrs, redactRWSLogErr(err))
			suppressedErrs = 0
		} else {
			_, _ = fmt.Fprintf(os.Stderr, "agent-studio-rws: dial failed host_id=%s retry_in=%s err=%q\n", cfg.HostID, wait.Round(time.Millisecond), redactRWSLogErr(err))
		}
		lastErrLog = now
	}

	for {
		if ctx.Err() != nil {
			return
		}
		conn, err := Dial(ctx, cfg)
		if err != nil {
			wait := jitteredBackoff(minB, backoff, maxB)
			logDialErr(err, wait)
			backoff = wait
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
				continue
			}
		}
		lastErrLog = time.Time{}
		suppressedErrs = 0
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
		serveErr := serve(connCtx, r, w)
		cancel()
		if rc, ok := r.(io.Closer); ok {
			_ = rc.Close()
		}
		_ = conn.Close()
		dur := time.Since(connectedAt)
		if dur >= 10*time.Second {
			backoff = minB
		} else {
			backoff = jitteredBackoff(minB, backoff, maxB)
		}
		if ctx.Err() == nil {
			_, _ = fmt.Fprintf(os.Stderr, "agent-studio-rws: disconnected host_id=%s after=%s retry_in=%s err=%q\n", cfg.HostID, dur.Round(time.Millisecond), backoff.Round(time.Millisecond), redactRWSLogErr(serveErr))
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}
