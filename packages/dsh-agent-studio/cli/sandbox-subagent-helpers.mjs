// Pure prompt-directive, schema-validation, secret-redaction, slot-tracking & target-resolution helpers for `studio-sandbox`.
import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentBackend, StudioError, requireThat } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { HARNESS_BACKEND_RE } from '../profiles/harness-presets.mjs';
import { auditRpcFailure } from './audit-hygiene.mjs';
import { isUnderAnchorsRoot } from './rpc-validators.mjs';

const structuredSandboxTargetStorage = new AsyncLocalStorage();

/** Validate and normalize out-of-band structured sandbox target routing (CP-CLI-04: never parsed from free-text prompts). */
export function normalizeStructuredSandboxTarget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const ws = raw.workspace ?? raw.environment_id ?? raw.env;
  if (typeof ws === 'string' && ws.trim()) out.workspace = ws.trim();
  if (typeof raw.host === 'string' && raw.host.trim()) out.host = raw.host.trim();
  if (typeof raw.project_id === 'string' && raw.project_id.trim()) out.project_id = raw.project_id.trim();
  if (typeof raw.backend === 'string' && raw.backend.trim()) out.backend = raw.backend.trim();
  if (typeof raw.model === 'string' && raw.model.trim()) out.model = raw.model.trim();
  if (typeof raw.reasoning_effort === 'string' && raw.reasoning_effort.trim()) out.reasoning_effort = raw.reasoning_effort.trim();
  if (raw.timeout_ms !== undefined && raw.timeout_ms !== null && raw.timeout_ms !== '') {
    const n = Number(raw.timeout_ms);
    requireThat(Number.isSafeInteger(n) && n >= MIN_TIMEOUT_MS && n <= MAX_TIMEOUT_MS,
      'invalid-input', `studio-sandbox timeout_ms must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
    out.timeout_ms = n;
  }
  return out;
}

/** Propagate trusted structured target metadata out-of-band to `studio-sandbox` provider via AsyncLocalStorage (CP-CLI-04). */
export function runWithStructuredSandboxTarget(target, fn) {
  return structuredSandboxTargetStorage.run(normalizeStructuredSandboxTarget(target), fn);
}

export function getStructuredSandboxTarget() {
  return structuredSandboxTargetStorage.getStore() ?? null;
}

const BUILTIN_BACKENDS = new Set([
  AgentBackend.claudeCode, AgentBackend.codex, AgentBackend.agy, AgentBackend.opencode,
]);
const ALLOWED_DIRECTIVE_KEYS = new Set([
  'workspace', 'env', 'environment_id', 'host', 'backend', 'model', 'reasoning_effort', 'timeout_ms',
]);
const MAX_DIAGNOSTIC_BYTES = 4096;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 3_600_000;
const ASCII_CONTROL = /[\u0000-\u001f\u007f]/g;

export const COMPREHENSIVE_SECRET_PATTERNS = Object.freeze([
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED]'],
  [/\b(?:sk-[A-Za-z0-9_-]{10,}|sk_[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]'],
  [/((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s/]+(@)/gi, '$1[REDACTED]$2'],
  [/((?:authorization|api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, '$1[REDACTED]'],
]);

/** Redact credentials/tokens/JWTs/PEMs/URL passwords while preserving newlines for assistant output. */
export function redactSubagentText(raw) {
  let out = String(raw ?? '');
  for (const [re, replacement] of COMPREHENSIVE_SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/** Recursively redact all string values inside a decoded JSON structure (non-mutating). */
export function redactStructuredValue(value, depth = 0) {
  if (depth > 32) return value;
  if (typeof value === 'string') return redactSubagentText(value);
  if (Array.isArray(value)) return value.map(v => redactStructuredValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactStructuredValue(v, depth + 1);
    return out;
  }
  return value;
}

/** Redact credentials/tokens and truncate cleanly to <= maxBytes UTF-8 without splitting code points. */
export function redactSubagentDiagnostic(raw, maxBytes = MAX_DIAGNOSTIC_BYTES) {
  const out = redactSubagentText(raw).replace(ASCII_CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (Buffer.byteLength(out, 'utf8') <= maxBytes) return out;
  const suffix = '…';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let len = 0;
  let cut = '';
  for (const ch of out) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (len + bytes > budget) break;
    cut += ch;
    len += bytes;
  }
  return cut + suffix;
}

/**
 * Shared synchronous concurrency slot tracker for Super Agent (`studio_agent_dispatch`, `studio-sandbox`,
 * `studio_verifier_run`, `studio_autopilot_trigger`). Tracks in-flight starts by opKey so parallel bursts
 * cannot race past `maxConcurrentRuns` AND runs already published in `coordinator.runs` are never double-counted.
 */
export function createSuperAgentSlotTracker() {
  const pendingOpKeys = new Set();
  const pendingAnon = new Set();
  return {
    unregisteredCount(coordinator) {
      let n = pendingAnon.size;
      const ops = coordinator?.dispatchOps;
      const runs = coordinator?.runs;
      for (const opKey of pendingOpKeys) {
        const entry = ops instanceof Map ? ops.get(opKey) : null;
        const registeredRunning = Boolean(entry?.run_id && runs instanceof Map && runs.get(entry.run_id)?.state === RunState.running);
        if (!registeredRunning) n += 1;
      }
      return n;
    },
    acquire(opKey = null) {
      if (typeof opKey === 'string' && opKey) {
        if (pendingOpKeys.has(opKey)) return () => {};
        pendingOpKeys.add(opKey);
        return () => { pendingOpKeys.delete(opKey); };
      }
      const tok = Symbol('slot');
      pendingAnon.add(tok);
      return () => { pendingAnon.delete(tok); };
    },
  };
}

/** Defense-in-depth I3 check ensuring studio-sandbox cannot be called from inside a managed workspace session. */
export function assertNotInWorkspaceSession({ acts, parent, router, workingDirectory, anchorsRoot, store, principal }) {
  const deny = () => {
    if (store) auditRpcFailure(store, { method: 'subagent.studio_sandbox', principal, code: 'forbidden-in-workspace-session' });
    throw new StudioError('forbidden-in-workspace-session', 'studio-sandbox subagent cannot be started from inside a managed workspace session');
  };
  if (acts?.current?.() !== undefined) deny();
  const liveCwd = parent?.session ? workingDirectory?.get?.(parent.session) : undefined;
  const headerCwd = parent?.session?.header?.cwd;
  for (const candidate of [liveCwd, headerCwd]) {
    if (typeof candidate !== 'string' || !candidate) continue;
    if (router?.locate?.(candidate) !== undefined || isUnderAnchorsRoot(anchorsRoot, candidate)) deny();
  }
}

/** Extract plain text from dsh ContentBlock[] (fail-closed on unsupported non-text blocks). */
export function extractPromptText(blocks) {
  requireThat(Array.isArray(blocks) && blocks.length > 0, 'invalid-input', 'studio-sandbox prompt must be a non-empty array of text content blocks');
  const parts = [];
  for (const block of blocks) {
    requireThat(block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string',
      'unsupported-input', 'studio-sandbox subagent provider only supports text content blocks');
    parts.push(block.text);
  }
  return parts.join('\n');
}

/**
 * Parse an optional leading `[studio-target: workspace=... host=... backend=... model=... reasoning_effort=... timeout_ms=...]`
 * header and strip it cleanly from the prompt forwarded to the remote coding agent.
 */
export function parseStudioTargetDirective(rawPrompt) {
  const text = String(rawPrompt ?? '');
  const trimmedStart = text.trimStart();
  if (!trimmedStart.startsWith('[studio-target:')) {
    requireThat(trimmedStart.trim().length > 0, 'invalid-input', 'studio-sandbox prompt must be non-empty');
    return { directive: {}, prompt: text };
  }
  const afterPrefix = trimmedStart.slice('[studio-target:'.length);
  let closeIdx = -1;
  let quote = null;
  for (let i = 0; i < afterPrefix.length; i += 1) {
    const ch = afterPrefix[i];
    if (quote) {
      if (ch === '\\' && i + 1 < afterPrefix.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ']') { closeIdx = i; break; }
  }
  requireThat(closeIdx !== -1 && quote === null, 'invalid-input', 'unterminated [studio-target: ...] directive');
  const body = afterPrefix.slice(0, closeIdx).trim();
  const rest = afterPrefix.slice(closeIdx + 1).replace(/^(?:[ \t]*\r?\n|[ \t]+)/, '');
  requireThat(rest.trim().length > 0, 'invalid-input', 'prompt after [studio-target: ...] directive must be non-empty');

  const directive = {};
  const tokenRe = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s\]]+))/g;
  let consumed = '';
  for (const m of body.matchAll(tokenRe)) {
    consumed += m[0];
    const rawKey = m[1];
    requireThat(ALLOWED_DIRECTIVE_KEYS.has(rawKey), 'invalid-input', `unknown studio-target key "${rawKey}"`);
    const key = rawKey === 'env' || rawKey === 'environment_id' ? 'workspace' : rawKey;
    requireThat(!Object.hasOwn(directive, key), 'invalid-input', `duplicate studio-target key "${key}"`);
    const val = (m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1')
      : m[3] !== undefined ? m[3].replace(/\\(.)/g, '$1') : m[4]).trim();
    requireThat(val.length > 0, 'invalid-input', `empty studio-target value for "${rawKey}"`);
    if (key === 'timeout_ms') {
      const n = Number(val);
      requireThat(Number.isSafeInteger(n) && n >= MIN_TIMEOUT_MS && n <= MAX_TIMEOUT_MS,
        'invalid-input', `studio-target timeout_ms must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
      directive.timeout_ms = n;
    } else {
      directive[key] = val;
    }
  }
  const leftover = body.replace(tokenRe, '').trim();
  requireThat(leftover.length === 0 && (body.length === 0 || consumed.length > 0),
    'invalid-input', `malformed [studio-target: ...] syntax near "${leftover.slice(0, 40)}"`);
  return { directive, prompt: rest };
}

