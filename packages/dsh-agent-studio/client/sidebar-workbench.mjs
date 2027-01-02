// Native DSH Right Sidebar Workbench (v1.7.1): hosts Git/Diff, PR/CI, Embedded Preview, Subagent Runs,
// Worktree & :ro Verifier inside DSH's resizable/split-pane Right Sidebar (`sidebarRight` + `sidebarRightTabs`),
// keeping the center chat dock clean and link-driven. Inlined into workspaces-tab.mjs via assets.mjs (`wb` / `WB_` prefix).
import { dictionary as wbDictionary } from './i18n.mjs';
import { createCockpitDiffDrawer } from './cockpit-diff-drawer.mjs';
import { createCockpitRunsDrawer } from './cockpit-run-strip.mjs';
import { createCockpitPrDrawer } from './cockpit-pr-drawer.mjs';
import { createCockpitScriptsDrawer } from './cockpit-scripts-drawer.mjs';
import { createCockpitTerminalDrawer } from './cockpit-terminal-drawer.mjs';
import { createCockpitRaceDrawer } from './cockpit-race-drawer.mjs';
import { createCockpitInboxDrawer } from './cockpit-inbox-drawer.mjs';
import { createPreviewDrawer } from './preview-ui.mjs';
import { createVerifierDrawer } from './verifier-ui.mjs';
import { createWorktreeSettleDrawer, createWorktreeSpawnDrawer } from './worktree-ui.mjs';
import { createWorkbenchSplitControls, createWorkbenchSplitBody, wbsLoadSplitPref, wbsSaveSplitPref } from './sidebar-workbench-split.mjs';
import { createMuseAssistantDrawer } from './hosts-tab.mjs';

export const WB_TAB_ID = 'agent-studio:workbench';
export const WB_TAB_KIND = 'agent-studio-workbench';
export const WB_SECTIONS = Object.freeze(['assistant', 'inbox', 'diff', 'pr', 'terminal', 'scripts', 'preview', 'runs', 'race', 'worktree', 'verify']);

let wbActiveSidebar = null;
// With Better Sidebar installed its bottom workbench already offers a terminal (routed to the same host/sandbox),
// so ours moves under 'More' instead of sitting next to Git/PR/Preview. It stays reachable (Scripts/Preview jump to it).
let wbTerminalDemoted = false;
const wbTerminalDemotedListeners = new Set();
export const wbIsTerminalDemoted = () => wbTerminalDemoted;
export const wbSubscribeTerminalDemoted = fn => { wbTerminalDemotedListeners.add(fn); return () => wbTerminalDemotedListeners.delete(fn); };
export const wbSetTerminalDemoted = value => {
  const next = Boolean(value);
  if (next === wbTerminalDemoted) return;
  wbTerminalDemoted = next;
  for (const fn of wbTerminalDemotedListeners) { try { fn(next); } catch { /* ignore */ } }
};
let wbPendingJump = null;
const wbSectionBySession = new Map();
const wbSectionListeners = new Set();
const wbCockpitListeners = new Set();

const wbNormalizeSection = (raw, fallback = 'diff') => (WB_SECTIONS.includes(raw) ? raw : fallback);
export const hasSidebarWorkbench = () => Boolean(wbActiveSidebar);

export function notifyCockpitChanged(sessionId, opts = {}) {
  const payload = { sessionId: sessionId ?? null, refreshDiff: Boolean(opts.refreshDiff), source: opts.source ?? null, ts: Date.now() };
  for (const fn of wbCockpitListeners) { try { fn(payload); } catch (err) { console.warn(err); } }
}

export function subscribeCockpitChanged(fn) {
  if (typeof fn !== 'function') return () => {};
  wbCockpitListeners.add(fn);
  return () => { wbCockpitListeners.delete(fn); };
}

function wbSetSection(sessionId, section, opts = {}) {
  const next = wbNormalizeSection(section, 'diff');
  if (sessionId) wbSectionBySession.set(sessionId, next);
  for (const fn of wbSectionListeners) { try { fn({ sessionId, section: next, runId: opts?.runId ?? null }); } catch (err) { console.warn(err); } }
  return next;
}

