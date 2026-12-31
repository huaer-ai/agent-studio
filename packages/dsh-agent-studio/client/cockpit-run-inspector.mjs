// v1.6 Structured Live Subagent / Run Inspector Drawer (Timeline + Collapsible Tool Cards + Live Streaming + Run Diff + Per-Run Steer).
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `ri` / `RI_`.
import { unwrapLegacyAgyRunEvent } from './remote-tool-nodes.mjs';

const RI_MAX_TEXT_BLOCK = 12000;
const RI_MAX_OUTPUT_PREVIEW = 600;
const RI_POLL_MS = 1200;
const RI_NOISE_STDERR = new Set([
  'Performing one time database migration, may take a few minutes...',
  'sqlite-migration:done',
  'Database migration complete.',
  'Reading additional input from stdin...',
]);

function riOpId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function riClip(val, max = 180) {
  const s = typeof val === 'string' ? val : (val == null ? '' : JSON.stringify(val));
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function riExtractToolOutput(data) {
  if (!data || typeof data !== 'object') return '';
  if (data.error) return riClip(typeof data.error === 'object' ? (data.error.message ?? data.error) : data.error, RI_MAX_OUTPUT_PREVIEW);
  for (const key of ['aggregated_output', 'output', 'text', 'result', 'content']) {
    if (data[key] !== undefined && data[key] !== null && data[key] !== '') {
      return riClip(data[key], RI_MAX_OUTPUT_PREVIEW);
    }
  }
  return '';
}

function riToolFailed(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.is_error === true || Boolean(data.error)) return true;
  if (typeof data.exit_code === 'number' && data.exit_code !== 0) return true;
  const st = typeof data.status === 'string' ? data.status.toLowerCase() : '';
  return ['failed', 'error', 'denied', 'cancelled', 'aborted', 'timeout'].includes(st);
}

/** Merge raw daemon/journal run events into structured timeline items (coalesced prose + paired tool cards). */
export function riBuildTimeline(events) {
  const list = Array.isArray(events) ? events : [];
  const items = [], toolById = new Map();
  let sawText = false;

  for (const rawEv of list) {
    if (!rawEv || typeof rawEv !== 'object') continue;
    const ev = (rawEv.kind === 'step_update' || rawEv.kind === 'result') ? unwrapLegacyAgyRunEvent(rawEv, sawText) : rawEv;
    if (!ev) continue;
    const seq = ev.seq ?? 0, d = ev.data ?? {};
    if (ev.kind === 'assistant_delta' || ev.kind === 'stdout') {
      const chunk = ev.kind === 'stdout' ? `${d.text ?? d.delta ?? ''}\n` : (d.text ?? d.delta ?? '');
      if (!chunk) continue;
      sawText = true;
      const last = items[items.length - 1];
      if (last && last.type === 'text') {
        if (last.text.length < RI_MAX_TEXT_BLOCK) last.text += chunk.slice(0, RI_MAX_TEXT_BLOCK - last.text.length);
      } else items.push({ type: 'text', seq, text: chunk.slice(0, RI_MAX_TEXT_BLOCK) });
      continue;
    }
    if (ev.kind === 'tool_call') {
      const part = d.part;
      const id = String(part?.callID ?? d.id ?? d.tool_use_id ?? d.call_id ?? `tc-${seq}`);
      const name = String(part?.tool ?? d.name ?? d.tool ?? d.type ?? 'tool');
      const status = String(part?.state?.status ?? d.status ?? 'running');
      const summary = riClip(part?.state?.title ?? d.summary ?? d.command ?? d.path ?? d.input ?? '', 180);
      const existing = toolById.get(id);
      if (existing) {
        existing.status = status;
        if (summary && !existing.summary) existing.summary = summary;
      } else {
        const card = { type: 'tool', seq, id, name, status, summary, output: '', failed: riToolFailed(part?.state ?? d) };
        toolById.set(id, card);
        items.push(card);
      }
      continue;
    }
    if (ev.kind === 'tool_result') {
      const id = String(d.tool_use_id ?? d.tool_call_id ?? d.id ?? `tr-${seq}`);
      const failed = riToolFailed(d);
      const output = riExtractToolOutput(d);
      const status = failed ? (typeof d.exit_code === 'number' ? `exit ${d.exit_code}` : 'error') : 'done';
      const existing = toolById.get(id);
      if (existing) {
        existing.status = status;
        existing.failed = failed;
        if (output) existing.output = output;
      } else {
        items.push({ type: 'tool', seq, id, name: String(d.name ?? d.tool ?? 'tool'), status, summary: '', output, failed });
      }
      continue;
    }
    if (ev.kind === 'approval_request') {
      items.push({
        type: 'approval', seq,
        approval_id: String(d.approval_id ?? d.id ?? `seq-${seq}`),
        tool: String(d.tool_name ?? d.tool ?? d.kind ?? 'action'),
        summary: riClip(d.summary ?? d.command ?? d.reason ?? '', 200),
        truncated: d.truncated === true,
        has_details: d.has_details !== false,
      });
      continue;
    }
    if (ev.kind === 'stderr' || ev.kind === 'error') {
      const txt = String(d.message ?? d.error ?? d.text ?? '').trim();
      if (!txt || (ev.kind === 'stderr' && RI_NOISE_STDERR.has(txt))) continue;
      items.push({ type: 'error', seq, kind: ev.kind, text: riClip(txt, RI_MAX_OUTPUT_PREVIEW) });
      continue;
    }
    if (ev.kind === 'exited') {
      items.push({ type: 'exit', seq, state: String(d.state ?? 'completed'), exit_code: d.exit_code ?? null });
    }
  }
  return items;
}

