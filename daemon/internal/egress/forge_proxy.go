// Host-side read-only code-forge API proxy routed through Egress Gateway policy (M4-D1, I10).
// Never mounted on the container-facing egress.sock; callable ONLY via authenticated daemon_rpc `forge.request`.
package egress

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

const (
	defaultForgeMaxBytes    = 512 * 1024
	minForgeMaxBytes        = 1024
	maxForgeLogDownloadSize = 16 * 1024 * 1024
	defaultForgeTimeoutSec  = 15
	maxForgeTimeoutSec      = 30
	maxForgeLogRedirects    = 2
)

var (
	ErrForgeMethodForbidden   = errors.New("forge-method-not-allowed")
	ErrForgeHostForbidden     = errors.New("forge-host-not-allowed")
	ErrForgePathForbidden     = errors.New("forge-path-not-allowed")
	ErrForgeCredentialMissing = errors.New("credential-missing")
	ErrForgeEgressDenied      = errors.New("forge-egress-denied")
	ErrForgeRedirectBlocked   = errors.New("forge-redirect-blocked")
	ErrForgeInvalidParam      = errors.New("invalid-forge-param")
)

var (
	ghPullsListRe   = regexp.MustCompile(`^/repos/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/pulls$`)
	ghPullDetailRe  = regexp.MustCompile(`^/repos/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/pulls/[0-9]+(?:/(?:reviews|comments))?$`)
	ghIssuesRe      = regexp.MustCompile(`^/repos/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/issues(?:/[0-9]+(?:/comments)?)?$`)
	ghCommitCheckRe = regexp.MustCompile(`^/repos/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/commits/[0-9a-fA-F]{7,64}/(?:check-runs|status)$`)
	ghJobLogsRe     = regexp.MustCompile(`^/repos/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/actions/jobs/[0-9]+/logs$`)

	glMRListRe       = regexp.MustCompile(`^/api/v4/projects/[A-Za-z0-9._%-]+/merge_requests$`)
	glMRDetailRe     = regexp.MustCompile(`^/api/v4/projects/[A-Za-z0-9._%-]+/merge_requests/[0-9]+(?:/(?:discussions|pipelines))?$`)
	glIssuesRe       = regexp.MustCompile(`^/api/v4/projects/[A-Za-z0-9._%-]+/issues(?:/[0-9]+(?:/notes)?)?$`)
	glPipelineJobsRe = regexp.MustCompile(`^/api/v4/projects/[A-Za-z0-9._%-]+/pipelines/[0-9]+/jobs$`)
	glJobTraceRe     = regexp.MustCompile(`^/api/v4/projects/[A-Za-z0-9._%-]+/jobs/[0-9]+/trace$`)
)

var allowedForgeQueryKeys = map[string]struct{}{
	"state": {}, "head": {}, "per_page": {}, "page": {},
	"sort": {}, "direction": {}, "since": {}, "source_branch": {}, "scope": {},
	"labels": {}, "search": {}, "milestone": {}, "order_by": {},
}

// ForgeRoute maps one Profile-declared forge host to its resolved HTTPS API base and memory-only auth headers.
type ForgeRoute struct {
	Provider          string
	Host              string
	TargetBase        *url.URL
	Headers           map[string]string
	MissingCredential string
}

// forgeTLSConfigs allows unit tests to supply a local httptest TLS root pool per Gateway without race conditions.
var forgeTLSConfigs sync.Map // *Gateway -> *tls.Config

func setForgeTLSConfigForTest(g *Gateway, cfg *tls.Config) func() {
	forgeTLSConfigs.Store(g, cfg)
	return func() { forgeTLSConfigs.Delete(g) }
}

