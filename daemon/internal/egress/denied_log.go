package egress

import (
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

const (
	maxRecentDenied  = 50
	deniedLogMinGap  = 2 * time.Second
)

func (g *Gateway) logDeniedLocked(host, reason string, count int64) {
	nowT := time.Now()
	if !g.lastDeniedLogAt.IsZero() && nowT.Sub(g.lastDeniedLogAt) < deniedLogMinGap {
		g.suppressedLogCnt++
		return
	}
	suppressed := g.suppressedLogCnt
	g.suppressedLogCnt = 0
	g.lastDeniedLogAt = nowT
	if suppressed > 0 {
		fmt.Fprintf(os.Stderr, "agent-studio-egress: denied host=%s reason=%s count=%d suppressed=%d\n", host, reason, count, suppressed)
	} else {
		fmt.Fprintf(os.Stderr, "agent-studio-egress: denied host=%s reason=%s count=%d\n", host, reason, count)
	}
}

// sanitizeDeniedHost extracts only the lowercase host/IP from target, stripping scheme, userinfo, port, path, query, and control chars.
func sanitizeDeniedHost(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.Contains(s, "://") {
		if u, err := url.Parse(s); err == nil && u.Host != "" {
			s = u.Host
		}
	}
	if idx := strings.IndexAny(s, "/?#"); idx >= 0 {
		s = s[:idx]
	}
	if at := strings.LastIndexByte(s, '@'); at >= 0 {
		s = s[at+1:]
	}
	h := extractHost(s)
	if h == "" {
		return ""
	}
	var b strings.Builder
	for i := 0; i < len(h) && b.Len() < 253; i++ {
		c := h[i]
		if c <= 0x20 || c >= 0x7f {
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}

// recordDenied increments deniedCount and records the sanitized host/reason in the bounded newest-first ring buffer.
func (g *Gateway) recordDenied(target, reason string) {
	g.deniedCount.Add(1)
	host := sanitizeDeniedHost(target)
	cleanReason := strings.TrimSpace(reason)
	if host == "" || cleanReason == "" {
		return
	}
	if len(cleanReason) > 64 {
		cleanReason = cleanReason[:64]
	}
	now := time.Now().UTC().Format(time.RFC3339)
	g.deniedMu.Lock()
	defer g.deniedMu.Unlock()
	for i := range g.recentDenied {
		if g.recentDenied[i].Host == host && g.recentDenied[i].Reason == cleanReason {
			entry := g.recentDenied[i]
			entry.Count++
			entry.Timestamp = now
			copy(g.recentDenied[1:i+1], g.recentDenied[0:i])
			g.recentDenied[0] = entry
			g.logDeniedLocked(host, cleanReason, entry.Count)
			return
		}
	}
	entry := proto.EgressDeniedEntry{Host: host, Reason: cleanReason, Timestamp: now, Count: 1}
	if len(g.recentDenied) < maxRecentDenied {
		g.recentDenied = append(g.recentDenied, proto.EgressDeniedEntry{})
	}
	copy(g.recentDenied[1:], g.recentDenied[0:len(g.recentDenied)-1])
	g.recentDenied[0] = entry
	g.logDeniedLocked(host, cleanReason, 1)
}

func (g *Gateway) snapshotRecentDenied() []proto.EgressDeniedEntry {
	g.deniedMu.Lock()
	defer g.deniedMu.Unlock()
	if len(g.recentDenied) == 0 {
		return nil
	}
	out := make([]proto.EgressDeniedEntry, len(g.recentDenied))
	copy(out, g.recentDenied)
	return out
}

// pruneAllowedDenied drops previously policy-denied entries that are now permitted by pol while keeping lifetime deniedCount intact.
func (g *Gateway) pruneAllowedDenied(pol *Policy) {
	if pol == nil {
		return
	}
	g.deniedMu.Lock()
	defer g.deniedMu.Unlock()
	if len(g.recentDenied) == 0 {
		return
	}
	kept := g.recentDenied[:0]
	for _, item := range g.recentDenied {
		if item.Reason == "denied" {
			rule := pol.Match(item.Host)
			if rule != nil && (rule.Raw.Action == "direct" || rule.Raw.Action == "upstream_proxy") && rule.MissingCredential == "" {
				continue
			}
		}
		kept = append(kept, item)
	}
	clear(g.recentDenied[len(kept):])
	g.recentDenied = kept
}
