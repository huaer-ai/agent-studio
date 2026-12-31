// Muse.ai-inspired 4-Icon Personal Assistant Hub & Right-Sidebar Drawer (Wave H).
// Inlined into /agent-studio-assets/hosts-tab.mjs and shared zero-duplication with assistant-panel.mjs & sidebar-workbench.mjs.
// Top-level identifiers use `mh` / `MH_` prefix.

const MH_TABS = Object.freeze(['tasks', 'approvals', 'identity', 'inbox']);
const MH_APPROVAL_RE = /approval|checkpoint|permission|gate|triage\.promote|policy/i;
const MH_ICO_PATHS = Object.freeze({
  tasks: 'M4 5.5h1M8 5.5h8M4 10h1M8 10h8M4 14.5h1M8 14.5h8',
  approvals: 'M10 2.5l6 2.3v4.7c0 3.7-2.6 6.7-6 8-3.4-1.3-6-4.3-6-8V4.8l6-2.3zM7.6 10.2l1.7 1.7 3.3-3.5',
  identity: 'M10 3.2a6.8 6.8 0 0 1 6.8 6.8M6.2 4.3a6.8 6.8 0 0 0-3 5.7c0 2.5 1 4.6 2.7 6M10 6.2a3.8 3.8 0 0 1 3.8 3.8c0 2.3-.8 4.4-2.1 5.9M6.5 9.2A3.6 3.6 0 0 1 10 6.2M8.4 16.7c1.1-1.3 1.7-3.4 1.7-6.7 0-.5-.1-.9-.3-1.2',
  inbox: 'M3.2 5.2h13.6a1.2 1.2 0 0 1 1.2 1.2v7.2a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 13.6V6.4a1.2 1.2 0 0 1 1.2-1.2zM2.8 6l7.2 5 7.2-5',
  sparkle: 'M10 2.4l1.9 5.3 5.3 1.9-5.3 1.9-1.9 5.3-1.9-5.3-5.3-1.9 5.3-1.9L10 2.4zM15.4 3l.7 1.7 1.7.7-1.7.7-.7 1.7-.7-1.7-1.7-.7 1.7-.7.7-1.7z',
  pencil: 'M13.6 3.4l3 3-9.8 9.8-3.5 1 1-3.5 9.3-10.3z',
  clock: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm0 3.5V10l2.8 1.6',
  calendar: 'M3.5 5h13v11.5h-13V5zm3-2v3m7-3v3M3.5 8.5h13',
  shield: 'M10 2.5l6 2.3v4.7c0 3.7-2.6 6.7-6 8-3.4-1.3-6-4.3-6-8V4.8l6-2.3z',
  chevron: 'M5.5 7.5L10 12l4.5-4.5',
  check: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM7 10.2l2 2 4-4.2',
  circle: 'M10 3.2a6.8 6.8 0 1 0 0 13.6 6.8 6.8 0 0 0 0-13.6z',
  alert: 'M10 3.2L2.8 16h14.4L10 3.2zM10 8v3.6M10 14h.01',
  moon: 'M14.8 12.2A5.8 5.8 0 0 1 7.8 5.2a6 6 0 1 0 7 7z',
  gear: 'M10 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6zm0-4v1.8M10 15.2V17M3 10h1.8M15.2 10H17M5 5l1.3 1.3M13.7 13.7L15 15M15 5l-1.3 1.3M6.3 13.7L5 15',
});

function mhIsZh(t) {
  return typeof t?.title === 'string' && /[\u4e00-\u9fff]/.test(t.title);
}

function mhShortCardDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}.${String(d.getFullYear()).slice(-2)}`;
}
function mhTimeOfDay(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
}
function mhRelativeAge(iso, zh) {
  const ts = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return zh ? `${sec}秒前` : `${sec}s ago`;
  if (sec < 3600) return zh ? `${Math.floor(sec / 60)}分钟前` : `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return zh ? `${Math.floor(sec / 3600)}小时前` : `${Math.floor(sec / 3600)}h ago`;
  const days = Math.floor(sec / 86400);
  return days <= 14 ? (zh ? `${days}天前` : `${days}d ago`) : new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function mhLocalTimeFromUtc(hourUtc, minuteUtc) {
  try {
    const d = new Date(Date.UTC(2026, 0, 1, Number(hourUtc) || 0, Number(minuteUtc) || 0));
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch { return `${String(hourUtc ?? 1).padStart(2, '0')}:${String(minuteUtc ?? 0).padStart(2, '0')}`; }
}

function mhOutcomeLabel(outcome, t) {
  const k = String(outcome ?? '').toLowerCase();
  if (['allowed', 'approved', 'ok', 'pass'].includes(k)) return { label: t.whMuseOutcomeAllowed ?? 'Allowed', tone: 'ok' };
  if (['resumed'].includes(k)) return { label: t.whMuseOutcomeResumed ?? 'Resumed', tone: 'ok' };
  if (['denied', 'rejected', 'blocked', 'failed', 'error'].includes(k)) return { label: t.whMuseOutcomeDenied ?? 'Denied', tone: 'bad' };
  if (['expired', 'timeout', 'timed_out', 'cancelled'].includes(k)) return { label: t.whMuseOutcomeTimeout ?? 'Timed out', tone: 'warn' };
  return { label: outcome || (t.whMuseOutcomeDone ?? 'Completed'), tone: undefined };
}

function mhAuditHeadline(ev, zh) {
  const act = String(ev?.action ?? '');
  const d = ev?.details ?? {};
  if (d.title) return String(d.title);
  if (act.includes('checkpoint.resume')) return zh ? `恢复过夜检查点 ${ev.resource_id || ''}` : `Resume checkpoint ${ev.resource_id || ''}`;
  if (act.includes('checkpoint.cancel')) return zh ? `取消过夜检查点 ${ev.resource_id || ''}` : `Cancel checkpoint ${ev.resource_id || ''}`;
  if (act.includes('approval')) return zh ? `执行审批 · ${d.tool || d.backend || ev.resource_id || ''}` : `Approval · ${d.tool || d.backend || ev.resource_id || ''}`;
  if (act.includes('triage.promote')) return zh ? `升级外部事件 · ${ev.resource_id || ''}` : `Promote triaged event · ${ev.resource_id || ''}`;
  return `${act}${ev?.resource_id ? ` · ${ev.resource_id}` : ''}`;
}

export function mhBuildScheduledItems({ patrol, digestSched, autopilots = [], t }) {
  const items = [];
  if (patrol && patrol.available !== false) {
    const mins = patrol.interval_minutes || 15;
    items.push({
      id: 'patrol', kind: 'patrol', icon: 'clock',
      title: t.whMusePatrolTitle ?? 'Multi-goal proactive patrol',
      enabled: patrol.enabled === true,
      primarySub: patrol.enabled ? (t.whMuseEveryMins ? t.whMuseEveryMins(mins) : `Every ${mins}m`) : (t.whMusePaused ?? 'Paused'),
      secondarySub: patrol.enabled ? (t.whMuseActive ?? 'Active') : (t.whMuseEveryMins ? t.whMuseEveryMins(mins) : `Every ${mins}m`),
    });
  }
  if (digestSched) {
    const timeStr = mhLocalTimeFromUtc(digestSched.hour_utc, digestSched.minute_utc);
    items.push({
      id: 'digest', kind: 'digest', icon: 'calendar',
      title: t.whMuseDigestTitle ?? 'Daily morning digest',
      enabled: digestSched.enabled === true,
      primarySub: digestSched.enabled ? (t.whMuseDailyAt ? t.whMuseDailyAt(timeStr) : `Daily · ${timeStr}`) : (t.whMusePaused ?? 'Paused'),
      secondarySub: digestSched.enabled ? `${String(digestSched.hour_utc).padStart(2, '0')}:${String(digestSched.minute_utc).padStart(2, '0')} UTC` : (t.whMuseDailyAt ? t.whMuseDailyAt(timeStr) : `Daily · ${timeStr}`),
    });
  }
  for (const r of (Array.isArray(autopilots) ? autopilots : [])) {
    if (!r) continue;
    const sched = r.trigger_kind === 'cron' && r.cron_expr ? r.cron_expr : (r.trigger_kind || 'rule');
    items.push({
      id: `ap:${r.rule_id || r.name}`, kind: 'autopilot', icon: r.trigger_kind === 'cron' ? 'calendar' : 'clock',
      ruleId: r.rule_id, title: r.name || r.rule_id,
      enabled: r.enabled === true,
      primarySub: r.enabled ? sched : (t.whMusePaused ?? 'Paused'),
      secondarySub: r.enabled ? (r.repo || r.branch || (t.whMuseActive ?? 'Active')) : sched,
    });
  }
  return items;
}

export function mhExtractAssistantIdentity(memories = [], t) {
  const list = Array.isArray(memories) ? memories : [];
  const nameEntry = list.find(m => m?.scope === 'global' && m?.key === 'assistant_name');
  const soulEntry = list.find(m => m?.scope === 'global' && m?.key === 'assistant_soul');
  const newestMemAt = list.reduce((acc, m) => {
    const ts = m?.updated_at || m?.created_at || '';
    return ts > acc ? ts : acc;
  }, '');
  return {
    name: (nameEntry?.value || '').trim() || (t.whMuseDefaultName ?? 'Studio Assistant'),
    soul: (soulEntry?.value || '').trim(),
    soulUpdatedAt: soulEntry?.updated_at || soulEntry?.created_at || '',
    memUpdatedAt: newestMemAt,
    memCount: list.length,
    draftCount: list.filter(m => m?.confirmed === false).length,
  };
}

export function createMuseAssistantChrome({ React }) {
  const h = React.createElement;
  const { useState } = React;

  const MhIco = ({ name, size = 17, sw = 1.5, fill = 'none' }) => h('svg', {
    width: size, height: size, viewBox: '0 0 20 20', fill, stroke: fill === 'none' ? 'currentColor' : 'none',
    strokeWidth: sw, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  }, h('path', { d: MH_ICO_PATHS[name] || MH_ICO_PATHS.clock }));
  const HeartIco = () => h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'currentColor', 'aria-hidden': true },
    h('path', { d: 'M10 17.2l-1.2-1.1C4.5 12.2 2 9.9 2 6.9 2 4.5 3.9 2.7 6.3 2.7c1.4 0 2.7.7 3.7 1.8 1-1.1 2.3-1.8 3.7-1.8 2.4 0 4.3 1.8 4.3 4.2 0 3-2.5 5.3-6.8 9.2L10 17.2z' }));
  const RowIcon = ({ kind }) => h('div', { className: `as-muse-row-ico is-${kind}`, 'aria-hidden': true }, h(MhIco, { name: kind, size: 17, sw: 1.45 }));

  function MuseHeader({ t, identity, patrol, compact = false, busy = false, onSaveName, onOpenChat }) {
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(identity.name);
    const initial = (identity.name || 'S').trim().slice(0, 1).toUpperCase();
    const isCustom = Boolean(identity.name && identity.name !== (t.whMuseDefaultName ?? 'Studio Assistant'));
    const statusText = patrol?.enabled
      ? (t.whMusePatrolLive ? t.whMusePatrolLive(patrol.interval_minutes || 15) : `Connected · Patrol ${patrol.interval_minutes || 15}m`)
      : (t.whMuseConnected ?? 'Connected');

    const submitName = async ev => {
      ev.preventDefault();
      const clean = draft.trim();
      if (!clean || !onSaveName) return;
      await onSaveName(clean);
      setEditing(false);
    };

    return h('div', { className: `as-muse-hero${compact ? ' is-compact' : ''}`, 'data-testid': 'muse-hero' },
      h('div', { className: 'as-muse-avatar-wrap' },
        h('div', { className: 'as-muse-avatar', 'aria-hidden': true },
          isCustom ? h('span', { className: 'as-muse-avatar-glyph' }, initial) : h(MhIco, { name: 'sparkle', size: compact ? 26 : 32, sw: 1.55 })),
        onSaveName ? h('button', {
          type: 'button', className: 'as-muse-avatar-edit', title: t.whMuseEditProfile ?? 'Edit',
          'aria-label': t.whMuseEditProfile ?? 'Edit', 'data-testid': 'muse-edit-profile-btn',
          onClick: () => { setDraft(identity.name); setEditing(v => !v); },
        }, h(MhIco, { name: 'pencil', size: 12, sw: 1.65 })) : null),
      h('div', { className: 'as-muse-name', 'data-testid': 'muse-assistant-name' }, identity.name),
      h('div', { className: 'as-muse-status', 'data-testid': 'muse-status-pill' },
        h('span', { className: 'as-muse-bolt', 'aria-hidden': true },
          h('svg', { width: 9, height: 9, viewBox: '0 0 12 12', fill: 'currentColor' }, h('path', { d: 'M6.8 1L2.5 6.8h3l-.3 4.2 4.3-5.8h-3L6.8 1z' }))),
        h('span', null, statusText)),
      !compact && onOpenChat ? h('button', {
        type: 'button', className: 'as-btn as-btn-small as-btn-primary', style: { marginTop: '4px' },
        'data-testid': 'muse-open-chat', disabled: busy, onClick: onOpenChat,
      }, t.as1OpenAssistantBtn ?? 'Open Assistant') : null,
      editing ? h('form', { className: 'as-muse-inline-edit', onSubmit: submitName, 'data-testid': 'muse-name-form' },
        h('input', { className: 'as-input', value: draft, placeholder: t.whMuseNamePlaceholder ?? 'Assistant name', 'data-testid': 'muse-name-input', onChange: e => setDraft(e.target.value) }),
        h('button', { type: 'submit', className: 'as-btn as-btn-small as-btn-primary', disabled: busy || !draft.trim(), 'data-testid': 'muse-name-save' }, t.save ?? 'Save'),
        h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => setEditing(false) }, t.cancel ?? 'Cancel')) : null);
  }

  function MuseTabBar({ t, activeTab, onSelect, badges = {} }) {
    const labels = { tasks: t.whMuseTabTasks ?? 'Tasks & Schedules', approvals: t.whMuseTabApprovals ?? 'Approvals', identity: t.whMuseTabIdentity ?? 'Soul & Memory', inbox: t.whMuseTabInbox ?? 'Inbox' };
    const onKeyDown = ev => {
      const i = MH_TABS.indexOf(activeTab);
      const next = ev.key === 'ArrowRight' ? (i + 1) % MH_TABS.length : ev.key === 'ArrowLeft' ? (i - 1 + MH_TABS.length) % MH_TABS.length : ev.key === 'Home' ? 0 : ev.key === 'End' ? MH_TABS.length - 1 : -1;
      if (next < 0) return;
      ev.preventDefault(); onSelect(MH_TABS[next]);
    };
    return h('div', { className: 'as-muse-seg', role: 'tablist', 'aria-label': t.as1Title ?? 'Assistant', 'data-testid': 'muse-tabbar', onKeyDown },
      ...MH_TABS.map(id => {
        const active = activeTab === id, count = Number(badges[id]) || 0;
        return h('button', {
          key: id, type: 'button', role: 'tab', 'aria-selected': String(active),
          tabIndex: active ? 0 : -1, className: 'as-muse-seg-btn', 'data-active': String(active),
          title: labels[id], 'aria-label': labels[id], 'data-testid': `muse-tab-${id}`, onClick: () => onSelect(id),
        },
          h(MhIco, { name: id, size: 17, sw: 1.5 }),
          count > 0 ? h('span', { className: 'as-muse-seg-dot', 'data-testid': `muse-badge-${id}` }, count > 9 ? '9+' : String(count)) : null);
      }));
  }

  function MuseScheduledList({ t, items = [], patrolMins = 15, busy = false, onTogglePatrol, onPatrolInterval, onRunPatrol, onToggleDigest, onManageAll }) {
    const [open, setOpen] = useState(true);
    const [showAll, setShowAll] = useState(false);
    const shown = showAll ? items : items.slice(0, 3);
    const pauseLbl = t.whMuseBtnPause ?? 'Pause', enableLbl = t.whMuseBtnEnable ?? 'Enable';
    return h('div', { className: 'as-muse-section', 'data-testid': 'muse-scheduled-section' },
      h('button', { type: 'button', className: 'as-muse-sec-head', onClick: () => setOpen(v => !v), 'aria-expanded': String(open) },
        h('span', { className: 'as-muse-sec-title' }, t.whMuseScheduledTitle ? t.whMuseScheduledTitle(items.length) : `${items.length} scheduled tasks`),
        h('span', { className: 'as-muse-chevron', 'data-open': String(open) }, h(MhIco, { name: 'chevron', size: 15, sw: 1.6 }))),
      open ? (items.length === 0
        ? h('div', { className: 'as-muted', style: { fontSize: '12.5px', padding: '4px 2px' } }, t.whMuseScheduledEmpty ?? 'No scheduled tasks.')
        : h('div', { className: 'as-muse-list' },
            ...shown.map(it => h('div', { key: it.id, className: 'as-muse-row', 'data-testid': `muse-sched-${it.id}` },
              h(RowIcon, { kind: it.icon }),
              h('div', { className: 'as-muse-row-body' },
                h('div', { className: 'as-muse-row-title' }, it.title),
                h('div', { className: 'as-muse-row-sub' }, it.primarySub),
                h('div', { className: 'as-muse-row-meta' }, it.secondarySub)),
              it.kind === 'patrol' && onTogglePatrol ? h('div', { className: 'as-actions' },
                onPatrolInterval ? h('select', { className: 'as-input as-mc-prop-val', style: { width: 'auto' }, value: String(patrolMins), disabled: busy, 'aria-label': 'Interval', onChange: e => onPatrolInterval(Number(e.target.value) || 15) },
                  ...[5, 15, 30, 60].map(m => h('option', { key: m, value: String(m) }, `${m}m`))) : null,
                onRunPatrol ? h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', disabled: busy, onClick: onRunPatrol }, t.whMuseRunNow ?? 'Run now') : null,
                h('button', { type: 'button', className: 'as-btn as-btn-small', disabled: busy, onClick: () => onTogglePatrol(!it.enabled), 'data-testid': 'muse-toggle-patrol' }, it.enabled ? pauseLbl : enableLbl))
                : it.kind === 'digest' && onToggleDigest ? h('button', { type: 'button', className: 'as-btn as-btn-small', disabled: busy, onClick: () => onToggleDigest(!it.enabled), 'data-testid': 'muse-toggle-digest' }, it.enabled ? pauseLbl : enableLbl)
                  : null)),
            items.length > 3 && !showAll ? h('button', { type: 'button', className: 'as-muse-see-all', onClick: () => setShowAll(true) }, t.whMuseSeeAllScheduled ?? 'See all scheduled tasks')
              : onManageAll ? h('button', { type: 'button', className: 'as-muse-see-all', onClick: onManageAll }, t.whMuseSeeAllScheduled ?? 'Manage automation & schedules') : null)) : null);
  }

  function MuseApprovalsHistory({ t, events = [] }) {
    const [expandedId, setExpandedId] = useState(null);
    const zh = mhIsZh(t);
    const filtered = (Array.isArray(events) ? events : []).filter(e => MH_APPROVAL_RE.test(String(e?.action ?? ''))).slice(0, 20);
    return h('div', { className: 'as-muse-section', 'data-testid': 'muse-approvals-history' },
      h('div', { className: 'as-muse-sec-head is-static' }, h('span', { className: 'as-muse-sec-title' }, t.whMuseApprovalsHistory ?? 'Approvals history')),
      filtered.length === 0
        ? h('div', { className: 'as-muted', style: { fontSize: '12.5px', padding: '4px 2px' } }, t.whMuseApprovalsEmpty ?? 'No approval history yet.')
        : h('div', { className: 'as-muse-list' },
            ...filtered.map(ev => {
              const out = mhOutcomeLabel(ev.outcome, t), open = expandedId === ev.event_id;
              const desc = ev?.details?.summary || ev?.details?.reason || ev?.details?.command || ev?.details?.goal || '';
              return h('div', { key: ev.event_id, className: 'as-muse-row is-clickable', 'data-testid': 'muse-approval-hist-row', onClick: () => setExpandedId(open ? null : ev.event_id) },
                h(RowIcon, { kind: 'shield' }),
                h('div', { className: 'as-muse-row-body' },
                  h('div', { className: 'as-muse-row-title' }, mhAuditHeadline(ev, zh)),
                  desc ? h('div', { className: 'as-muse-row-sub' }, String(desc).slice(0, 140)) : null,
                  h('div', { className: 'as-muse-row-meta' }, h('span', { 'data-tone': out.tone }, out.label), ' · ', mhRelativeAge(ev.created_at, zh)),
                  open ? h('pre', { className: 'as-mono as-muted', style: { margin: '6px 0 0', fontSize: '11px', whiteSpace: 'pre-wrap' } }, JSON.stringify(ev.details ?? {}, null, 2)) : null),
                h('span', { className: 'as-muse-chevron', 'data-open': String(open) }, h(MhIco, { name: 'chevron', size: 15, sw: 1.6 })));
            })));
  }

  function MuseSoulMemoryCards({ t, identity, busy = false, onSaveSoul, onOpenMemory }) {
    const [soulOpen, setSoulOpen] = useState(false);
    const [soulDraft, setSoulDraft] = useState(identity.soul);
    const submitSoul = async ev => { ev.preventDefault(); if (!onSaveSoul) return; await onSaveSoul(soulDraft.trim()); setSoulOpen(false); };
    return h('div', { className: 'as-muse-section', 'data-testid': 'muse-identity-section' },
      h('div', { className: 'as-muse-cards-grid' },
        h('button', { type: 'button', className: 'as-muse-vault-card is-soul', 'data-testid': 'muse-card-soul', onClick: () => { setSoulDraft(identity.soul); setSoulOpen(v => !v); } },
          h('div', { className: 'as-muse-vault-top' },
            h('div', { className: 'as-muse-vault-title' }, t.whMuseSoulTitle ?? 'SOUL'),
            h('div', { className: 'as-muse-vault-sub' }, t.whMuseAccessCare ?? 'ACCESS WITH CARE')),
          h('div', { className: 'as-muse-vault-foot' }, h('span', null, mhShortCardDate(identity.soulUpdatedAt)), h(HeartIco, null))),
        h('button', { type: 'button', className: 'as-muse-vault-card is-memory', 'data-testid': 'muse-card-memory', onClick: () => onOpenMemory?.() },
          h('div', { className: 'as-muse-vault-top' },
            h('div', { className: 'as-muse-vault-title' }, t.whMuseMemoryTitle ?? 'MEMORY'),
            h('div', { className: 'as-muse-vault-sub' }, t.whMuseAccessCare ?? 'ACCESS WITH CARE')),
          h('div', { className: 'as-muse-vault-foot' },
            h('span', null, `${mhShortCardDate(identity.memUpdatedAt)} · ${identity.memCount}`),
            h(HeartIco, null)))),
      soulOpen ? h('form', { className: 'as-card', onSubmit: submitSoul, 'data-testid': 'muse-soul-form' },
        h('strong', null, `${t.whMuseSoulTitle ?? 'SOUL'} · ${identity.name}`),
        h('div', { className: 'as-muted' }, t.whMuseSoulHint),
        h('textarea', { className: 'as-input', rows: 4, value: soulDraft, placeholder: t.whMuseSoulPlaceholder, 'data-testid': 'muse-soul-textarea', onChange: e => setSoulDraft(e.target.value) }),
        h('div', { className: 'as-actions' },
          h('button', { type: 'submit', className: 'as-btn as-btn-small as-btn-primary', disabled: busy, 'data-testid': 'muse-soul-save' }, t.save ?? 'Save'),
          h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => setSoulOpen(false) }, t.cancel ?? 'Cancel')))
        : identity.soul ? h('div', { className: 'as-note', style: { fontSize: '12.5px', whiteSpace: 'pre-wrap' }, 'data-testid': 'muse-soul-preview' }, identity.soul)
          : h('div', { className: 'as-muted', style: { fontSize: '12px' } }, t.whMuseSoulEmpty));
  }

  return { MhIco, RowIcon, MuseHeader, MuseTabBar, MuseScheduledList, MuseApprovalsHistory, MuseSoulMemoryCards };
}