func buildForgeRoutes(p *Policy, content proto.ProfileContent, secrets map[string]string) {
	if content.Forge == nil || len(content.Forge.Hosts) == 0 {
		return
	}
	for rawHost, spec := range content.Forge.Hosts {
		provider := strings.ToLower(strings.TrimSpace(spec.Provider))
		if provider != "github" && provider != "gitlab" {
			continue
		}
		cleanHost := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(rawHost)), ":443")
		if !validGitHostRe.MatchString(cleanHost) {
			continue
		}
		rawBase := strings.TrimSpace(spec.APIBase)
		if rawBase == "" {
			if provider == "github" {
				if cleanHost == "github.com" {
					rawBase = "https://api.github.com"
				} else {
					rawBase = "https://" + cleanHost + "/api/v3"
				}
			} else {
				rawBase = "https://" + cleanHost
			}
		}
		u, err := url.Parse(rawBase)
		if err != nil || !strings.EqualFold(u.Scheme, "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			continue
		}
		u.Path = strings.TrimRight(u.Path, "/")
		hdrs := map[string]string{"User-Agent": "agent-studio-daemon"}
		if provider == "github" {
			hdrs["Accept"] = "application/vnd.github+json"
			hdrs["X-GitHub-Api-Version"] = "2022-11-28"
		} else {
			hdrs["Accept"] = "application/json"
		}
		var missing string
		if ref := strings.TrimSpace(spec.TokenRef); ref != "" {
			if tok := secrets[ref]; tok != "" {
				if provider == "github" {
					hdrs["Authorization"] = "Bearer " + tok
				} else {
					hdrs["PRIVATE-TOKEN"] = tok
				}
			} else {
				missing = ref
			}
		}
		p.ForgeRoutes[cleanHost] = ForgeRoute{
			Provider:          provider,
			Host:              cleanHost,
			TargetBase:        u,
			Headers:           hdrs,
			MissingCredential: missing,
		}
	}
}

