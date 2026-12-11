package egress

import (
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
)

const (
	sseEndpointPrefix   = "/__sse_endpoint"
	maxSSEEndpointPaths = 64
)

type sseRouteSession struct {
	gen       uint64
	signature string
	paths     map[string]int // escapedPath -> active open SSE stream refcount (0 means closed/reclaimable)
}

type reverseSnapshot struct {
	pol         *Policy
	routeKind   string
	routeName   string
	route       GatewayRoute
	target      url.URL
	sseRouteGen uint64
	restEsc     string
	notFound    bool
	sseDenied   bool
	unsafePath  bool
}

func splitFirstSegment(s string) (string, string) {
	idx := strings.IndexByte(s, '/')
	if idx < 0 {
		return s, ""
	}
	return s[:idx], s[idx:]
}

func singleJoiningSlash(a, b string) string {
	aslash := strings.HasSuffix(a, "/")
	bslash := strings.HasPrefix(b, "/")
	switch {
	case aslash && bslash:
		return a + b[1:]
	case !aslash && !bslash:
		return a + "/" + b
	default:
		return a + b
	}
}

func lookupReverseRoute(pol *Policy, escPath string) (routeKind, routeName, restEsc string, route GatewayRoute, ok bool) {
	if pol == nil {
		return "", "", "", GatewayRoute{}, false
	}
	switch {
	case strings.HasPrefix(escPath, "/_llm/"):
		routeKind = "llm"
		rawName, rest := splitFirstSegment(strings.TrimPrefix(escPath, "/_llm/"))
		if decoded, err := url.PathUnescape(rawName); err == nil {
			routeName, restEsc = decoded, rest
			route, ok = pol.LLMRoutes[routeName]
		}
	case strings.HasPrefix(escPath, "/_mcp/"):
		routeKind = "mcp"
		rawName, rest := splitFirstSegment(strings.TrimPrefix(escPath, "/_mcp/"))
		if decoded, err := url.PathUnescape(rawName); err == nil {
			routeName, restEsc = decoded, rest
			route, ok = pol.MCPRoutes[routeName]
		}
	case strings.HasPrefix(escPath, "/_git/"):
		routeKind = "git"
		rawHost, rest := splitFirstSegment(strings.TrimPrefix(escPath, "/_git/"))
		if decoded, err := url.PathUnescape(rawHost); err == nil {
			routeName, restEsc = strings.ToLower(decoded), rest
			route, ok = pol.GitRoutes[routeName]
		}
	}
	return routeKind, routeName, restEsc, route, ok
}

func sseRouteSignature(r GatewayRoute) string {
	var b strings.Builder
	b.WriteString(r.Transport)
	b.WriteByte('\x00')
	if r.TargetBase != nil {
		b.WriteString(r.TargetBase.String())
	}
	b.WriteByte('\x00')
	b.WriteString(r.MissingCredential)
	if len(r.Headers) > 0 {
		keys := make([]string, 0, len(r.Headers))
		for k := range r.Headers {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			b.WriteByte('\x00')
			b.WriteString(k)
			b.WriteByte('=')
			b.WriteString(r.Headers[k])
		}
	}
	return b.String()
}

// reconcileSSESessionsLocked preserves live SSE endpoint sessions across identical Profile re-syncs
// while evicting changed/deleted routes and bumping their generation so stale streams cannot repopulate them.
func (g *Gateway) reconcileSSESessionsLocked(policy *Policy) {
	next := make(map[string]*sseRouteSession)
	if policy != nil {
		for name, route := range policy.MCPRoutes {
			if route.Transport != "sse" || route.TargetBase == nil {
				continue
			}
			sig := sseRouteSignature(route)
			if old := g.sseSessions[name]; old != nil && old.signature == sig {
				next[name] = old
				continue
			}
			g.sseRouteGen++
			next[name] = &sseRouteSession{
				gen:       g.sseRouteGen,
				signature: sig,
				paths:     make(map[string]int),
			}
		}
	}
	g.sseSessions = next
}

func parseSSEEndpointSegment(restEsc string) (reqGen uint64, epEsc string, ok bool) {
	tail := strings.TrimPrefix(restEsc, sseEndpointPrefix)
	if !strings.HasPrefix(tail, "/g") {
		return 0, "", false
	}
	genPart, rest := splitFirstSegment(strings.TrimPrefix(tail, "/g"))
	gen, err := strconv.ParseUint(genPart, 10, 64)
	if err != nil || gen == 0 {
		return 0, "", false
	}
	if rest == "" {
		rest = "/"
	}
	return gen, rest, true
}

