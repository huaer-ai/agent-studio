// The native directory projection is an identity for file and terminal actions,
// not a display path. Resolve the session on the server before rendering any path.
const sfInflightByCall = new WeakMap();
function sfFetchFolder(call, sessionId, timeoutMs) {
  let bySession = sfInflightByCall.get(call);
  if (!bySession) { bySession = new Map(); sfInflightByCall.set(call, bySession); }
  let p = bySession.get(sessionId);
  if (!p) {
    p = call('session.folder.get', { session_id: sessionId }, { timeoutMs }).finally(() => {
      if (bySession.get(sessionId) === p) bySession.delete(sessionId);
    });
    bySession.set(sessionId, p);
  }
  return p;
}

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
          const folder = await sfFetchFolder(call, sessionId, timeoutMs);
          if (ctrl.signal.aborted) return;
          stopped = Boolean(folder.local || folder.removed);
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

// DSH 0.4 adds `conversation.session.panel.environment.row` id=`environment` (ProjectEnvironmentRow)
// with an Edit workspace button that exposes and edits the Workspace's directories. Suppress it for
// managed host/sandbox sessions (and fail closed while resolving) so the central anchor_path is never exposed.
export function createSessionEnvironmentRow({ React, call, timeoutMs, pollMs }) {
  const { createElement: h, useState, useEffect, useCallback } = React;
  return function ManagedEnvironmentRow({ sessionId, useWorkspaces, useWorkspaceAccess, editProject, t }) {
    const workspace = useWorkspaces?.(snapshot => snapshot.items.find(item => item.sessionIds.includes(sessionId)));
    const workspaceId = workspace?.workspaceId;
    const title = workspace?.title;
    const [result, setResult] = useState(null);
    useEffect(() => {
      if (!sessionId) return undefined;
      const ctrl = new AbortController();
      let timer, pending = false, stopped = false;
      const update = async () => {
        if (stopped || pending || document.hidden) return;
        clearTimeout(timer);
        pending = true;
        try {
          const folder = await sfFetchFolder(call, sessionId, timeoutMs);
          if (ctrl.signal.aborted) return;
          stopped = Boolean(folder.local || folder.removed || folder.name);
          setResult({ sessionId, local: folder.local === true });
        } catch (error) {
          if (ctrl.signal.aborted) return;
          stopped = ['http-401', 'http-403', 'unauthorized'].includes(error.code);
          setResult({ sessionId, local: false });
        } finally {
          pending = false;
          if (!stopped && !ctrl.signal.aborted) timer = setTimeout(update, pollMs);
        }
      };
      document.addEventListener('visibilitychange', update);
      void update();
      return () => { ctrl.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', update); };
    }, [sessionId]);
    const editable = useWorkspaceAccess?.(workspaceId, 'workspace/rename') === true;
    const onEdit = useCallback(() => { if (workspaceId) editProject?.(workspaceId); }, [editProject, workspaceId]);
    if (!workspaceId || !result || result.sessionId !== sessionId || !result.local) return null;
    const name = !title || title === 'default-workspace' ? (t?.('workspace.defaultName') || 'Workspace') : title;
    const cube = h('span', { 'data-row-part': 'icon', 'aria-hidden': true },
      h('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 },
        h('path', { d: 'M8 1.75 13.5 4.8v6.4L8 14.25 2.5 11.2V4.8L8 1.75Z' }),
        h('path', { d: 'M2.5 4.8 8 7.85l5.5-3.05M8 7.85v6.4' })));
    const gear = h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 },
      h('circle', { cx: 8, cy: 8, r: 2.2 }),
      h('path', { d: 'M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1' }));
    return h('div', { 'data-session-panel-row': '', 'data-session-panel-environment': '' },
      h('span', { 'data-row-part': 'body' }, cube,
        h('span', { 'data-row-part': 'content', tabIndex: 0, title: `${t?.('environment.label') ?? 'Environment'}\n${name}` }, name)),
      editable && h('span', { 'data-row-part': 'menu' },
        h('button', { type: 'button', 'aria-label': t?.('project.edit') ?? 'Edit workspace', title: t?.('project.edit') ?? 'Edit workspace', onClick: onEdit }, gear)));
  };
}
