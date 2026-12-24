// Cached per-container CLI probe & sandbox workspace backend projection (prevents blind exit-127 dispatches).
import { randomUUID } from 'node:crypto';
import { StudioError } from '../store.mjs';

const DEFAULT_CLIS = Object.freeze(['claude', 'codex', 'opencode', 'agy']);
const SAFE_BIN_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const OK_TTL_MS = 60_000;
const FAIL_TTL_MS = 8_000;
const MAX_CACHE = 128;

export const BACKEND_CLI_BIN = Object.freeze({
  'claude-code': 'claude',
  claude: 'claude',
  codex: 'codex',
  agy: 'agy',
  opencode: 'opencode',
});

const probeCache = new Map();
const inflightProbes = new Map();

function setBounded(map, key, val) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > MAX_CACHE) map.delete(map.keys().next().value);
}

export function clearSandboxToolsProbeCache(containerId) {
  if (containerId) {
    probeCache.delete(containerId);
    inflightProbes.delete(containerId);
  } else {
    probeCache.clear();
    inflightProbes.clear();
  }
}

export function parseSandboxToolProbeOutput(stdout) {
  const tools = {};
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    const binPath = line.slice(eq + 1).trim();
    if (SAFE_BIN_RE.test(name) && binPath.startsWith('/')) tools[name] = binPath;
  }
  return tools;
}

/**
 * Probe which agent CLI binaries actually exist inside a running sandbox container.
 * Uses a single fast `exec.start` with `container_id` and caches per container_id (60s TTL).
 * Fails open (`probed: false`) on offline/timeout/mock clients so it never falsely blocks healthy runs.
 */
export async function probeSandboxTools(daemonClient, containerId, extraCliNames = [], { force = false, timeoutMs = 3500 } = {}) {
  if (!daemonClient || daemonClient.closed || typeof containerId !== 'string' || !containerId.trim()) {
    return { probed: false, tools: null };
  }
  if (typeof daemonClient.onNotification !== 'function' || (typeof daemonClient.execStart !== 'function' && typeof daemonClient.call !== 'function')) {
    return { probed: false, tools: null };
  }
  const names = [...new Set([...DEFAULT_CLIS, ...(Array.isArray(extraCliNames) ? extraCliNames : [])])]
    .map(n => String(n ?? '').trim())
    .filter(n => SAFE_BIN_RE.test(n))
    .sort();
  const cacheKey = `${containerId}::${names.join(',')}`;
  const nowMs = Date.now();
  const cached = probeCache.get(cacheKey);
  if (!force && cached && nowMs < cached.expiresAt) return cached.result;
  if (!force && inflightProbes.has(cacheKey)) return inflightProbes.get(cacheKey);

  const work = (async () => {
    const execId = `probe-sb-${randomUUID().slice(0, 8)}`;
    const script = `for b in ${names.join(' ')}; do p=$(command -v "$b" 2>/dev/null || true); [ -n "$p" ] && printf '%s=%s\\n' "$b" "$p"; done; true`;
    let out = '';
    let exitCode = null;
    let settled = false;
    await new Promise(resolve => {
      const done = () => { if (settled) return; settled = true; clearTimeout(timer); unsub?.(); resolve(); };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      const unsub = daemonClient.onNotification('exec.event', ev => {
        if (!ev || (ev.id ?? ev.exec_id) !== execId) return;
        if (ev.kind === 'stdout') {
          const b64 = typeof ev.data_b64 === 'string' ? ev.data_b64 : (typeof ev.data?.base64 === 'string' ? ev.data.base64 : '');
          out += b64 ? Buffer.from(b64, 'base64').toString('utf8') : (typeof ev.data?.text === 'string' ? ev.data.text : '');
        } else if (ev.kind === 'exit' || ev.kind === 'exited') {
          exitCode = ev.exit_code ?? ev.data?.exit_code ?? 0;
          done();
        }
      });
      const params = { id: execId, container_id: containerId, argv: ['/bin/sh', '-c', script], cwd: '/workspace' };
      const p = typeof daemonClient.execStart === 'function'
        ? daemonClient.execStart(params, { timeoutMs })
        : daemonClient.call('exec.start', params, { timeoutMs });
      p.catch(() => done());
    });
    const probed = exitCode === 0;
    const result = probed ? { probed: true, tools: parseSandboxToolProbeOutput(out) } : { probed: false, tools: null };
    setBounded(probeCache, cacheKey, { result, expiresAt: Date.now() + (probed ? OK_TTL_MS : FAIL_TTL_MS) });
    return result;
  })();

  inflightProbes.set(cacheKey, work);
  try {
    return await work;
  } finally {
    if (inflightProbes.get(cacheKey) === work) inflightProbes.delete(cacheKey);
  }
}