/** Open or focus the Agent Studio Workbench in DSH's native Right Sidebar at the requested section. */
export function openSidebarWorkbench(sessionId, section = 'diff', opts = {}) {
  const sr = wbActiveSidebar;
  if (!sr) return false;
  const next = wbSetSection(sessionId, section, opts);
  const navParams = { section: next, ...(opts?.runId ? { runId: opts.runId } : {}) };
  try {
    const mounted = typeof sr.mounted?.getSnapshot === 'function' ? sr.mounted.getSnapshot() : undefined;
    if (sessionId && mounted !== undefined && mounted !== sessionId && typeof sr.openTabIn === 'function') { sr.openTabIn(sessionId, WB_TAB_KIND, { params: navParams }); return true; }
    if (typeof sr.openTab === 'function') { sr.openTab(WB_TAB_KIND, { params: navParams }); return true; }
    if (sessionId && typeof sr.openTabIn === 'function') { sr.openTabIn(sessionId, WB_TAB_KIND, { params: navParams }); return true; }
  } catch (err) {
    console.warn('agent-studio: failed to open right sidebar workbench', err);
    return false;
  }
  return false;
}

function wbCreateMiniPrimitives(React) {
  const h = React.createElement;
  function WbButton({ label, onClick, disabled, testId, variant, small, pressed, title, submit, danger, ariaLabel, buttonRef }) {
    const cls = ['as-btn', variant && `as-btn-${variant}`, danger && 'as-btn-danger', small && 'as-btn-small'].filter(Boolean).join(' ');
    return h('button', {
      ref: buttonRef, type: submit ? 'submit' : 'button', className: cls, disabled, onClick, title, 'aria-label': ariaLabel, 'data-testid': testId,
      ...(pressed === undefined ? {} : { 'aria-pressed': String(pressed) }),
    }, label);
  }
  function WbProblem({ t, error, testId }) {
    const friendly = t?.errors?.[error?.code] ?? t?.explain?.[error?.code];
    const message = error?.message || error?.code || String(error);
    const detail = error?.code && error.code !== message ? `${error.code}: ${message}` : message;
    return h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': testId },
      friendly ? h('div', null, friendly) : null,
      h('div', { className: friendly ? 'as-mono as-muted' : undefined, style: friendly ? { marginTop: '2px', fontSize: '11.5px' } : undefined }, detail));
  }
  return { WbButton, WbProblem };
}

const WB_SECTION_TITLE_KEYS = { assistant: ['whWbTabAssistant', 'Assistant'], inbox: ['wbTabInbox', 'Inbox'], diff: ['wbTabGit', 'Git'], pr: ['wbTabPr', 'PR'], terminal: ['wbTabShell', 'Shell'], scripts: ['wbTabScripts', 'Scripts'], preview: ['wbTabPreview', 'Preview'], runs: ['wbTabRuns', 'Runs'], race: ['wbTabRace', 'Race'], worktree: ['wbTabWorktree', 'Worktree'], verify: ['wbTabVerify', 'Verify :ro'] };
function wbSectionTitle(t, section) {
  const hit = WB_SECTION_TITLE_KEYS[section];
  return hit ? (t[hit[0]] ?? hit[1]) : (t.wbTitle ?? 'Studio');
}

