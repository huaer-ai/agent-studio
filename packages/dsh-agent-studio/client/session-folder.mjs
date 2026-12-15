// The native directory projection is an identity for file and terminal actions,
// not a display path. Resolve the session on the server before rendering any path.
export function createSessionFolder({ React, call, isZh, timeoutMs, pollMs }) {
  const { createElement: h, useState, useEffect } = React;
  return function Project({ sessionId, useProjection, useSessions, useWorkspaces, useHost, useContextMenu, renderFactorySlot, t }) {
    const current = useProjection('workingDirectory');
    const created = useSessions(state => state.byId[sessionId]?.cwd);
    const workspace = useWorkspaces(state => state.items.find(ws => ws.sessionIds.includes(sessionId))?.path);
    const path = current ?? created ?? workspace;
    const home = useHost(facts => facts.home);
    const { getTriggerProps } = useContextMenu();
    const [result, setResult] = useState(null);
    useEffect(() => {
      if (!sessionId) return;
      const ctrl = new AbortController();
      let timer, pending = false, stopped = false;
      const update = async () => {
        if (stopped || pending || document.hidden) return;
        clearTimeout(timer);
        pending = true;
        try {
          const folder = await call('session.folder.get', { session_id: sessionId }, { signal: ctrl.signal, timeoutMs });
          if (ctrl.signal.aborted) return;
          stopped = folder.local || folder.removed;
          setResult({ sessionId, path, folder });
        } catch (error) {
          if (ctrl.signal.aborted) return;
          stopped = ['http-401', 'http-403', 'unauthorized'].includes(error.code);
          setResult({ sessionId, path, folder: { unavailable: true } });
        } finally {
          pending = false;
          if (!stopped && !ctrl.signal.aborted) timer = setTimeout(update, pollMs);
        }
      };
      document.addEventListener('visibilitychange', update);
      void update();
      return () => { ctrl.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', update); };
    }, [sessionId, path]);
    if (!result || result.sessionId !== sessionId || result.path !== path) return null;
    const { folder } = result;
    const icon = h('span', { 'data-row-part': 'icon', 'aria-hidden': true },
      h('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 },
        h('path', { d: 'M1.5 4.5v7.5h13V6h-6L7 4.5z' })));
    const row = { 'data-session-panel-row': '', 'data-session-panel-project': '' };
    if (folder.local) {
      if (!path) return null;
      const target = { kind: 'directory', value: { sessionId, path } };
      const shown = home && home !== '/' && (home === path || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
      const [, parent, leaf] = /^(.*[/\\])?([^/\\]+)[/\\]*$/.exec(shown) ?? ['', '', shown];
      return h('div', { ...row, ...getTriggerProps(target) },
        h('span', { 'data-row-part': 'body' }, icon, h('span', { 'data-row-part': 'content', tabIndex: 0, title: `${t('project.label')}\n${shown}` },
          h('span', null, leaf), parent && h('span', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, ` · ${parent.replace(/(.+)[/\\]$/, '$1')}`))),
        h('span', { 'data-row-part': 'menu' }, renderFactorySlot('contextMenu.button', { target, label: t('project.actions') })));
    }
    // A local directory action would open/copy the anchor, or open an unrelated
    // local /workspace. Offer the actual execution path as selectable text only.
    const zh = isZh();
    const kind = folder.kind === 'sandbox' ? (zh ? '沙箱' : 'Sandbox') : (zh ? '主机' : 'Host');
    const status = folder.removed ? (zh ? '工作区已移除' : 'Workspace removed') : (zh ? '目录不可用' : 'Folder unavailable');
    const label = folder.name ? `${kind} · ${folder.host} / ${folder.name}` : status;
    const detail = folder.name ? folder.path ?? status : null;
    return h('div', { ...row, 'data-testid': 'studio-session-folder', title: [label, detail].filter(Boolean).join('\n') },
      h('span', { 'data-row-part': 'body' }, icon, h('span', { 'data-row-part': 'lines' },
        h('span', { 'data-row-part': 'content' }, label),
        detail && h('span', { 'data-row-part': 'detail', tabIndex: 0, style: { userSelect: 'all' } }, detail))));
  };
}
