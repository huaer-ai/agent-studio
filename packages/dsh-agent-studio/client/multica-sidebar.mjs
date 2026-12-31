// Multica-style Left Navigation Sidebar: Monochrome SVG Icons, Work Views, Inline-Creatable Projects & Infrastructure (Wave H2).
// Inlined into /agent-studio-assets/hosts-tab.mjs; top-level identifiers use `ms` / `MS_` prefix.

const MS_INFRA_TABS = Object.freeze(['workspaces', 'hosts', 'agents', 'profiles', 'runs', 'workflows', 'autopilot', 'notify']);
const MS_ICON_PATHS = Object.freeze({
  inbox: 'M2.5 9.5h3.2l1.1 2h2.4l1.1-2h3.2M3.2 4.5h9.6l1.2 5v3a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5v-3l1.2-5z',
  work: 'M3 4.5h10a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 13V6A1.5 1.5 0 0 1 3 4.5zM5.5 9.5l1.6 1.6 3.4-3.6',
  running: 'M8 2.2a5.8 5.8 0 1 0 5.8 5.8M11.4 3.4l2.4-.5-.5 2.4M8 5.2v3l2 1.2',
  assistant: 'M8 2l1.4 3.6L13 7l-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.4L8 2zM12.5 11.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z',
  noproj: 'M2 4.5h4.2l1.3 1.5H14v7.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9z',
  project: 'M2.5 4.2A1.2 1.2 0 0 1 3.7 3h8.6a1.2 1.2 0 0 1 1.2 1.2v7.6a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V4.2zM2.5 6.5h11',
  workspaces: 'M2 4h4.5l1.2 1.4H14v7.6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4zM6 9.5h4',
  hosts: 'M2.5 3.2h11a1 1 0 0 1 1 1v2.6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4.2a1 1 0 0 1 1-1zm0 6h11a1 1 0 0 1 1 1v2.6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-2.6a1 1 0 0 1 1-1zM4.5 5.5h.01M4.5 11.5h.01',
  agents: 'M5 4.5h6a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2zM8 2v2.5M6.2 8.5h.01M9.8 8.5h.01M1.5 8.5H3M13 8.5h1.5',
  profiles: 'M10.5 6.5a3 3 0 1 1-5.2-2.1L2 11v2.5h2.5v-1.8h1.8V10l1.1-1.1a3 3 0 0 0 3.1-2.4z',
  runs: 'M2.5 4.5l3.5 3.5-3.5 3.5M8 11.5h5.5',
  workflows: 'M4.5 4.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm7 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm-7 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM4.5 4.5v7M11.5 4.5c0 3.5-7 2-7 5.5',
  autopilot: 'M12.5 6A4.8 4.8 0 0 0 3.8 5M3.5 10a4.8 4.8 0 0 0 8.7 1M3.2 2.8v2.5h2.5M12.8 13.2v-2.5h-2.5',
  notify: 'M8 2.5a3.8 3.8 0 0 0-3.8 3.8v2.4L3 10.8v.7h10v-.7l-1.2-2.1V6.3A3.8 3.8 0 0 0 8 2.5zM6.7 13.2a1.4 1.4 0 0 0 2.6 0',
});

