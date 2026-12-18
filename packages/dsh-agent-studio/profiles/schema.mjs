// Single-version Profile validation & normalization (Q9=A, I2).
// Covers: egress_rules, dsh-inspired multi-protocol model_config + 5-backend compatibility,
// global skills, mcp_servers, plugins, secrets refs, controlled env, git, and sandbox_spec.
import { createHash } from 'node:crypto';
import { StudioError, fields, requireThat } from '../store.mjs';
import { isLoopbackOrMetadataPluginHost, isPrivateOrLoopbackPluginHost } from './host-guard.mjs';

export const BACKENDS = Object.freeze(['dsh', 'claude', 'claude-code', 'codex', 'agy', 'opencode']);
export const DOCUMENT_FORMAT = 'agent-studio-profiles/1';
export const CREDENTIAL_REF = /^AGENT_STUDIO_[A-Z0-9_]{1,100}$/;
export const LIMITS = Object.freeze({ variables: 32, value: 4096, secret: 16384, name: 100, profiles: 100, rules: 128, skills: 64, mcp: 64, plugins: 64 });

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const FORBIDDEN_ENV = /^(?:PATH|HOME|USER|LOGNAME|SHELL|IFS|PS[1-4]|PROMPT_COMMAND|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|GCONV_PATH|LOCPATH|NLSPATH|TZDIR|HOSTALIASES|MALLOC_[A-Z0-9_]*|SSLKEYLOGFILE|NODE_OPTIONS|NODE_PATH|NODE_TLS_REJECT_UNAUTHORIZED|PYTHON[A-Z0-9_]*|PERL5?[A-Z0-9_]*|RUBY[A-Z0-9_]*|GIT_[A-Z0-9_]*|SSH_[A-Z0-9_]*|DSH_[A-Z0-9_]*|AGENT_STUDIO_[A-Z0-9_]*|DOCKER_[A-Z0-9_]*|CLAUDE_CONFIG_DIR|CLAUDE_SETTINGS_PATH|CODEX_HOME|OPENCODE_CONFIG|OPENCODE_CONFIG_CONTENT|OPENCODE_CONFIG_DIR|XDG_CONFIG_HOME)$/i;
const FORBIDDEN_PROXY_ENV = /^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|FTP_PROXY)$/i;
const PLAIN_VALUE = /^[^\u0000-\u0008\u000a-\u001f\u007f]*$/;
const SECRET_NAME = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|AUTH|CREDENTIALS?|PRIVATE_?KEY|ACCESS_?KEY)(?:_|$)/i;
const SECRET_HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:^|[_-])(?:token|secret|password|passwd|passphrase|api[-_]?key|auth|credentials?|private[-_]?key|access[-_]?key)(?:$|[_-])/i;
const SECRET_VALUE = /^(?:sk-[A-Za-z0-9_-]{10,}|sk_[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|xox[abprs]-|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,})|:\/\/[^/\s:@]+:[^/\s@]+@/;
const OWN_CONFIGURATION = /^AGENT_STUDIO_(?:ROOT|SSH_[A-Z0-9_]*|DIAGNOSTICS|SDK|SIDEBAR|HELPER_[A-Z0-9_]*|PLAYWRIGHT|STATE[A-Z0-9_]*)$/;
const GIT_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
export const PROVIDER_ROUTE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const GIT_DEFAULT_USERNAME = 'x-access-token';

export const MODEL_PROTOCOLS = Object.freeze([
  'anthropic-messages',
  'openai-responses',
  'openai-completions',
  'google-generative-ai',
]);
export const BACKEND_PROTOCOLS = Object.freeze({
  dsh: MODEL_PROTOCOLS,
  claude: ['anthropic-messages'],
  'claude-code': ['anthropic-messages'],
  codex: ['openai-responses'],
  agy: MODEL_PROTOCOLS,
  opencode: MODEL_PROTOCOLS,
});
const EGRESS_ACTIONS = Object.freeze(['upstream_proxy', 'direct', 'llm_gateway', 'deny']);
const MCP_TRANSPORTS = Object.freeze(['http', 'sse', 'stdio']);
export const PLUGIN_SOURCES = Object.freeze(['github', 'gitlab', 'git', 'npm', 'marketplace']);

export const canonical = value => Array.isArray(value)
  ? value.map(canonical)
  : value !== null && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
    : value;

