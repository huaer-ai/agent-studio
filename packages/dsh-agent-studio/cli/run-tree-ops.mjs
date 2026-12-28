// Interactive Sub-Agent Execution Tree Builder (with recursive token/cost rollup) & Recursive Cancel-Tree (Wave 3 PR 4/4).
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';

export const RUN_TREE_RPC_METHODS = Object.freeze([
  'agent.tree',
  'agent.cancel_tree',
]);

function posNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function roundUsd(n) {
  return Math.round((Number(n) || 0) * 1e6) / 1e6;
}

function runTokens(r) {
  const u = r?.usage_summary ?? {};
  return posNum(u.total_tokens) || (posNum(u.input_tokens) + posNum(u.output_tokens));
}

function runCost(r) {
  return posNum(r?.usage_summary?.cost_usd);
}

function collectUnifiedRuns(principal, { coordinator, runLineage, limit = 250 }) {
  const byId = new Map();
  if (runLineage?.journal?.hasTables?.()) {
    const hist = runLineage.journal.listHistory(principal, { include_read: true, limit }) ?? [];
    for (const r of hist) if (r?.run_id) byId.set(r.run_id, r);
  }
  const rawLive = (typeof coordinator?.list === 'function' ? coordinator.list(principal) : coordinator?.listAgentRuns?.(principal)) ?? [];
  const live = typeof runLineage?.decorateRuns === 'function' ? runLineage.decorateRuns(rawLive, { includeJournal: false }) : rawLive;
  for (const r of live) {
    if (!r?.run_id) continue;
    const prev = byId.get(r.run_id);
    byId.set(r.run_id, {
      ...(prev ?? {}),
      ...r,
      parent_run_id: r.parent_run_id ?? prev?.parent_run_id ?? null,
      parent_session_id: r.parent_session_id ?? prev?.parent_session_id ?? null,
      usage_summary: r.usage_summary ?? prev?.usage_summary ?? null,
      started_at: r.started_at ?? prev?.started_at ?? null,
    });
  }
  return byId;
}

function attachSubtreeRollup(node, depth = 0) {
  node.depth = depth;
  let runs = 1;
  let running = (node.state === RunState.running || node.state === 'starting') ? 1 : 0;
  let attention = (node.pending_approval_id || node.start_uncertain === true) ? 1 : 0;
  let failed = node.state === RunState.failed ? 1 : 0;
  let completed = node.state === RunState.completed ? 1 : 0;
  let tokens = runTokens(node);
  let cost = runCost(node);

  node.children.sort((a, b) => String(a.started_at ?? a.created_at ?? '').localeCompare(String(b.started_at ?? b.created_at ?? '')));
  for (const ch of node.children) {
    attachSubtreeRollup(ch, depth + 1);
    runs += ch.subtree_runs;
    running += ch.subtree_running;
    attention += ch.subtree_attention;
    failed += ch.subtree_failed;
    completed += ch.subtree_completed;
    tokens += ch.subtree_tokens;
    cost += ch.subtree_cost_usd;
  }
  node.subtree_runs = runs;
  node.subtree_running = running;
  node.subtree_attention = attention;
  node.subtree_failed = failed;
  node.subtree_completed = completed;
  node.subtree_tokens = tokens;
  node.subtree_cost_usd = roundUsd(cost);
  return node;
}