export function createMulticaSidebar({ React, call }) {
  const h = React.createElement;
  const { useState } = React;

  const MsIcon = ({ name, size = 14 }) => h('svg', {
    className: 'as-ms-ico', width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  }, h('path', { d: MS_ICON_PATHS[name] || MS_ICON_PATHS.project }));

  return function MulticaSidebar({
    t, tab, tabId, tabRefs, counts = {}, projects = [], tasks = [], workspaces = [],
    workView = 'all', activeProjectId = null, runningCount = 0, inboxCount = 0,
    onGo, onSelectWork, onTabKeyDown, onProjectCreated, tabLabel,
  }) {
    const [creating, setCreating] = useState(false);
    const [projName, setProjName] = useState('');
    const [projDesc, setProjDesc] = useState('');
    const [busy, setBusy] = useState(false);
    const [errMsg, setErrMsg] = useState('');
    const [showAllProj, setShowAllProj] = useState(false);

    const activeProjects = (Array.isArray(projects) ? projects : []).filter(p => p && p.state !== 'archived');
    const shownProjects = showAllProj ? activeProjects : activeProjects.slice(0, 8);
    const openTasks = (Array.isArray(tasks) ? tasks : []).filter(x => x && x.status !== 'done' && x.status !== 'cancelled');
    const boundWsIds = new Set(activeProjects.flatMap(p => (Array.isArray(p.workspace_ids) ? p.workspace_ids : [])));
    const unassignedTotal = openTasks.filter(x => !x.project_id).length
      + (Array.isArray(workspaces) ? workspaces : []).filter(w => w && w.state !== 'removed' && !boundWsIds.has(w.workspace_id)).length;

    const projectBadge = p => {
      const tCount = openTasks.filter(x => x.project_id === p.project_id).length;
      const wCount = Array.isArray(p.workspace_ids) ? p.workspace_ids.length : 0;
      return tCount > 0 ? tCount : (wCount > 0 ? wCount : 0);
    };

    const submitProject = async ev => {
      ev.preventDefault();
      const name = projName.trim();
      if (!name || busy) return;
      setBusy(true); setErrMsg('');
      try {
        const res = await call('project.create', {
          name,
          ...(projDesc.trim() ? { description: projDesc.trim() } : {}),
        });
        const created = res?.project ?? null;
        setProjName(''); setProjDesc(''); setCreating(false);
        await onProjectCreated?.(created);
        if (created?.project_id) onSelectWork('project', created.project_id);
      } catch (err) {
        setErrMsg(err?.message || err?.code || String(err));
      } finally {
        setBusy(false);
      }
    };

    const isWork = tab === 'work';
    const navBtn = ({ key, icon, label, active, count, warn, testId, onClick }) => h('button', {
      key, type: 'button', className: 'as-tab as-ms-nav-btn',
      'data-active': String(Boolean(active)), 'data-testid': testId, onClick,
    },
      h(MsIcon, { name: icon }),
      h('span', { className: 'as-tab-label' }, label),
      count > 0 ? h('span', { className: `as-count${warn ? ' is-warn' : ''}` }, String(count)) : null);

    const roleTabBtn = ({ name, icon, label, count, warn }) => {
      const selected = tab === name && (name !== 'work' || workView === 'all');
      return h('button', {
        key: name, ref: el => { if (tabRefs?.current) tabRefs.current[name] = el; },
        type: 'button', role: 'tab', id: `${tabId}-tab-${name}`, 'aria-controls': `${tabId}-panel-${name}`,
        tabIndex: tab === name ? 0 : -1, className: 'as-tab', 'aria-selected': String(selected),
        'data-testid': `tab-${name}`,
        onClick: () => (name === 'work' ? onSelectWork('all', null) : onGo(name)),
      },
        h(MsIcon, { name: icon }),
        h('span', { className: 'as-tab-label' }, label),
        count !== undefined && count !== null && count !== 0
          ? h('span', { className: `as-count${warn ? ' is-warn' : ''}` }, String(count))
          : null);
    };

    return h('div', { className: 'as-tabs as-ms-sidebar', role: 'tablist', 'aria-label': t.title, onKeyDown: onTabKeyDown, 'data-testid': 'multica-sidebar' },
      h('div', { className: 'as-nav-group-label', role: 'presentation' }, t.whWorkGroup ?? 'Work'),
      navBtn({ key: 'work-inbox', icon: 'inbox', label: t.whNavInbox ?? 'Inbox', active: isWork && workView === 'inbox', count: inboxCount, warn: inboxCount > 0, testId: 'nav-work-inbox', onClick: () => onSelectWork('inbox', null) }),
      roleTabBtn({ name: 'work', icon: 'work', label: t.whNavAllTasks ?? 'All Tasks', count: openTasks.length > 0 ? openTasks.length : undefined }),
      navBtn({ key: 'work-running', icon: 'running', label: t.whNavRunning ?? 'Running', active: isWork && workView === 'running', count: runningCount, testId: 'nav-work-running', onClick: () => onSelectWork('running', null) }),
      roleTabBtn({ name: 'assistant', icon: 'assistant', label: t.whNavAssistant ?? 'My Assistant', count: counts.assistant, warn: Boolean(counts.assistant) }),

      h('div', { className: 'as-ms-group-head', role: 'presentation' },
        h('span', { className: 'as-nav-group-label', style: { padding: 0 } }, t.whProjectsGroup ?? 'Projects'),
        h('button', {
          type: 'button', className: 'as-ms-plus-btn', title: t.whNewProjectTitle ?? 'New project',
          'aria-label': t.whNewProjectTitle ?? 'New project', 'data-testid': 'nav-project-add',
          onClick: () => { setCreating(v => !v); setErrMsg(''); },
        }, creating ? '×' : '+')),
      creating ? h('form', { className: 'as-ms-create-form', onSubmit: submitProject, 'data-testid': 'nav-project-form' },
        h('input', { className: 'as-input', value: projName, placeholder: t.whNewProjectPlaceholder ?? 'Project name', 'data-testid': 'nav-project-name', onChange: e => setProjName(e.target.value) }),
        h('input', { className: 'as-input', value: projDesc, placeholder: t.whNewProjectDescPlaceholder ?? 'Short goal (optional)', 'data-testid': 'nav-project-desc', onChange: e => setProjDesc(e.target.value) }),
        errMsg ? h('div', { className: 'as-muted', style: { color: 'var(--as-danger)', fontSize: '11px' } }, errMsg) : null,
        h('div', { className: 'as-actions' },
          h('button', { type: 'submit', className: 'as-btn as-btn-small as-btn-primary', disabled: busy || !projName.trim(), 'data-testid': 'nav-project-submit' }, t.whNewProjectBtn ?? 'Create'),
          h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => setCreating(false) }, t.cancel ?? 'Cancel'))) : null,
      navBtn({ key: 'proj-none', icon: 'noproj', label: t.whNoProject ?? 'No project', active: isWork && workView === 'project' && activeProjectId === '__none__', count: unassignedTotal > 0 ? unassignedTotal : 0, testId: 'nav-project-none', onClick: () => onSelectWork('project', '__none__') }),
      ...shownProjects.map(p => navBtn({ key: `proj-${p.project_id}`, icon: 'project', label: p.name, active: isWork && workView === 'project' && activeProjectId === p.project_id, count: projectBadge(p), testId: `nav-project-${p.project_id}`, onClick: () => onSelectWork('project', p.project_id) })),
      activeProjects.length > 8 && !showAllProj ? h('button', { type: 'button', className: 'as-ms-more-link', 'data-testid': 'nav-projects-more', onClick: () => setShowAllProj(true) }, t.whAllProjectsLink ? t.whAllProjectsLink(activeProjects.length) : `All ${activeProjects.length} projects`) : null,

      h('div', { className: 'as-ms-divider', role: 'presentation' }),
      h('div', { className: 'as-nav-group-label', role: 'presentation' }, t.whInfraGroup ?? 'Infrastructure'),
      ...MS_INFRA_TABS.map(name => roleTabBtn({ name, icon: name, label: tabLabel(name), count: counts[name] })));
  };
}