/**
 * Project a host-scoped Code Agents catalog onto the actual binaries installed inside a sandbox container.
 * DSH Native always stays available because DSH runs centrally and routes tools over the daemon.
 */
export function projectAgentsForSandbox(agents, { sandboxTools, image = null } = {}) {
  if (!Array.isArray(agents) || !sandboxTools?.probed) return Array.isArray(agents) ? agents : [];
  const toolMap = sandboxTools.tools ?? {};
  const availableNames = ['dsh', ...Object.keys(toolMap)];
  return agents.map(ag => {
    if (!ag || ag.id === 'dsh' || !ag.cli_name) {
      return { ...ag, workspace_cli_installed: true, workspace_cli_missing: false };
    }
    const installed = Boolean(toolMap[ag.cli_name]);
    return {
      ...ag,
      cli_installed: installed,
      workspace_cli_installed: installed,
      workspace_cli_missing: !installed,
      workspace_image: image ?? null,
      sandbox_available_clis: availableNames,
      ready: installed && Boolean(ag.ready),
    };
  });
}

export function formatSandboxCliMissingError({ backend, cliName, image, availableBackends = ['DSH Native'] }) {
  const imgPart = image ? ` (${image})` : '';
  const availText = availableBackends.length > 0 ? availableBackends.join(', ') : 'DSH Native';
  return `CLI "${cliName}" for backend "${backend}" is not installed inside this sandbox container${imgPart}. Available in this sandbox: ${availText}.`;
}

/**
 * Pre-dispatch / pre-switch guard: if sandbox container tools were probed and the target CLI is absent,
 * fail fast with a clear actionable error instead of spawning a doomed `docker exec` exiting 127.
 */
export async function assertSandboxBackendInstalled({ daemonClient, containerId, image = null, backend, cliName = null }) {
  const bin = cliName || BACKEND_CLI_BIN[backend] || null;
  if (!bin || !containerId) return;
  const probe = await probeSandboxTools(daemonClient, containerId, [bin]);
  if (!probe.probed) return;
  if (probe.tools?.[bin]) return;
  const available = ['DSH Native'];
  for (const [bId, bCli] of [['claude-code', 'claude'], ['codex', 'codex'], ['opencode', 'opencode'], ['agy', 'agy']]) {
    if (probe.tools?.[bCli]) available.push(`${bId} (${bCli})`);
  }
  throw new StudioError('sandbox-cli-not-installed', formatSandboxCliMissingError({
    backend, cliName: bin, image, availableBackends: available,
  }));
}

/**
 * When opening a brand-new sandbox session (no explicit saved default and no prior runs),
 * automatically adapt the default backend/model if the host-level default CLI is absent inside
 * this sandbox container (e.g. an opencode-only sandbox image shouldn't default to missing claude-code).
 */
