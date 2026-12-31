// Multica-style Left Navigation Sidebar: Work Views + Live Projects (+ quick create) + Infrastructure tabs (Wave H).
// Inlined into /agent-studio-assets/hosts-tab.mjs; top-level identifiers use `ms` / `MS_` prefix.

const MS_INFRA_TABS = Object.freeze(['workspaces', 'hosts', 'agents', 'profiles', 'runs', 'workflows', 'autopilot', 'notify']);
const MS_INFRA_GLYPH = Object.freeze({
  workspaces: '📁', hosts: '🖥️', agents: '🤖', profiles: '🔑',
  runs: '⚡', workflows: '🧩', autopilot: '🔁', notify: '📱',
});

export function createMulticaSidebar({ React, call }) {
  const h = React.createElement;
  const { useState } = React;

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
    const unassignedTasks = openTasks.filter(x => !x.project_id).length;
    const unassignedWs = (Array.isArray(workspaces) ? workspaces : []).filter(w => w && w.state !== 'removed' && !boundWsIds.has(w.workspace_id)).length;
    const unassignedTotal = unassignedTasks + unassignedWs;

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
    const navBtn = ({ key, glyph, label, active, count, warn, testId, onClick }) => h('button', {
      key, type: 'button', className: 'as-tab as-ms-nav-btn',
      'data-active': String(Boolean(active)), 'data-testid': testId, onClick,
    },
      h('span', { className: 'as-tab-glyph', 'aria-hidden': true }, glyph),
      h('span', { className: 'as-tab-label' }, label),
      count > 0 ? h('span', { className: `as-count${warn ? ' is-warn' : ''}` }, String(count)) : null);

    const roleTabBtn = ({ name, glyph, label, count, warn }) => {
      const selected = tab === name && (name !== 'work' || workView === 'all');
      return h('button', {
        key: name, ref: el => { if (tabRefs?.current) tabRefs.current[name] = el; },
        type: 'button', role: 'tab', id: `${tabId}-tab-${name}`, 'aria-controls': `${tabId}-panel-${name}`,
        tabIndex: tab === name ? 0 : -1, className: 'as-tab', 'aria-selected': String(selected),
        'data-testid': `tab-${name}`,
        onClick: () => (name === 'work' ? onSelectWork('all', null) : onGo(name)),
      },
        h('span', { className: 'as-tab-glyph', 'aria-hidden': true }, glyph),
        h('span', { className: 'as-tab-label' }, label),
        count !== undefined && count !== null && count !== 0
          ? h('span', { className: `as-count${warn ? ' is-warn' : ''}` }, String(count))
          : null);
    };

    return h('div', { className: 'as-tabs as-ms-sidebar', role: 'tablist', 'aria-label': t.title, onKeyDown: onTabKeyDown, 'data-testid': 'multica-sidebar' },
      // Block 1: Work (Multica top block)
      h('div', { className: 'as-nav-group-label', role: 'presentation' }, t.whWorkGroup ?? 'Work'),
      navBtn({
        key: 'work-inbox', glyph: '📥', label: t.whNavInbox ?? 'Inbox',
        active: isWork && workView === 'inbox', count: inboxCount, warn: inboxCount > 0,
        testId: 'nav-work-inbox', onClick: () => onSelectWork('inbox', null),
      }),
      roleTabBtn({
        name: 'work', glyph: '☑️', label: t.whNavAllTasks ?? 'All Tasks',
        count: openTasks.length > 0 ? openTasks.length : undefined,
      }),
      navBtn({
        key: 'work-running', glyph: '⚡', label: t.whNavRunning ?? 'Running',
        active: isWork && workView === 'running', count: runningCount,
        testId: 'nav-work-running', onClick: () => onSelectWork('running', null),
      }),
      roleTabBtn({
        name: 'assistant', glyph: '✨', label: t.whNavAssistant ?? 'My Assistant',
        count: counts.assistant, warn: Boolean(counts.assistant),
      }),

      // Block 2: Projects (Multica project rail with inline '+' create)
      h('div', { className: 'as-ms-group-head', role: 'presentation' },
        h('span', { className: 'as-nav-group-label', style: { padding: 0 } }, t.whProjectsGroup ?? 'Projects'),
        h('button', {
          type: 'button', className: 'as-ms-plus-btn', title: t.whNewProjectTitle ?? 'New project',
          'aria-label': t.whNewProjectTitle ?? 'New project', 'data-testid': 'nav-project-add',
          onClick: () => { setCreating(v => !v); setErrMsg(''); },
        }, creating ? '×' : '+')),
      creating ? h('form', { className: 'as-ms-create-form', onSubmit: submitProject, 'data-testid': 'nav-project-form' },
        h('input', {
          className: 'as-input', value: projName, placeholder: t.whNewProjectPlaceholder ?? 'Project name',
          'data-testid': 'nav-project-name', onChange: e => setProjName(e.target.value),
        }),
        h('input', {
          className: 'as-input', value: projDesc, placeholder: t.whNewProjectDescPlaceholder ?? 'Short goal (optional)',
          'data-testid': 'nav-project-desc', onChange: e => setProjDesc(e.target.value),
        }),
        errMsg ? h('div', { className: 'as-muted', style: { color: 'var(--as-danger)', fontSize: '11px' } }, errMsg) : null,
        h('div', { className: 'as-actions' },
          h('button', { type: 'submit', className: 'as-btn as-btn-small as-btn-primary', disabled: busy || !projName.trim(), 'data-testid': 'nav-project-submit' }, t.whNewProjectBtn ?? 'Create'),
          h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => setCreating(false) }, t.cancel ?? 'Cancel'))) : null,
      navBtn({
        key: 'proj-none', glyph: '📂', label: t.whNoProject ?? 'No project',
        active: isWork && workView === 'project' && activeProjectId === '__none__',
        count: unassignedTotal > 0 ? unassignedTotal : 0,
        testId: 'nav-project-none', onClick: () => onSelectWork('project', '__none__'),
      }),
      ...shownProjects.map(p => navBtn({
        key: `proj-${p.project_id}`, glyph: '🗂️', label: p.name,
        active: isWork && workView === 'project' && activeProjectId === p.project_id,
        count: projectBadge(p),
        testId: `nav-project-${p.project_id}`, onClick: () => onSelectWork('project', p.project_id),
      })),
      activeProjects.length > 8 && !showAllProj ? h('button', {
        type: 'button', className: 'as-ms-more-link', 'data-testid': 'nav-projects-more',
        onClick: () => setShowAllProj(true),
      }, t.whAllProjectsLink ? t.whAllProjectsLink(activeProjects.length) : `All ${activeProjects.length} projects`) : null,

      // Block 3: Infrastructure (cleanly separated at bottom, preserving all role=tab IDs)
      h('div', { className: 'as-ms-divider', role: 'presentation' }),
      h('div', { className: 'as-nav-group-label', role: 'presentation' }, t.whInfraGroup ?? 'Infrastructure'),
      ...MS_INFRA_TABS.map(name => roleTabBtn({
        name, glyph: MS_INFRA_GLYPH[name] ?? '•', label: tabLabel(name),
        count: counts[name],
      })));
  };
}
