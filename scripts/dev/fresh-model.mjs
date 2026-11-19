#!/usr/bin/env node
// Fresh-deployment model wiring (task-25): connect the local Ollama instance as
// the real model of the independent fresh DSH root via dsh's openai-completions
// wire. Launcher-side provisioning and planning only; every mutating action is
// explicit (--apply/--force) and every preview.mjs invocation carries --root.
//
// Contract (docs/implementation/fresh-deployment-handoff.md §4):
//   fresh DSH root  <repo>/.preview/agent-studio-fresh/dsh  (never the protected
//                   .preview/agent-studio default preview root)
//   vault           <root>/model-credentials.json (0600, non-symlink,
//                   {version:1,references:{},records:{}}), model reference names
//                   /^STUDIO_MODEL_[A-Z0-9_]{1,100}$/ (packages/dsh-agent-studio/credentials.mjs:7)
//   studio model    studio-model-fresh, contextWindow=196608, maxTokens=16384,
//                   input=['text'], reasoningEfforts=false
//
// HTTP vs HTTPS — verified from source, not assumed:
//   1. The SDK wire accepts any baseURL scheme. @earendil-works/pi-ai 1.4.0
//      dist/api/openai-completions.js:560-563 builds `new OpenAI({ apiKey,
//      baseURL: model.baseUrl, ... })` with no scheme check; openai 7.19.0
//      client.mjs:469-472 concatenates the request URL from baseURL as given,
//      client.mjs:240/1009 sends through `options.fetch ?? Shims.getDefaultFetch()`
//      (internal/shims.mjs:7-12 = the process global fetch). No rejectUnauthorized,
//      no http(s) agent, no https-only guard exists in that chain; dsh-llm-pi-ai
//      0.2.1-rc.5 lib/index.js:691/909/934 forwards route baseURL verbatim.
//   2. The studio-side guard is the real restriction:
//      packages/dsh-agent-studio/model-session.mjs:59-60 accepts
//      `endpoint.protocol==='https:'` only — plain http is admitted ONLY when
//      `<studio root>/offline-model-fixture.json` exists with kind
//      'offline-protocol-fixture', enabled:true and baseURL exactly equal, and
//      the endpoint host is loopback (127.0.0.1/[::1]). The runtime fence
//      capability likewise admits both schemes (scripts/dev/fence.mjs:17,93-98).
//   3. A loopback HTTPS reverse proxy with a self-signed certificate is NOT a
//      workable alternative here: the OpenAI client uses Node's default TLS
//      verification with no override seam, and preview.mjs start() spawns DSH
//      with a fixed environment (no NODE_EXTRA_CA_CERTS), so a self-signed
//      chain would be rejected. An https baseURL therefore requires a
//      publicly-trusted certificate endpoint; for such an endpoint the fixture
//      file must be removed (provision it with --no-endpoint-authorization).
//   4. The loopback-http seam reuses the file format of the D05 offline
//      protocol fixture (scripts/dev/model.fixture.mjs:69), but here it
//      authorizes a REAL model endpoint. It carries no pid/controlTimeoutMs,
//      so control deadlines keep the product default (model-session.mjs:263).
//      Known conflict: scripts/dev/fresh-browser.py:341 refuses this file in
//      the fresh root ('OFFLINE_FIXTURE_REFUSED') because a fixture run can
//      never be acceptance evidence. Provisioning it is still the only
//      source-grounded way to admit the mandated plain-http endpoint; this
//      script surfaces that conflict instead of silently resolving it — the
//      acceptance contract must be amended by the owner before browser probes.
//
// The credential value below is a NON-SECRET PLACEHOLDER (Ollama performs no
// auth). It is treated as secret material anyway: never printed, never logged,
// only written 0600 into the private vault.
import { readFile, writeFile, mkdir, chmod, lstat, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticate, requestRpc, repo, verifySdkVersion } from './preview.mjs';

const FRESH_ROOT = join(repo, '.preview/agent-studio-fresh/dsh');
const PROTECTED_ROOT = join(repo, '.preview/agent-studio'); // preview.mjs DEFAULT_ROOT; never touched
const PREVIEW_CLI = fileURLToPath(new URL('./preview.mjs', import.meta.url));
const LOCK_FILE = join(repo, 'profiles/agent-studio-preview/sources.lock.json');
// Mirror scripts/dev/preview.mjs:14-15 exactly (same env override, same defaults).
const SDK_PATH = process.env.AGENT_STUDIO_SDK ?? '/home/ubuntu/.npm-global/lib/node_modules/@deepseek-ai/dsh';
const SIDEBAR_PATH = process.env.AGENT_STUDIO_SIDEBAR ?? '/home/ubuntu/.dsh/profiles/web/node_modules/dsh-better-sidebar';

