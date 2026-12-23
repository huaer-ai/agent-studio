package egress

import (
	"context"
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
	ctx       context.Context
	cancel    context.CancelFunc
	paths     map[string]int // escapedPath -> active open SSE stream refcount (0 means closed/reclaimable)
}

type reverseSnapshot struct {
	pol            *Policy
	tr             *http.Transport
	routeKind      string
	routeName      string
	restEsc        string
	route          GatewayRoute
	target         url.URL
	sseRouteGen    uint64
	sseCtx         context.Context
	notFound       bool
	sseDenied      bool
	unsafePath     bool
	isSubscription bool
	subBackend     string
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
			routeName, restEsc = strings.TrimSuffix(strings.ToLower(decoded), ":443"), rest
			route, ok = pol.GitRoutes[routeName]
		}
	}
	return routeKind, routeName, restEsc, route, ok
}

func sseRouteSignature(pol *Policy, r GatewayRoute) string {
	var b strings.Builder
	b.WriteString(r.Transport)
	b.WriteByte('\x00')
	if r.TargetBase != nil {
		b.WriteString(r.TargetBase.String())
		b.WriteByte('\x00')
		b.WriteString(ruleSignature(pol.Match(r.TargetBase.Host)))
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
	if pol != nil {
		for i := range pol.Rules {
			cr := &pol.Rules[i]
			if cr.HasSingleIP || cr.CIDR != nil {
				b.WriteByte('\x01')
				b.WriteString(ruleSignature(cr))
			}
		}
	}
	return b.String()
}

// reconcileSSESessionsLocked preserves live SSE endpoint sessions across identical Profile re-syncs
// while evicting changed/deleted routes, bumping their generation, and returning cancel funcs for evicted streams.
func (g *Gateway) reconcileSSESessionsLocked(policy *Policy) []context.CancelFunc {
	next := make(map[string]*sseRouteSession)
	kept := make(map[*sseRouteSession]bool)
	if policy != nil {
		for name, route := range policy.MCPRoutes {
			if route.Transport != "sse" || route.TargetBase == nil {
				continue
			}
			sig := sseRouteSignature(policy, route)
			if old := g.sseSessions[name]; old != nil && old.signature == sig {
				next[name] = old
				kept[old] = true
				continue
			}
			g.sseRouteGen++
			sessCtx, sessCancel := context.WithCancel(context.Background())
			next[name] = &sseRouteSession{
				gen:       g.sseRouteGen,
				signature: sig,
				ctx:       sessCtx,
				cancel:    sessCancel,
				paths:     make(map[string]int),
			}
		}
	}
	var evicted []context.CancelFunc
	for _, old := range g.sseSessions {
		if old != nil && !kept[old] && old.cancel != nil {
			evicted = append(evicted, old.cancel)
		}
	}
	g.sseSessions = next
	return evicted
}

func (g *Gateway) cancelAllSSESessionsLocked() []context.CancelFunc {
	if len(g.sseSessions) == 0 {
		return nil
	}
	cancels := make([]context.CancelFunc, 0, len(g.sseSessions))
	for _, sess := range g.sseSessions {
		if sess != nil && sess.cancel != nil {
			cancels = append(cancels, sess.cancel)
		}
	}
	g.sseSessions = make(map[string]*sseRouteSession)
	return cancels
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

func hasUnsafePathSegment(escapedPath string) bool {
	if strings.ContainsAny(escapedPath, "\\\x00") {
		return true
	}
	for _, seg := range strings.Split(escapedPath, "/") {
		if seg == ".." || seg == "." {
			return true
		}
		unesc, err := url.PathUnescape(seg)
		if err != nil || strings.ContainsAny(unesc, "\\\x00") {
			return true
		}
		for _, part := range strings.FieldsFunc(unesc, func(r rune) bool { return r == '/' || r == '\\' }) {
			if part == ".." || part == "." {
				return true
			}
		}
	}
	return false
}

// isAllowedGitSmartHTTP restricts /_git/<host>/ strictly to Git Smart-HTTP and repository-scoped
// Git LFS endpoints so injected Git credentials can never be used against GitHub/GitLab REST or GraphQL APIs (#51).
func isAllowedGitSmartHTTP(method, restEsc, rawQuery string) bool {
	if restEsc == "" || !strings.HasPrefix(restEsc, "/") || hasUnsafePathSegment(restEsc) {
		return false
	}
	trimmed := strings.TrimPrefix(restEsc, "/")
	if idx := strings.Index(trimmed, ".git/info/lfs/"); idx > 0 && trimmed[idx-1] != '/' && idx+len(".git/info/lfs/") < len(trimmed) {
		switch method {
		case "GET", "HEAD", "POST", "PUT":
			return true
		default:
			return false
		}
	}
	switch method {
	case "GET", "HEAD":
		if !strings.HasSuffix(trimmed, "/info/refs") {
			return false
		}
		repoPart := strings.TrimSuffix(trimmed, "/info/refs")
		if repoPart == "" || strings.HasPrefix(repoPart, "/") {
			return false
		}
		vals, err := url.ParseQuery(rawQuery)
		if err != nil || len(vals) != 1 {
			return false
		}
		svcs := vals["service"]
		if len(svcs) != 1 {
			return false
		}
		return svcs[0] == "git-upload-pack" || svcs[0] == "git-receive-pack"
	case "POST":
		if strings.HasSuffix(trimmed, "/git-upload-pack") {
			return len(strings.TrimSuffix(trimmed, "/git-upload-pack")) > 0
		}
		if strings.HasSuffix(trimmed, "/git-receive-pack") {
			return len(strings.TrimSuffix(trimmed, "/git-receive-pack")) > 0
		}
		return false
	default:
		return false
	}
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
	pol := g.policy
	tr := g.transport
	authRoot := g.authRoot
	subUpstreams := g.subUpstreams
	subTokens := g.subTokens
	routeKind, routeName, restEsc, route, ok := lookupReverseRoute(pol, escPath)
	if !ok && routeKind == "llm" && strings.HasPrefix(routeName, SubscriptionRoutePrefix) {
		g.mu.RUnlock()
		subBackend, _, _ := parseSubscriptionRoute(routeName)
		subRoute, subOK := resolveSubscriptionRoute(authRoot, subUpstreams, subTokens, routeName)
		if !subOK || subRoute.TargetBase == nil {
			return reverseSnapshot{pol: pol, tr: tr, notFound: true}
		}
		snap := reverseSnapshot{pol: pol, tr: tr, routeKind: routeKind, routeName: routeName, restEsc: restEsc, route: subRoute, isSubscription: true, subBackend: subBackend}
		return finalizeReverseTarget(snap, subRoute, restEsc, reqQuery)
	}
	if !ok || route.TargetBase == nil {
		g.mu.RUnlock()
		return reverseSnapshot{pol: pol, tr: tr, notFound: true}
	}
	snap := reverseSnapshot{pol: pol, tr: tr, routeKind: routeKind, routeName: routeName, restEsc: restEsc, route: route}
	defer g.mu.RUnlock()
	var sess *sseRouteSession
	if routeKind == "mcp" && route.Transport == "sse" {
		sess = g.sseSessions[routeName]
		if sess != nil {
			snap.sseRouteGen = sess.gen
			snap.sseCtx = sess.ctx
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

	return finalizeReverseTarget(snap, route, restEsc, reqQuery)
}

func finalizeReverseTarget(snap reverseSnapshot, route GatewayRoute, restEsc, reqQuery string) reverseSnapshot {
	target := *route.TargetBase
	if restEsc != "" && hasUnsafePathSegment(restEsc) {
		snap.unsafePath = true
		return snap
	}
	if snap.routeKind == "llm" && route.API == "anthropic-messages" && restEsc != "" {
		basePath := strings.TrimRight(route.TargetBase.EscapedPath(), "/")
		if !strings.HasSuffix(basePath, "/v1") && (restEsc == "/messages" || strings.HasPrefix(restEsc, "/messages/")) {
			restEsc = "/v1" + restEsc
		} else if strings.HasSuffix(basePath, "/v1") && (restEsc == "/v1" || strings.HasPrefix(restEsc, "/v1/")) {
			restEsc = strings.TrimPrefix(restEsc, "/v1")
		}
	}
	if restEsc == "" {
		target.Path = route.TargetBase.Path
		target.RawPath = route.TargetBase.RawPath
	} else {
		joinedEsc := singleJoiningSlash(route.TargetBase.EscapedPath(), restEsc)
		joinedPath, err := url.PathUnescape(joinedEsc)
		if err != nil {
			snap.unsafePath = true
			return snap
		}
		target.Path = joinedPath
		target.RawPath = joinedEsc
	}
	target.RawQuery = mergeRawQuery(route.TargetBase.RawQuery, reqQuery)
	snap.target = target
	return snap
}
