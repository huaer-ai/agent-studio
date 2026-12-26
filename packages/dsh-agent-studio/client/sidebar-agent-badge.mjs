// Better Sidebar 0.36+ `registerAgentCardBadge` integration: surfaces compact, non-interactive
// host/sandbox environment badges on Tasks cards without per-card polling storms.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level helpers use `acb` / `ACB_` prefix.

const ACB_TTL_MS = 30_000;
const ACB_MAX_CACHE = 256;

function acbPruneCache(cache) {
  if (cache.size <= ACB_MAX_CACHE) return;
  const oldest = cache.keys().next().value;
  if (oldest !== undefined) cache.delete(oldest);
}

/** Format a compact, non-interactive badge label + tooltip for one resolved session folder + optional live run step. */
export function formatAgentCardBadge(folder, { zh = false, hasApproval = false, activeRun = null } = {}) {
  if (!folder || folder.local || folder.unavailable) return null;
  if (folder.removed) {
    return {
      text: zh ? '工作区已移除' : 'Workspace removed',
      title: folder.path || '',
      tone: 'bad',
    };
  }
  if (!folder.name && !folder.host) return null;
  const kindLabel = folder.kind === 'sandbox' ? (zh ? '沙箱' : 'Sandbox') : (zh ? '主机' : 'Host');
  const place = folder.host || folder.name;
  const stepName = !hasApproval && typeof activeRun?.latest_step_name === 'string' && activeRun.latest_step_name.trim()
    ? activeRun.latest_step_name.trim().slice(0, 24)
    : '';
  const liveSuffix = hasApproval
    ? (zh ? ' · 待审批' : ' · Approval')
    : activeRun
      ? (stepName ? ` · ⚙ ${stepName}` : (zh ? ' · 运行中' : ' · Running'))
      : '';
  const diffAdds = Number(activeRun?.diff_adds ?? 0) || 0;
  const diffDels = Number(activeRun?.diff_dels ?? 0) || 0;
  const runLine = activeRun
    ? [
        [activeRun.backend, activeRun.model].filter(Boolean).join(' · '),
        stepName ? `⚙ ${stepName}` : (zh ? '运行中' : 'Running'),
        diffAdds > 0 || diffDels > 0 ? `+${diffAdds}/-${diffDels}` : '',
      ].filter(Boolean).join(' · ')
    : '';
  const titleParts = [
    `${kindLabel}${folder.host ? ` · ${folder.host}` : ''}${folder.name ? ` / ${folder.name}` : ''}`,
    folder.path || '',
    runLine,
  ].filter(Boolean);
  return {
    text: `${kindLabel} · ${place}${liveSuffix}`,
    title: titleParts.join('\n'),
    tone: hasApproval ? 'bad' : (folder.kind === 'sandbox' || activeRun ? 'ok' : 'neutral'),
    ...(activeRun && !hasApproval ? { live: true } : {}),
  };
}

/**
 * Register Agent Studio's environment badge on `ctx.betterSidebar` (`0.36.0+`).
 * Gracefully no-ops when `registerAgentCardBadge` is absent.
 */
export function installAgentCardBadges({ sidebar, React, call, isZh, useGlobalEvents = null, readTimeoutMs = 10_000 }) {
  if (typeof sidebar?.registerAgentCardBadge !== 'function' || !React || typeof call !== 'function') return () => {};
  const h = React.createElement;
  const { useState, useEffect } = React;
  const cache = new Map();
  let disposed = false;

  function loadFolder(sessionId) {
    const now = Date.now();
    const hit = cache.get(sessionId);
    if (hit?.data && (hit.permanent || now - hit.fetchedAt < ACB_TTL_MS)) return Promise.resolve(hit.data);
    if (hit?.pending) return hit.pending;
    const pending = Promise.resolve()
      .then(() => call('session.folder.get', { session_id: sessionId }, { timeoutMs: readTimeoutMs }))
      .then(folder => {
        if (disposed) return folder;
        const permanent = Boolean(folder?.local || folder?.removed);
        cache.set(sessionId, { data: folder, fetchedAt: Date.now(), permanent, pending: null });
        acbPruneCache(cache);
        return folder;
      })
      .catch(() => {
        if (!disposed) {
          cache.set(sessionId, { data: { unavailable: true }, fetchedAt: Date.now(), permanent: false, pending: null });
          acbPruneCache(cache);
        }
        return { unavailable: true };
      });
    cache.set(sessionId, { data: hit?.data ?? null, fetchedAt: hit?.fetchedAt ?? 0, permanent: false, pending });
    acbPruneCache(cache);
    return pending;
  }

  function AgentEnvBadge({ sessionId }) {
    const [folder, setFolder] = useState(() => (sessionId ? cache.get(sessionId)?.data ?? null : null));
    const events = typeof useGlobalEvents === 'function' ? useGlobalEvents() : null;

    useEffect(() => {
      setFolder(sessionId ? cache.get(sessionId)?.data ?? null : null);
      if (!sessionId || disposed) return undefined;
      let alive = true;
      void loadFolder(sessionId).then(next => {
        if (alive && next) setFolder(next);
      });
      return () => { alive = false; };
    }, [sessionId]);

    if (!sessionId || !folder) return null;
    const approvals = Array.isArray(events?.pendingApprovals) ? events.pendingApprovals : [];
    const activeRuns = Array.isArray(events?.activeRuns) ? events.activeRuns : [];
    const hasApproval = approvals.some(item => item?.session_id === sessionId || item?.run_id === sessionId);
    const activeRun = activeRuns.find(item => item?.session_id === sessionId || item?.run_id === sessionId) ?? null;
    const badge = formatAgentCardBadge(folder, { zh: Boolean(isZh?.()), hasApproval, activeRun });
    if (!badge) return null;

    const toneStyle = badge.tone === 'bad'
      ? { background: 'color-mix(in srgb, #e5484d 14%, transparent)', color: '#e5484d', borderColor: 'color-mix(in srgb, #e5484d 32%, transparent)' }
      : badge.tone === 'ok'
        ? { background: 'color-mix(in srgb, #30a46c 14%, transparent)', color: '#30a46c', borderColor: 'color-mix(in srgb, #30a46c 30%, transparent)' }
        : { background: 'var(--dsw-alias-fill-tertiary, rgba(127,127,127,0.14))', color: 'var(--dsw-alias-label-secondary, inherit)', borderColor: 'var(--dsw-alias-separator-secondary, rgba(127,127,127,0.22))' };

    return h('span', {
      'data-testid': 'studio-agent-card-badge',
      'data-tone': badge.tone,
      ...(badge.live ? { 'data-live': 'true' } : {}),
      title: badge.title,
      'aria-label': badge.text,
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '3px',
        boxSizing: 'border-box',
        maxWidth: '100%',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        padding: '0 4px',
        height: '1em',
        lineHeight: 'calc(1em - 2px)',
        borderRadius: '999px',
        fontSize: '10px',
        fontWeight: 500,
        whiteSpace: 'nowrap',
        verticalAlign: 'middle',
        border: '1px solid transparent',
        ...toneStyle,
      },
    },
      badge.live ? h('span', {
        className: 'as-pulse',
        'aria-hidden': 'true',
        style: { width: '5px', height: '5px', borderRadius: '50%', background: 'currentColor', flex: 'none' },
      }) : null,
      badge.text);
  }

  const unregister = sidebar.registerAgentCardBadge({
    id: 'agent-studio:env-badge',
    Component: AgentEnvBadge,
  });

  return () => {
    disposed = true;
    cache.clear();
    try { unregister?.(); } catch { /* ignore */ }
  };
}