export function normalizeSandboxBackend(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const stripped = trimmed.startsWith('studio:') ? trimmed.slice('studio:'.length) : trimmed;
  return stripped === 'claude' ? AgentBackend.claudeCode : stripped;
}

export function assertValidSandboxBackend(backend) {
  const ok = BUILTIN_BACKENDS.has(backend) || HARNESS_BACKEND_RE.test(backend);
  requireThat(ok, 'invalid-backend', `unsupported studio-sandbox backend "${backend}" (supported: claude-code, codex, agy, opencode, harness:<id>; "dsh" runs only in central sessions)`);
  return backend;
}

/** Validate a decoded JSON value against the enforced dsh-tools ObjectJsonSchema subset. */
export function validateJsonSchemaSubset(schema, value, path = 'output') {
  const violations = [];
  const check = (node, val, p) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.oneOf)) {
      const matches = node.oneOf.filter(branch => validateJsonSchemaSubset(branch, val, p).length === 0);
      if (matches.length !== 1) violations.push(`${p} must match exactly one branch of oneOf (matched ${matches.length})`);
      return;
    }
    if (Object.hasOwn(node, 'const') && val !== node.const) { violations.push(`${p} must equal ${JSON.stringify(node.const)}`); return; }
    if (Array.isArray(node.enum) && !node.enum.includes(val)) { violations.push(`${p} must be one of ${JSON.stringify(node.enum)}`); return; }
    switch (node.type) {
      case 'null': if (val !== null) violations.push(`${p} must be null`); return;
      case 'boolean': if (typeof val !== 'boolean') violations.push(`${p} must be a boolean`); return;
      case 'string': if (typeof val !== 'string') violations.push(`${p} must be a string`); return;
      case 'number': if (typeof val !== 'number' || !Number.isFinite(val)) violations.push(`${p} must be a finite number`); return;
      case 'integer': if (typeof val !== 'number' || !Number.isSafeInteger(val)) violations.push(`${p} must be an integer`); return;
      case 'array':
        if (!Array.isArray(val)) { violations.push(`${p} must be an array`); return; }
        if (node.items) val.forEach((item, idx) => check(node.items, item, `${p}[${idx}]`));
        return;
      case 'object': {
        if (!val || typeof val !== 'object' || Array.isArray(val)) { violations.push(`${p} must be an object`); return; }
        const props = node.properties && typeof node.properties === 'object' ? node.properties : {};
        for (const req of Array.isArray(node.required) ? node.required : []) {
          if (!Object.hasOwn(val, req)) violations.push(`${p}.${req} is required`);
        }
        for (const [k, v] of Object.entries(val)) {
          if (Object.hasOwn(props, k)) check(props[k], v, `${p}.${k}`);
          else if (node.additionalProperties === false) violations.push(`${p}.${k} is not allowed`);
        }
        return;
      }
      default: return;
    }
  };
  check(schema, value, path);
  return violations;
}