export const digestOf = content => createHash('sha256').update(JSON.stringify(content)).digest('hex');

export const credentialRef = ref => {
  requireThat(typeof ref === 'string' && CREDENTIAL_REF.test(ref) && !OWN_CONFIGURATION.test(ref), 'invalid-credential-ref', 'a reference looks like AGENT_STUDIO_CLAUDE_TOKEN');
  return ref;
};

export const credentialValue = value => {
  requireThat(typeof value === 'string' && value.length >= 1 && value.length <= LIMITS.secret && !/[\u0000-\u001f\u007f]/.test(value), 'invalid-credential-value', 'a non-empty single-line value');
  return value;
};

function checkPlainString(value, label, max = LIMITS.value) {
  requireThat(typeof value === 'string' && value.length <= max && PLAIN_VALUE.test(value), 'invalid-profile', `${label}: must be a short single-line string`);
  requireThat(!SECRET_VALUE.test(value), 'secret-in-plain-value', `${label} looks like a secret: use a CredentialRef (AGENT_STUDIO_*)`);
}

function checkHttpURL(value, label, max = 512) {
  checkPlainString(value, label, max);
  let u;
  try { u = new URL(value.trim()); } catch {
    requireThat(false, 'invalid-profile', `${label} must be a valid http(s):// URL`);
  }
  requireThat((u.protocol === 'http:' || u.protocol === 'https:') && u.host.length > 0, 'invalid-profile', `${label} must use http:// or https:// with a host`);
  requireThat(!u.username && !u.password, 'secret-in-plain-value', `${label} must not embed credentials; use a CredentialRef`);
}

function assertNoPlaintextSecrets(root, label) {
  let visited = 0;
  const walk = (node, path, depth) => {
    requireThat(depth <= 8 && ++visited <= 512, 'invalid-profile', `${label} exceeds nesting/size limit`);
    if (typeof node === 'string') {
      checkPlainString(node, path);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) walk(node[i], `${path}[${i}]`, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      requireThat(PLAIN_VALUE.test(k), 'invalid-profile', `${path}.${k}: invalid key`);
      requireThat(!SECRET_NAME.test(k) && !SECRET_HEADER.test(k), 'secret-in-plain-value', `${path}.${k} looks like a secret: use a CredentialRef`);
      walk(v, `${path}.${k}`, depth + 1);
    }
  };
  walk(root, label, 0);
}

function normalizeEnvAndCreds(scope, env = {}, credentials = {}, { allowLegacyProxyEnv = false } = {}) {
  for (const [label, map] of [['env', env], ['credentials', credentials]]) {
    requireThat(map !== null && typeof map === 'object' && !Array.isArray(map), 'invalid-profile', `${scope}.${label} must be an object`);
  }
  requireThat(Object.keys(env).length + Object.keys(credentials).length <= LIMITS.variables, 'invalid-profile', `at most ${LIMITS.variables} variables in ${scope}`);
  const isForbiddenVar = name => FORBIDDEN_ENV.test(name) || (!allowLegacyProxyEnv && FORBIDDEN_PROXY_ENV.test(name));
  for (const [variable, value] of Object.entries(env)) {
    requireThat(ENV_NAME.test(variable) && !isForbiddenVar(variable), 'invalid-profile-variable', `${scope}: ${variable.slice(0, 60)} cannot be set by a profile`);
    requireThat(typeof value === 'string' && value.length <= LIMITS.value && PLAIN_VALUE.test(value), 'invalid-profile', `${scope}.${variable}: the value must be a short single-line string`);
    requireThat(!SECRET_NAME.test(variable) && !SECRET_VALUE.test(value), 'secret-in-plain-value', `${scope}.${variable} looks like a secret: put it in credentials (a reference like AGENT_STUDIO_CLAUDE_TOKEN), not in a plain value`);
  }
  for (const [variable, ref] of Object.entries(credentials)) {
    requireThat(ENV_NAME.test(variable) && !isForbiddenVar(variable), 'invalid-profile-variable', `${scope}: ${variable.slice(0, 60)} cannot be set by a profile`);
    requireThat(!Object.hasOwn(env, variable), 'invalid-profile', `${scope}.${variable} is both a plain value and a credential`);
    credentialRef(ref);
  }
  return { env, credentials };
}

