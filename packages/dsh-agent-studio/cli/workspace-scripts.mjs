// v1.8 Workspace Live Port Auto-Discovery, Project Script Detection, Custom Saved Scripts & Bounded Script Runner.
// Uses router.serving(anchor).subprocess so discovery and execution honor both bare-host and --network none Docker sandboxes.
import { ChannelState, EnvironmentState, StudioError, id, requireThat, text } from '../store.mjs';

const BLOCKED_BRIDGE_PORT = 18080;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_CONCURRENT_PER_WS = 4;
const MAX_WORKTREE_SETUP_HOOKS = 2;
const MAX_SAVED_SCRIPTS = 24;
const PORT_URL_RE = /(?:https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])|listening(?:\s+on)?(?:\s+port)?(?:\s+[\w.:-]+)?):(\d{4,5})\b/i;

function inferPreviewPort(name, command) {
  const s = `${name} ${command}`.toLowerCase();
  const explicit = /(?:--port|-p|PORT=)\s*=?\s*(\d{4,5})\b/.exec(command);
  if (explicit) {
    const p = Number(explicit[1]);
    if (p >= MIN_PORT && p <= MAX_PORT && p !== BLOCKED_BRIDGE_PORT) return p;
  }
  if (/\bvite\b/.test(s)) return 5173;
  if (/\bastro\b/.test(s)) return 4321;
  if (/\b(next|react-scripts|nuxt|remix|storybook)\b/.test(s)) return 3000;
  if (/\b(uvicorn|fastapi|gunicorn|manage\.py\s+runserver|flask)\b/.test(s)) return 8000;
  if (/\b(webpack|vue-cli-service|http\.server)\b/.test(s)) return 8080;
  return null;
}