/** Extract and schema-validate the last fenced JSON object (or whole-text JSON object) emitted by a remote agent. */
export function extractStructuredJsonOutput(text, schema) {
  const candidates = [];
  const fencedJson = [...String(text ?? '').matchAll(/```json\s*([\s\S]*?)```/gi)].map(m => m[1].trim());
  const fencedAny = [...String(text ?? '').matchAll(/```[A-Za-z0-9_-]*\s*([\s\S]*?)```/g)].map(m => m[1].trim());
  for (let i = fencedJson.length - 1; i >= 0; i -= 1) candidates.push(fencedJson[i]);
  for (let i = fencedAny.length - 1; i >= 0; i -= 1) if (!candidates.includes(fencedAny[i])) candidates.push(fencedAny[i]);
  const trimmed = String(text ?? '').trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) candidates.push(trimmed);

  let lastReason = 'no JSON object block found in remote agent output';
  for (const raw of candidates) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch (err) { lastReason = `invalid JSON (${err?.message ?? 'parse error'})`; continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { lastReason = 'structured output root must be a JSON object'; continue; }
    const violations = validateJsonSchemaSubset(schema, parsed);
    if (violations.length === 0) return { ok: true, value: redactStructuredValue(parsed) };
    lastReason = violations.slice(0, 4).join('; ');
  }
  return { ok: false, reason: lastReason };
}