/** Build cycle-safe parent -> child run tree merging live coordinator & persisted SQLite history with rolled-up metrics. */
export function buildLiveRunTree(principal, input = {}, { coordinator, runLineage, workspaces } = {}) {
  fields(input, ['root_run_id', 'environment_id', 'session_id', 'limit'], []);
  const rootFilter = input.root_run_id ? text(input.root_run_id, 'root_run_id') : '';
  const envFilter = input.environment_id ? text(input.environment_id, 'environment_id') : '';
  const sessionFilter = input.session_id ? text(input.session_id, 'session_id') : '';
  const safeLimit = Math.max(10, Math.min(500, Number(input.limit) || 250));

  const wsNameById = new Map();
  for (const w of workspaces?.list?.(principal, { include_failed: true }) ?? []) {
    if (w?.workspace_id) wsNameById.set(w.workspace_id, w.name || w.workspace_id);
  }

  const unified = collectUnifiedRuns(principal, { coordinator, runLineage, limit: safeLimit });
  const nodes = new Map();
  for (const [runId, r] of unified) {
    nodes.set(runId, {
      ...r,
      workspace_name: wsNameById.get(r.environment_id) ?? r.environment_id ?? '',
      children: [],
    });
  }

  const createsCycle = (childId, parentId) => {
    let cur = parentId;
    const seen = new Set([childId]);
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = nodes.get(cur)?.parent_run_id ?? null;
    }
    return false;
  };

  const roots = [];
  for (const node of nodes.values()) {
    if (node.parent_run_id && nodes.has(node.parent_run_id) && !createsCycle(node.run_id, node.parent_run_id)) {
      nodes.get(node.parent_run_id).children.push(node);
    } else {
      roots.push(node);
    }
  }

  let selectedRoots = rootFilter ? (nodes.has(rootFilter) ? [nodes.get(rootFilter)] : []) : roots;
  for (const rt of selectedRoots) attachSubtreeRollup(rt, 0);

  if (envFilter || sessionFilter) {
    const matchesTree = n => {
      const selfHit = (!envFilter || n.environment_id === envFilter)
        && (!sessionFilter || n.session_id === sessionFilter || n.parent_session_id === sessionFilter);
      return selfHit || n.children.some(matchesTree);
    };
    selectedRoots = selectedRoots.filter(matchesTree);
  }

  selectedRoots.sort((a, b) =>
    (b.subtree_running > 0 ? 1 : 0) - (a.subtree_running > 0 ? 1 : 0)
    || String(b.updated_at ?? b.started_at ?? '').localeCompare(String(a.updated_at ?? a.started_at ?? '')),
  );
  const totalCount = selectedRoots.reduce((acc, r) => acc + r.subtree_runs, 0);
  return { count: totalCount, root_count: selectedRoots.length, roots: selectedRoots };
}

/** Recursively interrupt a parent run and all active descendant sub-agent runs (children first, cycle-safe). */
export async function cancelRunTree(principal, input = {}, { coordinator, runLineage, store } = {}) {
  fields(input, ['run_id', 'op_id', 'reason'], ['run_id']);
  const rootId = text(input.run_id, 'run_id');
  const baseOpId = input.op_id ? text(input.op_id, 'op_id') : `cancel-tree:${Date.now().toString(36)}`;
  const reason = input.reason ? text(input.reason, 'reason') : 'cancel-tree';

  const unified = collectUnifiedRuns(principal, { coordinator, runLineage, limit: 500 });
  requireThat(unified.has(rootId), 'run-not-found', `run ${rootId} not found`);

  const childrenOf = new Map();
  for (const r of unified.values()) {
    if (!r.parent_run_id || !unified.has(r.parent_run_id)) continue;
    if (!childrenOf.has(r.parent_run_id)) childrenOf.set(r.parent_run_id, []);
    childrenOf.get(r.parent_run_id).push(r.run_id);
  }

  // Post-order traversal (deepest children first, then parent) so parent isn't left orphaned by mid-run respawns.
  const visited = new Set();
  const postOrder = [];
  const visit = id => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const cid of (childrenOf.get(id) ?? [])) visit(cid);
    postOrder.push(unified.get(id));
  };
  visit(rootId);

  const cancelled = [];
  const skipped = [];
  const errors = [];
  for (const node of postOrder) {
    if (node.state !== RunState.running && node.state !== 'starting') {
      skipped.push(node.run_id);
      continue;
    }
    try {
      const res = await coordinator.controlAgentRun(principal, {
        op_id: `${baseOpId}:${node.run_id}`.slice(0, 120),
        run_id: node.run_id,
        command: 'interrupt',
        reason,
      });
      if (res?.run?.run_id) runLineage?.recordDispatched?.(principal, res.run);
      cancelled.push(node.run_id);
    } catch (err) {
      if (err?.code === 'run-not-running' || err?.code === 'run-not-found') {
        skipped.push(node.run_id);
      } else {
        errors.push({ run_id: node.run_id, code: err?.code ?? 'interrupt-failed', message: err?.message ?? String(err) });
      }
    }
  }

  store?.audit?.(principal, 'agent.cancel_tree', rootId, errors.length === 0 ? 'cancelled' : 'partial', {
    total_nodes: postOrder.length, cancelled_count: cancelled.length, skipped_count: skipped.length, error_count: errors.length,
  });
  return { root_run_id: rootId, total_nodes: postOrder.length, cancelled, skipped, errors };
}

export async function dispatchRunTreeRpc(method, input, principal, deps) {
  if (method === 'agent.tree') return buildLiveRunTree(principal, input, deps);
  if (method === 'agent.cancel_tree') return cancelRunTree(principal, input, deps);
  throw new StudioError('unknown-method');
}
