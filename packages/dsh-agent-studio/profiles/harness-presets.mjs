// Phase D · M8 Declarative ACP/CLI Harness presets, Profile validator, and wire descriptor resolver.
// Allows zero-code integration of Grok Build, Muse Code, Cursor CLI, Kimi CLI, Pi, and custom CLIs
// under the same --network none + container-external Egress Gateway boundary (I2, I10).
import { StudioError, fields, requireThat } from '../store.mjs';

export const HARNESS_ID_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
export const HARNESS_BACKEND_RE = /^harness:[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
export const HARNESS_PROTOCOLS = Object.freeze(['acp', 'ndjson', 'text']);
export const HARNESS_PROMPT_MODES = Object.freeze(['acp', 'arg', 'stdin', 'interactive']);
const BUILTIN_NAMES = new Set(['dsh', 'claude', 'claude-code', 'codex', 'agy', 'opencode']);
const SAFE_EXE_BARE = /^[A-Za-z0-9._+-]{1,128}$/;
const SAFE_EXE_ABS = /^\/[A-Za-z0-9._/+@-]{1,127}$/;
const SAFE_FLAG = /^-[A-Za-z0-9_-]{1,63}$/;
const MAX_HARNESSES = 16;
const MAX_ARGS = 32;
const MAX_ARG_LEN = 512;

export const HARNESS_PRESETS = Object.freeze({
  'grok-build': Object.freeze({
    id: 'grok-build',
    description: 'xAI Grok Build / Grok CLI (NDJSON streaming)',
    protocol: 'ndjson',
    executable: 'grok',
    args: Object.freeze(['--output-format', 'stream-json']),
    print_args: Object.freeze(['-p', '--output-format', 'stream-json']),
    model_flag: '--model',
    prompt_mode: 'arg',
    recommended_egress: Object.freeze(['api.x.ai']),
  }),
  'muse-code': Object.freeze({
    id: 'muse-code',
    description: 'Muse Code Agent (native ACP stdio JSON-RPC)',
    protocol: 'acp',
    executable: 'muse',
    args: Object.freeze(['acp']),
    prompt_mode: 'acp',
    recommended_egress: Object.freeze([]),
  }),
  'cursor-cli': Object.freeze({
    id: 'cursor-cli',
    description: 'Cursor Agent CLI (NDJSON streaming)',
    protocol: 'ndjson',
    executable: 'cursor-agent',
    args: Object.freeze(['--output-format', 'stream-json']),
    print_args: Object.freeze(['-p', '--output-format', 'stream-json']),
    model_flag: '--model',
    prompt_mode: 'arg',
    recommended_egress: Object.freeze(['api2.cursor.sh']),
  }),
  'kimi-cli': Object.freeze({
    id: 'kimi-cli',
    description: 'Kimi Code CLI (native ACP stdio JSON-RPC)',
    protocol: 'acp',
    executable: 'kimi',
    args: Object.freeze(['--acp']),
    prompt_mode: 'acp',
    recommended_egress: Object.freeze(['api.moonshot.cn', 'api.moonshot.ai']),
  }),
  'pi-cli': Object.freeze({
    id: 'pi-cli',
    description: 'Pi Coding Agent CLI (NDJSON JSON mode)',
    protocol: 'ndjson',
    executable: 'pi',
    args: Object.freeze(['--mode', 'json']),
    print_args: Object.freeze(['--mode', 'json', '-p']),
    model_flag: '--model',
    session_flag: '--session',
    prompt_mode: 'arg',
    recommended_egress: Object.freeze([]),
  }),
});

export function isValidHarnessExecutable(exe) {
  if (typeof exe !== 'string' || exe.length === 0 || exe.length > 128 || exe.startsWith('-')) return false;
  if (exe.includes('/')) {
    if (!SAFE_EXE_ABS.test(exe)) return false;
    const parts = exe.split('/');
    if (parts.some(p => p === '.' || p === '..')) return false;
    return !exe.includes('//');
  }
  return SAFE_EXE_BARE.test(exe) && exe !== '.' && exe !== '..';
}

function normalizeArgArray(raw, label, checkPlainString) {
  if (raw === undefined) return undefined;
  requireThat(Array.isArray(raw) && raw.length <= MAX_ARGS, 'invalid-profile', `${label} must be an array of at most ${MAX_ARGS} args`);
  return raw.map((item, idx) => {
    checkPlainString(item, `${label}[${idx}]`, MAX_ARG_LEN);
    return item;
  });
}

function normalizeOptionalFlag(raw, label) {
  if (raw === undefined || raw === '') return undefined;
  requireThat(typeof raw === 'string' && SAFE_FLAG.test(raw), 'invalid-profile', `${label} must be a valid CLI flag like --model`);
  return raw;
}

/** Validate and normalize Profile `harnesses` map (I2 zero plaintext secrets, zero shell injection). */
export function normalizeHarnesses(harnesses, { checkPlainString, normalizeEnvAndCreds }) {
  requireThat(harnesses !== null && typeof harnesses === 'object' && !Array.isArray(harnesses), 'invalid-profile', 'harnesses must be an object');
  const keys = Object.keys(harnesses);
  requireThat(keys.length <= MAX_HARNESSES, 'invalid-profile', `at most ${MAX_HARNESSES} harnesses per profile`);
  const out = {};
  for (const id of keys) {
    requireThat(HARNESS_ID_RE.test(id) && !BUILTIN_NAMES.has(id), 'invalid-profile', `invalid harness id: ${id.slice(0, 40)}`);
    const raw = harnesses[id];
    fields(raw, [
      'protocol', 'executable', 'args', 'print_args', 'model_flag', 'effort_flag',
      'session_flag', 'prompt_flag', 'prompt_mode', 'env', 'credentials', 'description',
    ], ['protocol', 'executable']);
    requireThat(HARNESS_PROTOCOLS.includes(raw.protocol), 'invalid-profile', `harnesses.${id}.protocol must be one of ${HARNESS_PROTOCOLS.join(', ')}`);
    requireThat(isValidHarnessExecutable(raw.executable), 'invalid-profile', `harnesses.${id}.executable is unsafe or invalid`);
    const entry = { protocol: raw.protocol, executable: raw.executable };
    const args = normalizeArgArray(raw.args, `harnesses.${id}.args`, checkPlainString);
    if (args) entry.args = args;
    const printArgs = normalizeArgArray(raw.print_args, `harnesses.${id}.print_args`, checkPlainString);
    if (printArgs) entry.print_args = printArgs;
    for (const key of ['model_flag', 'effort_flag', 'session_flag', 'prompt_flag']) {
      const fl = normalizeOptionalFlag(raw[key], `harnesses.${id}.${key}`);
      if (fl) entry[key] = fl;
    }
    if (raw.prompt_mode !== undefined) {
      requireThat(HARNESS_PROMPT_MODES.includes(raw.prompt_mode), 'invalid-profile', `harnesses.${id}.prompt_mode invalid`);
      entry.prompt_mode = raw.prompt_mode;
    }
    if (raw.description !== undefined) {
      checkPlainString(raw.description, `harnesses.${id}.description`, 240);
      entry.description = raw.description;
    }
    if (raw.env !== undefined || raw.credentials !== undefined) {
      const { env, credentials } = normalizeEnvAndCreds(`harnesses.${id}`, raw.env ?? {}, raw.credentials ?? {});
      if (Object.keys(env).length > 0) entry.env = env;
      if (Object.keys(credentials).length > 0) entry.credentials = credentials;
    }
    out[id] = entry;
  }
  return out;
}

/** Convert a normalized Profile or preset harness entry to the exact wire HarnessSpec for Go Host Daemon. */
export function toWireHarnessSpec(id, spec) {
  return {
    id,
    protocol: spec.protocol,
    executable: spec.executable,
    ...(Array.isArray(spec.args) && spec.args.length > 0 ? { args: [...spec.args] } : {}),
    ...(Array.isArray(spec.print_args) && spec.print_args.length > 0 ? { print_args: [...spec.print_args] } : {}),
    ...(spec.model_flag ? { model_flag: spec.model_flag } : {}),
    ...(spec.effort_flag ? { effort_flag: spec.effort_flag } : {}),
    ...(spec.session_flag ? { session_flag: spec.session_flag } : {}),
    ...(spec.prompt_flag ? { prompt_flag: spec.prompt_flag } : {}),
    ...(spec.prompt_mode ? { prompt_mode: spec.prompt_mode } : {}),
    ...(spec.env && Object.keys(spec.env).length > 0 ? { env: { ...spec.env } } : {}),
  };
}

/** Resolve wire HarnessSpec for `backend = "harness:<id>"` from bound Profile or built-in preset catalog. */
export function resolveHarnessForDispatch(backend, profileContent = null) {
  if (typeof backend !== 'string' || !backend.startsWith('harness:')) return null;
  requireThat(HARNESS_BACKEND_RE.test(backend), 'invalid-backend', `invalid harness backend: ${backend}`);
  const id = backend.slice('harness:'.length);
  const custom = profileContent?.harnesses?.[id];
  if (custom) return toWireHarnessSpec(id, custom);
  const preset = HARNESS_PRESETS[id];
  if (preset) return toWireHarnessSpec(id, preset);
  throw new StudioError('harness-not-found', `declarative harness "${id}" is not defined in the bound Profile or built-in presets`);
}

/**
 * Resolve optional M8 declarative HarnessSpec for `agent.dispatch` when backend matches `harness:<id>`.
 * Fails closed if the harness is undefined or if a connected host daemon explicitly lacks `harness_support`.
 */
export function resolveDispatchHarness(principal, input, { workspaces, profiles, daemons } = {}) {
  const backend = typeof input?.backend === 'string' ? input.backend : '';
  if (!backend.startsWith('harness:')) return null;
  let profileContent = null;
  let hostId = null;
  if (workspaces && input?.environment_id) {
    try {
      const ws = workspaces.get(principal, input.environment_id);
      hostId = ws?.host_id ?? null;
      if (hostId && profiles?.assignedForExecution) {
        profileContent = profiles.assignedForExecution(principal, hostId)?.content ?? null;
      }
    } catch (err) {
      if (err?.code && err.code !== 'workspace-not-found') throw err;
    }
  }
  const harness = resolveHarnessForDispatch(backend, profileContent);
  if (hostId && daemons?.getClient) {
    const client = daemons.getClient(hostId);
    const info = client?.sandboxInfo ?? client?.lastInfo ?? null;
    if (info && info.harness_support !== true) {
      throw new StudioError('daemon-harness-unsupported', 'host daemon does not advertise M8 harness_support; upgrade host daemon');
    }
  }
  return harness;
}

/** Return merged catalog of built-in presets and Profile-defined harnesses with optional host installation probes. */
export function listAvailableHarnesses(profileContent = null, hostTools = {}) {
  const map = new Map();
  for (const [id, preset] of Object.entries(HARNESS_PRESETS)) {
    map.set(id, {
      id,
      backend: `harness:${id}`,
      source: 'preset',
      description: preset.description,
      protocol: preset.protocol,
      executable: preset.executable,
      args: [...preset.args],
      ...(preset.print_args ? { print_args: [...preset.print_args] } : {}),
      ...(preset.model_flag ? { model_flag: preset.model_flag } : {}),
      ...(preset.session_flag ? { session_flag: preset.session_flag } : {}),
      prompt_mode: preset.prompt_mode,
      recommended_egress: [...preset.recommended_egress],
      installed: Boolean(hostTools?.[preset.executable]),
    });
  }
  for (const [id, custom] of Object.entries(profileContent?.harnesses ?? {})) {
    const prev = map.get(id);
    map.set(id, {
      id,
      backend: `harness:${id}`,
      source: prev ? 'profile_override' : 'profile',
      description: custom.description ?? prev?.description ?? `Custom ${custom.protocol.toUpperCase()} harness`,
      protocol: custom.protocol,
      executable: custom.executable,
      args: [...(custom.args ?? [])],
      ...(custom.print_args ? { print_args: [...custom.print_args] } : {}),
      ...(custom.model_flag ? { model_flag: custom.model_flag } : {}),
      ...(custom.effort_flag ? { effort_flag: custom.effort_flag } : {}),
      ...(custom.session_flag ? { session_flag: custom.session_flag } : {}),
      ...(custom.prompt_flag ? { prompt_flag: custom.prompt_flag } : {}),
      prompt_mode: custom.prompt_mode ?? (custom.protocol === 'acp' ? 'acp' : 'arg'),
      recommended_egress: prev?.recommended_egress ?? [],
      installed: Boolean(hostTools?.[custom.executable]),
    });
  }
  return [...map.values()];
}