/** Parse Linux /proc/net/tcp and /proc/net/tcp6 tables for LISTEN (0A) sockets in [1024..65535] excluding 18080. */
export function parseProcNetTcp(raw) {
  const ports = new Set();
  for (const line of String(raw ?? '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4 || !/^\d+:$/.test(parts[0])) continue;
    if (parts[3].toUpperCase() !== '0A') continue; // 0A = TCP_LISTEN
    const colon = parts[1].lastIndexOf(':');
    if (colon < 0) continue;
    const port = Number.parseInt(parts[1].slice(colon + 1), 16);
    if (Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT && port !== BLOCKED_BRIDGE_PORT) {
      ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/** Parse `ss -tlnpH` output into Map<port, processName> for human-friendly port badges. */
export function parseSsListening(raw) {
  const byPort = new Map();
  for (const line of String(raw ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    const localAddr = cols[3] ?? '';
    const m = /:(\d{4,5})$/.exec(localAddr);
    if (!m) continue;
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT || port === BLOCKED_BRIDGE_PORT) continue;
    const procM = /users:\(\("([^"]+)"/.exec(trimmed);
    const proc = procM ? procM[1].slice(0, 32) : '';
    if (!byPort.has(port) || (proc && !byPort.get(port))) byPort.set(port, proc);
  }
  return byPort;
}

async function runBoundedShell(entry, script, { timeoutMs = 4500, maxBytes = 64 * 1024, signal } = {}) {
  const limit = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  combined.throwIfAborted();
  const handle = entry.subprocess.spawn({
    argv: ['/bin/sh', '-c', script],
    cwd: entry.root,
    stdio: { stdin: 'ignore', stdout: { maxBytes }, stderr: { maxBytes: 8192 } },
    graceMs: 1000,
    signal: combined,
  });
  const outcome = await handle.done;
  const out = handle.collected?.stdout?.readFrom?.(0)?.text ?? '';
  return { exitCode: outcome?.exitCode ?? -1, stdout: out };
}

const IGNORED_PROCS = /^(?:agent-studio-da|sshd|systemd|dockerd|containerd|cupsd|avahi|dnsmasq|rpcbind|tailscaled|zerotier|MainThread)/i;

function portRank(item, scriptPorts) {
  if (scriptPorts?.has(item.port)) return 0;
  if (item.process) return 1;
  if ((item.port >= 3000 && item.port <= 3999) || (item.port >= 4000 && item.port <= 5999) || (item.port >= 8000 && item.port <= 8999)) return 2;
  return 3;
}

/** Discover live listening TCP ports inside the workspace environment (bare-host or sandbox), ranked dev-first. */
export async function discoverWorkspacePorts(entry, { workspaceId = '', runner = null, signal } = {}) {
  const res = await runBoundedShell(
    entry,
    'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null || true; printf "\\n---SS---\\n"; ss -tlnpH 2>/dev/null || true',
    { timeoutMs: 4000, maxBytes: 64 * 1024, signal },
  );
  const [procPart, ssPart = ''] = String(res.stdout ?? '').split('---SS---');
  const procPorts = parseProcNetTcp(procPart);
  const ssMap = parseSsListening(ssPart);
  const scriptPorts = new Set(
    (runner && workspaceId ? runner.list(workspaceId) : [])
      .filter(r => r.state === 'running' && Number.isInteger(r.preview_port))
      .map(r => r.preview_port),
  );
  const all = new Set([...procPorts, ...ssMap.keys()]);
  const items = [];
  for (const port of all) {
    const proc = ssMap.get(port) ?? '';
    if (proc && IGNORED_PROCS.test(proc)) continue;
    const item = { port, address: '127.0.0.1', process: proc, from_script: scriptPorts.has(port) };
    item.rank = portRank(item, scriptPorts);
    items.push(item);
  }
  return items
    .sort((a, b) => (a.rank - b.rank) || (a.port - b.port))
    .map(({ port, address, process, from_script }) => ({ port, address, process, ...(from_script ? { from_script: true } : {}) }));
}

/** Parse detected project scripts from manifest file contents (pure function, easy to test). */
export function parseProjectManifests({ packageJson = '', makefile = '', pyproject = '', cargoToml = '' } = {}) {
  const scripts = [];
  if (packageJson) {
    try {
      const pkg = JSON.parse(packageJson);
      if (pkg?.scripts && typeof pkg.scripts === 'object') {
        const ordered = Object.entries(pkg.scripts).slice(0, 16);
        for (const [name, cmd] of ordered) {
          if (typeof cmd !== 'string' || !cmd.trim()) continue;
          scripts.push({
            id: `pkg:${name}`,
            name,
            command: `npm run ${name}`,
            raw_command: cmd.trim(),
            source: 'package.json',
            preview_port: inferPreviewPort(name, cmd),
          });
        }
      }
    } catch { /* ignore invalid package.json */ }
  }
  if (makefile) {
    const seen = new Set();
    for (const line of makefile.split('\n')) {
      const m = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,31}):(?!=)/.exec(line);
      if (!m) continue;
      const target = m[1];
      if (target.startsWith('.') || seen.has(target)) continue;
      if (/^(dev|start|run|serve|test|check|lint|build|fmt|format|clean|install|setup)$/i.test(target)) {
        seen.add(target);
        scripts.push({
          id: `make:${target}`,
          name: `make ${target}`,
          command: `make ${target}`,
          raw_command: `make ${target}`,
          source: 'Makefile',
          preview_port: /^(dev|start|run|serve)$/i.test(target) ? 8080 : null,
        });
      }
    }
  }
  if (pyproject) {
    if (/pytest/i.test(pyproject)) {
      scripts.push({ id: 'py:pytest', name: 'pytest', command: 'pytest', raw_command: 'pytest', source: 'pyproject.toml', preview_port: null });
    }
    if (/uvicorn|fastapi/i.test(pyproject)) {
      scripts.push({ id: 'py:dev', name: 'uvicorn', command: 'uvicorn main:app --reload', raw_command: 'uvicorn main:app --reload', source: 'pyproject.toml', preview_port: 8000 });
    }
  }
  if (cargoToml) {
    scripts.push(
      { id: 'cargo:test', name: 'cargo test', command: 'cargo test', raw_command: 'cargo test', source: 'Cargo.toml', preview_port: null },
      { id: 'cargo:check', name: 'cargo check', command: 'cargo check', raw_command: 'cargo check', source: 'Cargo.toml', preview_port: null },
    );
  }
  return scripts;
}

/** Auto-detect project scripts inside workspace root using a single bounded read probe. */
export async function discoverProjectScripts(entry, { signal } = {}) {
  const probe = [
    'for f in package.json Makefile pyproject.toml Cargo.toml; do',
    '  printf "\\n===FILE:%s===\\n" "$f";',
    '  [ -f "$f" ] && head -c 16384 "$f" 2>/dev/null || true;',
    'done',
  ].join(' ');
  const res = await runBoundedShell(entry, probe, { timeoutMs: 4000, maxBytes: 72 * 1024, signal });
  const sections = {};
  const re = /===FILE:([^=]+)===\n([\s\S]*?)(?=\n===FILE:|$)/g;
  let m;
  while ((m = re.exec(res.stdout ?? '')) !== null) sections[m[1]] = m[2].trim();
  return parseProjectManifests({
    packageJson: sections['package.json'] ?? '',
    makefile: sections.Makefile ?? '',
    pyproject: sections['pyproject.toml'] ?? '',
    cargoToml: sections['Cargo.toml'] ?? '',
  });
}

function kvKey(workspaceId) { return `workspace_scripts:${workspaceId}`; }

export function loadSavedScripts(store, workspaceId) {
  if (!store?.db || !workspaceId) return [];
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(kvKey(workspaceId));
    const parsed = row?.value ? JSON.parse(row.value) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn('agent-studio: loadSavedScripts skipped:', err?.message ?? err);
    return [];
  }
}

const stripTrailingSlash = p => String(p ?? '').replace(/\/+$/, '');

/** Locate the parent repo workspace for a managed Git worktree / sandbox clone on the same host. */
export function findParentWorkspace(principal, ws, workspaces) {
  const parentRoot = stripTrailingSlash(ws?.worktree?.parent_repo_root);
  if (!parentRoot || !workspaces?.list) return null;
  const list = workspaces.list(principal, { host_id: ws.host_id, include_failed: true }) ?? [];
  return list.find(cand => cand.workspace_id !== ws.workspace_id && !cand.worktree && stripTrailingSlash(cand.remote_root) === parentRoot)
    ?? list.find(cand => cand.workspace_id !== ws.workspace_id && stripTrailingSlash(cand.remote_root) === parentRoot)
    ?? null;
}

/** Merge workspace's own saved scripts with parent repo saved scripts inherited by managed worktrees. */
export function loadEffectiveSavedScripts(store, ws, { workspaces, principal } = {}) {
  const own = loadSavedScripts(store, ws?.workspace_id);
  if (!ws?.worktree || !workspaces) return own;
  const parent = findParentWorkspace(principal, ws, workspaces);
  if (!parent) return own;
  const ownIds = new Set(own.map(s => s.id));
  const ownNames = new Set(own.map(s => String(s.name ?? '').toLowerCase()));
  const inherited = loadSavedScripts(store, parent.workspace_id)
    .filter(s => !ownIds.has(s.id) && !ownNames.has(String(s.name ?? '').toLowerCase()))
    .map(s => ({ ...s, inherited: true, inherited_from: parent.workspace_id }));
  return [...own, ...inherited];
}

/** Automatically execute up to 2 saved `run_on_worktree` setup scripts inside a newly created worktree. */
export function triggerWorktreeSetupHooks(principal, createdWs, { store, workspaces, router, runner = sharedScriptRunner } = {}) {
  if (!createdWs?.worktree || !store?.db || !router?.serving) return [];
  if (createdWs.state !== EnvironmentState.ready || createdWs.connection?.state !== ChannelState.connected) return [];
  const hooks = loadEffectiveSavedScripts(store, createdWs, { workspaces, principal })
    .filter(s => s?.run_on_worktree === true && typeof s.command === 'string' && s.command.trim().length > 0)
    .slice(0, MAX_WORKTREE_SETUP_HOOKS);
  if (hooks.length === 0) return [];
  let entry;
  try { entry = router.serving(createdWs.anchor_path); }
  catch (err) { console.warn('agent-studio: worktree setup hook serving lookup skipped:', err?.message ?? err); return []; }
  if (!entry?.subprocess) return [];
  const started = [];
  for (const sc of hooks) {
    try {
      const run = runner.start(entry, {
        workspace_id: createdWs.workspace_id,
        script_id: sc.id,
        name: sc.name,
        command: sc.command,
        preview_port: sc.preview_port ?? null,
        trigger: 'worktree_setup',
      });
      started.push(run);
      store.audit?.(principal, 'worktree.setup_hook', createdWs.workspace_id, 'started', { script_id: sc.id, name: sc.name, run_id: run.run_id });
    } catch (err) {
      console.warn('agent-studio: worktree setup hook start skipped (%s): %s', sc.name, err?.message ?? err);
    }
  }
  return started;
}

export function saveWorkspaceScript(store, workspaceId, input) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'store database unavailable');
  const name = text(input.name, 'name', 64);
  const command = text(input.command, 'command', 1000);
  const previewPort = input.preview_port === undefined || input.preview_port === null || input.preview_port === ''
    ? inferPreviewPort(name, command)
    : Number(input.preview_port);
  if (previewPort !== null) {
    requireThat(
      Number.isInteger(previewPort) && previewPort >= MIN_PORT && previewPort <= MAX_PORT && previewPort !== BLOCKED_BRIDGE_PORT,
      'invalid-input', 'preview_port must be 1024-65535 (excluding 18080)',
    );
  }
  const existing = loadSavedScripts(store, workspaceId);
  const scriptId = input.id ? text(input.id, 'id', 64) : id('scr');
  const entry = {
    id: scriptId,
    name,
    command,
    raw_command: command,
    source: 'saved',
    preview_port: previewPort,
    run_on_worktree: input.run_on_worktree === true,
  };
  const next = [entry, ...existing.filter(x => x.id !== scriptId)].slice(0, MAX_SAVED_SCRIPTS);
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(kvKey(workspaceId), JSON.stringify(next));
  return entry;
}

