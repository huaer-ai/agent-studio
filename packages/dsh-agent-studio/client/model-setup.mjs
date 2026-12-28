import { dictionary } from './i18n.mjs';
import { openQuickModelSetup } from './session-cockpit.mjs';

// Advisory only: the SDK's model catalog spans hosts. Resolve this session's exact
// Studio workspace and its assigned profile instead of relying on another host's models.
async function probeUnifiedModelStatus(call, hostId, wsKind, api, provider, opts) {
  let hasUnconfiguredDsh = false;
  const nativeDshSelected = Boolean(provider && !provider.startsWith('studio:'));
  try {
    const dshModels = await call('dsh.models.list', { refresh: false }, opts);
    const matching = (dshModels?.providers ?? []).filter(p => (nativeDshSelected || p?.sync_enabled) && (!api || p.api === api) && (p.models?.length ?? 0) > 0);
    if (matching.some(p => p.configured !== false)) return 'ready';
    if (matching.length > 0) hasUnconfiguredDsh = true;
  } catch (err) { void err; }
  try {
    const cat = await call('agents.catalog', { ...(hostId ? { host_id: hostId } : {}), probe_auth: false }, opts);
    const backend = provider?.startsWith?.('studio:') ? provider.slice(7) : null;
    const ready = (cat?.agents ?? []).some(a => {
      if (!a?.ready || (backend && a.id !== backend)) return false;
      if (wsKind !== 'sandbox') return true;
      return (a.models ?? []).some(m => m?.configured !== false && (m.source !== 'subscription' || (a.hosts ?? []).some(h => h?.sandbox_proxy_ready)));
    });
    if (ready) return 'ready';
  } catch (err) { void err; }
  return hasUnconfiguredDsh ? 'unconfigured_dsh' : 'none';
}

export async function modelSetupHint(call, workspaceId, provider, opts) {
  if (!workspaceId) return null;
  const workspaces = await call('workspace.list', {}, opts);
  const matches = workspaces.filter(ws => ws.dsh_workspace_id === workspaceId);
  // A Studio remote model on a plain local workspace can never run (the bridge refuses it): say so before the first send.
  if (matches.length === 0 && provider?.startsWith?.('studio:')) return 'notRemoteWorkspace';
  if (matches.length !== 1) return null;
  const ws = matches[0];
  const host = await call('host.get', { host_id: ws.host_id }, opts);
  if (opts?.outHostId) opts.outHostId.value = host.host_id;
  const api = provider === 'studio:claude-code' ? 'anthropic-messages' : provider === 'studio:codex' ? 'openai-responses' : null;
  if (!host.profile_id) {
    const status = await probeUnifiedModelStatus(call, host.host_id, ws.kind, api, provider, opts);
    return status === 'ready' ? null : (status === 'unconfigured_dsh' ? 'dshModelKeyMissing' : 'noModelProfile');
  }
  const payload = { profile_id: host.profile_id };
  const [profile, check] = await Promise.all([call('profile.get', payload, opts), call('profile.check', payload, opts)]);
  const providers = Object.values(profile.content?.model_config?.providers ?? {}).filter(spec =>
    (!api || spec?.api === api) && Array.isArray(spec?.models) && spec.models.length > 0);
  if (check.compatible === false || !providers.length) {
    const status = await probeUnifiedModelStatus(call, host.host_id, ws.kind, api, provider, opts);
    return status === 'ready' ? null : (status === 'unconfigured_dsh' ? 'dshModelKeyMissing' : 'noModelCatalog');
  }
  if (providers.some(spec => /^https?:\/\/models\.example\.com(?:\/|$)/i.test(spec.baseURL))) return 'sampleEndpoint';
  if (providers.some(spec => spec.apiKeyRef && check.credentials?.some(entry => entry.ref === spec.apiKeyRef && !entry.configured))) return 'modelCredentials';
  return null;
}

