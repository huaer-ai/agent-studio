// Super Agent session detection & live fleet telemetry builder for session.cockpit.status.
import { ChannelState, EnvironmentKind, EnvironmentState, HostState } from '../store.mjs';
import { SUPER_AGENT_PRESET_ID } from './super-agent.mjs';

const SUPER_AGENT_CWD_RE = /(?:^|[\\/])super-agent[\\/]?$/;

/** Detect whether a central (non-Studio-workspace) session is running as the Agent Studio Super Agent. */
export function isSuperAgentSession(ctx, sessionId, cwd = '') {
  const liveSess = ctx?.sessions?.get?.(sessionId);
  if (liveSess) {
    const preset = liveSess?.header?.agentPreset ?? liveSess?.agentPreset;
    const agent = liveSess?.header?.agent ?? liveSess?.agent;
    if (preset === SUPER_AGENT_PRESET_ID || agent === 'agent-studio-super-agent') return true;
    try {
      const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
      if (presets?.presetForSession?.(liveSess) === SUPER_AGENT_PRESET_ID) return true;
    } catch (err) {
      ctx?.logger?.debug?.('agent-studio: presetForSession lookup skipped: %s', err?.message ?? err);
    }
  }
  return typeof cwd === 'string' && cwd.length > 0 && SUPER_AGENT_CWD_RE.test(cwd);
}

/** Build a compact, secret-free fleet readiness & USD budget summary for Super Agent's live cockpit dock. */
export function buildSuperAgentFleetOverview(principal, { hosts, workspaces, getSuperAgentStatus }) {
  const hostRows = typeof hosts?.list === 'function' ? hosts.list(principal) : [];
  const hostNameById = new Map();
  let hostsReady = 0;
  for (const h of hostRows) {
    if (!h) continue;
    hostNameById.set(h.host_id, h.name || h.host_id);
    if (h.state === HostState.ready && h.daemon_online !== false) hostsReady += 1;
  }

  const wsRows = typeof workspaces?.list === 'function' ? workspaces.list(principal, { include_failed: false }) : [];
  const connectedWs = [];
  let sandboxesConnected = 0;
  for (const w of wsRows) {
    if (!w || w.tombstone || w.state === EnvironmentState.removed) continue;
    const connected = w.state === EnvironmentState.ready && !w.error_code && w.connection?.state === ChannelState.connected;
    if (connected) {
      connectedWs.push(w);
      if (w.kind === EnvironmentKind.sandbox) sandboxesConnected += 1;
    }
  }

  const sa = typeof getSuperAgentStatus === 'function' ? getSuperAgentStatus(principal) : null;
  return {
    hosts_total: hostRows.length,
    hosts_ready: hostsReady,
    workspaces_total: wsRows.length,
    workspaces_connected: connectedWs.length,
    sandboxes_connected: sandboxesConnected,
    active_runs: sa?.active_runs ?? 0,
    pending_approvals: sa?.pending_approvals ?? 0,
    max_concurrent_runs: sa?.max_concurrent_runs ?? 6,
    fleet_tokens: sa?.fleet_tokens ?? 0,
    fleet_cost_usd: sa?.fleet_cost_usd ?? 0,
    soft_cost_usd: sa?.soft_cost_usd ?? 5,
    hard_cost_usd: sa?.hard_cost_usd ?? 25,
    soft_budget_reached: Boolean(sa?.soft_budget_reached),
    hard_budget_reached: Boolean(sa?.hard_budget_reached),
    workspaces: connectedWs.slice(0, 12).map(w => ({
      workspace_id: w.workspace_id,
      name: w.name,
      kind: w.kind,
      host_name: hostNameById.get(w.host_id) ?? '',
      branch: w.worktree?.branch ?? null,
      dsh_workspace_id: w.dsh_workspace_id ?? null,
    })),
  };
}
