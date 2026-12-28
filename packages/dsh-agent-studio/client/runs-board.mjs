// Multi-host Kanban task board & per-run / fleet usage summary formatting.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use BOARD_ prefix.

const BOARD_VIEW_KEY = 'agent-studio-runs-view';

export function loadRunsViewMode() {
  try {
    const saved = globalThis.sessionStorage?.getItem(BOARD_VIEW_KEY);
    return (saved === 'board' || saved === 'analytics' || saved === 'tree') ? saved : 'list';
  } catch {
    return 'list';
  }
}

export function saveRunsViewMode(mode) {
  try {
    globalThis.sessionStorage?.setItem(BOARD_VIEW_KEY, (mode === 'board' || mode === 'analytics' || mode === 'tree') ? mode : 'list');
  } catch { /* ignore */ }
}

export function formatTokensCompact(n) {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(v));
}

export function formatDurationCompact(ms) {
  const v = Number(ms ?? 0);
  if (!Number.isFinite(v) || v <= 0) return '';
  const sec = Math.max(1, Math.round(v / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

export function formatCostUsd(cost) {
  const v = Number(cost ?? 0);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v < 0.001) return `$${v.toFixed(4)}`;
  if (v < 1) return `$${v.toFixed(3).replace(/0$/, '')}`;
  return `$${v.toFixed(2)}`;
}

/** Description-first display title for a run row/card: prefer human-readable `label` over raw backend/model IDs. */
export function formatRunDisplayTitle(entry) {
  const label = typeof entry?.label === 'string' ? entry.label.trim() : '';
  const backend = typeof entry?.backend === 'string' && entry.backend.trim() ? entry.backend.trim() : 'agent';
  const shortModel = typeof entry?.model === 'string' && entry.model.trim() ? entry.model.trim().split('/').pop() : '';
  const fallback = shortModel ? `${backend} · ${shortModel}` : backend;
  return { primary: label || fallback, hasLabel: Boolean(label), meta: `${backend} · ${entry?.model || 'default'}`, shortModel };
}

/** Compact single-line pill for per-run tokens, USD cost, tool calls, and duration. */
export function formatUsagePill(usage, t = {}) {
  if (!usage || typeof usage !== 'object') return null;
  const parts = [];
  const tok = formatTokensCompact(usage.total_tokens);
  if (tok) parts.push(`${tok} ${t.usageTokensShort ?? 'tok'}`);
  const usd = formatCostUsd(usage.cost_usd);
  if (usd) parts.push(usd);
  if (!tok && usage.tool_calls > 0) parts.push(`${usage.tool_calls} ${t.usageToolsShort ?? 'tools'}`);
  const dur = formatDurationCompact(usage.duration_ms);
  if (dur) parts.push(dur);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** Aggregate usage metrics across currently visible runs for the Fleet Usage Bar. */
export function summarizeBoardUsage(runs = []) {
  let total_tokens = 0, cost_usd = 0, tool_calls = 0, duration_ms = 0, running = 0, attention = 0;
  const pos = n => { const v = Number(n ?? 0); return Number.isFinite(v) && v > 0 ? v : 0; };
  for (const r of runs) {
    if (r?.state === 'running') running += 1;
    if ((r?.state === 'running' && (r?.pending_approval_id || r?.error)) || r?.start_uncertain || r?.state === 'failed') attention += 1;
    const u = r?.usage_summary;
    if (!u) continue;
    total_tokens += pos(u.total_tokens);
    cost_usd += pos(u.cost_usd);
    tool_calls += pos(u.tool_calls);
    duration_ms += pos(u.duration_ms);
  }
  return {
    count: runs.length,
    running,
    attention,
    total_tokens,
    cost_usd: Math.round(cost_usd * 1e6) / 1e6,
    tool_calls,
    duration_ms,
  };
}

export function createFleetUsageBar({ React }) {
  const h = React.createElement;
  return function FleetUsageBar({ t, runs, attentionCount = null }) {
    const sum = summarizeBoardUsage(runs);
    if (sum.count === 0) return null;
    const attention = typeof attentionCount === 'number' ? attentionCount : sum.attention;
    const tokText = formatTokensCompact(sum.total_tokens);
    const usdText = formatCostUsd(sum.cost_usd);
    const durText = formatDurationCompact(sum.duration_ms);
    return h('div', { className: 'as-fleet-usage', 'data-testid': 'runs-fleet-usage' },
      h('span', { className: 'as-chip' }, `${t.usageFleetLabel ?? 'Visible'}: ${sum.count}`),
      sum.running > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, `${sum.running} ${t.state?.running ?? 'running'}`) : null,
      attention > 0 ? h('span', { className: 'as-chip', 'data-tone': 'bad' }, `${attention} ${t.usageAttentionShort ?? 'attention'}`) : null,
      tokText ? h('span', { className: 'as-chip', 'data-testid': 'fleet-usage-tokens' }, `${tokText} ${t.usageTokensShort ?? 'tok'}`) : null,
      usdText ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'fleet-usage-cost' }, usdText) : null,
      sum.tool_calls > 0 ? h('span', { className: 'as-chip' }, `${sum.tool_calls} ${t.usageToolsShort ?? 'tools'}`) : null,
      durText ? h('span', { className: 'as-chip' }, durText) : null);
  };
}