export function createWorkbenchSectionView({ React, call, Button, Problem }) {
  const h = React.createElement;
  const CockpitDiffDrawer = createCockpitDiffDrawer({ React, call, Button, Problem });
  const CockpitPrDrawer = createCockpitPrDrawer({ React, call, Button, Problem });
  const CockpitScriptsDrawer = createCockpitScriptsDrawer({ React, call, Button, Problem });
  const CockpitTerminalDrawer = createCockpitTerminalDrawer({ React, call, Button, Problem });
  const CockpitRunsDrawer = createCockpitRunsDrawer({ React, call, Button, Problem });
  const CockpitRaceDrawer = createCockpitRaceDrawer({ React, call, Button, Problem });
  const CockpitInboxDrawer = createCockpitInboxDrawer({ React, call, Button, Problem });
  const PreviewDrawer = createPreviewDrawer({ React, call, Button, Problem });
  const VerifierDrawer = createVerifierDrawer({ React, call, Button, Problem });
  const WorktreeSettleDrawer = createWorktreeSettleDrawer({ React, call, Button, Problem });
  const WorktreeSpawnDrawer = createWorktreeSpawnDrawer({ React, call, Button, Problem });
  const MuseAssistantDrawer = createMuseAssistantDrawer({ React, call, Button, Problem });

  return function WorkbenchSectionView({ section, t, sessionId, ws, rich, sessionRuns, eventTick = 0, refreshTick = 0, initialPreviewPort = null, initialRunId = null, onSendPrompt, onSendAssistantPrompt, onOpenPreviewPort, onOpenPrTab, onInspectRun, onInboxCounts, onChanged, onOpenRuns, onOpenSession, onOpenAssistant, onOpenAssistantPanel, onSpawnedSession, onClose }) {
    if (!section) return null;
    if (section === 'assistant') return h(MuseAssistantDrawer, { t, eventTick, refreshTick, onOpenSession, onOpenAssistant, onOpenAssistantPanel, onOpenRuns, onSendPrompt: onSendAssistantPrompt });
    if (section === 'inbox') return h(CockpitInboxDrawer, { t, eventTick, refreshTick, onOpenSession, onOpenAssistant, onOpenWorkspace: onSpawnedSession, onOpenRuns, onInspectRun, onOpenPrTab, onCounts: onInboxCounts, onClose });
    if (section === 'runs') return h(CockpitRunsDrawer, { t, sessionRuns, workspaceId: ws?.workspace_id ?? null, fleet: rich?.fleet ?? null, eventTick: eventTick + refreshTick, initialRunId, currentSessionId: sessionId, onSendPrompt, onActionDone: (refreshDiff = false) => onChanged?.(Boolean(refreshDiff)), onOpenRuns, onOpenSession, onOpenWorkspace: onSpawnedSession, onClose });
    if (!ws) return null;
    if (section === 'diff') return h(CockpitDiffDrawer, { t, workspaceId: ws.workspace_id, initialDiff: rich?.diff_summary ?? null, diffSource: rich?.diff_source ?? null, refreshTick, onSendPrompt, onOpenPrTab, onChanged: () => onChanged?.(true), onClose });
    if (section === 'pr') return h(CockpitPrDrawer, { t, workspace: ws, initialBinding: rich?.pr_binding ?? null, refreshTick, onSendPrompt, onSpawnedSession, onChanged: () => onChanged?.(false), onClose });
    if (section === 'terminal') return h(CockpitTerminalDrawer, { t, workspace: ws, onSendPrompt, onOpenPreviewPort, onClose });
    if (section === 'scripts') return h(CockpitScriptsDrawer, { t, workspace: ws, refreshTick, onSendPrompt, onOpenPreviewPort, onClose });
    if (section === 'preview') return h(PreviewDrawer, { t, workspace: ws, initialPort: initialPreviewPort, refreshTick, onSendPrompt, onClose });
    if (section === 'race') return h(CockpitRaceDrawer, { t, workspace: ws, sessionId, rich, refreshTick, onSendPrompt, onChanged, onOpenRuns, onInspectRun, onOpenWorktree: onSpawnedSession, onClose });
    if (section === 'worktree') {
      return ws.worktree
        ? h(WorktreeSettleDrawer, { t, workspace: ws, refreshTick, onDone: () => onChanged?.(true), onClose })
        : h(WorktreeSpawnDrawer, { t, workspace: ws, sessionId, onDone: () => onChanged?.(true), openSession: onSpawnedSession, onClose });
    }
    if (section === 'verify' && ws.kind === 'sandbox') return h(VerifierDrawer, { t, workspace: ws, rich, onSendPrompt, onClose });
    return null;
  };
}