function normalizeGit(git) {
  fields(git, ['hosts', 'username', 'credentials'], ['hosts', 'credentials']);
  requireThat(Array.isArray(git.hosts) && git.hosts.length >= 1 && git.hosts.length <= 16, 'invalid-profile', 'git.hosts lists 1 to 16 hosts');
  for (const host of git.hosts) requireThat(typeof host === 'string' && GIT_HOST.test(host), 'invalid-profile', `git.hosts: "${String(host).slice(0, 60)}" is not a host name like github.com (no wildcards, no scheme)`);
  requireThat(new Set(git.hosts).size === git.hosts.length, 'invalid-profile', 'git.hosts lists a host twice');
  const username = git.username ?? GIT_DEFAULT_USERNAME;
  requireThat(typeof username === 'string' && username.length >= 1 && username.length <= 200 && PLAIN_VALUE.test(username) && !SECRET_VALUE.test(username), 'invalid-profile', 'git.username must be a short single-line string');
  fields(git.credentials, ['token'], ['token']);
  credentialRef(git.credentials.token);
  return { hosts: [...git.hosts].sort(), username, credentials: { token: git.credentials.token } };
}

function normalizeEgressRules(rules) {
  requireThat(Array.isArray(rules) && rules.length <= LIMITS.rules, 'invalid-profile', `egress_rules must be an array of at most ${LIMITS.rules} rules`);
  return rules.map((rule, index) => {
    fields(rule, ['match', 'action', 'upstream', 'credential_ref'], ['match', 'action']);
    checkPlainString(rule.match, `egress_rules[${index}].match`, 256);
    requireThat(rule.match.trim().length > 0, 'invalid-profile', `egress_rules[${index}].match cannot be empty`);
    requireThat(EGRESS_ACTIONS.includes(rule.action), 'invalid-profile', `egress_rules[${index}].action must be one of ${EGRESS_ACTIONS.join(', ')}`);
    if (rule.action === 'upstream_proxy') {
      requireThat(typeof rule.upstream === 'string' && rule.upstream.trim().length > 0, 'invalid-profile', `egress_rules[${index}].upstream is required for upstream_proxy`);
      checkHttpURL(rule.upstream, `egress_rules[${index}].upstream`, 512);
    } else if (rule.upstream !== undefined) {
      checkHttpURL(rule.upstream, `egress_rules[${index}].upstream`, 512);
    }
    if (rule.credential_ref !== undefined) credentialRef(rule.credential_ref);
    return rule;
  });
}

function checkReasoningEfforts(arr, label) {
  requireThat(Array.isArray(arr) && arr.length <= 32, 'invalid-profile', `${label} must be an array of at most 32 efforts`);
  assertNoPlaintextSecrets(arr, label);
  for (const [i, item] of arr.entries()) {
    checkPlainString(item, `${label}[${i}]`, 64);
    requireThat(item.trim().length > 0, 'invalid-profile', `${label}[${i}] cannot be empty`);
  }
}

