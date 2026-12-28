// Native "Add workspace" only browses the CENTRAL machine. This second action in dsh's workspace header opens
// Studio's own form (host/sandbox picker, remote folder browser, clone). It never creates a workspace itself.
export function installWorkspaceHeaderAction(slots, { React, isZh, openStudioTab }) {
  const h = React.createElement;
  const name = 'sidebar.workspaces.header.action';
  function WorkspaceRemoteAction({ busy }) {
    const label = isZh() ? '新建主机/沙箱工作区' : 'New host/sandbox workspace';
    return h('button', {
      type: 'button', 'aria-label': label, title: label, disabled: Boolean(busy), 'data-testid': 'studio-add-remote-workspace',
      style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, padding: 0, border: 0, borderRadius: 6, background: 'transparent', color: 'inherit', cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.5 : 1 },
      onClick: () => openStudioTab('workspaces', { openDirectory: true }),
    }, h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', 'aria-hidden': true },
      h('rect', { x: 1.5, y: 2, width: 10, height: 4, rx: 1 }), h('rect', { x: 1.5, y: 8, width: 10, height: 4, rx: 1 }),
      h('path', { d: 'M3.7 4h.01M3.7 10h.01M13 3.5v4M11 5.5h4' })));
  }
  // dsh versions without this slot simply do not show the button; the Studio panel still has the form.
  const off = slots.inject(name, () => slots.register({ name, id: 'agent-studio-add-remote', order: 100 }, WorkspaceRemoteAction));
  return typeof off === 'function' ? off : () => {};
}