export function createMuseAssistantDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const { MhIco, RowIcon, MuseHeader, MuseTabBar, MuseScheduledList, MuseApprovalsHistory, MuseSoulMemoryCards } = createMuseAssistantChrome({ React });

  return function MuseAssistantDrawer({ t, eventTick = 0, refreshTick = 0, onOpenSession, onOpenAssistant, onOpenRuns, onOpenPrTab, onSendPrompt }) {
    const [tab, setTab] = useState('tasks');
    const [data, setData] = useState({ patrol: null, digestSched: null, autopilots: [], tasks: [], inbox: null, checkpoints: [], audit: [], memories: [], triage: [] });
    const [quickTitle, setQuickTitle] = useState('');
    const [addingTask, setAddingTask] = useState(false);
    const [showMemList, setShowMemList] = useState(false);
    const [busy, setBusy] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const [error, setError] = useState(null);
    const alive = useRef(true);
    const seqRef = useRef(0);
    const lastTickRef = useRef(eventTick);

    const loadAll = async () => {
      const seq = ++seqRef.current;
      try {
        const res = await Promise.allSettled([
          call('assistant.patrol.status', {}), call('assistant.digest_schedule.get', {}), call('autopilot.list', {}),
          call('task.list', { include_closed: true, limit: 40 }), call('inbox.summary', {}), call('checkpoint.list', { state: 'sleeping_awaiting_human', limit: 30 }),
          call('audit.list', { limit: 40 }), call('memory.list', { limit: 80 }), call('triage.list', { state: 'open', limit: 30 }),
        ]);
        if (!alive.current || seqRef.current !== seq) return;
        const val = i => (res[i].status === 'fulfilled' ? res[i].value : null);
        setData({
          patrol: val(0)?.patrol ?? null, digestSched: val(1)?.schedule ?? null,
          autopilots: Array.isArray(val(2)?.rules) ? val(2).rules : (Array.isArray(val(2)?.autopilots) ? val(2).autopilots : []),
          tasks: Array.isArray(val(3)?.tasks) ? val(3).tasks : [], inbox: val(4) ?? null,
          checkpoints: Array.isArray(val(5)?.checkpoints) ? val(5).checkpoints : [], audit: Array.isArray(val(6)?.events) ? val(6).events : [],
          memories: Array.isArray(val(7)?.entries) ? val(7).entries : [], triage: Array.isArray(val(8)?.items) ? val(8).items : [],
        });
        setLoaded(true);
        setError(null);
      } catch (err) { if (alive.current && seqRef.current === seq) { setLoaded(true); setError(err); } }
    };

    useEffect(() => { alive.current = true; void loadAll(); return () => { alive.current = false; }; }, []);
    useEffect(() => { if (refreshTick > 0) void loadAll(); }, [refreshTick]);
    useEffect(() => {
      if (eventTick === lastTickRef.current) return undefined;
      lastTickRef.current = eventTick;
      if (!eventTick) return undefined;
      const tm = setTimeout(() => { void loadAll(); }, 220);
      tm.unref?.();
      return () => clearTimeout(tm);
    }, [eventTick]);

    const act = async fn => {
      if (busy) return;
      setBusy(true); setError(null);
      try { await fn(); if (alive.current) await loadAll(); }
      catch (err) { if (alive.current) setError(err); }
      finally { if (alive.current) setBusy(false); }
    };

    const zh = mhIsZh(t);
    const identity = mhExtractAssistantIdentity(data.memories, t);
    const scheduled = mhBuildScheduledItems({ patrol: data.patrol, digestSched: data.digestSched, autopilots: data.autopilots, t });
    const pendingApprovals = Array.isArray(data.inbox?.approvals) ? data.inbox.approvals : [];
    const unreadRuns = Array.isArray(data.inbox?.unread) ? data.inbox.unread : [];
    const badges = {
      tasks: data.tasks.filter(x => x.status === 'waiting_human' || x.status === 'blocked').length,
      approvals: pendingApprovals.length + data.checkpoints.length,
      identity: identity.draftCount,
      inbox: data.triage.length + unreadRuns.length,
    };

    const addQuickTask = ev => {
      ev.preventDefault();
      if (!quickTitle.trim()) return;
      void act(async () => {
        await call('task.create', { title: quickTitle.trim(), priority: 'normal', status: 'todo' });
        setQuickTitle(''); setAddingTask(false);
      });
    };

    return h('div', { className: 'as-muse-drawer', 'data-testid': 'muse-sidebar-drawer' },
      error ? h(Problem, { t, error, testId: 'muse-drawer-error' }) : null,
      h(MuseHeader, {
        t, identity, patrol: data.patrol, compact: true, busy,
        onSaveName: name => act(() => call('memory.put', { scope: 'global', category: 'preference', key: 'assistant_name', value: name })),
      }),
      h(MuseTabBar, { t, activeTab: tab, onSelect: setTab, badges }),
      tab === 'tasks' ? h('div', { className: 'as-muse-pane', 'data-testid': 'muse-drawer-pane-tasks', 'data-loaded': String(loaded) },
        !loaded ? h('div', { className: 'as-muted', style: { fontSize: '12.5px', padding: '6px 2px' } }, t.loading ?? 'Loading…') : null,
        loaded ? h(MuseScheduledList, {
          t, items: scheduled, patrolMins: data.patrol?.interval_minutes || 15, busy,
          onTogglePatrol: enabled => act(() => call('assistant.patrol.set', { enabled, interval_minutes: data.patrol?.interval_minutes || 15 })),
          onPatrolInterval: mins => act(() => call('assistant.patrol.set', { enabled: data.patrol?.enabled === true, interval_minutes: mins })),
          onRunPatrol: onSendPrompt ? () => onSendPrompt(zh ? '请立即执行一次跨工作区多目标巡检并汇报进展。' : 'Run a cross-workspace multi-goal patrol now.', 'queue') : null,
          onToggleDigest: enabled => act(() => call('assistant.digest_schedule.set', { enabled, hour_utc: data.digestSched?.hour_utc ?? 1, minute_utc: data.digestSched?.minute_utc ?? 0 })),
        }) : null,
        loaded ? h('div', { className: 'as-muse-section' },
          h('div', { className: 'as-muse-sec-head is-static' },
            h('span', { className: 'as-muse-sec-title' }, t.whMuseTodayTitle ?? 'Today & Active'),
            h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => setAddingTask(v => !v), 'data-testid': 'muse-drawer-add-task' }, t.whMuseQuickAddTask ?? '+ New task')),
          addingTask ? h('form', { className: 'as-row', onSubmit: addQuickTask },
            h('input', { className: 'as-input as-grow', value: quickTitle, placeholder: t.agFormTitle ?? 'Goal title', onChange: e => setQuickTitle(e.target.value), 'data-testid': 'muse-drawer-task-input' }),
            h(Button, { label: t.save ?? 'Save', small: true, variant: 'primary', submit: true, disabled: busy || !quickTitle.trim() })) : null,
          data.tasks.length === 0 ? h('div', { className: 'as-muted', style: { fontSize: '12.5px' } }, t.whMuseTodayEmpty)
            : h('div', { className: 'as-muse-list' },
                ...data.tasks.slice(0, 10).map(task => {
                  const done = task.status === 'done';
                  return h('div', { key: task.task_id, className: 'as-muse-row', 'data-testid': 'muse-drawer-task-row' },
                    h('button', {
                      type: 'button', className: `as-muse-check${done ? ' is-done' : ''}`, disabled: busy,
                      title: done ? 'Reopen' : 'Complete',
                      onClick: () => act(() => call('task.update', { task_id: task.task_id, status: done ? 'in_progress' : 'done' })),
                    }, h(MhIco, { name: done ? 'check' : 'circle', size: 17, sw: 1.5 })),
                    h('div', { className: 'as-muse-row-body' },
                      h('div', { className: 'as-muse-row-title' }, task.title),
                      (task.progress_note || task.next_step) ? h('div', { className: 'as-muse-row-sub' }, task.progress_note || task.next_step) : null,
                      h('div', { className: 'as-muse-row-meta' }, mhTimeOfDay(task.updated_at) || mhRelativeAge(task.updated_at, zh))),
                    task.session_id && onOpenSession ? h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => onOpenSession(task.session_id) }, '↗') : null);
                }))) : null) : null,
      tab === 'approvals' ? h('div', { className: 'as-muse-pane', 'data-testid': 'muse-drawer-pane-approvals' },
        pendingApprovals.length > 0 ? h('div', { className: 'as-muse-section' },
          h('div', { className: 'as-muse-sec-head is-static' },
            h('span', { className: 'as-muse-sec-title' }, t.whMuseApprovalsPending ? t.whMuseApprovalsPending(pendingApprovals.length) : `Pending (${pendingApprovals.length})`)),
          ...pendingApprovals.map(a => h('div', { key: a.run_id || a.approval_id, className: 'as-muse-row', 'data-tone': 'bad' },
            h(RowIcon, { kind: 'alert' }),
            h('div', { className: 'as-muse-row-body' },
              h('div', { className: 'as-muse-row-title' }, a.title || a.tool || a.backend || a.run_id),
              h('div', { className: 'as-muse-row-sub' }, a.workspace_name || a.environment_id || '')),
            h(Button, { label: t.open ?? 'Open', small: true, variant: 'primary', onClick: () => (a.session_id && onOpenSession ? onOpenSession(a.session_id) : onOpenRuns?.()) })))) : null,
        data.checkpoints.length > 0 ? h('div', { className: 'as-muse-section' },
          ...data.checkpoints.map(cp => h('div', { key: cp.checkpoint_id, className: 'as-muse-row' },
            h(RowIcon, { kind: 'moon' }),
            h('div', { className: 'as-muse-row-body' },
              h('div', { className: 'as-muse-row-title' }, cp.title),
              cp.summary ? h('div', { className: 'as-muse-row-sub' }, cp.summary) : null),
            h(Button, { label: t.as1ResumeBtn ?? 'Resume', small: true, variant: 'primary', disabled: busy, onClick: () => act(() => call('checkpoint.resume', { checkpoint_id: cp.checkpoint_id })) })))) : null,
        h(MuseApprovalsHistory, { t, events: data.audit })) : null,
      tab === 'identity' ? h('div', { className: 'as-muse-pane', 'data-testid': 'muse-drawer-pane-identity' },
        h(MuseSoulMemoryCards, {
          t, identity, busy,
          onSaveSoul: val => act(() => call('memory.put', { scope: 'global', category: 'preference', key: 'assistant_soul', value: val || 'Default helpful personal assistant.' })),
          onOpenMemory: () => setShowMemList(v => !v),
        }),
        showMemList ? h('div', { className: 'as-muse-list', style: { marginTop: '6px' } },
          ...data.memories.slice(0, 15).map(m => h('div', { key: m.memory_id, className: 'as-muse-row' },
            h('div', { className: 'as-muse-row-body' },
              h('div', { className: 'as-muse-row-title as-mono' }, m.key),
              h('div', { className: 'as-muse-row-sub' }, m.value)),
            m.confirmed === false ? h(Button, { label: t.as1ConfirmBtn ?? 'Confirm', small: true, variant: 'primary', disabled: busy, onClick: () => act(() => call('memory.confirm', { memory_id: m.memory_id })) }) : null))) : null) : null,
      tab === 'inbox' ? h('div', { className: 'as-muse-pane', 'data-testid': 'muse-drawer-pane-inbox' },
        h('div', { className: 'as-muse-sec-head is-static' },
          h('span', { className: 'as-muse-sec-title' }, t.whMuseInboxTitle ?? 'Inbox'),
          onOpenAssistant ? h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', title: t.whMuseInboxSettings, 'aria-label': t.whMuseInboxSettings, onClick: () => onOpenAssistant() }, h(MhIco, { name: 'gear', size: 15, sw: 1.5 })) : null),
        data.triage.length === 0 && unreadRuns.length === 0
          ? h('div', { className: 'as-muted', style: { fontSize: '12.5px' } }, t.whMuseInboxEmpty)
          : h('div', { className: 'as-muse-list' },
              ...data.triage.map(item => h('div', { key: item.triage_id, className: 'as-muse-row', 'data-testid': 'muse-drawer-triage-row' },
                h('div', { className: 'as-muse-row-body' },
                  h('div', { className: 'as-row' },
                    h('span', { className: 'as-muse-row-meta' }, `↗ ${item.source_kind}`),
                    h('span', { className: 'as-grow' }),
                    h('span', { className: 'as-muse-row-meta' }, mhRelativeAge(item.created_at, zh))),
                  h('div', { className: 'as-muse-row-title' }, item.title),
                  item.summary ? h('div', { className: 'as-muse-row-sub' }, item.summary) : null,
                  h('div', { className: 'as-actions', style: { marginTop: '4px' } },
                    h(Button, { label: t.as1PromoteAssistantBtn ?? 'Send to Assistant', small: true, variant: 'primary', disabled: busy, onClick: () => act(() => call('triage.promote', { triage_id: item.triage_id, mode: 'assistant' })) }),
                    h(Button, { label: t.as1DismissBtn ?? 'Dismiss', small: true, variant: 'ghost', disabled: busy, onClick: () => act(() => call('triage.resolve', { triage_id: item.triage_id, state: 'dismissed' })) }))))),
              ...unreadRuns.slice(0, 8).map(r => h('div', { key: r.run_id, className: 'as-muse-row' },
                h('div', { className: 'as-muse-row-body' },
                  h('div', { className: 'as-muse-row-title' }, `${r.backend || 'agent'} · ${r.workspace_name || r.environment_id || r.run_id}`),
                  r.summary ? h('div', { className: 'as-muse-row-sub' }, r.summary) : null),
                h(Button, { label: '✓', small: true, variant: 'ghost', disabled: busy, onClick: () => act(() => call('inbox.settle', { run_ids: [r.run_id] })) })))) ) : null);
  };
}
