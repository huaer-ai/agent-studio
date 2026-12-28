// Interactive Sub-Agent Execution Tree panel for RunsTab (Wave 3 PR 4/4).
// Renders parent -> child hierarchy with live status, rolled-up tokens & cost, drill-down & recursive cancel-tree.
// Inlined into workspaces-tab.mjs via assets.mjs (`rtree` / `RTREE_` prefix).

function rtreeFmtTok(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return v > 0 ? String(Math.round(v)) : '0';
}

function rtreeFmtUsd(v) {
  const n = Number(v) || 0;
  if (n <= 0) return '';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function rtreeBuildFallbackRoots(runs, workspaceLabelFor) {
  const list = Array.isArray(runs) ? runs : [];
  const byId = new Map(list.map(r => [r.run_id, {
    ...r, workspace_name: workspaceLabelFor?.(r.environment_id) || r.environment_id || '', children: [],
  }]));
  const roots = [];
  for (const n of byId.values()) {
    if (n.parent_run_id && byId.has(n.parent_run_id) && n.parent_run_id !== n.run_id) {
      byId.get(n.parent_run_id).children.push(n);
    } else {
      roots.push(n);
    }
  }
  const rollup = (node, depth = 0) => {
    node.depth = depth;
    let total = 1, running = node.state === 'running' ? 1 : 0, attention = node.pending_approval_id ? 1 : 0;
    let tokens = Number(node.usage_summary?.total_tokens) || 0, cost = Number(node.usage_summary?.cost_usd) || 0;
    for (const ch of node.children) {
      rollup(ch, depth + 1);
      total += ch.subtree_runs; running += ch.subtree_running; attention += ch.subtree_attention;
      tokens += ch.subtree_tokens; cost += ch.subtree_cost_usd;
    }
    node.subtree_runs = total; node.subtree_running = running; node.subtree_attention = attention;
    node.subtree_tokens = tokens; node.subtree_cost_usd = Math.round(cost * 1e6) / 1e6;
  };
  for (const rt of roots) rollup(rt, 0);
  return roots;
}

export function createRunsTreePanel({ React, call, Badge, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function RunsTreePanel({ t, runs, workspaceLabelFor, canOpenFor, onOpenSession, onDone }) {
    const [treeRoots, setTreeRoots] = useState(null);
    const [loading, setLoading] = useState(true);
    const [collapsed, setCollapsed] = useState({});
    const [cancellingId, setCancellingId] = useState(null);
    const [notice, setNotice] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const seqRef = useRef(0);

    const loadTree = async () => {
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await call('agent.tree', { limit: 250 });
        if (aliveRef.current && seqRef.current === seq) {
          setTreeRoots(Array.isArray(res?.roots) ? res.roots : []);
        }
      } catch (err) {
        if (aliveRef.current && seqRef.current === seq) {
          if (err?.code !== 'unknown-method') setError(err);
          setTreeRoots(null);
        }
      } finally {
        if (aliveRef.current && seqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      void loadTree();
      return () => { aliveRef.current = false; seqRef.current += 1; };
    }, [runs?.length]);

    const handleCancelTree = async runId => {
      if (cancellingId) return;
      setCancellingId(runId);
      setError(null);
      setNotice(null);
      try {
        const res = await call('agent.cancel_tree', { run_id: runId });
        if (!aliveRef.current) return;
        const cnt = Array.isArray(res?.cancelled) ? res.cancelled.length : 0;
        setNotice(t.treeCancelDone ? t.treeCancelDone(cnt) : `Cancelled ${cnt} active run(s) in subtree.`);
        await Promise.all([loadTree(), onDone?.()]);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setCancellingId(null);
      }
    };

    const roots = treeRoots !== null ? treeRoots : rtreeBuildFallbackRoots(runs, workspaceLabelFor);
    const toggleNode = id => setCollapsed(prev => ({ ...prev, [id]: !prev[id] }));

    const renderNode = node => {
      const kids = Array.isArray(node.children) ? node.children : [];
      const isClosed = collapsed[node.run_id] === true;
      const canCancel = node.state === 'running' || node.subtree_running > 0;
      const usd = rtreeFmtUsd(node.subtree_cost_usd);
      const rollupParts = [];
      if (node.subtree_runs > 1) rollupParts.push(`${node.subtree_runs} runs`);
      if (node.subtree_tokens > 0) rollupParts.push(`${rtreeFmtTok(node.subtree_tokens)} tok`);
      if (usd) rollupParts.push(usd);
      const tone = node.pending_approval_id || node.state === 'failed' ? 'bad' : (node.state === 'running' ? 'warn' : undefined);

      return h('div', {
        key: node.run_id,
        className: 'as-tree-branch',
        style: node.depth > 0 ? { marginLeft: '18px' } : undefined,
      },
        h('div', {
          className: 'as-tree-node',
          'data-tone': tone,
          'data-depth': String(node.depth ?? 0),
          'data-run-id': node.run_id,
          'data-testid': 'run-tree-node',
        },
          h('div', { className: 'as-head', style: { gap: '6px', flexWrap: 'wrap' } },
            kids.length > 0 ? h('button', {
              type: 'button', className: 'as-btn as-btn-small as-btn-ghost',
              style: { padding: '0 6px', minWidth: '24px' },
              onClick: () => toggleNode(node.run_id),
              'data-testid': 'run-tree-toggle',
            }, isClosed ? `▸ ${kids.length}` : `▾ ${kids.length}`) : h('span', { className: 'as-muted', style: { fontSize: '11px', width: '16px', textAlign: 'center' } }, '•'),
            h('strong', { className: 'as-title' }, node.label || node.backend || 'agent'),
            node.model ? h('span', { className: 'as-chip as-mono' }, String(node.model).split('/').pop()) : null,
            h(Badge, { state: node.state, label: t.state?.[node.state] ?? node.state }),
            node.pending_approval_id ? h('span', { className: 'as-chip', 'data-tone': 'bad' }, t.runApprovalTag ?? 'Approval') : null,
            rollupParts.length > 0 ? h('span', { className: 'as-chip as-mono', 'data-testid': 'run-tree-rollup' }, rollupParts.join(' · ')) : null,
            h('span', { className: 'as-sub as-grow as-mono' }, node.workspace_name || workspaceLabelFor?.(node.environment_id) || node.environment_id || ''),
            h('div', { className: 'as-actions' },
              canOpenFor?.(node) && onOpenSession ? h(Button, { label: t.runsOpenSession ?? 'Open session', small: true, variant: 'ghost', onClick: () => onOpenSession(node), testId: 'run-tree-open' }) : null,
              canCancel ? h(Button, {
                label: cancellingId === node.run_id ? (t.loading ?? '…') : (kids.length > 0 ? (t.treeCancelBtn ?? 'Cancel tree') : (t.runInterrupt ?? 'Interrupt')),
                small: true, danger: true, disabled: Boolean(cancellingId),
                onClick: () => void handleCancelTree(node.run_id),
                testId: 'run-tree-cancel',
              }) : null))),
        kids.length > 0 && !isClosed ? h('div', { className: 'as-tree-children' }, ...kids.map(renderNode)) : null);
    };

    return h('div', { className: 'as-section', 'data-testid': 'runs-tree-panel' },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', gap: '8px' } },
        h('span', { className: 'as-muted', style: { fontSize: '12px' } },
          t.treeSubtitle ?? 'Parent → child sub-agent execution trees with rolled-up tokens & USD cost.'),
        h(Button, { label: loading ? (t.loading ?? '…') : (t.refresh ?? 'Refresh'), small: true, variant: 'ghost', disabled: loading, onClick: loadTree, testId: 'runs-tree-refresh' })),
      error ? h(Problem, { t, error, className: 'as-note', testId: 'runs-tree-error' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'runs-tree-notice' }, notice) : null,
      roots.length === 0
        ? h('div', { className: 'as-muted' }, t.noRuns ?? 'No agent runs recorded yet.')
        : h('div', { className: 'as-tree-root' }, ...roots.map(renderNode)));
  };
}