function normalizeModelConfig(modelConfig) {
  fields(modelConfig, ['providers', 'backend_bindings'], []);
  const providers = modelConfig.providers ?? {};
  requireThat(providers !== null && typeof providers === 'object' && !Array.isArray(providers), 'invalid-profile', 'model_config.providers must be an object');
  const normalizedProviders = {};
  for (const [route, spec] of Object.entries(providers)) {
    requireThat(PROVIDER_ROUTE.test(route), 'invalid-profile', `model_config.providers route "${route}" must match ${PROVIDER_ROUTE.source} (no slashes or spaces)`);
    fields(spec, ['api', 'baseURL', 'apiKeyRef', 'displayName', 'headers', 'models', 'compat', 'reasoningEfforts', 'defaultContextWindow', 'defaultMaxTokens'], ['api', 'baseURL']);
    requireThat(MODEL_PROTOCOLS.includes(spec.api), 'invalid-profile', `model_config.providers.${route}.api unsupported: ${String(spec.api)}`);
    checkHttpURL(spec.baseURL, `model_config.providers.${route}.baseURL`, 512);
    if (spec.apiKeyRef !== undefined) credentialRef(spec.apiKeyRef);
    if (spec.displayName !== undefined) checkPlainString(spec.displayName, `model_config.providers.${route}.displayName`, 256);
    if (spec.compat !== undefined) {
      requireThat(spec.compat !== null && typeof spec.compat === 'object' && !Array.isArray(spec.compat), 'invalid-profile', `model_config.providers.${route}.compat must be an object`);
      assertNoPlaintextSecrets(spec.compat, `model_config.providers.${route}.compat`);
    }
    if (spec.defaultContextWindow !== undefined) requireThat(Number.isInteger(spec.defaultContextWindow) && spec.defaultContextWindow > 0, 'invalid-profile', `model_config.providers.${route}.defaultContextWindow must be a positive integer`);
    if (spec.defaultMaxTokens !== undefined) requireThat(Number.isInteger(spec.defaultMaxTokens) && spec.defaultMaxTokens > 0, 'invalid-profile', `model_config.providers.${route}.defaultMaxTokens must be a positive integer`);
    if (spec.headers !== undefined) {
      requireThat(spec.headers !== null && typeof spec.headers === 'object' && !Array.isArray(spec.headers), 'invalid-profile', `model_config.providers.${route}.headers must be an object`);
      for (const [k, v] of Object.entries(spec.headers)) {
        requireThat(!SECRET_NAME.test(k) && !SECRET_HEADER.test(k), 'secret-in-plain-value', `model_config.providers.${route}.headers.${k} looks like a secret`);
        checkPlainString(v, `model_config.providers.${route}.headers.${k}`);
      }
    }
    if (spec.models !== undefined) {
      requireThat(Array.isArray(spec.models) && spec.models.length <= 256, 'invalid-profile', `model_config.providers.${route}.models must be an array`);
      for (const [idx, m] of spec.models.entries()) {
        const mLabel = `model_config.providers.${route}.models[${idx}]`;
        if (typeof m === 'string') {
          checkPlainString(m, mLabel, 256);
          requireThat(m.trim().length > 0, 'invalid-profile', `${mLabel} cannot be empty`);
        } else {
          requireThat(m !== null && typeof m === 'object' && !Array.isArray(m), 'invalid-profile', `${mLabel} must be a string or object`);
          assertNoPlaintextSecrets(m, mLabel);
          checkPlainString(m.id, `${mLabel}.id`, 256);
          requireThat(m.id.trim().length > 0, 'invalid-profile', `${mLabel}.id cannot be empty`);
          if (m.name !== undefined) checkPlainString(m.name, `${mLabel}.name`, 256);
          if (m.contextWindow !== undefined) requireThat(Number.isInteger(m.contextWindow) && m.contextWindow > 0, 'invalid-profile', `${mLabel}.contextWindow must be a positive integer`);
          if (m.maxTokens !== undefined) requireThat(Number.isInteger(m.maxTokens) && m.maxTokens > 0, 'invalid-profile', `${mLabel}.maxTokens must be a positive integer`);
          if (m.reasoningEfforts !== undefined) checkReasoningEfforts(m.reasoningEfforts, `${mLabel}.reasoningEfforts`);
        }
      }
    }
    if (spec.reasoningEfforts !== undefined) {
      checkReasoningEfforts(spec.reasoningEfforts, `model_config.providers.${route}.reasoningEfforts`);
    }
    normalizedProviders[route] = spec;
  }
  const bindings = modelConfig.backend_bindings ?? {};
  requireThat(bindings !== null && typeof bindings === 'object' && !Array.isArray(bindings), 'invalid-profile', 'model_config.backend_bindings must be an object');
  for (const [backend, binding] of Object.entries(bindings)) {
    requireThat(BACKENDS.includes(backend), 'invalid-profile', `unknown backend in model_config.backend_bindings: ${backend}`);
    fields(binding, ['provider', 'model', 'reasoningEffort', 'params'], ['provider', 'model']);
    checkPlainString(binding.provider, `model_config.backend_bindings.${backend}.provider`, 128);
    checkPlainString(binding.model, `model_config.backend_bindings.${backend}.model`, 256);
    requireThat(binding.model.trim().length > 0, 'invalid-profile', `model_config.backend_bindings.${backend}.model cannot be empty`);
    if (binding.reasoningEffort !== undefined) checkPlainString(binding.reasoningEffort, `model_config.backend_bindings.${backend}.reasoningEffort`, 64);
    if (binding.params !== undefined) {
      requireThat(binding.params !== null && typeof binding.params === 'object' && !Array.isArray(binding.params), 'invalid-profile', `model_config.backend_bindings.${backend}.params must be an object`);
      assertNoPlaintextSecrets(binding.params, `model_config.backend_bindings.${backend}.params`);
    }
    const provider = normalizedProviders[binding.provider];
    requireThat(provider !== undefined, 'invalid-profile', `model_config.backend_bindings.${backend} references unknown provider "${binding.provider}"`);
    requireThat(BACKEND_PROTOCOLS[backend].includes(provider.api), 'incompatible-backend-protocol', `${backend} does not support protocol ${provider.api}`);
  }
  return { providers: normalizedProviders, ...(Object.keys(bindings).length > 0 ? { backend_bindings: bindings } : {}) };
}