// dsh skips the root menu when there is no selection. Use the composer dock in that case;
// never inject a fake model or interrupt the native dsh workflow.
export function installModelSetup(slots, deps) {
  const ModelSetup = createModelSetup(deps);
  const disposers = [];
  for (const name of ['conversation.input.dock', 'conversation.input.model.options']) {
    const off = slots.inject(name, () => slots.register({ name, id: 'agent-studio-setup', order: 100 }, ModelSetup));
    if (typeof off === 'function') disposers.push(off);
  }
  return () => { for (const fn of disposers.splice(0)) fn(); };
}

function createModelSetup({ React, call, openProfiles, openAddWorkspace, timeoutMs }) {
  const { createElement: h, useEffect, useState } = React;
  return function ModelSetup({ sessionId, useWorkspaces, useProjection, dismiss, locked }) {
    const id = useWorkspaces?.(state => state.items.find(ws => ws.sessionIds.includes(sessionId))?.workspaceId);
    const provider = useProjection?.('modelSelection')?.next?.provider;
    const visible = Boolean(dismiss) || !provider || provider.startsWith('studio:');
    const [hint, setHint] = useState(null);
    const [recheckSeq, setRecheckSeq] = useState(0);
    useEffect(() => {
      const onQuickSaved = () => setRecheckSeq(n => n + 1);
      globalThis.addEventListener?.('agent-studio:profile-quick-saved', onQuickSaved);
      return () => globalThis.removeEventListener?.('agent-studio:profile-quick-saved', onQuickSaved);
    }, []);
    useEffect(() => {
      if (!id || !visible) return;
      const ctrl = new AbortController();
      const outHostId = { value: '' };
      modelSetupHint(call, id, provider, { signal: ctrl.signal, timeoutMs, outHostId }).then(reason => {
        if (!ctrl.signal.aborted) setHint(reason ? { id, provider, reason, hostId: outHostId.value } : null);
      }).catch(error => { if (!ctrl.signal.aborted) console.warn('agent-studio: model setup check failed', error); });
      return () => ctrl.abort();
    }, [id, provider, visible, recheckSeq]);
    if (!visible || !hint || hint.id !== id || hint.provider !== provider) return null;
    const t = dictionary();
    const button = { background: 'transparent', color: 'inherit', border: 0, borderRadius: 6, font: 'inherit', cursor: 'pointer' };
    const isDshKeyMissing = hint.reason === 'dshModelKeyMissing';
    const isLocal = hint.reason === 'notRemoteWorkspace';
    const configure = h('button', {
      type: 'button', role: dismiss ? 'menuitem' : undefined, 'data-testid': 'studio-model-setup', disabled: locked,
      style: { ...button, flex: '1 1 auto', textAlign: 'start', whiteSpace: 'normal', minWidth: 0, padding: '6px 8px', fontSize: '13px', lineHeight: 1.5, overflowWrap: 'anywhere' },
      onClick: () => {
        dismiss?.();
        if (isLocal) (openAddWorkspace ?? openProfiles)();
        else if (isDshKeyMissing) openQuickModelSetup({ hostId: hint.hostId || '', targetMode: 'dsh' });
        else openProfiles();
      },
    }, t[hint.reason], ' ', h('strong', { style: { whiteSpace: 'nowrap', textDecoration: 'underline', textUnderlineOffset: 3 } }, isLocal ? t.addRemoteWorkspace : isDshKeyMissing ? (t.agentsSetKeyBtn ?? t.setUpModels) : t.setUpModels));
    if (dismiss) return configure;
    // The dock can render before the panel stylesheet. Follow the composer's own bounds and theme.
    return h('div', { style: {
      display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'space-between', boxSizing: 'border-box', margin: '0 auto',
      width: 'calc(100% - 2 * var(--dsh-composer-side-clearance, 16px))', maxWidth: 'var(--dsh-composer-card-max-width, 100%)',
      padding: '2px 6px', borderRadius: 'var(--dsw-radius-md, 8px)', background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b82c4) 9%, transparent)',
    } },
      configure,
      h('button', { type: 'button', 'aria-label': t.dismiss, title: t.dismiss, 'data-testid': 'studio-model-dismiss',
        style: { ...button, flex: 'none', width: 32, height: 32, fontSize: 18 }, onClick: () => setHint(null) }, '×'));
  };
}
