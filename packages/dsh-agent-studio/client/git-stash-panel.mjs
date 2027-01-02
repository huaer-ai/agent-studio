// Wave AA1-A: Git Stash Drawer & Commit DAG Graph Lane Layout for CockpitDiffDrawer / CommitHistorySection.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `gsp` / `GSP_` prefix.

const GSP_LANE_COLORS = Object.freeze([
  'var(--as-accent, #5b8def)',
  'var(--as-ok, #2e9d57)',
  'var(--as-warn, #d9822b)',
  '#a78bfa',
  '#ec4899',
  '#14b8a6',
]);

/**
 * Compute lightweight visual commit DAG lane columns for topo-ordered commit entries (`hash`, `parents[]`).
 * Returns array of `{ lane, color, activeLanes, isMerge, parentLanes }` aligned 1:1 with `entries`.
 */
export function gspComputeGraphLanes(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let lanes = [];
  return list.map(entry => {
    const hash = entry.hashFull || entry.hash;
    const parents = Array.isArray(entry.parents) ? entry.parents.filter(Boolean) : [];
    let lane = lanes.indexOf(hash);
    if (lane === -1) {
      lane = lanes.length;
      lanes.push(hash);
    }
    const activeLanes = lanes.map((h, idx) => (h ? { idx, color: GSP_LANE_COLORS[idx % GSP_LANE_COLORS.length] } : null)).filter(Boolean);
    const nextLanes = [...lanes];
    if (parents.length === 0) {
      nextLanes[lane] = null;
    } else {
      nextLanes[lane] = parents[0];
      for (let p = 1; p < parents.length; p += 1) {
        if (!nextLanes.includes(parents[p])) {
          const emptySlot = nextLanes.indexOf(null);
          if (emptySlot >= 0) nextLanes[emptySlot] = parents[p];
          else if (nextLanes.length < 6) nextLanes.push(parents[p]);
        }
      }
    }
    // Collapse duplicate hashes keeping leftmost lane and trim trailing empty lanes
    const seen = new Set();
    for (let i = 0; i < nextLanes.length; i += 1) {
      if (!nextLanes[i]) continue;
      if (seen.has(nextLanes[i])) nextLanes[i] = null;
      else seen.add(nextLanes[i]);
    }
    while (nextLanes.length > 0 && nextLanes[nextLanes.length - 1] === null) nextLanes.pop();
    lanes = nextLanes;
    return {
      lane,
      color: GSP_LANE_COLORS[lane % GSP_LANE_COLORS.length],
      activeLanes,
      laneCount: Math.max(activeLanes.length, lane + 1),
      isMerge: parents.length > 1,
    };
  });
}

/** Render a crisp 16px-tall inline SVG commit node + active branch rails for one commit row. */
export function gspRenderGraphCell(h, layout) {
  if (!layout) return null;
  const cols = Math.max(1, Math.min(6, layout.laneCount));
  const w = cols * 11 + 6;
  const cx = layout.lane * 11 + 8;
  return h('svg', {
    width: w, height: 18, viewBox: `0 0 ${w} 18`, 'aria-hidden': true,
    style: { flex: 'none', overflow: 'visible' },
  },
    ...layout.activeLanes.slice(0, 6).map(l => h('line', {
      key: `rail-${l.idx}`, x1: l.idx * 11 + 8, y1: 0, x2: l.idx * 11 + 8, y2: 18,
      stroke: l.color, strokeWidth: 1.5, strokeOpacity: l.idx === layout.lane ? 0.9 : 0.45,
    })),
    h('circle', {
      cx, cy: 9, r: layout.isMerge ? 4 : 3.2,
      fill: layout.isMerge ? 'var(--as-bg, #111)' : layout.color,
      stroke: layout.color, strokeWidth: 1.8,
    }));
}