function normalizeMcpServers(servers) {
  requireThat(servers !== null && typeof servers === 'object' && !Array.isArray(servers), 'invalid-profile', 'mcp_servers must be an object');
  requireThat(Object.keys(servers).length <= LIMITS.mcp, 'invalid-profile', `at most ${LIMITS.mcp} mcp_servers`);
  const out = {};
  for (const [name, entry] of Object.entries(servers)) {
    requireThat(PROVIDER_ROUTE.test(name), 'invalid-profile', `mcp_servers key "${name}" must match ${PROVIDER_ROUTE.source} (no slashes or spaces)`);
    fields(entry, ['transport', 'url', 'command', 'args', 'env', 'credentials', 'headers', 'backends'], ['transport']);
    requireThat(MCP_TRANSPORTS.includes(entry.transport), 'invalid-profile', `mcp_servers.${name}.transport invalid`);
    if (entry.transport === 'stdio') {
      requireThat(typeof entry.command === 'string' && entry.command.trim().length > 0, 'invalid-profile', `mcp_servers.${name}.command required for stdio`);
      checkPlainString(entry.command, `mcp_servers.${name}.command`, 512);
      if (entry.url !== undefined) checkPlainString(entry.url, `mcp_servers.${name}.url`, 512);
      if (entry.credentials !== undefined) {
        requireThat(entry.credentials !== null && typeof entry.credentials === 'object' && !Array.isArray(entry.credentials) && Object.keys(entry.credentials).length === 0,
          'unsupported-stdio-mcp-credentials',
          `mcp_servers.${name}: stdio MCP does not support credentials injection (Q6=B); use remote http/sse MCP via Egress Gateway or whitelisted Profile.secrets`);
      }
    } else {
      checkHttpURL(entry.url, `mcp_servers.${name}.url`, 512);
      if (entry.command !== undefined) checkPlainString(entry.command, `mcp_servers.${name}.command`, 512);
      if (entry.transport === 'sse' && Array.isArray(entry.backends) && entry.backends.includes('codex')) {
        throw new StudioError('incompatible-backend-protocol', `mcp_servers.${name}: codex does not support legacy sse MCP transport; use http or exclude codex from backends`);
      }
    }
    if (entry.env !== undefined || entry.credentials !== undefined) {
      normalizeEnvAndCreds(`mcp_servers.${name}`, entry.env ?? {}, entry.credentials ?? {});
    }
    if (entry.args !== undefined) {
      requireThat(Array.isArray(entry.args), 'invalid-profile', `mcp_servers.${name}.args must be an array`);
      for (const [idx, arg] of entry.args.entries()) checkPlainString(arg, `mcp_servers.${name}.args[${idx}]`, 512);
    }
    if (entry.backends !== undefined) {
      requireThat(Array.isArray(entry.backends) && entry.backends.every(b => typeof b === 'string' && BACKENDS.includes(b)), 'invalid-profile', `mcp_servers.${name}.backends must be an array of known backends`);
    }
    if (entry.headers !== undefined) {
      requireThat(entry.headers !== null && typeof entry.headers === 'object' && !Array.isArray(entry.headers), 'invalid-profile', `mcp_servers.${name}.headers must be an object`);
      for (const [k, v] of Object.entries(entry.headers)) {
        requireThat(!SECRET_NAME.test(k) && !SECRET_HEADER.test(k), 'secret-in-plain-value', `mcp_servers.${name}.headers.${k} looks like a secret`);
        checkPlainString(v, `mcp_servers.${name}.headers.${k}`);
      }
    }
    out[name] = entry;
  }
  return out;
}

const GIT_PLUGIN_SOURCES = new Set(['github', 'gitlab', 'git']);

/**
 * Deterministic ASCII-only asset directory name (matches Go syncer.safeAssetName identically
 * across all Unicode code points, avoiding locale/case-folding drift such as U+0130 "İ").
 */