func hasControlChar(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func validateForgePath(provider, rawPath, rawQuery string) (cleanPath, cleanQuery string, isLogs bool, err error) {
	if rawPath == "" || !strings.HasPrefix(rawPath, "/") || strings.HasPrefix(rawPath, "//") || hasControlChar(rawPath) {
		return "", "", false, fmt.Errorf("%w: malformed path", ErrForgePathForbidden)
	}
	lower := strings.ToLower(rawPath)
	if strings.Contains(rawPath, "..") || strings.Contains(rawPath, "\\") || strings.Contains(lower, "%2e") || strings.Contains(rawPath, "?") || strings.Contains(rawPath, "#") {
		return "", "", false, fmt.Errorf("%w: unsafe path segment", ErrForgePathForbidden)
	}
	switch provider {
	case "github":
		if strings.Contains(lower, "%2f") {
			return "", "", false, fmt.Errorf("%w: encoded slash forbidden on github", ErrForgePathForbidden)
		}
		switch {
		case ghJobLogsRe.MatchString(rawPath):
			isLogs = true
		case ghPullsListRe.MatchString(rawPath), ghPullDetailRe.MatchString(rawPath), ghIssuesRe.MatchString(rawPath), ghCommitCheckRe.MatchString(rawPath):
		default:
			return "", "", false, fmt.Errorf("%w: github path not allowlisted: %s", ErrForgePathForbidden, rawPath)
		}
	case "gitlab":
		for i := 0; i < len(rawPath); i++ {
			if rawPath[i] == '%' {
				if i+2 >= len(rawPath) || !strings.EqualFold(rawPath[i:i+3], "%2f") {
					return "", "", false, fmt.Errorf("%w: only %%2F percent-encoding is permitted in gitlab project path", ErrForgePathForbidden)
				}
			}
		}
		switch {
		case glJobTraceRe.MatchString(rawPath):
			isLogs = true
		case glMRListRe.MatchString(rawPath), glMRDetailRe.MatchString(rawPath), glIssuesRe.MatchString(rawPath), glPipelineJobsRe.MatchString(rawPath):
		default:
			return "", "", false, fmt.Errorf("%w: gitlab path not allowlisted: %s", ErrForgePathForbidden, rawPath)
		}
	default:
		return "", "", false, fmt.Errorf("%w: unsupported provider %q", ErrForgeInvalidParam, provider)
	}
	if rawQuery != "" {
		if hasControlChar(rawQuery) || len(rawQuery) > 1024 {
			return "", "", false, fmt.Errorf("%w: invalid query string", ErrForgePathForbidden)
		}
		vals, qerr := url.ParseQuery(rawQuery)
		if qerr != nil {
			return "", "", false, fmt.Errorf("%w: malformed query: %v", ErrForgePathForbidden, qerr)
		}
		for k := range vals {
			if _, ok := allowedForgeQueryKeys[k]; !ok {
				return "", "", false, fmt.Errorf("%w: query key %q not allowlisted", ErrForgePathForbidden, k)
			}
		}
		cleanQuery = vals.Encode()
	}
	return rawPath, cleanQuery, isLogs, nil
}

// ForgeRequest executes a bounded, read-only Forge API request strictly through the host Egress Gateway policy.
func (g *Gateway) ForgeRequest(ctx context.Context, p proto.ForgeRequestParams) (proto.ForgeRequestResult, error) {
	provider := strings.ToLower(strings.TrimSpace(p.Provider))
	if provider != "github" && provider != "gitlab" {
		return proto.ForgeRequestResult{}, fmt.Errorf("%w: provider must be github or gitlab", ErrForgeInvalidParam)
	}
	method := strings.ToUpper(strings.TrimSpace(p.Method))
	if method == "" {
		method = http.MethodGet
	}
	if method != http.MethodGet && method != http.MethodHead {
		return proto.ForgeRequestResult{}, fmt.Errorf("%w: only GET/HEAD allowed in M4 read-only mode", ErrForgeMethodForbidden)
	}
	hostKey := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(p.Host)), ":443")
	if hostKey == "" {
		return proto.ForgeRequestResult{}, fmt.Errorf("%w: host is required", ErrForgeInvalidParam)
	}
	if p.IfNoneMatch != "" && (hasControlChar(p.IfNoneMatch) || len(p.IfNoneMatch) > 256) {
		return proto.ForgeRequestResult{}, fmt.Errorf("%w: invalid if_none_match header", ErrForgeInvalidParam)
	}
	cleanPath, cleanQuery, isLogs, perr := validateForgePath(provider, p.Path, p.Query)
	if perr != nil {
		return proto.ForgeRequestResult{}, perr
	}

	pol := g.currentPolicy()
	if pol == nil {
		g.deniedCount.Add(1)
		return proto.ForgeRequestResult{}, fmt.Errorf("%w: no egress policy loaded", ErrForgeHostForbidden)
	}
	route, ok := pol.ForgeRoutes[hostKey]
	if !ok || route.Provider != provider {
		g.deniedCount.Add(1)
		return proto.ForgeRequestResult{}, fmt.Errorf("%w: forge host %q (%s) is not configured in profile", ErrForgeHostForbidden, hostKey, provider)
	}
	if route.MissingCredential != "" {
		g.deniedCount.Add(1)
		return proto.ForgeRequestResult{}, fmt.Errorf("%w: missing forge credential %s", ErrForgeCredentialMissing, route.MissingCredential)
	}

	timeoutSec := p.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = defaultForgeTimeoutSec
	} else if timeoutSec > maxForgeTimeoutSec {
		timeoutSec = maxForgeTimeoutSec
	}
	maxBytes := p.MaxBytes
	if maxBytes <= 0 || maxBytes > defaultForgeMaxBytes {
		maxBytes = defaultForgeMaxBytes
	} else if maxBytes < minForgeMaxBytes {
		maxBytes = minForgeMaxBytes
	}

	reqCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()

	curURL := *route.TargetBase
	curURL.RawPath = ""
	if provider == "gitlab" && strings.Contains(strings.ToLower(cleanPath), "%2f") {
		curURL.RawPath = singleJoiningSlash(route.TargetBase.Path, cleanPath)
		if unesc, uerr := url.PathUnescape(curURL.RawPath); uerr == nil {
			curURL.Path = unesc
		} else {
			curURL.Path = curURL.RawPath
		}
	} else {
		curURL.Path = singleJoiningSlash(route.TargetBase.Path, cleanPath)
	}
	curURL.RawQuery = cleanQuery

	var tlsCfg *tls.Config
	if rawCfg, ok := forgeTLSConfigs.Load(g); ok {
		tlsCfg, _ = rawCfg.(*tls.Config)
	}
	if tlsCfg == nil {
		tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12}
	}

	sendAuth := true
	redirected := false
	for hop := 0; hop <= maxForgeLogRedirects; hop++ {
		targetHP := normalizeConnectTarget(curURL.Host)
		rule := pol.Match(targetHP)
		if rule == nil || rule.Raw.Action == "deny" || rule.MissingCredential != "" {
			g.deniedCount.Add(1)
			return proto.ForgeRequestResult{}, fmt.Errorf("%w: egress policy denied %s", ErrForgeEgressDenied, curURL.Host)
		}
		tr := &http.Transport{
			Proxy:               nil,
			TLSClientConfig:     tlsCfg.Clone(),
			TLSHandshakeTimeout: 10 * time.Second,
			DisableKeepAlives:   true,
			DialContext: func(dctx context.Context, _network, addr string) (net.Conn, error) {
				return g.dialRule(dctx, pol, rule, addr)
			},
		}
		client := &http.Client{
			Transport: tr,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
		req, err := http.NewRequestWithContext(reqCtx, method, curURL.String(), nil)
		if err != nil {
			return proto.ForgeRequestResult{}, err
		}
		for k, v := range route.Headers {
			if !sendAuth && (strings.EqualFold(k, "Authorization") || strings.EqualFold(k, "PRIVATE-TOKEN")) {
				continue
			}
			req.Header.Set(k, v)
		}
		if hop == 0 && p.IfNoneMatch != "" {
			req.Header.Set("If-None-Match", p.IfNoneMatch)
		}
		resp, err := client.Do(req)
		if err != nil {
			tr.CloseIdleConnections()
			return proto.ForgeRequestResult{}, err
		}
		isRedirect := resp.StatusCode == http.StatusMovedPermanently ||
			resp.StatusCode == http.StatusFound ||
			resp.StatusCode == http.StatusSeeOther ||
			resp.StatusCode == http.StatusTemporaryRedirect ||
			resp.StatusCode == http.StatusPermanentRedirect
		if isRedirect {
			loc := strings.TrimSpace(resp.Header.Get("Location"))
			_ = resp.Body.Close()
			tr.CloseIdleConnections()
			if !isLogs || hop >= maxForgeLogRedirects || loc == "" {
				g.deniedCount.Add(1)
				return proto.ForgeRequestResult{}, fmt.Errorf("%w: redirect blocked (status=%d, is_logs=%v)", ErrForgeRedirectBlocked, resp.StatusCode, isLogs)
			}
			nextURL, uerr := curURL.Parse(loc)
			if uerr != nil || !strings.EqualFold(nextURL.Scheme, "https") || nextURL.Host == "" || nextURL.User != nil {
				g.deniedCount.Add(1)
				return proto.ForgeRequestResult{}, fmt.Errorf("%w: unsafe redirect target", ErrForgeRedirectBlocked)
			}
			if !strings.EqualFold(nextURL.Host, route.TargetBase.Host) || !strings.EqualFold(nextURL.Scheme, route.TargetBase.Scheme) {
				sendAuth = false
			}
			curURL = *nextURL
			redirected = true
			continue
		}

		body, truncated, rerr := readForgeBodyBounded(resp.Body, maxBytes, isLogs)
		_ = resp.Body.Close()
		tr.CloseIdleConnections()
		if rerr != nil {
			return proto.ForgeRequestResult{}, rerr
		}
		g.proxiedCount.Add(1)
		return proto.ForgeRequestResult{
			Status:             resp.StatusCode,
			ETag:               strings.TrimSpace(resp.Header.Get("ETag")),
			ContentType:        strings.TrimSpace(resp.Header.Get("Content-Type")),
			Body:               body,
			Truncated:          truncated,
			RateLimitRemaining: strings.TrimSpace(resp.Header.Get("X-RateLimit-Remaining")),
			RateLimitReset:     strings.TrimSpace(resp.Header.Get("X-RateLimit-Reset")),
			RetryAfter:         strings.TrimSpace(resp.Header.Get("Retry-After")),
			Redirected:         redirected,
		}, nil
	}
	return proto.ForgeRequestResult{}, fmt.Errorf("%w: too many redirects", ErrForgeRedirectBlocked)
}

