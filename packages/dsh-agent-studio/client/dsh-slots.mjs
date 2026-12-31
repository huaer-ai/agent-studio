// Native DSH official client slots (`settings.models.footer` + `conversation.input.model.label`).
// Zero DSH core fork (N4): surfaces Agent Studio's remote host sync directly inside DSH's own Settings -> Models page,
// and badges `studio:*` Code Agents cleanly inside DSH's native composer model switcher.

const STUDIO_PROVIDER_BADGE = Object.freeze({
  'studio:claude-code': { label: 'Claude Code', color: '#d97757' },
  'studio:codex': { label: 'Codex', color: '#10a37f' },
  'studio:agy': { label: 'Antigravity', color: '#4285f4' },
  'studio:opencode': { label: 'OpenCode', color: '#8b5cf6' },
  'studio:harness': { label: 'CLI Harness', color: '#0ea5e9' },
});

export function installDshNativeSlots(slots, { React, call, isZh, openStudioTab }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const disposers = [];

  // 1. `settings.models.footer`: Live remote-host sync control directly inside DSH Settings -> Models!
  function ModelsSettingsFooter() {
    const [snap, setSnap] = useState(null);
    const [busy, setBusy] = useState(false);
    const [statusMsg, setStatusMsg] = useState('');
    const [loadErr, setLoadErr] = useState('');
    const aliveRef = useRef(true);

    const refresh = () => {
      setLoadErr('');
      void call('dsh.models.list', { refresh: true }).then(
        res => { if (aliveRef.current) setSnap(res); },
        err => { if (aliveRef.current) setLoadErr(err?.message || String(err)); },
      );
    };
    useEffect(() => { aliveRef.current = true; refresh(); return () => { aliveRef.current = false; }; }, []);

    const toggle = async nextAuto => {
      setBusy(true); setStatusMsg('');
      try {
        const res = await call('dsh.models.sync_toggle', { auto_sync: nextAuto, sync_now: true });
        if (!aliveRef.current) return;
        setSnap(prev => ({ ...(prev ?? {}), ...res }));
        const n = res?.host_sync?.synced?.length ?? 0;
        setStatusMsg(isZh() ? `已同步到 ${n} 台在线执行主机` : `Synced to ${n} online host(s)`);
      } catch (err) {
        if (aliveRef.current) setStatusMsg(err?.message || String(err));
      } finally {
        if (aliveRef.current) setBusy(false);
      }
    };

    if (!snap) {
      if (!loadErr) return null;
      const zh = isZh();
      return h('div', { className: 'as-slot-box', 'data-testid': 'studio-dsh-models-footer-err' },
        h('div', { className: 'as-row' },
          h('span', { className: 'as-muted as-grow' }, `${zh ? 'Agent Studio 模型同步状态加载失败：' : 'Agent Studio sync status unavailable: '}${loadErr}`),
          h('button', { type: 'button', className: 'as-btn as-btn-small', onClick: refresh }, zh ? '重试' : 'Retry')));
    }
    const syncedCount = (snap.providers ?? []).filter(p => p.sync_enabled).length;
    const zh = isZh();
    return h('div', { className: 'as-slot-box', 'data-testid': 'studio-dsh-models-footer' },
      h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-grow' }, zh ? '⚡ Agent Studio · 远端主机与沙箱统一模型同步' : '⚡ Agent Studio · Remote Host & Sandbox Sync'),
        h('span', { className: 'as-chip', 'data-tone': snap.auto_sync ? 'ok' : undefined },
          zh ? `${syncedCount} 个提供方 · ${snap.online_hosts ?? 0} 台主机在线` : `${syncedCount} provider(s) · ${snap.online_hosts ?? 0} host(s) online`)),
      h('div', { className: 'as-muted' }, zh
        ? '以上在 DSH 配置的模型与密钥即为唯一真源，会自动经容器外 Egress Gateway 热同步给远端 Claude Code / Codex / OpenCode / Agy，无需在 Agent Studio 重复配置。'
        : 'Providers and keys configured above are the single source of truth — automatically hot-synced to remote host Egress Gateways for Claude Code, Codex, OpenCode, and Agy.'),
      h('div', { className: 'as-row' },
        h('label', { className: 'as-row as-grow', style: { cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: snap.auto_sync !== false, disabled: busy, onChange: e => toggle(e.target.checked) }),
          zh ? '自动同步到全部在线主机' : 'Auto-sync to online hosts'),
        statusMsg ? h('span', { className: 'as-muted' }, statusMsg) : null,
        h('button', { type: 'button', className: 'as-btn as-btn-small', disabled: busy, onClick: () => toggle(snap.auto_sync !== false) },
          busy ? (zh ? '同步中…' : 'Syncing…') : (zh ? '立即同步' : 'Sync now')),
        h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-primary', onClick: () => openStudioTab?.('agents') },
          zh ? '管理 Code Agents 与订阅登录' : 'Code Agents & Subscriptions')));
  }

  // 2. `conversation.input.model.label`: Crisp Code Agent badges on `studio:*` items in DSH's native composer selector.
  function StudioModelLabel({ provider, model }) {
    const pid = provider?.id ?? '';
    const badge = STUDIO_PROVIDER_BADGE[pid];
    const text = model?.name || model?.id || '';
    const pillBase = {
      display: 'inline-flex', alignItems: 'center', padding: '0 6px', borderRadius: '999px',
      fontSize: '10.5px', fontWeight: 600, border: '1px solid currentColor', lineHeight: 1.5, flex: 'none',
    };
    if (!badge) {
      if (model?.badge) {
        return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0, maxWidth: '100%' } },
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, text),
          h('span', { style: { ...pillBase, opacity: 0.72 } }, String(model.badge)));
      }
      return h('span', null, text);
    }
    return h('span', { style: { display: 'inline-flex', alignItems: 'center', minWidth: 0, maxWidth: '100%' } },
      h('span', {
        className: 'as-model-badge',
        style: { ...pillBase, color: badge.color, borderColor: badge.color, opacity: 0.9, marginInlineEnd: '6px' },
      }, badge.label),
      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, text));
  }

  if (typeof slots?.inject === 'function') {
    const d1 = slots.inject('settings.models.footer', () =>
      slots.register({ name: 'settings.models.footer', id: 'agent-studio-sync', order: 20 }, ModelsSettingsFooter));
    const d2 = slots.inject('conversation.input.model.label', () =>
      slots.register({ name: 'conversation.input.model.label', id: 'agent-studio-badge', order: 10 }, StudioModelLabel));
    if (typeof d1 === 'function') disposers.push(d1);
    if (typeof d2 === 'function') disposers.push(d2);
  }

  return () => { for (const d of disposers) { try { d(); } catch (err) { void err; } } };
}
