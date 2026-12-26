// D6-B Per-Turn Diff Review Card & Persisted Cross-Restart Run History Tree / Structured Replay panel.
// Inlined into /agent-studio-assets/workspaces-tab.mjs via runs-tab.mjs; prefix top-level helpers with `rc`.
import { riBuildTimeline, riRenderTimelineItems } from './cockpit-run-inspector.mjs';

export function createRunDiffPanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;

  return function RunDiffPanel({ t, runId, initialDiff = null }) {
    const [diff, setDiff] = useState(initialDiff);
    const [loading, setLoading] = useState(!initialDiff);
    const [error, setError] = useState(null);
    const alive = useRef(true);
    const seqRef = useRef(0);

    const loadDiff = async (refresh = false) => {
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await call('agent.diff', { run_id: runId, refresh });
        if (alive.current && seqRef.current === seq) setDiff(res?.diff_summary ?? null);
      } catch (err) {
        if (alive.current && seqRef.current === seq) setError(err);
      } finally {
        if (alive.current && seqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      alive.current = true;
      seqRef.current += 1;
      if (!initialDiff) void loadDiff(false);
      return () => { alive.current = false; };
    }, [runId]);

    const files = Array.isArray(diff?.files) ? diff.files : [];
    return h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'run-diff-panel' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-grow' }, t.runDiffTitle ?? 'Workspace diff summary'),
        diff?.branch ? h('span', { className: 'as-chip as-mono' }, diff.branch) : null,
        diff?.execution_location ? h('span', { className: 'as-chip as-mono' }, diff.execution_location) : null,
        diff ? h('span', { className: 'as-chip', 'data-tone': diff.dirty ? 'warn' : 'ok', 'data-testid': 'run-diff-stats' },
          `${diff.total_files ?? files.length} ${t.runDiffFiles ?? 'files'} · +${diff.additions ?? 0} / -${diff.deletions ?? 0}`) : null,
        h(Button, { label: t.refresh ?? 'Refresh', small: true, disabled: loading, onClick: () => loadDiff(true), testId: 'run-diff-refresh' })),
      loading && !diff ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…') : null,
      error ? h(Problem, { t, error, testId: 'run-diff-error' }) : null,
      diff && files.length === 0 ? h('div', { className: 'as-muted', 'data-testid': 'run-diff-clean' }, t.runDiffClean ?? 'Working tree is clean.') : null,
      files.length > 0 ? h('div', { className: 'as-scroll', style: { maxHeight: '150px' }, 'data-testid': 'run-diff-files' },
        ...files.map(f => h('div', { key: f.path, className: 'as-list-row' },
          h('span', { className: 'as-chip as-mono' }, f.binary ? 'bin' : `+${f.additions ?? 0}/-${f.deletions ?? 0}`),
          h('code', { className: 'as-mono as-grow' }, f.path)))) : null);
  };
}