export function resolveSandboxWorkspace({ directive, cwd, workspaces, hosts, router, principal }) {
  const all = workspaces?.list ? workspaces.list(principal) : [];
  const live = all.filter(w => !w.tombstone && w.state !== 'removed');
  const ready = live.filter(w => w.state === 'ready');

  let hostFilterId = null;
  if (directive.host) {
    const allHosts = hosts?.list ? hosts.list(principal) : [];
    const matched = allHosts.filter(h => h.host_id === directive.host || h.name === directive.host);
    requireThat(matched.length === 1, 'host-not-found',
      matched.length === 0 ? `unknown target host "${directive.host}"` : `ambiguous target host "${directive.host}"`);
    hostFilterId = matched[0].host_id;
  }
  if (directive.workspace) {
    const byId = live.find(w => w.workspace_id === directive.workspace);
    const byName = byId ? [byId] : live.filter(w => w.name === directive.workspace && (!hostFilterId || w.host_id === hostFilterId));
    requireThat(byName.length === 1, byName.length === 0 ? 'workspace-not-found' : 'invalid-input',
      byName.length === 0 ? `target workspace "${directive.workspace}" not found` : `multiple workspaces named "${directive.workspace}"; pass workspace_id explicitly`);
    const ws = byName[0];
    if (hostFilterId) requireThat(ws.host_id === hostFilterId, 'invalid-input', `workspace ${ws.workspace_id} is not on host ${directive.host}`);
    requireThat(ws.state === 'ready', ws.error_code || 'workspace-unavailable', `workspace ${ws.workspace_id} is ${ws.state} (not ready)`);
    return ws;
  }
  if (hostFilterId) {
    const onHost = ready.filter(w => w.host_id === hostFilterId);
    requireThat(onHost.length > 0, 'workspace-unavailable', `host "${directive.host}" has no ready workspaces`);
    requireThat(onHost.length === 1, 'invalid-input',
      `host "${directive.host}" has ${onHost.length} ready workspaces (${onHost.map(w => `${w.name}:${w.workspace_id}`).join(', ')}); specify [studio-target: workspace=<id>]`);
    return onHost[0];
  }
  if (typeof cwd === 'string' && cwd) {
    const hit = router?.locate?.(cwd);
    if (hit) {
      const ws = workspaces?.byAnchor?.(principal, hit.anchor);
      requireThat(ws && !ws.tombstone && ws.state !== 'removed', 'workspace-removed', 'workspace was removed');
      requireThat(ws.state === 'ready', ws.error_code || 'workspace-unavailable', `workspace ${ws.workspace_id} is ${ws.state} (not ready)`);
      return ws;
    }
  }
  requireThat(ready.length > 0, 'workspace-unavailable',
    'no ready Agent Studio workspace/sandbox available; create or connect one first via studio_workspace_create');
  requireThat(ready.length === 1, 'invalid-input',
    `multiple ready workspaces exist (${ready.slice(0, 6).map(w => `${w.name}:${w.workspace_id}`).join(', ')}); specify [studio-target: workspace=<id-or-name>] at the start of prompt`);
  return ready[0];
}

export function sanitizeSubagentLabel(raw) {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(ASCII_CONTROL, ' ').trim().slice(0, 200);
  return cleaned || undefined;
}