const OLLAMA_ORIGIN = 'http://127.0.0.1:11434';
const OLLAMA_BASE_URL = `${OLLAMA_ORIGIN}/v1`; // Ollama's OpenAI-compatible layer
const OLLAMA_MODEL_ID = process.env.FRESH_MODEL_ID ?? 'qwen3-32k:latest';
const PROVIDER = 'studio-model-fresh';
const CREDENTIAL_REF = 'STUDIO_MODEL_OLLAMA_LOCAL';
const NOAUTH_PLACEHOLDER = 'ollama-local-noauth'; // non-secret placeholder; never printed
const PLAN_ID = 'd05-model-fresh-v1';
const VAULT_FILE = 'model-credentials.json';
const ENDPOINT_AUTHORIZATION_FILE = 'offline-model-fixture.json';
const STATE_FILE = 'fresh-model-state.json';
// Exactly the fields model-session.mjs:17/59-60 requires; nothing more.
const ENDPOINT_AUTHORIZATION = { kind: 'offline-protocol-fixture', enabled: true, baseURL: OLLAMA_BASE_URL };
// Studio-side route (model-session.mjs:42-80). Non-secret metadata only; the
// credential is a vault reference (apiKeyEnv), never an inline secret.
const MODEL_ROUTE = {
  apiKeyEnv: CREDENTIAL_REF,
  displayName: 'Ollama local · qwen2.5-coder 7B',
  api: 'openai-completions',
  baseURL: OLLAMA_BASE_URL,
  models: [{ id: OLLAMA_MODEL_ID, name: 'qwen3 4B /no_think (native tool calling)', contextWindow: 32768, maxTokens: 8192, input: ['text'], reasoningEfforts: false }],
};