// hasUnsafePathSegment reports whether an escaped path contains a dot-dot segment, whether literal,
// percent-encoded (%2e%2e) or hidden behind an encoded separator (..%2f, ..%5c) that an upstream
// may decode before normalizing. Such a path could climb out of a route's base path.
func hasUnsafePathSegment(escapedPath string) bool {
	for _, seg := range strings.Split(escapedPath, "/") {
		unesc, err := url.PathUnescape(seg)
		if err != nil {
			return true
		}
		for _, part := range strings.FieldsFunc(unesc, func(r rune) bool { return r == '/' || r == '\\' }) {
			if part == ".." {
				return true
			}
		}
	}
	return false
}

// isGitSmartHTTPRequest limits /_git/<host>/ routes, which inject the Git credential, to the Git
// smart-HTTP protocol (and the repository-scoped Git LFS API) so the credential cannot be used
// against the forge's REST/GraphQL or admin APIs on the same host.
func isGitSmartHTTPRequest(method, restEsc string, query url.Values) bool {
	rest, err := url.PathUnescape(restEsc)
	if err != nil {
		return false
	}
	switch {
	case strings.HasSuffix(rest, "/info/refs"):
		svc := query.Get("service")
		return (method == http.MethodGet || method == http.MethodHead) && (svc == "git-upload-pack" || svc == "git-receive-pack")
	case strings.HasSuffix(rest, "/git-upload-pack"), strings.HasSuffix(rest, "/git-receive-pack"):
		return method == http.MethodPost
	case strings.Contains(rest, ".git/info/lfs/"):
		return true
	}
	return false
}

func mergeRawQuery(baseQuery, reqQuery string) string {
	switch {
	case baseQuery == "":
		return reqQuery
	case reqQuery == "":
		return baseQuery
	default:
		return baseQuery + "&" + reqQuery
	}
}

// snapshotReverseRoute atomically reads policy, route, SSE generation, and target resolution under ONE RLock
// so a concurrent UpdatePolicy can never pair an old route with a new generation.
func (g *Gateway) snapshotReverseRoute(escPath, reqQuery string) reverseSnapshot {
	g.mu.RLock()
	defer g.mu.RUnlock()

	pol := g.policy
	routeKind, routeName, restEsc, route, ok := lookupReverseRoute(pol, escPath)
	if !ok || route.TargetBase == nil {
		return reverseSnapshot{pol: pol, notFound: true}
	}
	snap := reverseSnapshot{pol: pol, routeKind: routeKind, routeName: routeName, route: route, restEsc: restEsc}
	var sess *sseRouteSession
	if routeKind == "mcp" && route.Transport == "sse" {
		sess = g.sseSessions[routeName]
		if sess != nil {
			snap.sseRouteGen = sess.gen
		}
	}

	target := *route.TargetBase
	if routeKind == "mcp" && (restEsc == sseEndpointPrefix || strings.HasPrefix(restEsc, sseEndpointPrefix+"/")) {
		if route.Transport != "sse" || sess == nil {
			snap.sseDenied = true
			return snap
		}
		reqGen, epEsc, parsed := parseSSEEndpointSegment(restEsc)
		if !parsed || reqGen != sess.gen || hasUnsafePathSegment(epEsc) {
			snap.sseDenied = true
			return snap
		}
		if _, allowed := sess.paths[epEsc]; !allowed {
			snap.sseDenied = true
			return snap
		}
		epPath, err := url.PathUnescape(epEsc)
		if err != nil {
			snap.sseDenied = true
			return snap
		}
		target.Path = epPath
		target.RawPath = epEsc
		target.RawQuery = reqQuery
		snap.target = target
		return snap
	}

	if hasUnsafePathSegment(restEsc) {
		snap.unsafePath = true
		return snap
	}
	if restEsc == "" {
		target.Path = route.TargetBase.Path
		target.RawPath = route.TargetBase.RawPath
	} else {
		joinedEsc := singleJoiningSlash(route.TargetBase.EscapedPath(), restEsc)
		joinedPath, err := url.PathUnescape(joinedEsc)
		if err != nil {
			snap.sseDenied = true
			return snap
		}
		target.Path = joinedPath
		target.RawPath = joinedEsc
	}
	target.RawQuery = mergeRawQuery(route.TargetBase.RawQuery, reqQuery)
	snap.target = target
	return snap
}