func readForgeBodyBounded(r io.Reader, maxBytes int, tail bool) (string, bool, error) {
	if !tail {
		raw, err := io.ReadAll(io.LimitReader(r, int64(maxBytes)+1))
		if err != nil {
			return "", false, err
		}
		if len(raw) > maxBytes {
			return trimValidUTF8Prefix(raw[:maxBytes]), true, nil
		}
		return string(raw), false, nil
	}
	// Tail-anchored ring buffer for CI logs (keeps the last maxBytes while capping total download at 16 MiB).
	limited := io.LimitReader(r, maxForgeLogDownloadSize+1)
	buf := make([]byte, 0, maxBytes)
	chunk := make([]byte, 32*1024)
	total := 0
	for {
		n, err := limited.Read(chunk)
		if n > 0 {
			total += n
			data := chunk[:n]
			if len(data) >= maxBytes {
				buf = append(buf[:0], data[len(data)-maxBytes:]...)
			} else if len(buf)+len(data) <= maxBytes {
				buf = append(buf, data...)
			} else {
				drop := len(buf) + len(data) - maxBytes
				copy(buf, buf[drop:])
				buf = append(buf[:len(buf)-drop], data...)
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", false, err
		}
	}
	if total > maxBytes {
		return trimValidUTF8Suffix(buf), true, nil
	}
	return string(buf), false, nil
}

func trimValidUTF8Prefix(b []byte) string {
	for len(b) > 0 && !utf8.Valid(b) {
		b = b[:len(b)-1]
	}
	return string(b)
}

func trimValidUTF8Suffix(b []byte) string {
	for len(b) > 0 && !utf8.RuneStart(b[0]) {
		b = b[1:]
	}
	return string(b)
}