export function createRunHistoryPanel({ React, call, Badge, Button, Problem }) {
  const h = React.createElement;
  const { useState, useRef = init => ({ current: init }), useEffect = () => {} } = React;

  function rcRenderNode({ node, depth, t, replayingId, replayData, onReplay, onMarkRead }) {
    const isReplaying = replayingId === node.run_id;
    const indent = `${Math.min(depth, 4) * 16}px`;
    return h('div', { key: node.run_id, style: { marginLeft: indent, display: 'flex', flexDirection: 'column', gap: '4px' }, 'data-testid': 'run-history-node', 'data-run-id': node.run_id },
      h('div', { className: 'as-list-row' },
        h('span', { className: 'as-mono', style: { whiteSpace: 'nowrap', flex: 'none' } }, node.backend),
        node.label ? h('span', { className: 'as-chip' }, node.label) : null,
        h(Badge, { state: node.state, label: t.state?.[node.state] ?? node.state }),
        node.diff_summary && ((node.diff_summary.additions ?? 0) > 0 || (node.diff_summary.deletions ?? 0) > 0)
          ? h('span', { className: 'as-chip as-mono', style: { whiteSpace: 'nowrap', flex: 'none' } }, `+${node.diff_summary.additions ?? 0}/-${node.diff_summary.deletions ?? 0}`) : null,
        h('span', {
          className: 'as-muted as-mono as-grow',
          style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
          title: `${node.run_id} · #${node.last_seq ?? 0}`,
        }, `${node.run_id} · #${node.last_seq ?? 0}`),
        h(Button, {
          label: node.read ? (t.runsUnmarkRead ?? 'Mark unread') : (t.runsMarkRead ?? 'Mark read'),
          small: true, variant: 'ghost', onClick: () => onMarkRead(node.run_id, !node.read), testId: `history-read-${node.run_id}`,
        }),
        h(Button, {
          label: isReplaying ? (t.runHideLogs ?? 'Hide logs') : (t.runHistoryReplay ?? 'Replay'),
          small: true, onClick: () => onReplay(node.run_id), testId: `history-replay-${node.run_id}`,
        })),
      isReplaying && replayData ? h('div', { className: 'as-ri-box', style: { margin: '2px 0 6px' }, 'data-testid': 'run-history-structured' },
        (() => {
          const evs = replayData.events ?? [];
          const tl = riBuildTimeline(evs);
          return tl.length > 0
            ? h('div', { className: 'as-ri-timeline' }, ...riRenderTimelineItems(h, { timeline: tl, run: node, t }))
            : h('div', { className: 'as-muted' }, t.cockpitInspectorEmpty ?? 'No events recorded yet.');
        })(),
        h('details', { className: 'as-muted', style: { fontSize: '11px' } },
          h('summary', { style: { cursor: 'pointer' } }, t.runRawEvents ? t.runRawEvents((replayData.events ?? []).length) : `Raw events (${(replayData.events ?? []).length})`),
          h('pre', {
            className: 'as-mono as-scroll',
            style: { maxHeight: '140px', fontSize: '11px', margin: '4px 0 0', whiteSpace: 'pre-wrap' },
            'data-testid': 'run-history-replay-output',
          }, (replayData.events ?? []).map(ev => `#${ev.seq} [${ev.kind}] ${ev.data?.text ?? ev.data?.delta ?? JSON.stringify(ev.data ?? {})}`).join('\n') || '—'))) : null,
      ...(Array.isArray(node.children) ? node.children.map(child => rcRenderNode({ node: child, depth: depth + 1, t, replayingId, replayData, onReplay, onMarkRead })) : []));
  }

  return function RunHistoryPanel({ t, defaultOpen = false }) {
    const [open, setOpen] = useState(Boolean(defaultOpen));
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    const [tree, setTree] = useState(null);
    const [replayingId, setReplayingId] = useState(null);
    const [replayData, setReplayData] = useState(null);
    const [query, setQuery] = useState('');
    const [stateFilter, setStateFilter] = useState('all');
    const alive = useRef(true);
    const replaySeqRef = useRef(0);
    useEffect(() => {
      alive.current = true;
      if (defaultOpen && !tree) void loadTree();
      return () => { alive.current = false; };
    }, [defaultOpen]);

    const loadTree = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await call('agent.history', { tree: true, limit: 50 });
        if (alive.current) setTree(res);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setLoading(false);
      }
    };

    const toggleOpen = () => {
      const next = !open;
      setOpen(next);
      if (next && !tree) void loadTree();
    };

    const onReplay = async runId => {
      const seq = ++replaySeqRef.current;
      if (replayingId === runId) { setReplayingId(null); setReplayData(null); return; }
      setError(null);
      setReplayingId(runId);
      setReplayData(null);
      try {
        const res = await call('agent.replay', { run_id: runId, after_seq: 0, limit: 200 });
        if (alive.current && replaySeqRef.current === seq) setReplayData(res);
      } catch (err) {
        if (alive.current && replaySeqRef.current === seq) {
          setReplayingId(null);
          setError(err);
        }
      }
    };

    const onMarkRead = async (runId, read) => {
      try {
        await call('agent.mark_read', { run_id: runId, read });
        if (alive.current) await loadTree();
      } catch (err) {
        if (alive.current) setError(err);
      }
    };

    const roots = Array.isArray(tree?.roots) ? tree.roots : [];
    const q = query.trim().toLowerCase();
    const matchNode = n => {
      if (stateFilter === 'failed' && n.state !== 'failed' && n.state !== 'interrupted') return false;
      if (stateFilter === 'unread' && n.read === true) return false;
      if (!q) return true;
      return `${n.run_id ?? ''} ${n.label ?? ''} ${n.backend ?? ''} ${n.model ?? ''} ${n.state ?? ''}`.toLowerCase().includes(q);
    };
    const filterTree = nodes => nodes.reduce((acc, n) => {
      const ch = Array.isArray(n.children) ? filterTree(n.children) : [];
      if (matchNode(n) || ch.length > 0) acc.push({ ...n, children: ch });
      return acc;
    }, []);
    const visibleRoots = (q || stateFilter !== 'all') ? filterTree(roots) : roots;
    return h('div', { className: 'as-card', 'data-testid': 'run-history-panel' },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title as-grow' }, t.runHistoryTitle ?? 'Persisted run history (cross-restart)'),
        tree ? h('span', { className: 'as-count' }, String(tree.count ?? roots.length)) : null,
        open ? h(Button, { label: t.refresh ?? 'Refresh', small: true, variant: 'ghost', disabled: loading, onClick: loadTree, testId: 'run-history-refresh' }) : null,
        h(Button, { label: open ? (t.close ?? 'Close') : (t.runHistoryShow ?? 'Show history'), small: true, onClick: toggleOpen, testId: 'run-history-toggle' })),
      open ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' } },
        roots.length > 0 ? h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'wrap' } },
          h('input', {
            className: 'as-input as-grow', style: { minWidth: '160px', padding: '4px 8px', fontSize: '12px' },
            type: 'search', value: query, placeholder: t.runHistoryFilterPh ?? 'Filter history by run, label, or backend…',
            onChange: e => setQuery(e.target.value), 'data-testid': 'run-history-filter',
          }),
          h('div', { className: 'as-seg' },
            ...([
              ['all', t.runHistoryFilterAll ?? 'All'],
              ['failed', t.runHistoryFilterFailed ?? 'Failed'],
              ['unread', t.runHistoryFilterUnread ?? 'Unread'],
            ]).map(([id, label]) => h(Button, {
              key: id, label, small: true, pressed: stateFilter === id,
              onClick: () => setStateFilter(id), testId: `run-history-state-${id}`,
            })))) : null,
        loading && !tree ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…') : null,
        error ? h(Problem, { t, error, testId: 'run-history-error' }) : null,
        tree && roots.length === 0 ? h('div', { className: 'as-muted' }, t.runHistoryEmpty ?? 'No persisted runs recorded yet.') : null,
        roots.length > 0 && visibleRoots.length === 0 ? h('div', { className: 'as-muted', 'data-testid': 'run-history-no-matches' }, t.noMatches ?? 'No matches.') : null,
        ...visibleRoots.map(node => rcRenderNode({ node, depth: 0, t, replayingId, replayData, onReplay, onMarkRead }))) : null);
  };
}
