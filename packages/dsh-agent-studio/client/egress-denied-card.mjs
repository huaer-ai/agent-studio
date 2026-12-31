// Egress Gateway status card with bounded recent-denied domain inspection and 1-click Allow / Route via Proxy.
// Inlined into workspaces-tab.mjs via assets.mjs; pure helpers live in egress-helpers.mjs.
import {
  edApplyEgressRule, edCanQuickAllow, edCollectProfileDenied,
  edDetectProfileProxy, edIsSafePublicHostname, edValidateProxyUrl,
} from './egress-helpers.mjs';
export {
  edApplyEgressRule, edCanQuickAllow, edCollectProfileDenied,
  edDetectProfileProxy, edIsSafePublicHostname, edValidateProxyUrl,
};

export function edFormatDeniedTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch (err) {
    void err;
    return '';
  }
}

const ED_DISMISSED_PREFIX = 'agent-studio:egress-dismissed:';

function edLoadDismissed(hostId) {
  if (!hostId) return [];
  try {
    const raw = globalThis.localStorage?.getItem(`${ED_DISMISSED_PREFIX}${hostId}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string') : [];
  } catch { return []; }
}

function edSaveDismissed(hostId, list) {
  if (!hostId) return;
  try {
    if (!list.length) globalThis.localStorage?.removeItem(`${ED_DISMISSED_PREFIX}${hostId}`);
    else globalThis.localStorage?.setItem(`${ED_DISMISSED_PREFIX}${hostId}`, JSON.stringify(list.slice(0, 100)));
  } catch (err) { void err; }
}

export function createEgressGatewayCard({ React, call, Badge, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect = () => {} } = React;

  return function EgressGatewayCard({ t, hostId, host, profile, st, stale, hostLabel, onDone }) {
    const [busyKey, setBusyKey] = useState(null);
    const [proxyPromptHost, setProxyPromptHost] = useState(null);
    const [proxyDraft, setProxyDraft] = useState('http://127.0.0.1:10080');
    const [dismissed, setDismissed] = useState(() => edLoadDismissed(hostId));
    const [showDismissed, setShowDismissed] = useState(false);
    const [notice, setNotice] = useState(null);
    const [err, setErr] = useState(null);

    useEffect(() => {
      setDismissed(edLoadDismissed(hostId));
      setProxyPromptHost(null);
      setNotice(null);
      setErr(null);
    }, [hostId]);

    const recent = Array.isArray(st?.recent_denied) ? st.recent_denied : [];
    const dismissedSet = new Set(dismissed);
    const visibleRecent = showDismissed ? recent : recent.filter(item => !dismissedSet.has(item.host));
    const hiddenCount = recent.filter(item => dismissedSet.has(item.host)).length;
    const detectedProxy = profile?.content ? edDetectProfileProxy(profile.content) : null;

    const updateDismissed = nextList => {
      const uniq = [...new Set(nextList)];
      setDismissed(uniq);
      edSaveDismissed(hostId, uniq);
    };
    const toggleDismissHost = targetHost => {
      if (dismissedSet.has(targetHost)) updateDismissed(dismissed.filter(h0 => h0 !== targetHost));
      else updateDismissed([...dismissed, targetHost]);
    };
    const dismissAllVisible = () => updateDismissed([...dismissed, ...recent.map(r => r.host).filter(Boolean)]);
    const restoreAllDismissed = () => { updateDismissed([]); setShowDismissed(false); };

    const applyRule = async (entryHost, action, upstream = '', credRef = '') => {
      if (!profile?.profile_id) return;
      const key = `${action}:${entryHost}`;
      setBusyKey(key); setErr(null); setNotice(null);
      try {
        const nextContent = edApplyEgressRule(profile.content, entryHost, action, upstream, credRef);
        const res = await call('profile.update', {
          profile_id: profile.profile_id,
          content: nextContent,
          ...(profile.digest ? { expected_digest: profile.digest } : {}),
        });
        setProxyPromptHost(null);
        const synced = res?.host_sync?.synced?.length ?? 0;
        const msg = action === 'upstream_proxy'
          ? (t.egressAllowedProxy ? t.egressAllowedProxy(entryHost, upstream, synced) : `Routed ${entryHost} via ${upstream} (synced ${synced} host).`)
          : (t.egressAllowedDirect ? t.egressAllowedDirect(entryHost, synced) : `Allowed ${entryHost} direct (synced ${synced} host).`);
        setNotice(msg);
        await onDone?.();
      } catch (failure) {
        setErr(failure);
      } finally {
        setBusyKey(null);
      }
    };

    const onClickProxy = entryHost => {
      if (detectedProxy?.upstream) {
        void applyRule(entryHost, 'upstream_proxy', detectedProxy.upstream, detectedProxy.credential_ref);
        return;
      }
      setProxyPromptHost(cur => (cur === entryHost ? null : entryHost));
      setErr(null);
    };

    return h('div', { className: 'as-card', 'data-testid': 'egress-card', 'data-host-id': hostId },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, hostLabel),
        h(Badge, { state: st.listening ? 'connected' : 'suspended', label: st.listening ? t.state.connected : t.state.disconnected }),
        stale ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': 'egress-stale' }, t.staleEgress) : null,
        h('span', { className: 'as-chip' }, t.egressRules(st.rules_count ?? 0)),
        h('span', { className: 'as-chip', 'data-tone': 'ok' }, t.egressProxied(st.proxied_count ?? 0)),
        h('span', { className: 'as-chip', 'data-tone': (st.denied_count ?? 0) > 0 ? 'warn' : undefined }, t.egressDenied(st.denied_count ?? 0)),
        st.socket_path ? h('details', { className: 'as-muted' }, h('summary', null, t.details), h('code', { className: 'as-mono' }, st.socket_path)) : null),
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '6px' }, 'data-testid': 'egress-allow-notice' },
        h('span', { className: 'as-grow' }, notice),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setNotice(null), testId: 'egress-allow-notice-dismiss' })) : null,
      err ? h(Problem, { t, error: err, className: 'as-note', testId: 'egress-allow-error' }) : null,
      recent.length > 0 ? h('details', { open: visibleRecent.length > 0, className: 'as-section', style: { gap: '6px', marginTop: '6px' }, 'data-testid': 'egress-denied-list' },
        h('summary', { className: 'as-head', style: { cursor: 'pointer', fontSize: '12px', fontWeight: 500 } },
          h('span', { className: 'as-muted as-grow' },
            t.egressRecentDeniedTitle ? t.egressRecentDeniedTitle(visibleRecent.length) : `Recently blocked targets (${visibleRecent.length})`),
          visibleRecent.length > 0 ? h(Button, {
            label: t.egressDismissAllBtn ?? 'Ignore all', small: true, variant: 'ghost',
            onClick: ev => { ev.preventDefault(); ev.stopPropagation(); dismissAllVisible(); },
            testId: `egress-dismiss-all-${hostId}`,
          }) : null,
          hiddenCount > 0 ? h(Button, {
            label: showDismissed ? (t.egressHideIgnoredBtn ?? 'Hide ignored') : (t.egressShowIgnoredBtn ? t.egressShowIgnoredBtn(hiddenCount) : `Ignored (${hiddenCount})`),
            small: true, variant: 'ghost',
            onClick: ev => { ev.preventDefault(); ev.stopPropagation(); setShowDismissed(v => !v); },
            testId: `egress-toggle-ignored-${hostId}`,
          }) : null,
          hiddenCount > 0 && showDismissed ? h(Button, {
            label: t.egressRestoreIgnoredBtn ?? 'Restore all', small: true, variant: 'ghost',
            onClick: ev => { ev.preventDefault(); ev.stopPropagation(); restoreAllDismissed(); },
            testId: `egress-restore-all-${hostId}`,
          }) : null),
        visibleRecent.length === 0 ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': 'egress-all-ignored' },
          t.egressAllIgnoredHint ?? 'All recently blocked telemetry domains are ignored.') : null,
        ...visibleRecent.map(item => {
          const canAllow = edCanQuickAllow(item);
          const isSsrf = item.reason === 'ssrf-blocked';
          const isIgnored = dismissedSet.has(item.host);
          const ts = edFormatDeniedTime(item.timestamp);
          const showProxyForm = proxyPromptHost === item.host;
          const validDraft = edValidateProxyUrl(proxyDraft);
          return h('div', { key: `${item.host}:${item.reason}`, className: 'as-section', style: { gap: '4px', opacity: isIgnored ? 0.65 : 1 } },
            h('div', { className: 'as-list-row', 'data-testid': `egress-denied-row-${item.host}` },
              h('code', { className: 'as-mono', style: { fontWeight: 600 } }, item.host),
              Number(item.count) > 1 ? h('span', { className: 'as-chip as-mono', 'data-tone': 'warn' }, `×${item.count}`) : null,
              h('span', { className: 'as-chip as-mono', 'data-tone': isSsrf ? 'bad' : 'warn', title: item.reason }, t.egressReasons?.[item.reason] ?? item.reason),
              ts ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, ts) : null,
              h('span', { className: 'as-grow' }),
              h('div', { className: 'as-actions' },
                canAllow && profile ? h(Button, {
                  label: busyKey === `direct:${item.host}` ? t.loading : `✓ ${t.egressAllowDirectBtn ?? 'Allow direct'}`,
                  small: true, disabled: busyKey !== null, testId: `egress-allow-direct-${item.host}`,
                  onClick: () => { void applyRule(item.host, 'direct'); },
                }) : null,
                canAllow && profile ? h(Button, {
                  label: busyKey === `upstream_proxy:${item.host}` ? t.loading : `↳ ${t.egressAllowProxyBtn ?? 'Via proxy'}`,
                  small: true, variant: 'ghost', disabled: busyKey !== null, testId: `egress-allow-proxy-${item.host}`,
                  title: detectedProxy?.upstream ? `${t.egressAllowProxyBtn ?? 'Via proxy'}: ${detectedProxy.upstream}` : undefined,
                  onClick: () => onClickProxy(item.host),
                }) : null,
                canAllow && !profile
                  ? h('span', { className: 'as-muted', style: { fontSize: '11px' } }, t.egressBindProfileHint ?? 'Bind a profile to allow')
                  : isSsrf
                    ? h('span', { className: 'as-muted', style: { fontSize: '11px' } }, t.egressSsrfPolicyHint ?? 'Private IP/DNS blocked (edit CIDR in Profile)')
                    : null,
                h(Button, {
                  label: isIgnored ? (t.egressRestoreBtn ?? 'Restore') : (t.egressIgnoreBtn ?? 'Ignore'),
                  small: true, variant: 'ghost', testId: `egress-ignore-${item.host}`,
                  onClick: () => toggleDismissHost(item.host),
                }))),
            showProxyForm ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' }, 'data-testid': `egress-proxy-form-${item.host}` },
              h('div', { className: 'as-list-row' },
                h('input', {
                  className: 'as-input as-mono as-grow', value: proxyDraft, placeholder: 'http://127.0.0.1:10080',
                  'aria-invalid': proxyDraft.trim() && !validDraft ? 'true' : undefined,
                  'data-testid': `egress-proxy-input-${item.host}`,
                  onChange: e => setProxyDraft(e.target.value),
                  onKeyDown: e => {
                    if (e.key === 'Escape') { e.preventDefault(); setProxyPromptHost(null); }
                    else if (e.key === 'Enter' && validDraft && busyKey === null) { e.preventDefault(); void applyRule(item.host, 'upstream_proxy', validDraft); }
                  },
                }),
                h(Button, {
                  label: t.save ?? 'Save', small: true, variant: 'primary', disabled: !validDraft || busyKey !== null,
                  testId: `egress-proxy-save-${item.host}`,
                  onClick: () => { if (validDraft) void applyRule(item.host, 'upstream_proxy', validDraft); },
                }),
                h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setProxyPromptHost(null) })),
              proxyDraft.trim() && !validDraft ? h('div', { className: 'as-muted', style: { color: 'var(--as-danger)', fontSize: '11.5px', padding: '0 8px' }, role: 'alert', 'data-testid': `egress-proxy-invalid-${item.host}` },
                t.egressProxyInvalidHint ?? 'Use http:// or https:// host:port (no embedded username/password).') : null) : null);
        })) : null);
  };
}