export function pluginAssetName(raw) {
  let out = '';
  for (const ch of String(raw ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x41 && cp <= 0x5a) out += String.fromCharCode(cp + 32);
    else if ((cp >= 0x61 && cp <= 0x7a) || (cp >= 0x30 && cp <= 0x39) || cp === 0x2d || cp === 0x5f || cp === 0x2e) out += ch;
    else out += '_';
  }
  const trimmed = out.replace(/^[._]+|[._]+$/g, '');
  return trimmed || 'asset';
}

function canonicalHttpsHost(raw, label = 'host') {
  const lower = String(raw ?? '').trim().toLowerCase();
  const colon = lower.lastIndexOf(':');
  if (colon === -1) return lower;
  const hostPart = lower.slice(0, colon);
  const portNum = Number(lower.slice(colon + 1));
  requireThat(Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535, 'invalid-profile', `${label} has invalid port in "${raw}"`);
  return portNum === 443 ? hostPart : `${hostPart}:${portNum}`;
}

function normalizeGitRepoPath(raw, label, sourceKind = '') {
  requireThat(typeof raw === 'string', 'invalid-profile', `${label} must be a string`);
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = cleaned.split('/');
  requireThat(
    parts.length >= 2 && parts.every(seg => seg.length > 0 && seg !== '.' && seg !== '..' && !/[\s?#:\\@%]/.test(seg)),
    'invalid-profile',
    `${label} must be a valid owner/repo path`,
  );
  if (sourceKind === 'github') {
    requireThat(parts.length === 2, 'invalid-profile', `${label} must be an owner/repo path for github`);
  } else if (sourceKind === 'gitlab') {
    requireThat(!parts.includes('-'), 'invalid-profile', `${label} must be a repository path, not a GitLab web UI URL`);
  }
  return parts.join('/');
}

function parseGitHubOrGitLabSourceURL(raw, label, sourceKind) {
  requireThat(typeof raw === 'string' && /^https:\/\//i.test(raw.trim()), 'invalid-profile', `${label} must be an https://<host>/<owner>/<repo>[.git] URL`);
  const trimmed = raw.trim();
  const pathStart = trimmed.indexOf('/', 8);
  requireThat(pathStart > 8, 'invalid-profile', `${label} must include /<owner>/<repo> path`);
  requireThat(!/(?:^|\/)\.\.?(?:\/|$)/.test(trimmed.slice(pathStart)), 'invalid-profile', `${label} must not contain dot path segments`);
  let u;
  try { u = new URL(trimmed); } catch {
    requireThat(false, 'invalid-profile', `${label} is not a valid https URL`);
  }
  requireThat(u.protocol === 'https:', 'invalid-profile', `${label} must use https://`);
  requireThat(!u.username && !u.password, 'secret-in-plain-value', `${label} must not embed credentials; use credential_ref`);
  requireThat(!u.search && !u.hash, 'invalid-profile', `${label} must not include query string or fragment`);
  const host = canonicalHttpsHost(u.host);
  requireThat(GIT_HOST.test(host), 'invalid-profile', `${label} host "${host}" is not a valid git host`);
  const repo = normalizeGitRepoPath(u.pathname, label, sourceKind);
  return { host, repo };
}

function normalizePlugins(plugins) {
  requireThat(Array.isArray(plugins) && plugins.length <= LIMITS.plugins, 'invalid-profile', `plugins must be an array of at most ${LIMITS.plugins}`);
  const seenGitAssets = new Map();
  return plugins.map((item, idx) => {
    fields(item, ['name', 'backend', 'source_kind', 'source', 'host', 'repo', 'ref', 'marketplace', 'enabled', 'credential_ref', 'config'], ['name']);
    checkPlainString(item.name, `plugins[${idx}].name`, 200);
    requireThat(item.name.trim().length > 0, 'invalid-profile', `plugins[${idx}].name cannot be empty`);
    if (item.backend !== undefined) requireThat(BACKENDS.includes(item.backend), 'invalid-profile', `plugins[${idx}].backend unknown`);
    if (item.host !== undefined) {
      requireThat(typeof item.host === 'string' && GIT_HOST.test(item.host), 'invalid-profile', `plugins[${idx}].host must be a valid host name (e.g. github.com, gitlab.com or self-hosted gitlab)`);
    }
    if (item.repo !== undefined) checkPlainString(item.repo, `plugins[${idx}].repo`, 512);
    if (item.ref !== undefined) {
      checkPlainString(item.ref, `plugins[${idx}].ref`, 200);
      requireThat(!/^-/.test(item.ref.trim()) && !/\s/.test(item.ref), 'invalid-profile', `plugins[${idx}].ref must not start with "-" or contain whitespace`);
    }
    if (item.source !== undefined) checkPlainString(item.source, `plugins[${idx}].source`, 512);
    if (item.marketplace !== undefined) checkPlainString(item.marketplace, `plugins[${idx}].marketplace`, 512);
    if (item.enabled !== undefined) requireThat(typeof item.enabled === 'boolean', 'invalid-profile', `plugins[${idx}].enabled must be a boolean`);
    if (item.config !== undefined) {
      requireThat(item.config !== null && typeof item.config === 'object' && !Array.isArray(item.config), 'invalid-profile', `plugins[${idx}].config must be a JSON object`);
      assertNoPlaintextSecrets(item.config, `plugins[${idx}].config`);
    }
    if (item.credential_ref !== undefined) credentialRef(item.credential_ref);
    const out = { ...item };
    if (item.source_kind !== undefined) {
      requireThat(PLUGIN_SOURCES.includes(item.source_kind), 'invalid-profile', `plugins[${idx}].source_kind must be one of ${PLUGIN_SOURCES.join(', ')}`);
      if (GIT_PLUGIN_SOURCES.has(item.source_kind)) {
        // Only Git-backed plugins materialize host checkout directories under managedDir/plugins/.
        const asset = pluginAssetName(item.name);
        if (seenGitAssets.has(asset)) {
          const prev = seenGitAssets.get(asset);
          requireThat(false, 'invalid-profile', `plugins[${idx}]: name "${item.name}" collides with "${prev}" on managed directory "${asset}"`);
        }
        seenGitAssets.set(asset, item.name);
      }
      if (item.source_kind === 'github' || item.source_kind === 'gitlab') {
        const hasRepo = typeof item.repo === 'string' && item.repo.trim().length > 0;
        const hasSource = typeof item.source === 'string' && item.source.trim().length > 0;
        requireThat(hasRepo || hasSource, 'invalid-profile', `plugins[${idx}]: github/gitlab plugin requires repo (owner/name) or https source URL`);
        let resolvedHost = item.host ? canonicalHttpsHost(item.host) : '';
        let resolvedRepo = hasRepo ? normalizeGitRepoPath(item.repo, `plugins[${idx}].repo`, item.source_kind) : '';
        if (hasSource) {
          const parsed = parseGitHubOrGitLabSourceURL(item.source, `plugins[${idx}].source`, item.source_kind);
          if (resolvedHost) requireThat(resolvedHost === parsed.host, 'invalid-profile', `plugins[${idx}].host "${resolvedHost}" conflicts with source host "${parsed.host}"`);
          if (resolvedRepo) requireThat(resolvedRepo === parsed.repo, 'invalid-profile', `plugins[${idx}].repo "${resolvedRepo}" conflicts with source repo "${parsed.repo}"`);
          resolvedHost = parsed.host;
          resolvedRepo = parsed.repo;
        }
        checkPlainString(resolvedRepo, `plugins[${idx}].repo`, 512);
        const effectiveHost = resolvedHost || (item.source_kind === 'github' ? 'github.com' : 'gitlab.com');
        if (item.source_kind === 'github') {
          requireThat(!isPrivateOrLoopbackPluginHost(effectiveHost), 'invalid-profile', `plugins[${idx}] host "${effectiveHost}" must not target loopback or private IP literals`);
        } else {
          requireThat(!isLoopbackOrMetadataPluginHost(effectiveHost), 'invalid-profile', `plugins[${idx}] host "${effectiveHost}" must not target loopback or metadata IP literals`);
        }
        if (resolvedHost) out.host = resolvedHost;
        out.repo = resolvedRepo;
      } else if (item.source_kind === 'git') {
        requireThat(typeof item.source === 'string' && item.source.trim().length > 0, 'invalid-profile', `plugins[${idx}]: git plugin requires non-empty https source URL`);
        const trimmed = item.source.trim();
        requireThat(!trimmed.startsWith('-'), 'invalid-profile', `plugins[${idx}].source must not start with "-"`);
        const parsed = parseGitHubOrGitLabSourceURL(trimmed, `plugins[${idx}].source`, 'git');
        requireThat(!isPrivateOrLoopbackPluginHost(parsed.host), 'invalid-profile', `plugins[${idx}].source host "${parsed.host}" must not target loopback or private IP literals`);
        out.source = `https://${parsed.host}/${parsed.repo}.git`;
      }
    }
    return out;
  });
}

function normalizeSandboxSpec(spec) {
  fields(spec, ['image', 'cpus', 'memory_mb', 'pids_limit', 'workspace_volume', 'registry_credential_ref', 'registry_server'], []);
  if (spec.image !== undefined) checkPlainString(spec.image, 'sandbox_spec.image', 300);
  if (spec.registry_server !== undefined) {
    checkPlainString(spec.registry_server, 'sandbox_spec.registry_server', 256);
    requireThat(spec.registry_server.trim().length > 0 && !/\s/.test(spec.registry_server), 'invalid-profile', 'sandbox_spec.registry_server must be a registry host');
  }
  if (spec.cpus !== undefined) requireThat(typeof spec.cpus === 'number' && spec.cpus > 0 && spec.cpus <= 128, 'invalid-profile', 'sandbox_spec.cpus out of range');
  if (spec.memory_mb !== undefined) requireThat(Number.isInteger(spec.memory_mb) && spec.memory_mb >= 256, 'invalid-profile', 'sandbox_spec.memory_mb must be >= 256');
  if (spec.pids_limit !== undefined) requireThat(Number.isInteger(spec.pids_limit) && spec.pids_limit >= 32, 'invalid-profile', 'sandbox_spec.pids_limit must be >= 32');
  if (spec.registry_credential_ref !== undefined) {
    credentialRef(spec.registry_credential_ref);
    requireThat(Boolean(spec.registry_server || spec.image), 'invalid-profile', 'sandbox_spec.registry_credential_ref must be bound to sandbox_spec.registry_server or sandbox_spec.image');
  }
  return spec;
}

/** Validate and normalize a single-version profile's content. */
export function normalizeContent(input) {
  fields(input, ['backends', 'git', 'env', 'secrets', 'egress_rules', 'model_config', 'skills', 'mcp_servers', 'plugins', 'sandbox_spec'], []);
  const backends = input.backends ?? {};
  requireThat(backends !== null && typeof backends === 'object' && !Array.isArray(backends), 'invalid-profile', 'backends must be an object');
  const resultBackends = {};
  for (const name of Object.keys(backends)) {
    requireThat(BACKENDS.includes(name), 'invalid-profile', `unknown backend: ${name.slice(0, 40)}`);
    const entry = backends[name];
    fields(entry, ['env', 'credentials'], []);
    const { env, credentials } = normalizeEnvAndCreds(name, entry.env ?? {}, entry.credentials ?? {}, { allowLegacyProxyEnv: true });
    if (Object.keys(env).length > 0 || Object.keys(credentials).length > 0) resultBackends[name] = { env, credentials };
  }
  const out = { backends: resultBackends };
  if (input.git !== undefined) out.git = normalizeGit(input.git);
  if (input.env !== undefined) {
    out.env = normalizeEnvAndCreds('env', input.env, {}).env;
  }
  if (input.secrets !== undefined) {
    requireThat(Array.isArray(input.secrets) && input.secrets.length <= LIMITS.variables, 'invalid-profile', 'secrets must be a list of CredentialRef');
    out.secrets = [...new Set(input.secrets.map(credentialRef))].sort();
  }
  if (input.egress_rules !== undefined) out.egress_rules = normalizeEgressRules(input.egress_rules);
  if (input.model_config !== undefined) out.model_config = normalizeModelConfig(input.model_config);
  if (input.skills !== undefined) {
    requireThat(Array.isArray(input.skills) && input.skills.length <= LIMITS.skills, 'invalid-profile', `skills must be an array of at most ${LIMITS.skills}`);
    for (const [i, skill] of input.skills.entries()) checkPlainString(skill, `skills[${i}]`, 300);
    out.skills = [...new Set(input.skills)].sort();
  }
  if (input.mcp_servers !== undefined) out.mcp_servers = normalizeMcpServers(input.mcp_servers);
  if (input.plugins !== undefined) out.plugins = normalizePlugins(input.plugins);
  if (input.sandbox_spec !== undefined) out.sandbox_spec = normalizeSandboxSpec(input.sandbox_spec);
  return canonical(out);
}
