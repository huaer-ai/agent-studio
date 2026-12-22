// v1.2 First-Class Code Agents (T3 Code ProviderInstance view) + DSH Single-Source-of-Truth Model Pool + Subscription Login (BYOS).
// Inlined into profiles-tab.mjs via assets.mjs to keep the exact 5-asset contract.

export function createAgentsTab({ React, call, Button, Problem, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;

  function SubscriptionLoginBox({ t, agent, hostId, onDone, onCancel }) {
    const [flow, setFlow] = useState(null);
    const [starting, setStarting] = useState(false);
    const [codeInput, setCodeInput] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [copied, setCopied] = useState(false);
    const [err, setErr] = useState(null);
    const pollTimer = useRef(null);

    const stopPoll = () => {
      if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null; }
    };

    const start = async (method = undefined) => {
      setStarting(true); setErr(null);
      try {
        const res = await call('agent_auth.login_start', { host_id: hostId, backend: agent.id, ...(method ? { method } : {}) });
        setFlow(res);
      } catch (e) {
        setErr(e);
      } finally {
        setStarting(false);
      }
    };

    useEffect(() => {
      void start();
      return () => stopPoll();
    }, [agent.id, hostId]);

    useEffect(() => {
      stopPoll();
      if (!flow?.flow_id || ['authorized', 'failed', 'cancelled'].includes(flow.status)) {
        if (flow?.status === 'authorized') void onDone?.();
        return undefined;
      }
      pollTimer.current = setInterval(() => {
        void call('agent_auth.login_poll', { host_id: hostId, flow_id: flow.flow_id })
          .then(next => {
            setFlow(next);
            if (['authorized', 'failed', 'cancelled'].includes(next.status)) stopPoll();
          })
          .catch(e => { void e; });
      }, 2000);
      return () => stopPoll();
    }, [flow?.flow_id, flow?.status, hostId]);

    const submitCode = async ev => {
      ev?.preventDefault?.();
      if (!flow?.flow_id || !codeInput.trim() || submitting) return;
      setSubmitting(true); setErr(null);
      try {
        const next = await call('agent_auth.login_submit', { host_id: hostId, flow_id: flow.flow_id, input: codeInput.trim() });
        setFlow(next); setCodeInput('');
      } catch (e) {
        setErr(e);
      } finally {
        setSubmitting(false);
      }
    };

    const cancel = async () => {
      stopPoll();
      if (flow?.flow_id && !['authorized', 'failed', 'cancelled'].includes(flow.status)) {
        try { await call('agent_auth.login_cancel', { host_id: hostId, flow_id: flow.flow_id }); } catch (e) { void e; }
      }
      onCancel?.();
    };

    const copyDeviceCode = async () => {
      if (!flow?.device_code) return;
      try { await globalThis.navigator?.clipboard?.writeText(flow.device_code); setCopied(true); setTimeout(() => setCopied(false), 1800); } catch (e) { void e; }
    };

    return h('div', { className: 'as-auth-box', 'data-testid': `auth-flow-${agent.id}` },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-grow' }, `${agent.icon} ${agent.name} · ${agent.subscription_label ?? '订阅登录'}`),
        h('span', { className: 'as-chip', 'data-tone': flow?.status === 'authorized' ? 'ok' : flow?.status === 'failed' ? 'bad' : 'warn' },
          starting ? '正在启动…' : (flow?.status ?? 'pending')),
        h(Button, { label: t.close ?? '关闭', small: true, variant: 'ghost', onClick: cancel })),
      flow?.instructions ? h('div', { className: 'as-muted' }, flow.instructions) : null,
      flow?.auth_url ? h('div', { className: 'as-row' },
        h('a', {
          href: flow.auth_url, target: '_blank', rel: 'noopener noreferrer',
          className: 'as-btn as-btn-primary as-btn-small', 'data-testid': `auth-open-url-${agent.id}`,
        }, '打开官方授权页 ↗'),
        h('span', { className: 'as-mono as-sub' }, flow.auth_url)) : null,
      flow?.device_code ? h('div', { className: 'as-row' },
        h('span', { className: 'as-device-code', 'data-testid': `auth-device-code-${agent.id}` }, flow.device_code),
        h(Button, { label: copied ? '✓ 已复制' : '复制验证码', small: true, onClick: copyDeviceCode })) : null,
      flow && !['authorized', 'failed', 'cancelled'].includes(flow.status) ? h('form', { className: 'as-row', onSubmit: submitCode },
        h('input', {
          type: 'password', className: 'as-input as-grow', value: codeInput,
          placeholder: flow.needs_input ? '粘贴授权码后按回车提交…' : '若浏览器返回一次性授权码，可在此粘贴提交（可选）',
          onChange: e => setCodeInput(e.target.value), 'data-testid': `auth-code-input-${agent.id}`,
        }),
        h(Button, { label: submitting ? '提交中…' : '提交授权码', small: true, submit: true, disabled: submitting || !codeInput.trim() })) : null,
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
    const [notice, setNotice] = useState(null);
    const [err, setErr] = useState(null);

    useEffect(() => {
      if (!selectedHostId && (onlineHosts[0] || hosts[0])) {
        setSelectedHostId(onlineHosts[0]?.host_id ?? hosts[0]?.host_id ?? '');
      }
    }, [hosts.length, onlineHosts.length]);

    const loadCatalog = useCallback(async (probeAuth = false) => {
      setLoading(true); setErr(null);
      try {
        const res = await call('agents.catalog', { ...(selectedHostId ? { host_id: selectedHostId } : {}), probe_auth: probeAuth });
        setCatalog(res);
      } catch (e) {
        setErr(e);
      } finally {
        setLoading(false);
      }
    }, [selectedHostId]);

    useEffect(() => { void loadCatalog(true); }, [loadCatalog]);

    const toggleAutoSync = async nextVal => {
      setSyncing(true); setErr(null); setNotice(null);
      try {
        const res = await call('dsh.models.sync_toggle', { auto_sync: nextVal, sync_now: true });
        setNotice(`已更新 DSH 模型同步策略（已同步 ${res?.host_sync?.synced?.length ?? 0} 台在线主机）。`);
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
      if (!selectedHostId) return;
      setErr(null); setNotice(null);
      try {
        await call('agent_auth.logout', { host_id: selectedHostId, backend: agent.id });
        setNotice(`已退出 ${agent.name} 在当前主机的隔离订阅登录。`);
        await loadCatalog(true);
      } catch (e) { setErr(e); }
    };

    const dsh = catalog?.dsh_models ?? { auto_sync: true, providers: [], dsh_settings_writable: false };
    const agents = catalog?.agents ?? [];
    const totalDshModels = dsh.providers.reduce((sum, p) => sum + (p.models?.length ?? 0), 0);

    return h('div', { className: 'as-section', 'data-testid': 'agents-tab' },
      // Section 1: DSH Single Source of Truth Model Pool
      h(SectionHead, { title: t.agentsUnifiedModelsTitle ?? '统一模型池（DSH 单一真源 · 零重复配置）', count: dsh.providers.length },
        h('div', { className: 'as-actions' },
          h(Button, { label: syncing ? '同步中…' : '立即同步全部主机', small: true, disabled: syncing, onClick: () => toggleAutoSync(dsh.auto_sync), testId: 'dsh-models-sync-now' }),
          h(Button, { label: '+ 添加模型提供商', small: true, variant: 'primary', onClick: () => onOpenQuickSetup?.({ hostId: selectedHostId, targetMode: 'dsh' }), testId: 'dsh-models-add-btn' }))),

      h('div', { className: 'as-card' },
        h('div', { className: 'as-head' },
          h('label', { className: 'as-row as-grow', style: { cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: dsh.auto_sync !== false, disabled: syncing, onChange: e => toggleAutoSync(e.target.checked), 'data-testid': 'dsh-auto-sync-toggle' }),
            h('strong', null, '自动将 DSH「设置 → 模型」中的提供商与密钥热同步到全部远端主机 / 沙箱出网网关')),
          h('span', { className: 'as-chip', 'data-tone': totalDshModels > 0 ? 'ok' : 'warn' }, `${totalDshModels} 个模型`)),
        h('div', { className: 'as-muted' }, '在 DSH 原生「设置 → 模型」中配置模型容量、思考档位、协议兼容与 API 密钥即可；DSH 原生智能体直接使用，远端 Claude Code / Codex / OpenCode / Agy 自动经容器外 Egress Gateway 共享同一份配置，绝不重复配置。'),
        dsh.providers.length === 0
          ? h('div', { className: 'as-note', 'data-tone': 'warn' }, '尚未检测到 DSH 模型提供商。请在 DSH 左下角「设置 → 模型」添加，或点击上方「+ 添加模型提供商」直接写入 DSH 模型库。')
          : h('div', { className: 'as-scroll', style: { maxHeight: '220px' } },
            ...dsh.providers.map(p => h('div', { key: p.route, className: 'as-list-row', 'data-testid': `dsh-provider-row-${p.route}` },
              h('span', { className: 'as-dot', 'data-tone': p.configured ? 'ok' : 'warn' }),
              h('strong', { className: 'as-mono' }, p.displayName || p.route),
              h('span', { className: 'as-chip' }, p.api),
              h('span', { className: 'as-muted as-name' }, `${p.models.length} 模型 · ${p.baseURL || 'builtin'}`),
              p.routable
                ? h('label', { className: 'as-muted', style: { display: 'inline-flex', gap: '5px', alignItems: 'center', cursor: 'pointer' } },
                    h('input', { type: 'checkbox', checked: p.sync_enabled, disabled: syncing || !dsh.auto_sync, onChange: e => toggleRouteSync(p.route, e.target.checked) }),
                    '同步主机')
                : h('span', { className: 'as-chip' }, '仅中央 DSH'))))),

      err ? h(Problem, { t, error: err, className: 'as-note' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status' }, notice) : null,

      // Section 2: First-Class Code Agents (T3 Code ProviderInstance view)
      h(SectionHead, { title: t.agentsProvidersTitle ?? '智能体提供方（Code Agents）', count: agents.length },
        h('div', { className: 'as-actions' },
          hosts.length > 0 ? h('select', { className: 'as-input', value: selectedHostId, onChange: e => setSelectedHostId(e.target.value), 'data-testid': 'agents-host-select' },
            ...hosts.map(x => h('option', { key: x.host_id, value: x.host_id }, `${x.daemon_online ? '●' : '○'} ${x.name}`))) : null,
          h(Button, { label: loading ? '检测中…' : '检测 CLI 与登录态', small: true, disabled: loading, onClick: () => loadCatalog(true), testId: 'agents-refresh-btn' }),
          h(Button, { label: '档案与出网规则', small: true, variant: 'ghost', onClick: () => go?.('profiles') }))),

      agents.length === 0 && !loading
        ? h(Empty, { text: '暂无可用智能体提供方。请先连接一台执行主机。' })
        : h('div', { className: 'as-agent-grid' },
          ...agents.map(agent => {
            const hostInfo = agent.hosts?.find(x => x.host_id === selectedHostId) ?? agent.hosts?.[0] ?? null;
            const canLogin = agent.supports_subscription && hostInfo?.daemon_online && hostInfo?.cli_installed;
            const isLoggingIn = loginAgentId === agent.id;
            const isExpanded = expandedAgent === agent.id;
            return h('div', { key: agent.id, className: 'as-agent-card', 'data-ready': String(agent.ready), 'data-testid': `agent-card-${agent.id}` },
              h('div', { className: 'as-head' },
                h('span', { className: 'as-agent-icon', 'aria-hidden': true }, agent.icon || '⚙'),
                h('div', { className: 'as-grow', style: { minWidth: 0 } },
                  h('div', { className: 'as-title' }, agent.name),
                  h('div', { className: 'as-sub as-mono' }, agent.dsh_provider ?? (agent.id === 'dsh' ? 'central loop + remote router' : agent.id))),
                h('span', { className: 'as-chip', 'data-tone': agent.ready ? 'ok' : (agent.cli_installed ? 'warn' : 'bad') },
                  agent.ready ? '就绪' : (agent.cli_installed ? '待配模型/登录' : '未安装 CLI'))),

              h('div', { className: 'as-chips' },
                agent.cli_name ? h('span', { className: 'as-chip', 'data-tone': hostInfo?.cli_installed ? 'ok' : undefined },
                  hostInfo?.cli_installed ? `CLI ✓ ${agent.cli_name}` : `缺少 ${agent.cli_name}`) : h('span', { className: 'as-chip', 'data-tone': 'ok' }, 'DSH 原生'),
                agent.supports_subscription ? h('span', { className: 'as-chip', 'data-tone': hostInfo?.subscription_authenticated ? 'ok' : 'warn' },
                  hostInfo?.subscription_authenticated
                    ? (hostInfo.subscription_source === 'managed' ? '✓ 订阅已登录 (隔离)' : '✓ 宿主已登录')
                    : '订阅未登录') : null,
                h('span', { className: 'as-chip' }, `${agent.models.length} 可用模型`)),

              h('div', { className: 'as-actions' },
                agent.supports_subscription ? h(Button, {
                  label: hostInfo?.subscription_authenticated ? '重新订阅登录' : `🔑 ${agent.subscription_label ?? '订阅登录'}`,
                  small: true, variant: hostInfo?.subscription_authenticated ? undefined : 'primary',
                  disabled: !canLogin, title: !canLogin ? '需要在线主机且已安装对应 CLI' : undefined,
                  onClick: () => setLoginAgentId(isLoggingIn ? null : agent.id),
                  testId: `agent-login-btn-${agent.id}`,
                }) : null,
                hostInfo?.subscription_authenticated && hostInfo?.subscription_source === 'managed' ? h(Button, {
                  label: '退出订阅', small: true, variant: 'danger', onClick: () => logoutAgent(agent), testId: `agent-logout-btn-${agent.id}`,
                }) : null,
                h(Button, {
                  label: isExpanded ? '收起模型' : `查看模型 (${agent.models.length})`, small: true, variant: 'ghost',
                  onClick: () => setExpandedAgent(isExpanded ? null : agent.id),
                })),

              isLoggingIn && selectedHostId ? h(SubscriptionLoginBox, {
                t, agent, hostId: selectedHostId,
                onDone: () => { setLoginAgentId(null); void loadCatalog(true); },
                onCancel: () => setLoginAgentId(null),
              }) : null,

              isExpanded ? h('div', { className: 'as-scroll', style: { maxHeight: '160px' } },
                agent.models.length === 0
                  ? h('div', { className: 'as-muted', style: { padding: '8px' } }, `该智能体支持协议：${(agent.protocols ?? []).join(', ')}。完成订阅登录或在 DSH「设置 → 模型」添加兼容路由后立即可用。`)
                  : agent.models.map(m => h('div', { key: `${m.dsh_provider}:${m.id}`, className: 'as-list-row' },
                      h('span', { className: 'as-name as-mono' }, m.label || m.id),
                      h('span', { className: 'as-chip', 'data-tone': m.source === 'subscription' ? 'ok' : undefined },
                        m.source === 'subscription' ? '订阅' : m.source === 'dsh' ? 'DSH 同步' : '档案')))) : null);
          })));
  };
}