export function adaptDefaultPolicyForSandbox(sessionPolicy, projectedAgents, { bindings = {}, hasExplicitDefault = false, hasRuns = false } = {}) {
  if (!sessionPolicy || hasExplicitDefault || hasRuns || !Array.isArray(projectedAgents) || projectedAgents.length === 0) {
    return sessionPolicy;
  }
  const cur = projectedAgents.find(a => a && a.id === sessionPolicy.backend);
  if (!cur || !cur.workspace_cli_missing) return sessionPolicy;

  const isUsableModel = (ag, m) => {
    if (!m?.id) return false;
    const agyOk = ag.id === 'agy' && Boolean(ag.hosts?.some(x => x.agy_sandbox_token_support));
    if (m.source === 'subscription' && !['claude-code', 'codex'].includes(ag.id) && !agyOk) return false;
    return true;
  };
  const isApiModel = m => m && m.configured !== false && (m.source === 'dsh' || m.source === 'profile');
  const wantedModel = String(sessionPolicy.model ?? '').trim();
  const findExactModel = ag => {
    if (!wantedModel) return null;
    const models = (ag?.models ?? []).filter(m => isUsableModel(ag, m));
    return models.find(m => m.dsh_model === wantedModel || m.id === wantedModel || m.qualified_id === wantedModel) ?? null;
  };
  const pickModelFor = ag => {
    const models = (ag?.models ?? []).filter(m => isUsableModel(ag, m));
    if (models.length === 0) return null;
    const same = findExactModel(ag);
    if (same) return same;
    const bound = bindings?.[ag.id]?.model;
    if (bound) {
      const exact = models.find(m => m.dsh_model === bound || m.id === bound || m.id.endsWith(`/${bound}`));
      if (exact) return exact;
    }
    return models.find(isApiModel)
      ?? models.find(m => m.configured !== false && m.source !== 'free' && m.source !== 'builtin')
      ?? models.find(m => m.configured !== false)
      ?? models[0];
  };

  const candidates = projectedAgents.filter(a => a && a.id !== 'dsh' && !a.workspace_cli_missing && a.ready);
  const rankAgent = ag => {
    if (findExactModel(ag)) return 0;
    if (bindings?.[ag.id]?.model) return 1;
    if ((ag.models ?? []).some(m => isUsableModel(ag, m) && isApiModel(m))) return 2;
    return 3;
  };
  const ordered = [
    ...[...candidates].sort((a, b) => rankAgent(a) - rankAgent(b)),
    ...projectedAgents.filter(a => a && a.id === 'dsh'),
  ];
  for (const ag of ordered) {
    const picked = pickModelFor(ag);
    if (!picked) continue;
    const nextProvider = ag.id === 'dsh'
      ? (picked.dsh_provider || picked.route || '')
      : (ag.dsh_provider || `studio:${ag.id}`);
    const boundEffort = bindings?.[ag.id]?.reasoningEffort || '';
    const effort = (boundEffort && Array.isArray(picked.reasoningEfforts) && picked.reasoningEfforts.includes(boundEffort))
      ? boundEffort : '';
    return {
      ...sessionPolicy,
      backend: ag.id,
      ...(nextProvider ? { dsh_provider: nextProvider } : {}),
      model: picked.dsh_model || picked.id,
      reasoning_effort: effort,
      auto_adapted_for_sandbox: true,
    };
  }
  return sessionPolicy;
}

/** Bridge lifecycle hooks persisting every interactive DshLlmBridgeAdapter run & event to Schema-19 RunJournal. */
export function createBridgeRunLifecycleHooks({ runLineage, principal, environmentId }) {
  if (!runLineage) return {};
  return {
    onRunRegistered: runId => { if (runId) runLineage.trackRun(runId, principal, environmentId); },
    onRunDispatched: run => { if (run?.run_id) runLineage.recordDispatched(principal, run, null); },
    onRunObserved: (run, events) => {
      if (run?.run_id) runLineage.recordDispatched(principal, run, null);
      if (run?.run_id && Array.isArray(events)) {
        for (const ev of events) runLineage.recordEvent(run.run_id, ev);
      }
    },
  };
}