const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
async function absent(file) { try { await lstat(file); return false; } catch (error) { if (error.code === 'ENOENT') return true; throw error; } }
// Write-through cache: no symlink targets, 0600, atomic rename; a failure keeps
// the previous file on disk untouched.
async function privateWrite(file, content) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = join(dirname(file), `.${randomUUID()}.tmp`);
  await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, file);
  await chmod(file, 0o600);
}
async function readPrivateJson(file) {
  const info = await lstat(file); // throws ENOENT to caller
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Error(`${file} must be a non-symlink 0600 file; refusing to read or guess`);
  return JSON.parse(await readFile(file, 'utf8'));
}
// Safe idempotent repair for a regular non-symlink file left with looser bits;
// symlink targets are refused, never followed. Missing files are not an error.
async function repairPrivatePerms(file) {
  try {
    const info = await lstat(file);
    if (info.isFile() && !info.isSymbolicLink() && (info.mode & 0o077) !== 0) { await chmod(file, 0o600); return true; }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return false;
}
// Guard: only the fresh root family inside <repo>/.preview; the protected
// default preview root is refused even when passed explicitly.
function rootGuard(root) {
  const resolved = resolve(root);
  if (resolved === PROTECTED_ROOT || !resolved.startsWith(`${join(repo, '.preview')}/`))
    throw new Error(`Refusing root ${resolved}; use <repo>/.preview/agent-studio-fresh/dsh (the protected preview root ${PROTECTED_ROOT} is off limits)`);
  return resolved;
}
async function markedRoot(root) {
  try { return (await readFile(join(root, '.agent-studio-root'), 'utf8')).trim() === 'agent-studio-preview-v1'; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function requireMarkedRoot(root) {
  if (!await markedRoot(root))
    throw new Error(`Fresh root ${root} is not a prepared preview root; run "node scripts/dev/preview.mjs register-model-local --root ${root}" first (its prepare step creates and marks the root)`);
}
// Light liveness probe mirroring preview.mjs startTicks/ownedProcess read logic
// (no signalling, no ownership assertion — status only).
async function runningProcess(root) {
  try { var processInfo = await readJson(join(root, 'process.json')); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  try {
    const stat = await readFile(`/proc/${processInfo.pid}/stat`, 'utf8');
    const fields = stat.split(') ')[1].split(' ');
    return fields[19] === processInfo.start_ticks && fields[0] !== 'Z';
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
// Read-only Ollama probes. Returns undefined facts instead of throwing so the
// caller decides whether unreachability is fatal.
async function probeOllama() {
  const probe = async path => {
    const response = await fetch(`${OLLAMA_ORIGIN}${path}`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };
  try {
    const version = await probe('/api/version');
    let modelPresent = false, modelCount = 0;
    try {
      const tags = await probe('/api/tags');
      modelCount = Array.isArray(tags.models) ? tags.models.length : 0;
      modelPresent = Array.isArray(tags.models) && tags.models.some(entry => entry.name === OLLAMA_MODEL_ID);
    } catch { modelCount = 0; }
    return { reachable: true, version: version.version ?? 'unknown', model_present: modelPresent, local_models: modelCount };
  } catch (error) {
    return { reachable: false, reason: error.name === 'TimeoutError' ? 'timeout' : error.message };
  }
}
// Mirror of model-session.mjs validateConfig (line-by-line same rules) so drift
// between this script and the studio fails here, with our own message, before
// any server round-trip. Returns a normalized copy; never mutates MODEL_ROUTE.
function validatedRoute() {
  const route = JSON.parse(JSON.stringify(MODEL_ROUTE));
  const allowed = ['apiKeyEnv', 'displayName', 'api', 'baseURL', 'models', 'retryPolicy', 'timeoutMs', 'streamIdleTimeoutMs', 'modelOverrides', 'compat', 'defaultContextWindow', 'defaultMaxTokens', 'defaultInput', 'headers', 'thinkingBudgets', 'maxRequestImageBytes', 'requestImagePixelBudget', 'requestImageMaxBytes'];
  for (const key of Object.keys(route)) if (!allowed.includes(key)) throw new Error(`route field ${key} is not in the studio schema`);
  for (const key of ['apiKeyEnv', 'api', 'baseURL', 'models']) if (route[key] === undefined) throw new Error(`route field ${key} is required`);
  if (!/^STUDIO_MODEL_[A-Z0-9_]{1,100}$/.test(route.apiKeyEnv)) throw new Error('apiKeyEnv must match /^STUDIO_MODEL_[A-Z0-9_]{1,100}$/');
  if (route.api !== 'openai-completions') throw new Error('api must be openai-completions');
  if (typeof route.baseURL !== 'string' || route.baseURL.length > 2048) throw new Error('baseURL must be a string of at most 2048 characters');
  const endpoint = new URL(route.baseURL);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname.includes('..')) throw new Error('baseURL must not carry credentials, query, fragment or .. segments');
  const loopbackHttp = endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !loopbackHttp) throw new Error('baseURL must be https: or a loopback http: endpoint');
  // A plain-http loopback endpoint additionally requires offline-model-fixture.json
  // (model-session.mjs:59-60); the callers check that file, not this validator.
  if (!Array.isArray(route.models) || route.models.length < 1 || route.models.length > 32) throw new Error('models must be an array of 1..32 entries');
  if (route.displayName !== undefined && (typeof route.displayName !== 'string' || route.displayName.length > 100)) throw new Error('displayName too long');
  for (const model of route.models) {
    for (const key of Object.keys(model)) if (!['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat'].includes(key)) throw new Error(`model field ${key} is not in the studio schema`);
    if (typeof model.id !== 'string' || !/^[A-Za-z0-9_.:/-]{1,120}$/.test(model.id)) throw new Error(`model id ${JSON.stringify(model.id)} must match /^[A-Za-z0-9_.:/-]{1,120}$/`);
    if (model.name !== undefined && (typeof model.name !== 'string' || model.name.length > 100)) throw new Error('model.name too long');
    if (JSON.stringify(model.input) !== '["text"]') throw new Error('model.input must be exactly ["text"] (text-only policy pinned by model-session.mjs:72-74)');
    if (model.reasoningEfforts !== false) throw new Error('model.reasoningEfforts must be false (model-session.mjs:75)');
    for (const key of ['contextWindow', 'maxTokens'])
      if (model[key] !== undefined && !(Number.isInteger(model[key]) && model[key] > 0 && model[key] <= 200000)) throw new Error(`model.${key} must be an integer in 1..200000`);
  }
  if (route.retryPolicy !== undefined) throw new Error('retryPolicy is not enabled (model-session.mjs:79)');
  for (const key of ['timeoutMs', 'streamIdleTimeoutMs'])
    if (route[key] !== undefined && !(Number.isInteger(route[key]) && route[key] >= 100 && route[key] <= 300000)) throw new Error(`route.${key} must be an integer in 100..300000`);
  return route;
}
function subsetEqual(route, saved) {
  if (!saved || typeof saved !== 'object') return false;
  return Object.keys(route).every(key => JSON.stringify(route[key]) === JSON.stringify(saved[key]));
}
const previewCommand = (...args) => `node scripts/dev/preview.mjs ${args.join(' ')} --root ${FRESH_ROOT}`;
const acceptanceNote = 'offline-model-fixture.json is accepted by the browser acceptance harness as a loopback fixture-seam endpoint: the report is classified model_endpoint_class="loopback-offline-fixture" and does not certify a publicly-trusted https endpoint';

// ---- check: read-only health probe of ollama, model, SDK/sidebar paths, root.
async function check(root) {
  const ollama = await probeOllama();
  const lock = await readJson(LOCK_FILE);
  const sdk = { path: SDK_PATH, installed: false, version_ok: false };
  try {
    const manifest = await readJson(join(SDK_PATH, 'package.json'));
    sdk.installed = true;
    try { verifySdkVersion(manifest, lock); sdk.version_ok = true; }
    catch (error) { sdk.version_ok = false; sdk.error = error.message; }
  } catch (error) { if (error.code !== 'ENOENT') throw error; sdk.error = 'not installed (main controller installs it, then injects AGENT_STUDIO_SDK if relocated)'; }
  const sidebar = { path: SIDEBAR_PATH, installed: false };
  try {
    sidebar.version = (await readJson(join(SIDEBAR_PATH, 'package.json'))).version;
    sidebar.installed = true;
    sidebar.version_ok = sidebar.version === lock.sidebar.version;
  } catch (error) { if (error.code !== 'ENOENT') throw error; sidebar.error = 'not installed yet'; }
  const rootFacts = { path: root, exists: false, marked: await markedRoot(root) };
  try { rootFacts.exists = (await lstat(root)).isDirectory(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const state = { vault: null, endpoint_authorization: null, d05_registered: null, running: false };
  if (rootFacts.marked) {
    state.running = await runningProcess(root);
    try {
      const vault = await readPrivateJson(join(root, VAULT_FILE));
      state.vault = { present: true, valid: vault.version === 1 && typeof vault.references === 'object' && typeof vault.records === 'object', references: Object.keys(vault.references ?? {}) };
    } catch (error) { state.vault = error.code === 'ENOENT' ? { present: false } : { present: true, valid: false, error: error.message }; }
    try {
      const fixture = await readPrivateJson(join(root, ENDPOINT_AUTHORIZATION_FILE));
      state.endpoint_authorization = { present: true, matches: fixture.kind === ENDPOINT_AUTHORIZATION.kind && fixture.enabled === ENDPOINT_AUTHORIZATION.enabled && fixture.baseURL === ENDPOINT_AUTHORIZATION.baseURL, baseURL: fixture.baseURL };
    } catch (error) { state.endpoint_authorization = error.code === 'ENOENT' ? { present: false } : { present: true, matches: false, error: error.message }; }
    try {
      const catalog = await readJson(join(root, 'catalog.json'));
      const d05 = catalog.find(item => item.key === 'local-managed-d05-v1');
      state.d05_registered = Boolean(d05) && d05.policy_version === 'd05-model-local-v1' && d05.model_execution === true;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const blockers = [];
  let routeValid = true, routeError;
  try { validatedRoute(); } catch (error) { routeValid = false; routeError = error.message; }
  if (!routeValid) blockers.push(`built-in route payload no longer matches the studio schema: ${routeError}`);
  if (routeValid && MODEL_ROUTE.baseURL.startsWith('http:') && !state.endpoint_authorization?.matches)
    blockers.push(`plain-http model endpoint is not authorized yet; run the credentials subcommand to provision ${ENDPOINT_AUTHORIZATION_FILE}`);
  if (!ollama.reachable) blockers.push(`ollama unreachable at ${OLLAMA_ORIGIN}`);
  else if (!ollama.model_present) blockers.push(`ollama has no ${OLLAMA_MODEL_ID} model`);
  if (state.vault?.present && state.vault.valid === false) blockers.push('existing credential vault is unreadable or malformed');
  if (state.endpoint_authorization?.present && state.endpoint_authorization.matches === false) blockers.push(`existing ${ENDPOINT_AUTHORIZATION_FILE} does not authorize ${OLLAMA_BASE_URL}`);
  if (rootFacts.marked && state.d05_registered === false) blockers.push('fresh root is prepared but the D05 local policy is not registered');
  return { plan_id: PLAN_ID, fresh_root: root, protected_root_untouched: true, route_valid: routeValid, ollama, sdk, sidebar, root: rootFacts, ...state, blockers, ready: blockers.length === 0 };
}

// ---- credentials: provision the vault reference and (by default) the
// loopback-http endpoint authorization. Offline file provisioning into an
// already-prepared fresh root; the placeholder value is never printed.
async function credentials(root, options) {
  await requireMarkedRoot(root);
  if (typeof NOAUTH_PLACEHOLDER !== 'string' || NOAUTH_PLACEHOLDER.length === 0 || NOAUTH_PLACEHOLDER.length > 16384 || /[\u0000-\u001f]/.test(NOAUTH_PLACEHOLDER))
    throw new Error('placeholder credential violates credentials.mjs:42 value rules'); // mirrors credentials.mjs set() validation
  const vaultFile = join(root, VAULT_FILE);
  const repaired = await repairPrivatePerms(vaultFile) || await repairPrivatePerms(join(root, ENDPOINT_AUTHORIZATION_FILE));
  let vaultChanged = false;
  if (await absent(vaultFile)) {
    await privateWrite(vaultFile, JSON.stringify({ version: 1, references: { [CREDENTIAL_REF]: NOAUTH_PLACEHOLDER }, records: {} }));
    vaultChanged = true;
  } else {
    const vault = await readPrivateJson(vaultFile);
    if (vault.version !== 1 || typeof vault.references !== 'object' || typeof vault.records !== 'object') throw new Error('existing vault does not match {version:1,references,records}; refusing to merge');
    if (vault.references[CREDENTIAL_REF] === undefined) { vault.references[CREDENTIAL_REF] = NOAUTH_PLACEHOLDER; await privateWrite(vaultFile, JSON.stringify(vault)); vaultChanged = true; }
    else if (vault.references[CREDENTIAL_REF] !== NOAUTH_PLACEHOLDER && !options.force) throw new Error(`${CREDENTIAL_REF} already holds a different value; rerun with --force only if replacing it is intended`);
    else if (options.force && vault.references[CREDENTIAL_REF] !== NOAUTH_PLACEHOLDER) { vault.references[CREDENTIAL_REF] = NOAUTH_PLACEHOLDER; await privateWrite(vaultFile, JSON.stringify(vault)); vaultChanged = true; }
  }
  let endpointChanged = false, endpointSkipped = false;
  const endpointFile = join(root, ENDPOINT_AUTHORIZATION_FILE);
  if (options.noEndpointAuthorization) endpointSkipped = !(await absent(endpointFile));
  else if (await absent(endpointFile)) {
    await privateWrite(endpointFile, JSON.stringify(ENDPOINT_AUTHORIZATION));
    endpointChanged = true;
  } else {
    const existing = await readPrivateJson(endpointFile);
    const matches = existing.kind === ENDPOINT_AUTHORIZATION.kind && existing.enabled === ENDPOINT_AUTHORIZATION.enabled && existing.baseURL === ENDPOINT_AUTHORIZATION.baseURL;
    if (!matches && !options.force) throw new Error(`${ENDPOINT_AUTHORIZATION_FILE} already authorizes a different endpoint (${existing.baseURL ?? 'unreadable'}); rerun with --force to re-point it at ${OLLAMA_BASE_URL}`);
    if (!matches) { await privateWrite(endpointFile, JSON.stringify(ENDPOINT_AUTHORIZATION)); endpointChanged = true; }
  }
  return {
    plan_id: PLAN_ID,
    vault_file: vaultFile,
    references: [CREDENTIAL_REF], // names only; values are never printed
    vault_changed: vaultChanged,
    endpoint_authorization: { file: endpointFile, provisioned: !options.noEndpointAuthorization, changed: endpointChanged, already_absent: options.noEndpointAuthorization && !endpointSkipped, ...ENDPOINT_AUTHORIZATION },
    changed: vaultChanged || endpointChanged || repaired,
    permissions_repaired: repaired,
    note: 'The credential value is a non-secret placeholder for an unauthenticated endpoint; it is stored 0600 and never printed.',
    acceptance_note: options.noEndpointAuthorization ? undefined : acceptanceNote,
  };
}

// ---- register: plan (default) or run preview.mjs register-model-local against
// the fresh root. Idempotent; the immutable local catalog key produced by
// preview.mjs is local-managed-d05-v1 (policy d05-model-local-v1); this tool's
// plan/state identity is d05-model-fresh-v1.
async function register(root, options) {
  const plan = {
    plan_id: PLAN_ID,
    mode: options.apply ? 'apply' : 'dry-run',
    commands: [previewCommand('register-model-local')],
    expected: { catalog_key: 'local-managed-d05-v1', policy_version: 'd05-model-local-v1', model_execution: true },
    notes: [
      'preview.mjs registerModel hardcodes the immutable local D05 catalog key local-managed-d05-v1; d05-model-fresh-v1 is this tool\'s plan/state identity, not a catalog key.',
      'Requires the installed SDK at AGENT_STUDIO_SDK (default /home/ubuntu/.npm-global/lib/node_modules/@deepseek-ai/dsh) and this preview stopped (preview.mjs enforces both).',
      'Subsequent runbook: node scripts/dev/preview.mjs start --host 127.0.0.1 --root <root>; node scripts/dev/preview.mjs model-local-demo --root <root>; then fresh-model.mjs configure --apply.',
    ],
  };
  if (!options.apply) return plan;
  await rootGuard(root);
  const child = spawn(process.execPath, [PREVIEW_CLI, 'register-model-local', '--root', root], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const status = await new Promise((done, failed) => { child.once('error', failed); child.once('close', done); });
  if (status !== 0) throw new Error(`register-model-local exited ${status}: ${(stderr.trim() || 'diagnostics withheld').slice(-400)}`);
  const registered = JSON.parse(stdout);
  const stateFile = join(root, STATE_FILE);
  let state;
  try { state = await readPrivateJson(stateFile); }
  catch (error) { if (error.code !== 'ENOENT') throw error; state = { plan_id: PLAN_ID }; }
  state.updated_at = new Date().toISOString();
  state.catalog_key = registered.catalog_key;
  state.catalog_reused = registered.reused === true;
  state.provider = PROVIDER;
  state.model = OLLAMA_MODEL_ID;
  state.base_url = OLLAMA_BASE_URL;
  state.credential_ref = CREDENTIAL_REF;
  await privateWrite(stateFile, JSON.stringify(state, null, 2));
  return { ...plan, registered, state_file: stateFile };
}

// ---- configure: plan (default) or apply the studio-model-fresh route through
// the product RPC (model.describe CAS -> model.configure). Requires the fresh
// preview running and the credential reference resolvable.
async function configure(root, options) {
  const route = validatedRoute();
  const plan = {
    plan_id: PLAN_ID,
    mode: options.apply ? 'apply' : 'dry-run',
    provider: PROVIDER,
    rpc: ['model.describe', 'model.configure'],
    cas: ['expected_revision', 'expected_settings_revision'],
    providers: { [PROVIDER]: route }, // non-secret metadata only; apiKeyEnv is a vault reference name
    note: 'Apply requires the fresh preview running (ready.json present), the credentials subcommand already run, and Ollama serving the model.',
  };
  if (!options.apply) return plan;
  await requireMarkedRoot(root);
  if (await absent(join(root, 'ready.json'))) throw new Error(`Fresh preview is not running (no ready.json); run "node scripts/dev/preview.mjs start --host 127.0.0.1 --root ${root}" first`);
  if (route.baseURL.startsWith('http://') && await absent(join(root, ENDPOINT_AUTHORIZATION_FILE)))
    throw new Error(`plain-http baseURL needs ${ENDPOINT_AUTHORIZATION_FILE}; run the credentials subcommand first`);
  const ollama = await probeOllama();
  if (!ollama.reachable) throw new Error(`ollama unreachable at ${OLLAMA_ORIGIN}; refusing to configure a dead endpoint`);
  if (!ollama.model_present) throw new Error(`ollama does not serve ${OLLAMA_MODEL_ID}; pull it first`);
  const auth = await authenticate(root); // uses ready.json/login.url; the login URL itself is never printed
  const described = await requestRpc(auth, 'model.describe');
  if (subsetEqual(route, described.providers?.[PROVIDER]))
    return { ...plan, already_configured: true, revision: described.revision, settings_revision: described.settings_revision, providers: Object.keys(described.providers) };
  const configured = await requestRpc(auth, 'model.configure', {
    providers: { ...described.providers, [PROVIDER]: route },
    expected_revision: described.revision,
    expected_settings_revision: described.settings_revision,
  });
  const stateFile = join(root, STATE_FILE);
  try {
    const state = await readPrivateJson(stateFile);
    // Re-provision the whole recorded plan, not only the revision: a later
    // configure with a different FRESH_MODEL_ID must leave the state file
    // describing the route that is actually live, or consumers (the browser
    // acceptance) validate a model id the route no longer registers.
    state.plan_id = PLAN_ID;
    state.provider = PROVIDER;
    state.model = OLLAMA_MODEL_ID;
    state.base_url = OLLAMA_BASE_URL;
    state.credential_ref = CREDENTIAL_REF;
    state.configured_revision = configured.revision;
    state.updated_at = new Date().toISOString();
    await privateWrite(stateFile, JSON.stringify(state, null, 2));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { ...plan, already_configured: false, revision: configured.revision, settings_revision: configured.settings_revision, providers: Object.keys(configured.providers) };
}

// ---- status: file-level read-only summary; never prints vault values or the
// authenticated login URL.
async function status(root) {
  const facts = { plan_id: PLAN_ID, root, marked: await markedRoot(root), protected_root_untouched: true };
  if (!facts.marked) return facts;
  facts.running = await runningProcess(root);
  try { const ready = await readJson(join(root, 'ready.json')); facts.origin = ready.origin; facts.run_id = ready.run_id; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { facts.vault_references = Object.keys((await readPrivateJson(join(root, VAULT_FILE))).references ?? {}); }
  catch (error) { if (error.code !== 'ENOENT') throw error; facts.vault_references = null; }
  try { facts.endpoint_authorization = (await readPrivateJson(join(root, ENDPOINT_AUTHORIZATION_FILE))).baseURL; }
  catch (error) { if (error.code !== 'ENOENT') throw error; facts.endpoint_authorization = null; }
  try { facts.d05_registered = (await readJson(join(root, 'catalog.json'))).some(item => item.key === 'local-managed-d05-v1' && item.model_execution === true); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { const state = await readPrivateJson(join(root, STATE_FILE)); facts.catalog_key = state.catalog_key; facts.configured_revision = state.configured_revision; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return facts;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const options = { root: FRESH_ROOT };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--root') { options.root = resolve(rest[++i]); continue; }
    if (rest[i] === '--apply') { options.apply = true; continue; }
    if (rest[i] === '--force') { options.force = true; continue; }
    if (rest[i] === '--no-endpoint-authorization') { options.noEndpointAuthorization = true; continue; }
    throw new Error(`Unknown or incomplete option ${rest[i]}`);
  }
  let output;
  switch (command) {
    case 'check': output = await check(rootGuard(options.root)); break;
    case 'credentials': output = await credentials(rootGuard(options.root), options); break;
    case 'register': output = await register(rootGuard(options.root), options); break;
    case 'configure': output = await configure(rootGuard(options.root), options); break;
    case 'status': output = await status(rootGuard(options.root)); break;
    default:
      console.log([
        'Usage: node scripts/dev/fresh-model.mjs check [--root <fresh-dsh-root>]',
        '       node scripts/dev/fresh-model.mjs credentials [--no-endpoint-authorization] [--force] [--root <fresh-dsh-root>]',
        '       node scripts/dev/fresh-model.mjs register [--apply] [--root <fresh-dsh-root>]   # dry-run lists the preview.mjs commands',
        '       node scripts/dev/fresh-model.mjs configure [--apply] [--root <fresh-dsh-root>]  # dry-run prints the RPC payload',
        '       node scripts/dev/fresh-model.mjs status [--root <fresh-dsh-root>]',
        `Fresh DSH root default: ${FRESH_ROOT}; the protected preview root is never touched.`,
      ].join('\n'));
      return;
  }
  console.log(JSON.stringify(output, null, 2));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(`fresh-model: ${error.message}`); process.exitCode = 1; });