export function installSidebarWorkbench({ slots, sidebarRight, sidebarRightTabs, React, call, isZh, readTimeoutMs, useGlobalEvents, openRunsPanel, onOpenAssistant, onOpenAssistantPanel, sendDshPrompt, getUiWorkspace }) {
  if (!slots || !sidebarRight || !sidebarRightTabs) return () => {};
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const { WbButton, WbProblem } = wbCreateMiniPrimitives(React);
  const WorkbenchSectionView = createWorkbenchSectionView({ React, call, Button: WbButton, Problem: WbProblem });
  const WorkbenchSplitToolbar = createWorkbenchSplitControls({ React, Button: WbButton });
  const WorkbenchSplitBody = createWorkbenchSplitBody({ React });

  const GuideIcon = ({ size = 16 }) => h('svg', {
    width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.35,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  }, h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 1.8 }), h('path', { d: 'M6.2 2.5v11M9 6h2.8M9 9.5h2.2' }));

  function WorkbenchTitle({ sessionId, useTabInfo }) {
    const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null;
    const navSec = tabInfo?.tab?.navigation?.params?.section;
    const [sec, setSec] = useState(() => wbNormalizeSection(navSec ?? wbSectionBySession.get(sessionId), 'diff'));
    useEffect(() => {
      if (navSec && WB_SECTIONS.includes(navSec)) setSec(navSec);
    }, [navSec, tabInfo?.tab?.navigation?.revision]);
    useEffect(() => {
      const onSec = ev => { if (!sessionId || ev.sessionId === sessionId) setSec(ev.section); };
      wbSectionListeners.add(onSec);
      return () => { wbSectionListeners.delete(onSec); };
    }, [sessionId]);
    const t = wbDictionary();
    const secLabel = wbSectionTitle(t, sec);
    return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' }, title: `${t.wbShortTitle ?? 'Studio'} · ${secLabel}`, 'data-testid': 'studio-workbench-tab-title' },
      h(GuideIcon, { size: 13 }),
      h('span', null, secLabel));
  }

  function WorkbenchBody({ sessionId, useTabInfo }) {
    const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null;
    const navSec = tabInfo?.tab?.navigation?.params?.section;
    const navRunId = tabInfo?.tab?.navigation?.params?.runId ?? null;
    const navRev = tabInfo?.tab?.navigation?.revision ?? 0;
    const [section, setSection] = useState(() => wbNormalizeSection(navSec ?? wbSectionBySession.get(sessionId), 'diff'));
    const [splitPref, setSplitPref] = useState(() => wbsLoadSplitPref());
    const [focusRunId, setFocusRunId] = useState(navRunId); const [pendingPort, setPendingPort] = useState(null);
    const [inboxCounts, setInboxCounts] = useState(null); const [moreOpen, setMoreOpen] = useState(false);
    const [moreAlign, setMoreAlign] = useState('right'); const [refreshTick, setRefreshTick] = useState(0);
    const [refreshing, setRefreshing] = useState(false); const [rich, setRich] = useState(null);
    const [loading, setLoading] = useState(true); const [error, setError] = useState(null);
    const aliveRef = useRef(true); const statusSeqRef = useRef(0); const inboxSeqRef = useRef(0);
    const rootRef = useRef(null); const moreWrapRef = useRef(null); const moreBtnRef = useRef(null);
    const updateSplit = (nextSec, nextRatio = splitPref.ratio) => {
      const normalized = nextSec && WB_SECTIONS.includes(nextSec) ? nextSec : null;
      wbsSaveSplitPref(normalized, nextRatio);
      setSplitPref({ secondary: normalized, ratio: nextRatio });
    };
    const events = useGlobalEvents?.() ?? { lastEventAt: 0, pendingApprovals: [] };
    const rawWbTick = events.topicAt
      ? Math.max(events.topicAt.run ?? 0, events.topicAt.workspace ?? 0, events.topicAt.pr ?? 0, events.topicAt.preview ?? 0, events.topicAt.mission ?? 0, events.topicAt.autopilot ?? 0, events.topicAt.host ?? 0, events.topicAt.assistant ?? 0, events.topicAt.workflow ?? 0)
      : (events.lastEventAt ?? 0);
    const wbTopicTick = rawWbTick + (events.resyncSeq ?? 0);

    useEffect(() => {
      if (navSec && WB_SECTIONS.includes(navSec)) { setSection(navSec); if (sessionId) wbSectionBySession.set(sessionId, navSec); }
      if (navRunId) setFocusRunId(navRunId);
      if (wbPendingJump && sessionId && Date.now() - wbPendingJump.at < 10_000) {
        const hit = wbPendingJump.targetSessionId ? wbPendingJump.targetSessionId === sessionId : wbPendingJump.fromSessionId !== sessionId;
        if (hit && WB_SECTIONS.includes(wbPendingJump.section)) {
          const { section: jumpSec, runId: jumpRunId } = wbPendingJump;
          wbPendingJump = null;
          setSection(jumpSec);
          wbSectionBySession.set(sessionId, jumpSec);
          if (jumpRunId) setFocusRunId(jumpRunId);
        }
      }
    }, [navSec, navRunId, navRev, sessionId]);

    useEffect(() => {
      const onSec = ev => {
        if (!sessionId || !ev.sessionId || ev.sessionId === sessionId) {
          setSection(ev.section);
          if (ev.runId) setFocusRunId(ev.runId);
          void loadStatus(ev.section === 'diff');
        }
      };
      wbSectionListeners.add(onSec);
      return () => { wbSectionListeners.delete(onSec); };
    }, [sessionId]);

    const loadInboxBadge = async () => {
      const seq = ++inboxSeqRef.current;
      try {
        const res = await call('inbox.summary', {}, { timeoutMs: readTimeoutMs });
        if (!aliveRef.current || inboxSeqRef.current !== seq || !res?.counts) return;
        const failedUnread = (Array.isArray(res.unread) ? res.unread : []).filter(u => u?.state === 'failed' || u?.state === 'interrupted').length;
        const urgent = (res.counts.approvals ?? 0) + (res.counts.checkpoints ?? 0) + (res.counts.tasks ?? 0) + (res.counts.triage_urgent ?? 0) + (res.counts.prs ?? 0) + (res.counts.autopilot ?? 0);
        setInboxCounts({ ...res.counts, failed_unread: failedUnread, urgent, actionable: urgent + failedUnread });
      } catch (err) { void err; }
    };

    const loadStatus = async (refreshDiff = false) => {
      const seq = ++statusSeqRef.current;
      if (!sessionId) { setRich(null); setLoading(false); void loadInboxBadge(); return; }
      try {
        const res = await call('session.cockpit.status', { session_id: sessionId, ...(refreshDiff ? { refresh_diff: true } : {}) }, { timeoutMs: readTimeoutMs });
        if (!aliveRef.current || statusSeqRef.current !== seq) return;
        setRich(res ?? null); setError(null);
        if (res?.central_orchestrator && !res?.workspace) setSection(cur => (cur === 'inbox' || cur === 'runs' ? cur : 'assistant'));
        void loadInboxBadge();
      } catch (err) { if (aliveRef.current && statusSeqRef.current === seq) setError(err); }
      finally { if (aliveRef.current && statusSeqRef.current === seq) setLoading(false); }
    };

    useEffect(() => {
      aliveRef.current = true; setMoreOpen(false); setRich(null); setLoading(true);
      void loadStatus(false);
      const offChanged = subscribeCockpitChanged(ev => {
        if (ev.source === 'workbench') return;
        if (!ev.sessionId || ev.sessionId === sessionId) void loadStatus(ev.refreshDiff);
      });
      return () => { aliveRef.current = false; offChanged(); };
    }, [sessionId]);

    useEffect(() => {
      if (!moreOpen || typeof document === 'undefined') return undefined;
      const onPointerDown = ev => { if (moreWrapRef.current && !moreWrapRef.current.contains(ev.target)) setMoreOpen(false); };
      const onKeyDown = ev => { if (ev.key === 'Escape') { ev.preventDefault(); setMoreOpen(false); moreBtnRef.current?.focus?.(); } };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      return () => { document.removeEventListener('pointerdown', onPointerDown, true); document.removeEventListener('keydown', onKeyDown, true); };
    }, [moreOpen]);

    const [terminalDemoted, setTerminalDemoted] = useState(wbIsTerminalDemoted);
    const lastWbTickRef = useRef(wbTopicTick);
    useEffect(() => wbSubscribeTerminalDemoted(setTerminalDemoted), []);
    // Topic-filtered + 200ms debounced SSE refresh (F-P1-7; guards session-switch double fetch UX-06).
    useEffect(() => {
      const tickChanged = wbTopicTick !== lastWbTickRef.current;
      lastWbTickRef.current = wbTopicTick;
      if (!wbTopicTick || !tickChanged) return undefined;
      const timer = setTimeout(() => {
        if (sessionId) void loadStatus(false);
        else void loadInboxBadge();
      }, 200);
      timer.unref?.();
      return () => clearTimeout(timer);
    }, [sessionId, wbTopicTick, events.pendingApprovals?.length]);

    const t = wbDictionary(); const ws = rich?.workspace ?? null;
    const isOrchOnly = Boolean(rich?.central_orchestrator && !ws);
    const diff = rich?.diff_summary ?? null;
    const diffCount = diff ? (diff.total_files ?? diff.files?.length ?? diff.changed_files ?? 0) : 0;
    const sessionRuns = Array.isArray(rich?.session_runs) ? rich.session_runs : [];
    const pendingRuns = sessionRuns.filter(r => Boolean(r?.pending_approval_id)).length;
    const prBinding = rich?.pr_binding ?? null; const previewsCount = Array.isArray(rich?.previews) ? rich.previews.length : 0;

    const pickSection = next => { setMoreOpen(false); setSection(next); wbSetSection(sessionId, next); };
    const closeTab = () => { tabInfo?.tab?.actions?.close?.(); };
    const handleChanged = async (refreshDiff = false) => { await loadStatus(refreshDiff); notifyCockpitChanged(sessionId, { refreshDiff, source: 'workbench' }); };
    const openRunSessionById = (sid, intent) => {
      if (intent?.section && WB_SECTIONS.includes(intent.section)) {
        if (sid && sid === sessionId) { if (intent.runId) setFocusRunId(intent.runId); pickSection(intent.section); return; }
        wbPendingJump = { targetSessionId: sid, section: intent.section, runId: intent.runId ?? null, at: Date.now() };
        if (sid) wbSectionBySession.set(sid, intent.section);
      }
      const uiWs = getUiWorkspace?.(); if (sid && uiWs?.openSession) void uiWs.openSession(sid);
    };
    const openSpawnedSession = (createdWs, intent) => {
      if (intent?.section && WB_SECTIONS.includes(intent.section)) {
        if (createdWs?.dsh_workspace_id && ws?.dsh_workspace_id && createdWs.dsh_workspace_id === ws.dsh_workspace_id) {
          if (intent.runId) setFocusRunId(intent.runId); pickSection(intent.section); return;
        }
        wbPendingJump = { fromSessionId: sessionId, section: intent.section, runId: intent.runId ?? null, at: Date.now() };
      }
      const uiWs = getUiWorkspace?.();
      if (createdWs?.dsh_workspace_id && uiWs?.openWorkspace) void uiWs.openWorkspace(createdWs.dsh_workspace_id);
    };
    const inspectRunInWb = runId => { if (runId) setFocusRunId(runId); pickSection('runs'); };

    const globalApprovals = Array.isArray(events.pendingApprovals) ? events.pendingApprovals.length : 0;
    const inboxUrgent = inboxCounts ? (typeof inboxCounts.urgent === 'number' ? inboxCounts.urgent : (inboxCounts.approvals ?? 0) + (inboxCounts.checkpoints ?? 0) + (inboxCounts.tasks ?? 0) + (inboxCounts.triage_urgent ?? 0) + (inboxCounts.prs ?? 0) + (inboxCounts.autopilot ?? 0)) : globalApprovals;
    const inboxFailedUnread = inboxCounts?.failed_unread ?? 0; const inboxTotalUnread = inboxCounts?.unread ?? 0;
    const inboxBadgeNum = inboxUrgent > 0 ? inboxUrgent : inboxFailedUnread;
    const inboxUnreadOnly = inboxBadgeNum === 0 && inboxTotalUnread > 0;
    const inboxTipParts = [];
    if (inboxUrgent > 0) inboxTipParts.push(`${t.inboxFilterApprovals ?? 'Urgent'}: ${inboxUrgent}`);
    if (inboxFailedUnread > 0) inboxTipParts.push(`${t.inboxFailedUnreadShort ?? 'Failed unread'}: ${inboxFailedUnread}`);
    if (inboxTotalUnread > inboxFailedUnread) inboxTipParts.push(`${t.inboxFilterUnread ?? 'Unread'}: ${inboxTotalUnread - inboxFailedUnread}`);
    const inboxTab = {
      id: 'inbox', label: `${t.wbTabInbox ?? 'Inbox'}${inboxBadgeNum > 0 ? ` (${inboxBadgeNum})` : (inboxUnreadOnly ? ` (${inboxTotalUnread})` : '')}`,
      title: inboxTipParts.length > 0 ? inboxTipParts.join(' · ') : undefined, warn: globalApprovals > 0 || inboxUrgent > 0 || inboxFailedUnread > 0,
    };
    const assistantTab = { id: 'assistant', label: t.whWbTabAssistant ?? 'Assistant' };
    const terminalTab = { id: 'terminal', label: t.wbTabShell ?? 'Shell' };
    const primaryTabs = isOrchOnly
      ? [assistantTab, inboxTab, { id: 'runs', label: `${t.wbTabRuns ?? 'Runs'}${sessionRuns.length ? ` (${sessionRuns.length})` : ''}`, warn: pendingRuns > 0 }]
      : !ws
        ? [assistantTab, inboxTab]
        : [
            inboxTab,
            { id: 'diff', label: `${t.wbTabGit ?? 'Git'}${diffCount > 0 ? ` (${diffCount})` : ''}` },
            { id: 'pr', label: prBinding ? `PR #${prBinding.pr_number}` : (t.wbTabPr ?? 'PR'), warn: prBinding?.ci_state === 'failed' || prBinding?.ci_state === 'failing' },
            ...(terminalDemoted ? [] : [terminalTab]),
            { id: 'preview', label: `${t.wbTabPreview ?? 'Preview'}${previewsCount > 0 ? ` (${previewsCount})` : ''}` },
            { id: 'runs', label: `${pendingRuns > 0 ? '!' : ''}${t.wbTabRuns ?? 'Runs'}${sessionRuns.length > 0 ? ` (${sessionRuns.length})` : ''}`, warn: pendingRuns > 0 },
          ];
    const secondaryTabs = !ws || isOrchOnly ? [] : [
      assistantTab,
      ...(terminalDemoted ? [terminalTab] : []),
      { id: 'scripts', label: t.wbTabScripts ?? 'Scripts' },
      { id: 'race', label: t.wbTabRace ?? 'Race' },
      { id: 'worktree', label: ws?.worktree ? (t.worktreeSettle ?? 'Settle') : (t.wbTabWorktree ?? 'Worktree') },
      ...(ws?.kind === 'sandbox' ? [{ id: 'verify', label: t.wbTabVerify ?? 'Verify :ro' }] : []),
    ];
    const allTabs = [...primaryTabs, ...secondaryTabs];
    const effectiveSection = allTabs.some(it => it.id === section) ? section : (ws ? 'diff' : primaryTabs[0].id);
    const activeSecondary = secondaryTabs.find(it => it.id === effectiveSection) ?? null;

    const toggleMoreMenu = () => {
      const next = !moreOpen;
      if (next && rootRef.current && moreBtnRef.current) {
        const rootRect = rootRef.current.getBoundingClientRect?.();
        const btnRect = moreBtnRef.current.getBoundingClientRect?.();
        if (rootRect && btnRect) setMoreAlign(btnRect.right - rootRect.left < 168 ? 'left' : 'right');
      }
      setMoreOpen(next);
    };
    const triggerRefresh = async () => {
      if (refreshing) return;
      setRefreshing(true);
      setRefreshTick(n => n + 1);
      try { await loadStatus(effectiveSection === 'diff'); }
      finally { if (aliveRef.current) setRefreshing(false); }
    };

    return h('div', { ref: rootRef, className: 'as-wb-root', 'data-testid': 'studio-sidebar-workbench', 'data-section': effectiveSection },
      globalThis.document?.head?.querySelector?.('link[data-agent-studio-css]') ? null : h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
      h('div', { className: 'as-wb-head' },
        h('div', { className: 'as-wb-tabs' },
          h('div', {
            role: 'tablist', 'aria-label': t.wbTitle ?? 'Agent Studio Workbench', style: { display: 'contents' },
            onKeyDown: ev => {
              const idx = primaryTabs.findIndex(x => x.id === effectiveSection);
              const next = ev.key === 'ArrowRight' ? (idx + 1) % primaryTabs.length : ev.key === 'ArrowLeft' ? (idx - 1 + primaryTabs.length) % primaryTabs.length : ev.key === 'Home' ? 0 : ev.key === 'End' ? primaryTabs.length - 1 : -1;
              if (next < 0 || !primaryTabs[next]) return;
              ev.preventDefault(); pickSection(primaryTabs[next].id);
              rootRef.current?.querySelector?.(`[data-testid="wb-tab-${primaryTabs[next].id}"]`)?.focus?.();
            },
          },
            ...primaryTabs.map(item => h('button', {
              key: item.id, type: 'button', role: 'tab', 'aria-selected': String(effectiveSection === item.id),
              tabIndex: effectiveSection === item.id || (!primaryTabs.some(x => x.id === effectiveSection) && item === primaryTabs[0]) ? 0 : -1,
              className: 'as-wb-tab', 'data-active': String(effectiveSection === item.id),
              'data-warn': item.warn ? 'true' : undefined, 'data-testid': `wb-tab-${item.id}`,
              ...(item.title ? { title: item.title } : {}),
              onClick: () => pickSection(item.id),
            }, item.label))),
          secondaryTabs.length > 0 ? h('div', { ref: moreWrapRef, style: { position: 'relative', display: 'inline-flex' } },
            h('button', {
              ref: moreBtnRef, type: 'button', className: 'as-wb-tab', 'aria-haspopup': 'menu', 'aria-expanded': String(moreOpen),
              'data-active': String(Boolean(activeSecondary) || moreOpen), 'data-testid': 'wb-tab-more',
              onClick: toggleMoreMenu,
            }, activeSecondary ? `${activeSecondary.label} ▾` : `⋯ ${t.wbTabMore ?? 'More'} ▾`),
            moreOpen ? h('div', {
              role: 'menu', className: 'as-wb-more-menu', 'data-align': moreAlign, 'data-testid': 'wb-more-menu',
              onKeyDown: ev => {
                if (ev.key === 'Escape') { ev.preventDefault(); setMoreOpen(false); moreBtnRef.current?.focus?.(); return; }
                if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
                const items = [...(ev.currentTarget?.querySelectorAll?.('[role="menuitem"]') ?? [])];
                if (!items.length) return;
                ev.preventDefault();
                const i = items.indexOf(globalThis.document?.activeElement);
                items[(i + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus?.();
              },
            }, ...secondaryTabs.map(item => {
              const active = effectiveSection === item.id;
              return h('button', {
                key: item.id, type: 'button', role: 'menuitem', className: 'as-wb-more-item',
                'data-active': String(active), 'aria-current': active ? 'page' : undefined,
                'data-testid': `wb-tab-${item.id}`, onClick: () => pickSection(item.id),
              }, h('span', { className: 'as-grow' }, item.label), active ? h('span', { 'aria-hidden': true }, '✓') : null);
            })) : null) : null),
        h(WorkbenchSplitToolbar, {
          t, ws, primarySection: effectiveSection,
          splitSection: splitPref.secondary && splitPref.secondary !== effectiveSection ? splitPref.secondary : null,
          onApplyPreset: (pri, sec) => { pickSection(pri); updateSplit(sec); },
          onPickSecondary: sec => updateSplit(sec === effectiveSection ? null : sec),
          onClearSplit: () => updateSplit(null),
        }),
        h(WbButton, {
          label: refreshing ? '…' : '↻', small: true, variant: 'ghost', disabled: refreshing,
          title: t.refresh ?? 'Refresh', ariaLabel: t.refresh ?? 'Refresh',
          onClick: () => void triggerRefresh(), testId: 'wb-refresh',
        })),
      h('div', { className: 'as-wb-body' },
        error ? h(WbProblem, { t, error, testId: 'wb-error' }) : null,
        loading && !rich && effectiveSection !== 'inbox' && effectiveSection !== 'assistant' ? h('div', { className: 'as-muted', style: { padding: '12px' } }, t.loading ?? 'Loading…')
          : !ws && !isOrchOnly && effectiveSection !== 'inbox' && effectiveSection !== 'assistant' ? h('div', { className: 'as-muted', style: { padding: '12px' }, 'data-testid': 'wb-empty' },
              t.wbNoWorkspace ?? 'Open a registered Agent Studio workspace session to inspect Git, PR/CI, Preview, Runs & Worktrees here.')
          : (() => {
              const secProps = sec => ({
                section: sec, t, sessionId, ws, rich, sessionRuns, eventTick: wbTopicTick, refreshTick,
                initialPreviewPort: pendingPort, initialRunId: focusRunId,
                onSendPrompt: typeof sendDshPrompt === 'function' ? (text, mode, extra) => sendDshPrompt(sessionId, text, mode, extra) : undefined,
                onSendAssistantPrompt: isOrchOnly && typeof sendDshPrompt === 'function' ? (text, mode, extra) => sendDshPrompt(sessionId, text, mode, extra) : undefined,
                onOpenPreviewPort: p => { setPendingPort(p); pickSection('preview'); }, onOpenPrTab: () => pickSection('pr'),
                onInspectRun: inspectRunInWb, onInboxCounts: setInboxCounts, onChanged: handleChanged, onOpenRuns: openRunsPanel,
                onOpenSession: openRunSessionById, onOpenAssistant, onOpenAssistantPanel, onSpawnedSession: openSpawnedSession, onClose: closeTab,
              });
              const validSec = splitPref.secondary && allTabs.some(tb => tb.id === splitPref.secondary) ? splitPref.secondary : null;
              const activeSplit = ws && validSec && validSec !== effectiveSection ? validSec : null;
              const primary = h(WorkbenchSectionView, secProps(effectiveSection));
              if (!activeSplit) return primary;
              return h(WorkbenchSplitBody, {
                primaryNode: primary, secondaryNode: h(WorkbenchSectionView, secProps(activeSplit)),
                secondaryTitle: wbSectionTitle(t, activeSplit), ratio: splitPref.ratio,
                onRatioChange: r => setSplitPref(prev => ({ ...prev, ratio: r })),
                onRatioCommit: r => updateSplit(activeSplit, r), onCloseSecondary: () => updateSplit(null),
              });
            })()));
  }

  wbActiveSidebar = sidebarRight;
  const disposers = [];
  if (typeof sidebarRightTabs.register === 'function') {
    disposers.push(sidebarRightTabs.register({
      id: WB_TAB_ID, kind: WB_TAB_KIND, multiple: false, priority: 'extension',
      title: () => (isZh() ? 'Agent Studio 工作台' : 'Agent Studio'),
      guide: [{ id: 'workbench', order: 45, title: () => (isZh() ? 'Agent Studio 工作台' : 'Agent Studio'), description: () => (isZh() ? 'Git 差异与分支、PR/CI、内嵌端口预览、子任务与工作树' : 'Git diff & branches, PR/CI, embedded preview, runs & worktrees'), icon: GuideIcon }],
    }));
  }
  if (typeof slots.inject === 'function') {
    disposers.push(slots.inject('sidebar.right.pane.tab', () => slots.register({ name: 'sidebar.right.pane.tab', key: WB_TAB_ID }, WorkbenchBody)));
    disposers.push(slots.inject('sidebar.right.pane.tab.title', () => slots.register({ name: 'sidebar.right.pane.tab.title', key: WB_TAB_ID }, WorkbenchTitle)));
  }
  return () => {
    if (wbActiveSidebar === sidebarRight) wbActiveSidebar = null;
    for (const d of disposers) { try { d?.(); } catch (err) { void err; } }
  };
}