export function createStashPanel({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function StashPanel({ t, workspaceId, busy, setBusy, onMutated, onError, onFeedback }) {
    const zh = /[\u4e00-\u9fff]/.test(String(t?.cockpitChangesTab ?? ''));
    const [stashes, setStashes] = useState([]);
    const [loading, setLoading] = useState(true);
    const [msg, setMsg] = useState('');
    const [includeUntracked, setIncludeUntracked] = useState(false);
    const [confirmDrop, setConfirmDrop] = useState(null);
    const aliveRef = useRef(true);

    const loadStashes = async () => {
      if (!workspaceId) return;
      setLoading(true);
      try {
        const res = await call('git.stash.list', { workspace_id: workspaceId });
        if (aliveRef.current) setStashes(Array.isArray(res?.stashes) ? res.stashes : []);
      } catch (err) {
        if (aliveRef.current) onError?.(err);
      } finally {
        if (aliveRef.current) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      void loadStashes();
      return () => { aliveRef.current = false; };
    }, [workspaceId]);

    const runStash = async (key, rpcMethod, payload, doneMsg) => {
      if (busy || !workspaceId) return;
      setBusy(key); onError?.(null); onFeedback?.(null);
      try {
        const res = await call(rpcMethod, { workspace_id: workspaceId, ...payload });
        if (!aliveRef.current) return;
        if (Array.isArray(res?.stashes)) setStashes(res.stashes);
        setMsg(''); setConfirmDrop(null);
        onFeedback?.(doneMsg);
        await onMutated?.(res?.status);
      } catch (err) {
        if (aliveRef.current) onError?.(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    return h('div', { className: 'as-branch-panel', style: { marginTop: '4px' }, 'data-testid': 'cockpit-stash-panel' },
      h('form', {
        className: 'as-row', style: { flexWrap: 'wrap', gap: '4px', marginBottom: '5px' },
        onSubmit: e => { e.preventDefault(); void runStash('stash-push', 'git.stash.push', { ...(msg.trim() ? { message: msg.trim() } : {}), include_untracked: includeUntracked }, zh ? '已暂存工作区更改（Stash）。' : 'Saved working tree to stash.'); },
      },
        h('input', {
          className: 'as-input as-grow', style: { padding: '3px 8px', fontSize: '12px', minWidth: '120px' },
          value: msg, disabled: Boolean(busy),
          placeholder: zh ? '暂存备注（可选）…' : 'Stash message (optional)…',
          onChange: e => setMsg(e.target.value), 'data-testid': 'cockpit-stash-input',
        }),
        h('label', { className: 'as-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: includeUntracked, onChange: e => setIncludeUntracked(e.target.checked), 'data-testid': 'cockpit-stash-untracked' }),
          zh ? '含未跟踪' : '+untracked'),
        h(Button, { label: zh ? '暂存 (Stash)' : 'Stash', small: true, variant: 'primary', submit: true, disabled: Boolean(busy), testId: 'cockpit-stash-push' })),
      loading ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.loading ?? 'Loading…')
        : stashes.length === 0 ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': 'cockpit-stash-empty' }, zh ? '暂无 Stash 记录。' : 'No stashes saved.')
        : h('div', { className: 'as-scroll', style: { maxHeight: '140px' } },
            ...stashes.map(st => h('div', { key: st.ref, className: 'as-list-row', style: { minHeight: '26px', fontSize: '11.5px' }, 'data-testid': `cockpit-stash-${st.ref}` },
              h('code', { className: 'as-chip as-mono', style: { fontSize: '10px', flex: 'none' } }, st.ref),
              h('span', { className: 'as-name', title: st.message }, st.message || st.hash),
              h(Button, { label: 'Pop', small: true, variant: 'ghost', disabled: Boolean(busy), onClick: () => void runStash(`pop:${st.ref}`, 'git.stash.pop', { ref: st.ref }, `Popped ${st.ref}.`), testId: `cockpit-stash-pop-${st.ref}` }),
              h(Button, { label: 'Apply', small: true, variant: 'ghost', disabled: Boolean(busy), onClick: () => void runStash(`apply:${st.ref}`, 'git.stash.apply', { ref: st.ref }, `Applied ${st.ref}.`), testId: `cockpit-stash-apply-${st.ref}` }),
              confirmDrop === st.ref
                ? h(Button, { label: zh ? '确认删除?' : 'Drop?', small: true, danger: true, disabled: Boolean(busy), onClick: () => void runStash(`drop:${st.ref}`, 'git.stash.drop', { ref: st.ref, confirm: true }, `Dropped ${st.ref}.`), testId: `cockpit-stash-drop-confirm-${st.ref}` })
                : h(Button, { label: '×', small: true, variant: 'ghost', disabled: Boolean(busy), onClick: () => setConfirmDrop(st.ref), testId: `cockpit-stash-drop-${st.ref}` })))));
  };
}
