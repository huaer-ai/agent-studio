// v1.2 First-Class Code Agents (T3 Code ProviderInstance view) + DSH Single-Source-of-Truth Model Pool + Subscription Login (BYOS) + v2.2 Account Pool.
// Inlined into profiles-tab.mjs via assets.mjs to keep the exact 5-asset contract.
import { createSubscriptionPoolPanel } from './agents-pool-ui.mjs';

async function agCopyText(text) {
  const str = String(text ?? '');
  if (!str) return false;
  const clip = globalThis.navigator?.clipboard;
  if (typeof clip?.writeText === 'function') {
    try { await clip.writeText(str); return true; } catch (err) { console.debug?.('[agent-studio] clipboard write fallback', err); }
  }
  const doc = globalThis.document;
  if (!doc?.body || typeof doc.execCommand !== 'function') return false;
  const ta = doc.createElement('textarea');
  ta.value = str;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;left:-9999px;top:0';
  doc.body.appendChild(ta);
  try {
    ta.select();
    return Boolean(doc.execCommand('copy'));
  } catch (err) {
    console.debug?.('[agent-studio] execCommand copy failed', err);
    return false;
  } finally {
    ta.remove();
  }
}

export function createAgentsTab({ React, call, Button, Problem, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;
  const SubscriptionPoolPanel = createSubscriptionPoolPanel({ React, call, Button, Problem });

  function SubscriptionLoginBox({ t, agent, hostId, onDone, onCancel }) {
    const [flow, setFlow] = useState(null);
    const [starting, setStarting] = useState(false);
    const [codeInput, setCodeInput] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [copied, setCopied] = useState(false);
    const [copiedUrl, setCopiedUrl] = useState(false);
    const [err, setErr] = useState(null);
    const pollTimer = useRef(null);
    const activeFlowRef = useRef(null);

    const stopPoll = () => {
      if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null; }
    };

    const isTerminal = st => ['authorized', 'failed', 'cancelled'].includes(st);
    const cancelRemote = f => {
      if (f?.flow_id && !isTerminal(f.status)) {
        void call('agent_auth.login_cancel', { host_id: hostId, flow_id: f.flow_id }).catch(e => { void e; });
      }
    };

    useEffect(() => {
      let alive = true;
      setStarting(true); setErr(null); setFlow(null); activeFlowRef.current = null;
      void call('agent_auth.login_start', { host_id: hostId, backend: agent.id }).then(res => {
        if (!alive) { cancelRemote(res); return; }
        activeFlowRef.current = res;
        setFlow(res);
      }).catch(e => {
        if (alive) setErr(e);
      }).finally(() => {
        if (alive) setStarting(false);
      });
      return () => {
        alive = false;
        stopPoll();
        cancelRemote(activeFlowRef.current);
        activeFlowRef.current = null;
      };
    }, [agent.id, hostId]);

    useEffect(() => {
      stopPoll();
      if (!flow?.flow_id || isTerminal(flow.status)) {
        if (flow?.status === 'authorized') void onDone?.();
        return undefined;
      }
      let cancelled = false;
      let pollInFlight = false;
      let consecutiveErrs = 0;
      pollTimer.current = setInterval(() => {
        if (cancelled || pollInFlight) return;
        pollInFlight = true;
        void call('agent_auth.login_poll', { host_id: hostId, flow_id: flow.flow_id })
          .then(next => {
            if (cancelled) return;
            consecutiveErrs = 0;
            activeFlowRef.current = next;
            setFlow(next);
            if (isTerminal(next.status)) stopPoll();
          })
          .catch(e => {
            if (cancelled) return;
            consecutiveErrs += 1;
            const code = String(e?.code ?? '');
            if (consecutiveErrs >= 3 || ['http-401', 'http-403', 'unauthorized', 'forbidden', 'not-found', 'login-flow-not-found'].includes(code)) {
              setErr(e);
              stopPoll();
            }
          })
          .finally(() => { pollInFlight = false; });
      }, 2000);
      return () => { cancelled = true; stopPoll(); };
    }, [flow?.flow_id, flow?.status, hostId]);

    const submitCode = async ev => {
      ev?.preventDefault?.();
      if (!flow?.flow_id || !codeInput.trim() || submitting) return;
      setSubmitting(true); setErr(null);
      try {
        const next = await call('agent_auth.login_submit', { host_id: hostId, flow_id: flow.flow_id, input: codeInput.trim() });
        activeFlowRef.current = next;
        setFlow(next); setCodeInput('');
      } catch (e) {
        setErr(e);
      } finally {
        setSubmitting(false);
      }
    };

    const cancel = async () => {
      stopPoll();
      const cur = activeFlowRef.current;
      activeFlowRef.current = null;
      if (cur?.flow_id && !isTerminal(cur.status)) {
        try { await call('agent_auth.login_cancel', { host_id: hostId, flow_id: cur.flow_id }); } catch (e) { void e; }
      }
      onCancel?.();
    };

    const copyDeviceCode = async () => {
      if (!flow?.device_code) return;
      if (await agCopyText(flow.device_code)) { setCopied(true); setTimeout(() => setCopied(false), 1800); }
    };
    const copyAuthUrl = async () => {
      if (!flow?.auth_url) return;
      if (await agCopyText(flow.auth_url)) { setCopiedUrl(true); setTimeout(() => setCopiedUrl(false), 1800); }
    };

    const isEn = t.agentsReady === 'Ready';
    const agentLabel = (isEn && agent.name_en) ? agent.name_en : agent.name;
    const subLabel = (isEn && agent.subscription_label_en) ? agent.subscription_label_en : (agent.subscription_label ?? t.agentsSourceSub ?? 'Subscription');
    const hintText = (flow?.instructions_key && t[flow.instructions_key]) || flow?.instructions || '';

    return h('div', { className: 'as-auth-box', 'data-testid': `auth-flow-${agent.id}` },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-grow' }, `${agent.icon} ${agentLabel} · ${subLabel}`),
        h('span', { className: 'as-chip', 'data-tone': flow?.status === 'authorized' ? 'ok' : flow?.status === 'failed' ? 'bad' : 'warn' },
          starting ? (t.agentLoginStarting ?? 'Starting…') : (flow?.status ?? 'pending')),
        h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: cancel })),
      hintText ? h('div', { className: 'as-muted' }, hintText) : null,
      (() => {
        const safeAuthUrl = typeof flow?.auth_url === 'string' && /^https?:\/\//i.test(flow.auth_url.trim()) ? flow.auth_url.trim() : null;
        return safeAuthUrl ? h('div', { className: 'as-row' },
          h('a', {
            href: safeAuthUrl, target: '_blank', rel: 'noopener noreferrer',
            className: 'as-btn as-btn-primary as-btn-small', 'data-testid': `auth-open-url-${agent.id}`,
          }, t.agentLoginOpenUrl ?? 'Open authorization page ↗'),
          h(Button, { label: copiedUrl ? (t.agentLoginCopied ?? '✓ Copied') : (t.agentLoginCopyUrl ?? 'Copy link'), small: true, onClick: copyAuthUrl, testId: `auth-copy-url-${agent.id}` }),
          h('span', { className: 'as-mono as-sub as-grow', title: safeAuthUrl }, safeAuthUrl)) : null;
      })(),
      flow?.device_code ? h('div', { className: 'as-row' },
        h('span', { className: 'as-device-code', 'data-testid': `auth-device-code-${agent.id}` }, flow.device_code),
        h(Button, { label: copied ? (t.agentLoginCopied ?? '✓ Copied') : (t.agentLoginCopyCode ?? 'Copy code'), small: true, onClick: copyDeviceCode })) : null,
      flow && !isTerminal(flow.status) ? h('form', { className: 'as-row', style: { flexWrap: 'nowrap' }, onSubmit: submitCode },
        h('input', {
          type: 'password', className: 'as-input as-grow', value: codeInput,
          placeholder: flow.needs_input ? (t.agentLoginCodeReq ?? 'Paste code & press Enter…') : (t.agentLoginCodeOpt ?? 'Optional: paste one-time code'),
          onChange: e => setCodeInput(e.target.value), 'data-testid': `auth-code-input-${agent.id}`,
        }),
        h(Button, { label: submitting ? (t.agentLoginSubmitting ?? 'Submitting…') : (t.agentLoginSubmit ?? 'Submit code'), small: true, submit: true, disabled: submitting || !codeInput.trim() })) : null,
      flow?.output_lines?.length > 0 ? h('pre', { className: 'as-mono as-muted', style: { margin: 0, maxHeight: '96px', overflow: 'auto', whiteSpace: 'pre-wrap' } }, flow.output_lines.join('\n')) : null,
      flow?.error ? h('div', { className: 'as-note', 'data-tone': 'bad' }, flow.error) : null,
      err ? h(Problem, { t, error: err, className: 'as-note' }) : null);
  }

  return function AgentsTab({ t, data, onOpenQuickSetup, go }) {
    const hosts = data.hosts ?? [];
    const onlineHosts = hosts.filter(x => x.daemon_online);
    const [selectedHostId, setSelectedHostId] = useState(() => onlineHosts[0]?.host_id ?? hosts[0]?.host_id ?? '');
    const [catalog, setCatalog] = useState(null);
    const [loading, setLoading] = useState(false);
    const [syncing, setSyncing] = useState(false);
    const [loginAgentId, setLoginAgentId] = useState(null);
    const [expandedAgent, setExpandedAgent] = useState(null);
    const [poolAgentId, setPoolAgentId] = useState(null);
    const [clusterBusy, setClusterBusy] = useState(null);
    const [confirmLogoutId, setConfirmLogoutId] = useState(null);
    const [notice, setNotice] = useState(null);
    const [err, setErr] = useState(null);
    const reqSeqRef = useRef(0);
    const isEn = t.agentsReady === 'Ready';
    const hostKey = hosts.map(x => `${x.host_id}:${x.daemon_online ? 1 : 0}`).join(',');

    useEffect(() => {
      if (!selectedHostId || !hosts.some(x => x.host_id === selectedHostId)) {
        setSelectedHostId(onlineHosts[0]?.host_id ?? hosts[0]?.host_id ?? '');
      }
    }, [hostKey, selectedHostId]);

    const loadCatalog = useCallback(async (probeAuth = false) => {
      const seq = ++reqSeqRef.current;
      setLoading(true); setErr(null);
      try {
        const res = await call('agents.catalog', { ...(selectedHostId ? { host_id: selectedHostId } : {}), probe_auth: probeAuth });
        if (reqSeqRef.current === seq) setCatalog(res);
      } catch (e) {
        if (reqSeqRef.current === seq) setErr(e);
      } finally {
        if (reqSeqRef.current === seq) setLoading(false);
      }
    }, [selectedHostId]);

    useEffect(() => {
      let alive = true;
      void loadCatalog(false).then(() => { if (alive) void loadCatalog(true); });
      return () => { alive = false; };
    }, [loadCatalog]);

    useEffect(() => {
      const onSaved = () => { void loadCatalog(false); };
      globalThis.addEventListener?.('agent-studio:profile-quick-saved', onSaved);
      return () => globalThis.removeEventListener?.('agent-studio:profile-quick-saved', onSaved);
    }, [loadCatalog]);

    const toggleAutoSync = async nextVal => {
      setSyncing(true); setErr(null); setNotice(null);
      try {
        const res = await call('dsh.models.sync_toggle', { auto_sync: nextVal, sync_now: true });
        const n = res?.host_sync?.synced?.length ?? 0;
        setNotice(t.agentsSyncDone ? t.agentsSyncDone(n) : `Synced ${n} host(s).`);
        await loadCatalog(false);
      } catch (e) { setErr(e); } finally { setSyncing(false); }
    };

    const toggleRouteSync = async (route, enabled) => {
      setSyncing(true); setErr(null);
      try {
        await call('dsh.models.sync_toggle', { route, enabled, sync_now: true });
        await loadCatalog(false);
      } catch (e) { setErr(e); } finally { setSyncing(false); }
    };

    const logoutAgent = async agent => {
      if (!selectedHostId || clusterBusy) return;
      setClusterBusy(`logout:${agent.id}`); setConfirmLogoutId(null); setErr(null); setNotice(null);
      try {
        await call('agent_auth.logout', { host_id: selectedHostId, backend: agent.id });
        const label = (isEn && agent.name_en) ? agent.name_en : agent.name;
        setNotice(t.agentsLogoutDone ? t.agentsLogoutDone(label) : `Signed out ${label}.`);
        await loadCatalog(true);
      } catch (e) { setErr(e); } finally { setClusterBusy(null); }
    };

    const adoptCluster = async agent => {
      if (!selectedHostId || clusterBusy) return;
      setClusterBusy(`adopt:${agent.id}`); setErr(null); setNotice(null);
      try {
        const res = await call('agent_auth.adopt_cluster', { host_id: selectedHostId, backend: agent.id });
        const n = res?.host_sync?.synced?.length ?? 0, label = (isEn && agent.name_en) ? agent.name_en : agent.name;
        setNotice(t.agentsAdoptDone ? t.agentsAdoptDone(label, n) : `Promoted ${label} to cluster (${n} host(s)).`);
        await loadCatalog(true);
      } catch (e) { setErr(e); } finally { setClusterBusy(null); }
    };

    const refreshCluster = async agent => {
      if (clusterBusy) return;
      setClusterBusy(`refresh:${agent.id}`); setErr(null); setNotice(null);
      try {
        const res = await call('agent_auth.refresh_cluster', { backend: agent.id, force: true });
        const n = res?.host_sync?.synced?.length ?? 0, label = (isEn && agent.name_en) ? agent.name_en : agent.name;
        setNotice(t.agentsRefreshDone ? t.agentsRefreshDone(label, n) : `Refreshed ${label} (${n} host(s)).`);
        await loadCatalog(true);
      } catch (e) { setErr(e); } finally { setClusterBusy(null); }
    };

    const dsh = catalog?.dsh_models ?? { auto_sync: true, providers: [], dsh_settings_writable: false };
    const visibleDshProviders = dsh.providers.filter(p => p.routable || (p.models?.length ?? 0) > 0);
    const agents = catalog?.agents ?? [], totalDshModels = visibleDshProviders.reduce((sum, p) => sum + (p.models?.length ?? 0), 0);

    return h('div', { className: 'as-section', 'data-testid': 'agents-tab' },
      h(SectionHead, { title: t.agentsUnifiedModelsTitle ?? 'Unified Model Pool', count: visibleDshProviders.length },
        h('div', { className: 'as-actions' },
          h(Button, { label: syncing ? (t.agentsSyncing ?? 'Syncing…') : (t.agentsSyncNow ?? 'Sync all hosts'), small: true, disabled: syncing, onClick: () => toggleAutoSync(dsh.auto_sync), testId: 'dsh-models-sync-now' }),
          h(Button, { label: t.agentsAddProvider ?? '+ Add model provider', small: true, variant: 'primary', onClick: () => onOpenQuickSetup?.({ hostId: selectedHostId, targetMode: 'dsh' }), testId: 'dsh-models-add-btn' }))),
      h('div', { className: 'as-card' },
        h('div', { className: 'as-head' },
          h('label', { className: 'as-check-row as-grow' },
            h('input', { type: 'checkbox', checked: dsh.auto_sync !== false, disabled: syncing, onChange: e => toggleAutoSync(e.target.checked), 'data-testid': 'dsh-auto-sync-toggle' }),
            h('strong', null, t.agentsAutoSyncLabel ?? 'Auto-sync DSH Settings → Models to all remote hosts')),
          catalog !== null ? h('span', { className: 'as-chip', 'data-tone': totalDshModels > 0 ? 'ok' : 'warn' }, `${totalDshModels} ${t.qsModelsCount ?? 'models'}`) : null),
        h('div', { className: 'as-muted' }, t.agentsAutoSyncDesc ?? ''),
        catalog === null ? h('div', { className: 'as-muted' }, t.agentsLoadingPool ?? 'Loading Unified Model Pool & Code Agents…')
          : visibleDshProviders.length === 0 ? h('div', { className: 'as-note', 'data-tone': 'warn' }, t.agentsNoDshProviders ?? 'No DSH providers yet.')
          : h('div', { className: 'as-scroll', style: { maxHeight: '220px' } },
            ...visibleDshProviders.map(p => h('div', { key: p.route, className: 'as-list-row', 'data-testid': `dsh-provider-row-${p.route}` },
              h('span', { className: 'as-dot', 'data-tone': p.configured ? 'ok' : 'warn' }),
              h('strong', { className: 'as-mono', style: { whiteSpace: 'nowrap', flex: 'none' } }, p.displayName || p.route),
              h('span', { className: 'as-chip' }, p.api),
              !p.configured ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, t.agentsKeyMissing ?? 'API Key unset') : null,
              h('span', { className: 'as-muted as-name', title: p.baseURL || 'builtin' }, `${p.models.length} ${t.qsModelsCount ?? 'models'} · ${p.baseURL || 'builtin'}`),
              h(Button, { label: !p.configured ? (t.agentsSetKeyBtn ?? 'Set key') : (t.edit ?? 'Edit'), small: true, variant: !p.configured ? 'primary' : 'ghost', onClick: () => onOpenQuickSetup?.({ hostId: selectedHostId, targetMode: 'dsh', initialProvider: p }), testId: !p.configured ? `dsh-provider-set-key-${p.route}` : `dsh-provider-edit-${p.route}` }),
              p.routable ? h('label', { className: 'as-muted', style: { display: 'inline-flex', gap: '5px', alignItems: 'center', cursor: 'pointer', flex: 'none' } },
                h('input', { type: 'checkbox', checked: p.sync_enabled, disabled: syncing || !dsh.auto_sync, onChange: e => toggleRouteSync(p.route, e.target.checked) }),
                t.agentsSyncHostChk ?? 'Sync hosts') : h('span', { className: 'as-chip' }, t.agentsDshOnlyChip ?? 'DSH only'))))),

      err ? h(Problem, { t, error: err, className: 'as-note' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status' }, notice) : null,

      h(SectionHead, { title: t.agentsProvidersTitle ?? 'Code Agents', count: agents.length },
        h('div', { className: 'as-actions' },
          hosts.length > 0 ? h('select', { className: 'as-input', value: selectedHostId, onChange: e => { setLoginAgentId(null); setSelectedHostId(e.target.value); }, 'data-testid': 'agents-host-select' },
            ...hosts.map(x => h('option', { key: x.host_id, value: x.host_id }, `${x.daemon_online ? '●' : '○'} ${x.name}`))) : null,
          h(Button, { label: loading ? (t.agentsProbing ?? 'Probing…') : (t.agentsRefreshBtn ?? 'Probe CLIs & auth'), small: true, disabled: loading, onClick: () => loadCatalog(true), testId: 'agents-refresh-btn' }),
          h(Button, { label: t.agentsProfilesLink ?? 'Profiles & egress', small: true, variant: 'ghost', onClick: () => go?.('profiles') }))),

      agents.length === 0 && !loading
        ? h(Empty, { text: t.agentsEmpty ?? 'No Code Agents available.' })
        : h('div', { className: 'as-agent-grid' },
          ...agents.map(agent => {
            const hostInfo = agent.hosts?.find(x => x.host_id === selectedHostId) ?? agent.hosts?.[0] ?? null;
            const headlessOk = agent.headless_login_supported !== false;
            const canLogin = agent.supports_subscription && headlessOk && hostInfo?.daemon_online && hostInfo?.cli_installed;
            const isLoggingIn = loginAgentId === agent.id;
            const isExpanded = expandedAgent === agent.id;
            const isPoolOpen = poolAgentId === agent.id;
            const poolInfo = agent.subscription_pool ?? null;
            const label = (isEn && agent.name_en) ? agent.name_en : agent.name;
            const subLabel = (isEn && agent.subscription_label_en) ? agent.subscription_label_en : agent.subscription_label;
            const subExpired = Boolean(hostInfo?.subscription_authenticated && agent.cluster_auth?.expired);
            const subOnlyExpired = subExpired && agent.models.length > 0 && agent.models.every(m => m.source === 'subscription');
            const effectiveReady = Boolean(agent.ready && !subOnlyExpired);
            return h('div', { key: agent.id, className: 'as-agent-card', 'data-ready': String(effectiveReady), 'data-testid': `agent-card-${agent.id}` },
              h('div', { className: 'as-head' },
                h('span', { className: 'as-agent-icon', 'aria-hidden': true }, agent.icon || '⚙'),
                h('div', { className: 'as-grow', style: { minWidth: 0 } },
                  h('div', { className: 'as-title' }, label),
                  h('div', { className: 'as-sub as-mono' }, agent.dsh_provider ?? (agent.id === 'dsh' ? (t.agentsDshSubtitle ?? 'central loop + remote router') : agent.id))),
                h('span', {
                  className: 'as-chip',
                  'data-tone': subOnlyExpired ? 'bad' : (agent.ready ? 'ok' : (agent.cli_installed ? 'warn' : 'bad')),
                  'data-testid': `agent-status-chip-${agent.id}`,
                },
                  subOnlyExpired ? (t.agentsTokenExpired ?? 'Token expired')
                    : (agent.ready ? (t.agentsReady ?? 'Ready') : (agent.cli_installed ? (t.agentsNeedsSetup ?? 'Needs setup') : (t.agentsMissingCli ?? 'Missing CLI'))))),

              h('div', { className: 'as-chips' },
                agent.cli_name ? h('span', { className: 'as-chip', 'data-tone': hostInfo?.cli_installed ? 'ok' : undefined },
                  hostInfo?.cli_installed ? `CLI ✓ ${agent.cli_name}` : `${t.agentsMissingCli ?? 'Missing'} ${agent.cli_name}`) : h('span', { className: 'as-chip', 'data-tone': 'ok' }, t.agentsDshNative ?? 'DSH Native'),
                agent.supports_subscription ? h('span', {
                  className: 'as-chip', 'data-tone': hostInfo?.subscription_authenticated ? (subExpired ? 'bad' : 'ok') : 'warn',
                  title: hostInfo?.subscription_source === 'ambient' ? (t.agentsSubAmbientHint ?? '') : (agent.cluster_auth?.email || undefined),
                  'data-testid': `agent-sub-chip-${agent.id}`,
                },
                  hostInfo?.subscription_authenticated
                    ? (hostInfo.subscription_source === 'cluster'
                      ? `${t.agentsSubCluster ?? '🌐 Cluster-shared'}${subExpired ? ` · ${t.agentPoolExpired ?? 'Expired'}` : (agent.cluster_auth?.ttl_sec != null ? ` · ${t.agentPoolFmtMin ? t.agentPoolFmtMin(Math.ceil(agent.cluster_auth.ttl_sec / 60)) : `${Math.ceil(agent.cluster_auth.ttl_sec / 60)}m`}` : '')}`
                      : hostInfo.subscription_source === 'managed' ? (t.agentsSubManaged ?? '✓ Signed in') : (t.agentsSubAmbient ?? '✓ Host signed in'))
                    : (t.agentsSubUnset ?? 'Not signed in')) : null,
                hostInfo?.sandbox_proxy_ready ? h('span', {
                  className: 'as-chip',
                  'data-tone': agent.id === 'agy' && subExpired ? 'bad' : 'ok',
                  'data-testid': `agent-sandbox-chip-${agent.id}`,
                },
                  agent.id === 'agy'
                    ? (subExpired ? (t.agentsSandboxShortTokenExpired ?? 'Sandbox token expired') : (t.agentsSandboxShortTokenOk ?? 'Sandbox short-lived token ✓'))
                    : (t.agentsSandboxProxyOk ?? 'Sandbox proxy ✓')) : null,
                hostInfo?.proxy_hint ? h('span', {
                  className: 'as-chip',
                  'data-tone': (agent.cluster_auth?.origin_proxy_hint && agent.cluster_auth.origin_proxy_hint !== hostInfo.proxy_hint) ? 'warn' : 'ok',
                  title: agent.cluster_auth?.origin_proxy_hint === hostInfo.proxy_hint
                    ? (t.agentsProxyAlignedHint ?? 'Token refresh & sandbox egress share this proxy')
                    : (agent.cluster_auth?.origin_proxy_hint
                      ? (t.agentsProxyMismatchHint ? t.agentsProxyMismatchHint(hostInfo.proxy_hint, agent.cluster_auth.origin_proxy_hint) : `Proxy differs from refresh host (${agent.cluster_auth.origin_proxy_hint})`)
                      : undefined),
                  'data-testid': `agent-proxy-chip-${agent.id}`,
                }, agent.cluster_auth?.origin_proxy_hint === hostInfo.proxy_hint
                  ? `🌐 ${hostInfo.proxy_hint} · ${t.agentsProxyAligned ?? 'Same proxy ✓'}`
                  : `🌐 ${hostInfo.proxy_hint}`) : null,
                !hostInfo?.proxy_hint && agent.cluster_auth?.origin_proxy_hint ? h('span', {
                  className: 'as-chip', 'data-tone': 'warn', 'data-testid': `agent-proxy-warn-${agent.id}`,
                  title: t.agentsProxyMismatchHint ? t.agentsProxyMismatchHint('direct', agent.cluster_auth.origin_proxy_hint) : `Refresh uses ${agent.cluster_auth.origin_proxy_hint}`,
                }, `⚠ ${t.agentsProxyDirectWarn ? t.agentsProxyDirectWarn(agent.cluster_auth.origin_proxy_hint) : `Direct ≠ ${agent.cluster_auth.origin_proxy_hint}`}`) : null,
                agent.cluster_auth?.installation_id ? h('span', {
                  className: 'as-chip as-mono', 'data-testid': `agent-install-id-${agent.id}`,
                  title: `${t.agentsStableDeviceHint ?? 'Pinned device ID + active-2h auto-renew'}: ${agent.cluster_auth.installation_id}`,
                }, `${agent.cluster_auth.active_window ? '⟳' : '⏸'} ID ${agent.cluster_auth.installation_id.slice(0, 8)}`) : null,
                poolInfo && poolInfo.total_slots > 1 ? h('span', {
                  className: 'as-chip', 'data-tone': poolInfo.cooldown_slots > 0 ? 'warn' : 'ok',
                  'data-testid': `agent-pool-chip-${agent.id}`,
                }, `👥 ${poolInfo.ready_slots}/${poolInfo.total_slots}`) : null,
                h('span', { className: 'as-chip' }, t.agentsModelsAvailable ? t.agentsModelsAvailable(agent.models.length) : `${agent.models.length} models`)),

              h('div', { className: 'as-actions' },
                agent.supports_subscription && headlessOk ? h(Button, {
                  label: hostInfo?.subscription_authenticated ? (t.agentsReloginBtn ?? 'Re-authenticate') : (t.agentsLoginBtn ? t.agentsLoginBtn(subLabel) : `🔑 ${subLabel ?? 'Sign in'}`),
                  small: true, variant: hostInfo?.subscription_authenticated ? undefined : 'primary',
                  disabled: !canLogin, title: !canLogin ? (t.agentsLoginDisabledHint ?? '') : undefined,
                  onClick: () => setLoginAgentId(isLoggingIn ? null : agent.id),
                  testId: `agent-login-btn-${agent.id}`,
                }) : null,
                hostInfo?.local_adoptable ? h(Button, {
                  label: clusterBusy === `adopt:${agent.id}` ? (t.agentsAdoptingCluster ?? 'Promoting…') : (t.agentsAdoptClusterBtn ?? 'Promote to cluster'),
                  small: true, variant: 'primary', disabled: Boolean(clusterBusy),
                  onClick: () => adoptCluster(agent), testId: `agent-adopt-btn-${agent.id}`,
                }) : null,
                agent.cluster_auth?.has_refresh ? h(Button, {
                  label: clusterBusy === `refresh:${agent.id}` ? (t.agentsRefreshingCluster ?? 'Refreshing…') : (t.agentsRefreshClusterBtn ?? 'Refresh token'),
                  small: true, variant: subExpired ? 'primary' : undefined, disabled: Boolean(clusterBusy),
                  onClick: () => refreshCluster(agent), testId: `agent-refresh-cluster-btn-${agent.id}`,
                }) : null,
                agent.supports_subscription && !headlessOk ? h('span', { className: 'as-muted', style: { fontSize: '12px' } }, t.agentsManualLoginHint ?? '') : null,
                hostInfo?.subscription_authenticated && (hostInfo?.subscription_source === 'managed' || hostInfo?.subscription_source === 'cluster')
                  ? (confirmLogoutId === agent.id
                    ? h(React.Fragment, null,
                        h(Button, { label: t.confirm ?? 'Confirm', small: true, variant: 'danger', disabled: Boolean(clusterBusy), onClick: () => logoutAgent(agent), testId: `agent-logout-confirm-${agent.id}` }),
                        h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmLogoutId(null), testId: `agent-logout-cancel-${agent.id}` }))
                    : h(Button, { label: t.agentsLogoutBtn ?? 'Sign out', small: true, variant: 'danger', disabled: Boolean(clusterBusy), onClick: () => setConfirmLogoutId(agent.id), testId: `agent-logout-btn-${agent.id}` })) : null,
                agent.supports_subscription ? h(Button, {
                  label: `👥 ${t.agentPoolToggleBtn ?? 'Accounts'}${poolInfo?.total_slots ? ` (${poolInfo.total_slots})` : ''}`,
                  small: true, variant: 'ghost', pressed: isPoolOpen,
                  onClick: () => setPoolAgentId(isPoolOpen ? null : agent.id),
                  testId: `agent-pool-toggle-${agent.id}`,
                }) : null,
                h(Button, {
                  label: isExpanded ? (t.agentsHideModels ?? 'Hide models') : (t.agentsShowModels ? t.agentsShowModels(agent.models.length) : `Models (${agent.models.length})`),
                  small: true, variant: 'ghost', onClick: () => setExpandedAgent(isExpanded ? null : agent.id),
                })),

              isPoolOpen && agent.supports_subscription ? h(SubscriptionPoolPanel, {
                t, agent, hostId: selectedHostId, onChanged: () => loadCatalog(false),
              }) : null,

              isLoggingIn && selectedHostId ? h(SubscriptionLoginBox, {
                t, agent, hostId: selectedHostId,
                onDone: () => { setLoginAgentId(null); void loadCatalog(true); },
                onCancel: () => setLoginAgentId(null),
              }) : null,

              isExpanded ? h('div', { className: 'as-scroll', style: { maxHeight: '160px' } },
                agent.models.length === 0
                  ? h('div', { className: 'as-muted', style: { padding: '8px' } }, t.agentsNoModelsHint ? t.agentsNoModelsHint((agent.protocols ?? []).join(', ')) : (agent.protocols ?? []).join(', '))
                  : agent.models.map(m => h('div', { key: `${m.dsh_provider}:${m.id}`, className: 'as-list-row' },
                      h('span', { className: 'as-name as-mono' }, m.label || m.id),
                      h('span', { className: 'as-chip', 'data-tone': (m.source === 'subscription' || m.source === 'builtin') ? 'ok' : undefined },
                        m.source === 'subscription' ? (t.agentsSourceSub ?? 'Sub') : m.source === 'builtin' ? (t.agentsSourceBuiltin ?? 'Free') : m.source === 'dsh' ? (t.agentsSourceDsh ?? 'DSH') : (t.agentsSourceProfile ?? 'Profile'))))) : null);
          })));
  };
}