function riMergeEvents(prev, incoming) {
  if (!Array.isArray(incoming) || incoming.length === 0) return prev;
  const bySeq = new Map();
  let synthetic = -1;
  for (const ev of prev) bySeq.set(typeof ev?.seq === 'number' ? ev.seq : synthetic--, ev);
  for (const ev of incoming) bySeq.set(typeof ev?.seq === 'number' ? ev.seq : synthetic--, ev);
  return [...bySeq.values()].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0)).slice(-300);
}

function riRenderLinkified(h, raw) {
  const str = String(raw ?? '');
  const parts = str.split(/(https:\/\/[^\s"'<>)\]]+)/g);
  if (parts.length === 1) return str;
  return parts.map((p, i) => {
    if (!p.startsWith('https://')) return p;
    const clean = p.replace(/[.,;]+$/, '');
    const tail = p.slice(clean.length);
    return h('span', { key: `u-${i}` }, h('a', { href: clean, target: '_blank', rel: 'noopener noreferrer', style: { textDecoration: 'underline', wordBreak: 'break-all' } }, clean), tail);
  });
}

/** Render structured timeline cards (coalesced prose, collapsible tool steps, #162-safe approval, errors, exit). */
export function riRenderTimelineItems(h, { timeline, run, t = {}, busy = null, Button = null, sendControl = null, onOpenRuns = null }) {
  return timeline.map((item, idx) => {
    if (item.type === 'text') {
      return h('div', { key: `t-${idx}`, className: 'as-ri-prose' }, item.text);
    }
    if (item.type === 'tool') {
      const isDone = !item.failed && ['done', 'completed', 'succeeded', 'ok', 'success'].includes(String(item.status ?? '').toLowerCase());
      const icon = item.failed ? '✕' : (isDone ? '✓' : '⋯'), tone = item.failed ? 'bad' : (isDone ? 'ok' : 'warn');
      return h('details', { key: `tool-${item.id}-${idx}`, className: 'as-ri-tool', 'data-tone': tone, 'data-testid': `ri-tool-${item.id}` },
        h('summary', { className: 'as-ri-tool-head as-mono' },
          h('span', { className: 'as-ri-tool-badge', 'data-tone': tone }, icon),
          h('strong', null, item.name),
          item.summary ? h('span', { className: 'as-muted as-name' }, item.summary) : null,
          h('span', { className: 'as-chip', 'data-tone': tone, style: { fontSize: '10px', padding: '0 6px' } }, item.status)),
        item.output ? h('pre', { className: 'as-ri-tool-out as-mono' }, item.output) : null);
    }
    if (item.type === 'approval') {
      const isPending = Boolean(run?.pending_approval_id && run.pending_approval_id === item.approval_id);
      const safeAllow = isPending && !item.truncated && item.has_details && Boolean(item.tool || item.summary);
      return h('div', { key: `ap-${idx}`, className: 'as-live-approval', style: { fontSize: '12px' } },
        h('strong', null, `⚠ ${item.tool}`),
        h('span', { className: 'as-mono as-grow' }, item.summary || item.approval_id),
        isPending && Button && sendControl ? h('div', { className: 'as-actions' },
          safeAllow ? h(Button, { label: t.runApprove ?? 'Allow', small: true, variant: 'primary', disabled: Boolean(busy), onClick: () => sendControl('allow', { command: 'approve', approval_id: item.approval_id, decision: 'allow' }) })
            : h(Button, { label: t.cockpitApprovalReviewBtn ?? 'Review details', small: true, variant: 'primary', onClick: () => onOpenRuns?.() }),
          h(Button, { label: t.runDeny ?? 'Deny', small: true, danger: true, disabled: Boolean(busy), onClick: () => sendControl('deny', { command: 'approve', approval_id: item.approval_id, decision: 'deny' }) })) : null);
    }
    if (item.type === 'error') {
      return h('div', { key: `err-${idx}`, className: 'as-note as-mono', 'data-tone': 'bad', style: { fontSize: '11.5px', padding: '4px 8px', wordBreak: 'break-word' } }, riRenderLinkified(h, item.text));
    }
    if (item.type === 'exit') {
      return h('div', { key: `ex-${idx}`, className: 'as-muted as-mono', style: { fontSize: '11px' } },
        `■ ${item.state}${item.exit_code !== null ? ` (exit ${item.exit_code})` : ''}`);
    }
    return null;
  });
}

function riClassifyDiffLine(raw) {
  if (raw.startsWith('@@ ')) return 'hunk';
  if (/^(?:diff --git |index |--- |\+\+\+ |\\ |new file|deleted file mode |old mode |new mode |rename (?:from|to) |copy (?:from|to) |(?:dis)?similarity index |Binary files )/.test(raw)) return 'meta';
  if (raw.startsWith('+')) return 'add';
  if (raw.startsWith('-')) return 'del';
  return 'ctx';
}

function riFormatRunSummaryPrompt(run, timeline, diffData) {
  const header = `Subagent / Run summary (\`${run.backend}${run.label ? ` · ${run.label}` : ''}\`, state=${run.state}${run.model ? `, model=${run.model}` : ''}):`;
  const parts = [header];
  const lastProse = [...timeline].reverse().find(i => i.type === 'text' && i.text?.trim());
  const errors = timeline.filter(i => i.type === 'error').slice(-3);
  const files = Array.isArray(diffData?.files) ? diffData.files : [];
  if (lastProse) parts.push('', '### Output', lastProse.text.trim().slice(-1500));
  if (errors.length > 0) parts.push('', '### Errors', ...errors.map(e => `- ${e.text}`));
  if (files.length > 0) {
    parts.push('', '### Changed files', ...files.slice(0, 12).map(f => `- \`${f.path}\` (+${f.additions ?? f.insertions ?? 0}/-${f.deletions ?? 0})`));
  }
  return parts.join('\n');
}

export function createCockpitRunInspector({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitRunInspector({ t, run, workspaceId = null, onSendPrompt = null, onActionDone, onOpenRuns }) {
    const [tab, setTab] = useState('timeline');
    const [undoConfirm, setUndoConfirm] = useState(false);
    const [filter, setFilter] = useState('all');
    const [follow, setFollow] = useState(true);
    const [events, setEvents] = useState([]);
    const [loading, setLoading] = useState(true);
    const [diffData, setDiffData] = useState(null);
    const [diffLoading, setDiffLoading] = useState(false);
    const [expandedFile, setExpandedFile] = useState(null);
    const [filePatch, setFilePatch] = useState(null);
    const [patchLoading, setPatchLoading] = useState(false);
    const [steerText, setSteerText] = useState('');
    const [busy, setBusy] = useState(null);
    const [notice, setNotice] = useState(null);
    const [error, setError] = useState(null);
    const lastSeqRef = useRef(0);
    const timelineRef = useRef(null);
    const aliveRef = useRef(true);
    const patchSeqRef = useRef(0);
    const diffSeqRef = useRef(0);
    const loadedRunIdRef = useRef(null);
    const retryOpIdsRef = useRef(new Map());
    const isLive = run?.state === 'running' || run?.state === 'starting';

    useEffect(() => {
      aliveRef.current = true;
      return () => { aliveRef.current = false; };
    }, []);

    useEffect(() => {
      let alive = true, timer = null, inFlight = false;
      const isNewRun = loadedRunIdRef.current !== run.run_id;
      if (isNewRun) {
        loadedRunIdRef.current = run.run_id;
        lastSeqRef.current = 0;
        diffSeqRef.current += 1;
        patchSeqRef.current += 1;
        setEvents([]); setDiffData(null); setDiffLoading(false); setExpandedFile(null); setFilePatch(null); setPatchLoading(false);
        setError(null); setNotice(null); setLoading(true);
      }
      const fetchEvents = async initial => {
        if (inFlight) return;
        inFlight = true;
        try {
          let res;
          if (isLive || !initial) {
            res = await call('agent.control', { op_id: riOpId('attach'), run_id: run.run_id, command: 'attach', last_seq: lastSeqRef.current });
          } else {
            try { res = await call('agent.replay', { run_id: run.run_id, limit: 150 }); }
            catch (replayErr) { void replayErr; res = await call('agent.control', { op_id: riOpId('attach'), run_id: run.run_id, command: 'attach', last_seq: 0 }); }
          }
          if (!alive) return;
          const evs = Array.isArray(res?.events) ? res.events : [];
          if (evs.length > 0) {
            lastSeqRef.current = evs.reduce((m, e) => (typeof e?.seq === 'number' && e.seq > m ? e.seq : m), lastSeqRef.current);
            setEvents(prev => riMergeEvents(prev, evs));
          }
        } catch (err) { if (alive && initial) setError(err); }
        finally { inFlight = false; if (alive && initial) setLoading(false); }
      };
      void fetchEvents(isNewRun);
      if (isLive) { timer = setInterval(() => { if (!document.hidden) void fetchEvents(false); }, RI_POLL_MS); timer.unref?.(); }
      return () => { alive = false; if (timer !== null) clearInterval(timer); };
    }, [run.run_id, isLive]);

    const loadDiff = async (refresh = false) => {
      const seq = ++diffSeqRef.current;
      setDiffLoading(true); setError(null);
      try {
        const res = await call('agent.diff', { run_id: run.run_id, ...(refresh ? { refresh: true } : {}) });
        if (aliveRef.current && diffSeqRef.current === seq) setDiffData(res?.diff_summary ?? null);
      } catch (err) { if (aliveRef.current && diffSeqRef.current === seq) setError(err); }
      finally { if (aliveRef.current && diffSeqRef.current === seq) setDiffLoading(false); }
    };

    useEffect(() => { if (tab === 'diff' && !diffData) void loadDiff(false); }, [tab, run.run_id]);
    useEffect(() => {
      if (tab !== 'timeline' || !follow || !timelineRef.current) return;
      timelineRef.current.scrollTop = timelineRef.current.scrollHeight;
    }, [events.length, tab, follow]);

    const toggleFilePatch = async path => {
      if (expandedFile === path) { patchSeqRef.current += 1; setExpandedFile(null); setFilePatch(null); setPatchLoading(false); return; }
      const seq = ++patchSeqRef.current;
      setExpandedFile(path); setFilePatch(null);
      const envId = workspaceId || run?.environment_id;
      if (!envId) return;
      setPatchLoading(true);
      try {
        let res = await call('git.diff', { workspace_id: envId, path, staged: false });
        let patchText = res?.text ?? res?.diff ?? '';
        if (!patchText && aliveRef.current && patchSeqRef.current === seq) {
          res = await call('git.diff', { workspace_id: envId, path, staged: true });
          patchText = res?.text ?? res?.diff ?? '';
        }
        if (!patchText && aliveRef.current && patchSeqRef.current === seq) {
          res = await call('git.diff', { workspace_id: envId, path, staged: false, untracked: true });
          patchText = res?.text ?? res?.diff ?? '';
        }
        if (aliveRef.current && patchSeqRef.current === seq) setFilePatch(patchText);
      } catch (err) { if (aliveRef.current && patchSeqRef.current === seq) setError(err); }
      finally { if (aliveRef.current && patchSeqRef.current === seq) setPatchLoading(false); }
    };

    const sendRunToAgent = async () => {
      if (!onSendPrompt || busy) return;
      setBusy('send-agent'); setError(null);
      try {
        let effectiveDiff = diffData;
        if (!effectiveDiff && run?.run_id) {
          try {
            const loaded = await call('agent.diff', { run_id: run.run_id });
            effectiveDiff = loaded?.diff_summary ?? null;
            if (aliveRef.current && effectiveDiff) setDiffData(effectiveDiff);
          } catch { /* best-effort diff summary */ }
        }
        const res = await onSendPrompt(riFormatRunSummaryPrompt(run, timeline, effectiveDiff), 'queue');
        if (res?.ok === false) throw new Error(res.error?.message || res.reason || 'Failed to send summary to Agent');
        if (aliveRef.current) setNotice(t.riSentToAgent ?? 'Sent run summary to Agent.');
      } catch (err) { if (aliveRef.current) setError(err); }
      finally { if (aliveRef.current) setBusy(null); }
    };

    useEffect(() => { retryOpIdsRef.current.clear(); }, [run?.run_id]);

    const sendControl = async (key, payload, okMsg) => {
      if (busy) return false;
      setBusy(key); setError(null); setNotice(null);
      const scopePrefix = `${key}:${run.run_id}:${payload.command ?? ''}:${payload.approval_id ?? ''}:${payload.decision ?? ''}:`;
      const opScope = `${scopePrefix}${payload.text ?? ''}:${payload.reason ?? ''}`;
      let opId = retryOpIdsRef.current.get(opScope);
      if (!opId) {
        for (const k of [...retryOpIdsRef.current.keys()]) { if (k.startsWith(scopePrefix)) retryOpIdsRef.current.delete(k); }
        opId = riOpId(key);
        retryOpIdsRef.current.set(opScope, opId);
      }
      try {
        await call('agent.control', { op_id: opId, run_id: run.run_id, ...payload });
        retryOpIdsRef.current.delete(opScope);
        if (aliveRef.current && okMsg) setNotice(okMsg);
        await onActionDone?.();
        return true;
      } catch (err) { if (aliveRef.current) setError(err); return false; }
      finally { if (aliveRef.current) setBusy(null); }
    };

    const submitSteer = async ev => {
      ev?.preventDefault?.();
      const val = steerText.trim();
      if (!val || busy) return;
      const ok = await sendControl('steer', { command: 'input', text: val }, t.cockpitSteerSent ?? 'Input delivered.');
      if (ok && aliveRef.current) setSteerText('');
    };

    const timeline = riBuildTimeline(events);
    const toolCount = timeline.filter(i => i.type === 'tool').length;
    const errCount = timeline.filter(i => i.type === 'error' || (i.type === 'tool' && i.failed)).length;
    const shownTimeline = filter === 'tools' ? timeline.filter(i => i.type === 'tool' || i.type === 'approval')
      : filter === 'errors' ? timeline.filter(i => i.type === 'error' || (i.type === 'tool' && i.failed)) : timeline;
    const diffFiles = Array.isArray(diffData?.files) ? diffData.files : [];
    const patchLines = filePatch ? filePatch.replace(/\n$/, '').split('\n').slice(0, 220) : [];

    return h('div', { className: 'as-ri-box', 'data-testid': 'cockpit-run-inspector' },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', marginBottom: '4px', gap: '4px' } },
        h('div', { className: 'as-seg', role: 'group', 'aria-label': t.cockpitInspectorTimeline ?? 'Inspector views' },
          h(Button, { label: `${t.cockpitInspectorTimeline ?? 'Timeline'} (${timeline.length})`, small: true, pressed: tab === 'timeline', onClick: () => setTab('timeline'), testId: 'ri-tab-timeline' }),
          h(Button, { label: `${t.cockpitInspectorDiff ?? 'Changes'}${diffData ? ` (${diffFiles.length})` : ''}`, small: true, pressed: tab === 'diff', onClick: () => setTab('diff'), testId: 'ri-tab-diff' })),
        h('div', { className: 'as-row', style: { gap: '4px' } },
          isLive ? h('span', { className: 'as-chip', 'data-tone': 'ok', style: { fontSize: '10.5px' } }, `● ${t.cockpitInspectorLive ?? 'Streaming'}`) : null,
          tab === 'timeline' && isLive ? h(Button, { label: `↓ ${t.riFollowBtn ?? 'Follow'}`, small: true, variant: 'ghost', pressed: follow, onClick: () => setFollow(v => !v), testId: 'ri-follow-toggle' }) : null,
          run?.checkpoint_id && (workspaceId || run?.environment_id) && !undoConfirm ? h(Button, { label: `⟲ ${t.riUndoTurnBtn ?? 'Undo turn'}`, small: true, variant: 'ghost', disabled: Boolean(busy), onClick: () => setUndoConfirm(true), testId: 'ri-undo-turn-btn' }) : null,
          undoConfirm && run?.checkpoint_id ? h(React.Fragment, null,
            h(Button, {
              label: t.cockpitCheckpointRestoreConfirm ?? 'Confirm undo?', small: true, variant: 'primary', disabled: Boolean(busy), testId: 'ri-undo-turn-confirm',
              onClick: async () => {
                setUndoConfirm(false); setBusy('undo'); setError(null);
                try {
                  await call('git.checkpoint.restore', { workspace_id: workspaceId || run.environment_id, checkpoint_id: run.checkpoint_id, confirm: true });
                  if (aliveRef.current) setNotice(t.cockpitCheckpointRestored ? t.cockpitCheckpointRestored(run.label || run.backend) : 'Restored pre-turn checkpoint (backup saved).');
                  await onActionDone?.(true);
                } catch (err) { if (aliveRef.current) setError(err); } finally { if (aliveRef.current) setBusy(null); }
              },
            }),
            h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setUndoConfirm(false) })) : null,
          onSendPrompt && timeline.length > 0 ? h(Button, { label: `✨ ${t.riSendAgentBtn ?? 'To Agent'}`, small: true, variant: 'ghost', disabled: Boolean(busy), onClick: () => void sendRunToAgent(), testId: 'ri-send-agent' }) : null,
          tab === 'diff' ? h(Button, { label: t.refresh ?? 'Refresh', small: true, variant: 'ghost', disabled: diffLoading, onClick: () => loadDiff(true) }) : null)),

      tab === 'timeline' && timeline.length > 0 ? h('div', { className: 'as-chips', style: { marginBottom: '4px' } },
        ...([['all', `${t.riFilterAll ?? 'All'} (${timeline.length})`], ['tools', `⚙ ${t.riFilterTools ?? 'Tools'} (${toolCount})`], ['errors', `✕ ${t.riFilterErrors ?? 'Errors'} (${errCount})`]]).map(([id, label]) => h('button', {
          key: id, type: 'button', className: 'as-chip',
          'data-tone': filter === id ? 'ok' : (id === 'errors' && errCount > 0 ? 'bad' : undefined),
          style: { cursor: 'pointer', fontSize: '10.5px' }, onClick: () => setFilter(id), 'data-testid': `ri-filter-${id}`,
        }, label))) : null,

      error ? h(Problem, { t, error }) : null,
      notice ? h('div', { className: 'as-muted', style: { color: 'var(--as-ok)', fontSize: '11.5px' }, 'data-testid': 'ri-notice' }, notice) : null,

      tab === 'timeline'
        ? h('div', {
            ref: timelineRef, className: 'as-ri-timeline', 'data-testid': 'cockpit-run-logs-output',
            onScroll: ev => {
              const el = ev.currentTarget;
              if (!el) return;
              const atBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) < 28;
              if (!atBottom && follow) setFollow(false);
            },
          },
            loading ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
              : shownTimeline.length === 0
                ? (run?.error || run?.error_code
                    ? h('div', { className: 'as-note as-mono', 'data-tone': 'bad', style: { fontSize: '11.5px', padding: '6px 8px', wordBreak: 'break-word' }, 'data-testid': 'ri-run-error-fallback' }, riRenderLinkified(h, String(run.error || run.error_code)))
                    : h('div', { className: 'as-muted' }, t.cockpitInspectorEmpty ?? 'No events recorded yet.'))
              : riRenderTimelineItems(h, { timeline: shownTimeline, run, t, busy, Button, sendControl, onOpenRuns }))
        : h('div', { className: 'as-ri-diff', 'data-testid': 'ri-diff-output' },
            diffLoading ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
              : !diffData || diffFiles.length === 0 ? h('div', { className: 'as-muted' }, t.runDiffClean ?? 'No file changes recorded.')
              : h(React.Fragment, null,
                  h('div', { className: 'as-row as-mono', style: { fontSize: '11.5px', marginBottom: '4px' } },
                    h('span', { style: { color: 'var(--as-ok)' } }, `+${diffData.additions ?? diffData.insertions ?? 0}`),
                    h('span', { style: { color: 'var(--as-danger)' } }, `-${diffData.deletions ?? 0}`),
                    h('span', { className: 'as-muted' }, t.riDiffFilesCount ? t.riDiffFilesCount(diffFiles.length) : `${diffFiles.length} file(s)`)),
                  ...diffFiles.map(f => {
                    const isExp = expandedFile === f.path;
                    return h('div', { key: f.path, className: 'as-diff-file' },
                      h('div', {
                        className: 'as-list-row as-diff-row as-mono', style: { minHeight: '26px', fontSize: '11.5px' },
                        role: 'button', tabIndex: 0, 'aria-expanded': String(isExp),
                        'data-testid': `ri-diff-file-${f.path}`, onClick: () => void toggleFilePatch(f.path),
                        onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void toggleFilePatch(f.path); } },
                      },
                        h('span', { style: { opacity: 0.7, flex: 'none' } }, isExp ? '▾' : '▸'),
                        h('span', { className: 'as-name', title: f.path }, f.path),
                        h('span', { style: { color: 'var(--as-ok)' } }, `+${f.additions ?? f.insertions ?? 0}`),
                        h('span', { style: { color: 'var(--as-danger)' } }, `-${f.deletions ?? 0}`)),
                      isExp ? h('div', { className: 'as-diff-panel', 'data-testid': 'ri-diff-patch' },
                        patchLoading ? h('div', { className: 'as-muted', style: { fontSize: '11px' } }, t.loading ?? 'Loading…')
                          : patchLines.length === 0 ? h('div', { className: 'as-muted', style: { fontSize: '11px' } }, t.cockpitDiffEmpty ?? 'No text diff available.')
                          : h('pre', { className: 'as-diff-view as-mono', style: { maxHeight: '200px' } },
                              ...patchLines.map((line, idx) => h('div', { key: idx, className: 'as-diff-line', 'data-kind': riClassifyDiffLine(line) },
                                h('span', { className: 'as-diff-code' }, line || ' '))))) : null);
                  }))),

      isLive ? h('form', { className: 'as-row', style: { marginTop: '6px', flexWrap: 'nowrap', gap: '6px' }, onSubmit: submitSteer },
        h('input', {
          className: 'as-input as-grow', style: { padding: '3px 7px', fontSize: '12px' },
          value: steerText, disabled: Boolean(busy),
          placeholder: t.cockpitSteerPlaceholder ?? 'Steer this run…',
          onChange: e => setSteerText(e.target.value), 'data-testid': `ri-steer-input-${run.run_id}`,
        }),
        h(Button, { label: t.runSendInput ?? 'Send', small: true, submit: true, disabled: Boolean(busy) || !steerText.trim(), testId: `ri-steer-send-${run.run_id}` }),
        h(Button, { label: t.cockpitStopRun ?? 'Stop', small: true, danger: true, disabled: Boolean(busy), onClick: () => sendControl('stop', { command: 'interrupt' }, t.cockpitRunStopped ?? 'Interrupt sent.') })) : null);
  };
}