export function createRunsBoard({ React, Badge, Button, RunDiffPanel, RunInspector = null }) {
  const h = React.createElement;
  const { useState } = React;

  function BoardCard({
    t, entry, workspaceLabel, hostLabel, acknowledged, canOpenSession,
    onOpenSession, onToggleRead, onInterrupt, onReviewApproval, busyInterrupt,
  }) {
    const [diffOpen, setDiffOpen] = useState(false);
    const [inspectOpen, setInspectOpen] = useState(false);
    const active = entry.state === 'running';
    const needsApproval = active && Boolean(entry.pending_approval_id);
    const canAcknowledge = entry.state === 'completed' || entry.state === 'failed';
    const usageText = formatUsagePill(entry.usage_summary, t);
    const titleInfo = formatRunDisplayTitle(entry);
    const ds = entry.diff_summary;
    const tone = needsApproval || entry.state === 'failed' || (active && entry.error) ? 'bad' : active ? 'warn' : undefined;

    return h('div', {
      className: 'as-kanban-card',
      'data-tone': tone,
      'data-run-id': entry.run_id,
      'data-testid': 'kanban-run-card',
    },
      h('div', { className: 'as-kanban-card-top' },
        h('span', { className: 'as-title', title: titleInfo.hasLabel ? `${titleInfo.primary} (${titleInfo.meta})` : titleInfo.meta }, titleInfo.primary),
        h(Badge, { state: entry.state, label: t.state?.[entry.state] ?? entry.state })),
      h('div', { className: 'as-sub', title: workspaceLabel },
        `${hostLabel ? `${hostLabel} · ` : ''}${workspaceLabel}`),
      entry.error ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'kanban-run-error' }, String(entry.error)) : null,
      h('div', { className: 'as-chips' },
        h('span', { className: 'as-chip' }, entry.backend),
        entry.model ? h('span', { className: 'as-chip', title: entry.model }, entry.model) : null,
        needsApproval ? h('span', { className: 'as-chip', 'data-tone': 'bad' }, t.runApprovalTag ?? 'Approval') : null,
        usageText ? h('span', { className: 'as-chip', 'data-testid': 'kanban-usage-pill' }, usageText) : null,
        ds ? h('span', { className: 'as-chip', 'data-tone': ds.dirty ? 'warn' : 'ok' }, `+${ds.additions ?? 0}/-${ds.deletions ?? 0}`) : null),
      h('div', { className: 'as-actions' },
        needsApproval && onReviewApproval ? h(Button, { label: t.globalApprovalsReview ?? 'Review', small: true, variant: 'primary', onClick: () => onReviewApproval(entry), testId: 'kanban-review-approval' }) : null,
        canOpenSession ? h(Button, { label: t.runsOpenSession ?? 'Open session', small: true, variant: 'ghost', onClick: () => onOpenSession(entry), testId: 'kanban-open-session' }) : null,
        RunInspector ? h(Button, { label: inspectOpen ? (t.runHideLogs ?? 'Hide') : (t.cockpitInspectBtn ?? 'Inspect'), small: true, variant: 'ghost', onClick: () => setInspectOpen(v => !v), testId: 'kanban-inspect-toggle' }) : null,
        h(Button, { label: diffOpen ? (t.runDiffHide ?? 'Hide diff') : (t.runDiffBtn ?? 'Diff'), small: true, variant: 'ghost', onClick: () => setDiffOpen(v => !v), testId: 'kanban-diff-toggle' }),
        canAcknowledge ? h(Button, {
          label: acknowledged ? (t.runsUnmarkRead ?? 'Mark unread') : (t.runsMarkRead ?? 'Mark read'),
          small: true, variant: 'ghost', onClick: () => onToggleRead(entry.run_id), testId: 'kanban-toggle-read',
        }) : null,
        active ? h(Button, {
          label: t.runInterrupt ?? 'Interrupt', small: true, variant: 'danger', disabled: busyInterrupt,
          onClick: () => onInterrupt(entry.run_id), testId: 'kanban-interrupt',
        }) : null),
      inspectOpen && RunInspector ? h(RunInspector, { t, run: entry, onOpenRuns: onReviewApproval ? () => onReviewApproval(entry) : undefined }) : null,
      diffOpen && RunDiffPanel ? h(RunDiffPanel, { t, runId: entry.run_id, initialDiff: ds ?? null }) : null);
  }

  return function RunsBoard({
    t, columns, grouped, workspaceLabelFor, hostLabelFor, readSet, isAcknowledged = null,
    canOpenFor, onOpenSession, onToggleRead, onInterrupt, onReviewApproval = null, busyRunId = null,
  }) {
    const colTone = name => (name === 'needs_attention' ? 'bad' : name === 'running' ? 'warn' : name === 'completed' ? 'ok' : undefined);
    return h('div', { className: 'as-kanban-grid', 'data-testid': 'runs-kanban-board' },
      ...columns.map(({ key, title }) => {
        const items = grouped[key] ?? [];
        return h('section', {
          key, className: 'as-kanban-col', 'aria-label': title,
          'data-testid': `kanban-col-${key}`, 'data-bucket': key,
        },
          h('div', { className: 'as-kanban-col-head' },
            h('span', { className: 'as-dot', 'data-tone': colTone(key) }),
            h('h4', { className: 'as-runs-group-title' }, title),
            h('span', { className: 'as-count' }, String(items.length))),
          items.length === 0
            ? h('div', { className: 'as-muted as-kanban-empty' }, t.boardEmptyCol ?? 'Empty')
            : h('div', { className: 'as-kanban-cards' },
              ...items.map(entry => h(BoardCard, {
                key: entry.run_id, t, entry,
                workspaceLabel: workspaceLabelFor(entry.environment_id),
                hostLabel: hostLabelFor(entry.environment_id),
                acknowledged: isAcknowledged ? isAcknowledged(entry) : (entry.read === true || readSet?.has?.(entry.run_id) === true),
                canOpenSession: canOpenFor(entry),
                onOpenSession,
                onToggleRead,
                onInterrupt,
                onReviewApproval,
                busyInterrupt: busyRunId === entry.run_id,
              }))));
      }));
  };
}