export function removeWorkspaceScript(store, workspaceId, scriptId) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'store database unavailable');
  const existing = loadSavedScripts(store, workspaceId);
  const next = existing.filter(x => x.id !== scriptId);
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(kvKey(workspaceId), JSON.stringify(next));
  return { removed: next.length !== existing.length, scripts: next };
}

function appendBounded(current, chunk) {
  const next = current + chunk;
  if (Buffer.byteLength(next, 'utf8') <= MAX_OUTPUT_BYTES) return next;
  return next.slice(-MAX_OUTPUT_BYTES);
}

/** In-memory process manager for workspace scripts (per-process, bounded ring buffer, clean stop). */
export class WorkspaceScriptRunner {
  constructor() { this.runs = new Map(); }

  #view(rec) {
    return {
      run_id: rec.run_id,
      workspace_id: rec.workspace_id,
      script_id: rec.script_id,
      name: rec.name,
      command: rec.command,
      trigger: rec.trigger ?? 'manual',
      state: rec.state,
      exit_code: rec.exit_code,
      preview_port: rec.detected_port ?? rec.preview_port ?? null,
      started_at: rec.started_at,
      ended_at: rec.ended_at,
      output: rec.output,
    };
  }

  list(workspaceId) {
    const out = [];
    for (const rec of this.runs.values()) {
      if (!workspaceId || rec.workspace_id === workspaceId) out.push(this.#view(rec));
    }
    return out.sort((a, b) => b.started_at.localeCompare(a.started_at)).slice(0, 12);
  }

  get(runId) {
    const rec = this.runs.get(runId);
    requireThat(Boolean(rec), 'script-run-not-found', `script run ${runId} not found`);
    return this.#view(rec);
  }

  start(entry, { workspace_id, script_id = '', name, command, preview_port = null, trigger = 'manual' }) {
    const activeCount = [...this.runs.values()].filter(r => r.workspace_id === workspace_id && r.state === 'running').length;
    requireThat(activeCount < MAX_CONCURRENT_PER_WS, 'script-quota-exceeded', `at most ${MAX_CONCURRENT_PER_WS} running scripts per workspace`);
    const runId = id('srun');
    const ctrl = new AbortController();
    const rec = {
      run_id: runId, workspace_id, script_id, name, command, trigger, state: 'running', exit_code: null,
      preview_port: preview_port ?? inferPreviewPort(name, command), detected_port: null,
      started_at: new Date().toISOString(), ended_at: null, output: '', ctrl, handle: null,
    };
    const handle = entry.subprocess.spawn({
      argv: ['/bin/sh', '-c', command],
      cwd: entry.root,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 1500,
      signal: ctrl.signal,
    });
    rec.handle = handle;
    const onChunk = chunk => {
      const s = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
      rec.output = appendBounded(rec.output, s);
      if (!rec.detected_port) {
        const pm = PORT_URL_RE.exec(s);
        if (pm) {
          const p = Number(pm[1]);
          if (p >= MIN_PORT && p <= MAX_PORT && p !== BLOCKED_BRIDGE_PORT) rec.detected_port = p;
        }
      }
    };
    handle.stdout?.on?.('data', onChunk);
    handle.stderr?.on?.('data', onChunk);
    rec.donePromise = Promise.resolve(handle.done).then(outcome => {
      if (rec.state === 'running') rec.state = 'exited';
      rec.exit_code = outcome?.exitCode ?? null;
      rec.ended_at = new Date().toISOString();
      return this.#view(rec);
    }, err => {
      if (rec.state === 'running') rec.state = 'stopped';
      rec.output = appendBounded(rec.output, `\n[${err?.message ?? 'stopped'}]\n`);
      rec.ended_at = new Date().toISOString();
      return this.#view(rec);
    });
    this.runs.set(runId, rec);
    // Keep map bounded to 40 total entries by pruning oldest finished runs.
    if (this.runs.size > 40) {
      for (const [k, v] of this.runs) {
        if (v.state !== 'running') { this.runs.delete(k); if (this.runs.size <= 32) break; }
      }
    }
    return this.#view(rec);
  }

  stop(runId) {
    const rec = this.runs.get(runId);
    requireThat(Boolean(rec), 'script-run-not-found', `script run ${runId} not found`);
    if (rec.state === 'running') {
      rec.state = 'stopped';
      rec.ended_at = new Date().toISOString();
      try { rec.handle?.terminate?.(); } catch { /* ignore */ }
      try { rec.ctrl.abort(); } catch { /* ignore */ }
    }
    return this.#view(rec);
  }

  /** Wait reactively until all named script runs settle or timeout/abort fires (zero busy polling). */
  async waitForRuns(runIds = [], { timeoutMs = 45_000, signal } = {}) {
    const ids = [...new Set((Array.isArray(runIds) ? runIds : []).filter(r => typeof r === 'string' && r))];
    const pending = ids.map(rid => this.runs.get(rid)).filter(r => r && r.state === 'running' && r.donePromise);
    if (pending.length > 0 && !signal?.aborted) {
      let timer = null;
      const race = [Promise.all(pending.map(r => r.donePromise)), new Promise(res => { timer = setTimeout(res, Math.max(100, Math.min(timeoutMs, 180_000))); })];
      if (signal) race.push(new Promise(res => { signal.addEventListener?.('abort', res, { once: true }); }));
      try { await Promise.race(race); } finally { if (timer) clearTimeout(timer); }
    }
    const runs = ids.map(rid => this.runs.get(rid)).filter(Boolean).map(r => this.#view(r));
    return { runs, all_settled: runs.every(r => r.state !== 'running'), failed: runs.filter(r => r.state === 'exited' && r.exit_code !== 0) };
  }

  stopWorkspace(workspaceId) {
    for (const [id, rec] of this.runs) if (rec.workspace_id === workspaceId && rec.state === 'running') this.stop(id);
  }

  dispose() {
    for (const [id, rec] of this.runs) if (rec.state === 'running') this.stop(id);
    this.runs.clear();
  }
}

export const sharedScriptRunner = new WorkspaceScriptRunner();

export function resolveServingWorkspace(principal, workspaceId, { workspaces, router }) {
  const ws = workspaces.get(principal, workspaceId);
  requireThat(
    ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected,
    'environment-unavailable',
    'workspace must be connected first',
  );
  const entry = router.serving(ws.anchor_path);
  return { ws, entry };
}
