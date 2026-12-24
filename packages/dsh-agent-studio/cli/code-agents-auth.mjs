// Headless remote Subscription / OAuth Login (BYOS) flow primitives & Code Agent specifications.
import { randomUUID } from 'node:crypto';
import { dirname, posix } from 'node:path';
import { StudioError, requireThat } from '../store.mjs';
import { BACKEND_PROTOCOLS } from '../profiles/schema.mjs';

export const AUTH_BACKENDS = Object.freeze(['claude-code', 'codex', 'agy', 'opencode']);
const INSTANCE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const URL_RE = /https:\/\/[^\s"'<>)\]]+/g;
export const DEVICE_CODE_RE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;
const SECRET_SCRUB_RE = /(?:sk-[A-Za-z0-9_-]{10,}|sk_[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|"(?:access_token|refresh_token|id_token|api_key|apiKey)"\s*:\s*"[^"]+"|[?&#](?:access_token|refresh_token|id_token|token)=[^\s&#"']+|[?&#]code=(?!true\b|false\b)[A-Za-z0-9._~+/=-]{8,})/gi;

export const OPENCODE_BUILTIN_FREE_MODELS = Object.freeze([
  { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash (Free)', contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'opencode/big-pickle', name: 'Big Pickle (Free)', contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'opencode/mimo-v2.6-flash-free', name: 'MiMo V2.6 Flash (Free)', contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'opencode/flint-40b-free', name: 'Flint 40B (Free)', contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'opencode/hy4-flash-free', name: 'HY4 Flash (Free)', contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'opencode/iceman-free', name: 'Iceman (Free)', contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'opencode/nemotron-3.5-super-vl-free', name: 'Nemotron 3.5 Super VL (Free)', contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'opencode/nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning (Free)', contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'] },
]);

export function parseOpencodeBuiltinModels(stdout) {
  const seen = new Set();
  const out = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^opencode\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/.test(line) || seen.has(line)) continue;
    seen.add(line);
    const bare = line.slice('opencode/'.length);
    out.push({ id: line, name: bare, contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'] });
  }
  return out;
}

export async function probeHostOpencodeModels(client, cliPath) {
  if (!client || client.closed || !cliPath || typeof client.onNotification !== 'function') return [];
  const execId = `probe-oc-${randomUUID().slice(0, 8)}`;
  let out = '';
  let settled = false;
  await new Promise(resolve => {
    const done = () => { if (settled) return; settled = true; clearTimeout(timer); unsub?.(); resolve(); };
    const timer = setTimeout(done, 4000);
    timer.unref?.();
    const unsub = client.onNotification('exec.event', ev => {
      if (!ev || (ev.id ?? ev.exec_id) !== execId) return;
      if (ev.kind === 'stdout') {
        const b64 = typeof ev.data_b64 === 'string' ? ev.data_b64 : (typeof ev.data?.base64 === 'string' ? ev.data.base64 : '');
        out += b64 ? Buffer.from(b64, 'base64').toString('utf8') : (typeof ev.data?.text === 'string' ? ev.data.text : '');
      } else if (ev.kind === 'exit' || ev.kind === 'exited') done();
    });
    const startParams = { id: execId, argv: [cliPath, 'models'], cwd: '/tmp' };
    const p = typeof client.execStart === 'function' ? client.execStart(startParams, { timeoutMs: 4000 }) : client.call('exec.start', startParams, { timeoutMs: 4000 });
    p.catch(done);
  });
  return parseOpencodeBuiltinModels(out);
}

export function resolveBareHostBackendEnv(profileContent, backend) {
  const backends = profileContent?.backends;
  if (!backends || typeof backends !== 'object') return null;
  const raw = backends[backend]?.env ?? (backend === 'claude-code' ? backends.claude?.env : undefined);
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && v.length > 0) out[k] = v;
  }
  const httpP = out.HTTP_PROXY ?? out.http_proxy ?? '';
  const httpsP = out.HTTPS_PROXY ?? out.https_proxy ?? '';
  const allP = out.ALL_PROXY ?? out.all_proxy ?? '';
  if (httpP) { out.HTTP_PROXY = httpP; out.http_proxy = httpP; }
  if (httpsP) { out.HTTPS_PROXY = httpsP; out.https_proxy = httpsP; }
  if (allP) { out.ALL_PROXY = allP; out.all_proxy = allP; }
  if (httpP || httpsP || allP) {
    const noP = out.NO_PROXY ?? out.no_proxy ?? '';
    const parts = noP ? noP.split(',').map(s => s.trim()).filter(Boolean) : [];
    for (const req of ['127.0.0.1', 'localhost']) {
      if (!parts.some(p => p.toLowerCase() === req)) parts.push(req);
    }
    out.NO_PROXY = parts.join(',');
    out.no_proxy = out.NO_PROXY;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function extractBackendProxyDisplay(profileContent, backend) {
  const env = resolveBareHostBackendEnv(profileContent, backend);
  const raw = env?.HTTPS_PROXY || env?.HTTP_PROXY || env?.ALL_PROXY || '';
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return u.host || '';
  } catch (err) {
    void err;
    return '';
  }
}

export const CODE_AGENT_SPECS = Object.freeze([
  {
    id: 'dsh', name: 'DSH 原生', name_en: 'DSH Native', icon: '◈', dsh_provider: null, cli_name: null,
    supports_subscription: false, headless_login_supported: false, subscription_label: null, subscription_label_en: null,
    protocols: BACKEND_PROTOCOLS.dsh, subscription_models: [],
  },
  {
    id: 'claude-code', name: 'Claude Code', name_en: 'Claude Code', icon: '✴', dsh_provider: 'studio:claude-code', cli_name: 'claude',
    supports_subscription: true, headless_login_supported: true, subscription_label: 'Claude Pro / Max 订阅', subscription_label_en: 'Claude Pro / Max Subscription',
    protocols: BACKEND_PROTOCOLS['claude-code'],
    subscription_models: [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200000, reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', contextWindow: 200000, reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200000, reasoningEfforts: ['low', 'medium', 'high'] },
    ],
  },
  {
    id: 'codex', name: 'Codex', name_en: 'Codex', icon: '◎', dsh_provider: 'studio:codex', cli_name: 'codex',
    supports_subscription: true, headless_login_supported: true, subscription_label: 'ChatGPT Plus / Pro 订阅', subscription_label_en: 'ChatGPT Plus / Pro Subscription',
    protocols: BACKEND_PROTOCOLS.codex,
    subscription_models: [
      { id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 200000, reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'gpt-5-codex', name: 'GPT-5 Codex', contextWindow: 200000, reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'o3', name: 'o3', contextWindow: 200000, reasoningEfforts: ['low', 'medium', 'high'] },
    ],
  },
  {
    id: 'agy', name: 'Antigravity', name_en: 'Antigravity', icon: '▲', dsh_provider: 'studio:agy', cli_name: 'agy',
    supports_subscription: true, headless_login_supported: true, subscription_label: 'Google Antigravity 订阅', subscription_label_en: 'Google Antigravity Subscription',
    protocols: ['google-generative-ai'],
    subscription_models: [
      { id: 'gemini-helium-high', name: 'Gemini Helium (High)', contextWindow: 1000000, reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'gemini-helium-medium', name: 'Gemini Helium (Medium)', contextWindow: 1000000, reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'gemini-4-hydrogen-high', name: 'Gemini Hydrogen (High)', contextWindow: 1000000, reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'gemini-4-hydrogen-medium', name: 'Gemini Hydrogen (Medium)', contextWindow: 1000000, reasoningEfforts: ['low', 'medium', 'high'] },
    ],
  },
  {
    id: 'opencode', name: 'OpenCode', name_en: 'OpenCode', icon: '▣', dsh_provider: 'studio:opencode', cli_name: 'opencode',
    supports_subscription: false, headless_login_supported: false, subscription_label: null, subscription_label_en: null,
    protocols: BACKEND_PROTOCOLS.opencode, subscription_models: [],
  },
]);

export function sanitizeInstance(raw) {
  const s = String(raw ?? 'default').trim().toLowerCase() || 'default';
  requireThat(INSTANCE_RE.test(s), 'invalid-input', 'instance must be lowercase alphanumeric/hyphen (max 32 chars)');
  return s;
}

export const scrubOutput = raw => String(raw ?? '').replace(ANSI_RE, '').replace(SECRET_SCRUB_RE, '[redacted]');
export const shellQuote = arg => `'${String(arg).replace(/'/g, `'\\''`)}'`;

export function authDirForHost(hostRow, backend, instance = 'default') {
  const managed = typeof hostRow?.managed_config_dir === 'string' && hostRow.managed_config_dir.startsWith('/')
    ? hostRow.managed_config_dir : '';
  requireThat(Boolean(managed), 'host-managed-dir-missing', 'host has no isolated managed_config_dir; reconnect host daemon first');
  return posix.join(dirname(managed), 'auth', backend, instance);
}

export function authMarkerPaths(authDir, backend) {
  switch (backend) {
    case 'claude-code':
      return [posix.join(authDir, '.credentials.json'), posix.join(authDir, 'credentials.json')];
    case 'codex':
      return [posix.join(authDir, 'auth.json')];
    case 'agy':
      return [
        posix.join(authDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        posix.join(authDir, 'antigravity-acp', 'antigravity-oauth-token'),
        posix.join(authDir, 'antigravity-oauth-token'),
        posix.join(authDir, 'oauth_creds.json'),
      ];
    case 'opencode':
      return [posix.join(authDir, 'opencode', 'auth.json'), posix.join(authDir, 'auth.json')];
    default:
      return [];
  }
}

export function ambientMarkerPaths(home, backend) {
  switch (backend) {
    case 'claude-code': return [posix.join(home, '.claude', '.credentials.json')];
    case 'codex': return [posix.join(home, '.codex', 'auth.json')];
    case 'agy':
      return [
        posix.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        posix.join(home, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'),
        posix.join(home, '.gemini', 'antigravity-oauth-token'),
        posix.join(home, '.gemini', 'oauth_creds.json'),
      ];
    case 'opencode': return [posix.join(home, '.local', 'share', 'opencode', 'auth.json')];
    default: return [];
  }
}

export function buildLoginCommand(backend, cliPath, authDir, method) {
  const bin = shellQuote(cliPath || backend);
  const dir = shellQuote(authDir);
  switch (backend) {
    case 'claude-code':
      return {
        command: `mkdir -p ${dir} && chmod 700 ${dir} && ${bin} ${method === 'setup-token' ? 'setup-token' : 'auth login --claudeai'}`,
        env: { CLAUDE_CONFIG_DIR: authDir, BROWSER: 'echo', TERM: 'xterm-256color' },
        pty: true,
        instructions_key: 'agentLoginHintClaude',
        instructions: '打开下方 Anthropic 授权链接完成登录；若页面给出授权码，粘贴回下方输入框提交。',
      };
    case 'codex':
      return {
        command: `mkdir -p ${dir} && chmod 700 ${dir} && ${bin} login --device-auth`,
        env: { CODEX_HOME: authDir, BROWSER: 'echo', TERM: 'xterm-256color' },
        pty: true,
        instructions_key: 'agentLoginHintCodex',
        instructions: '打开下方 OpenAI 验证链接并输入一次性验证码完成 ChatGPT 订阅登录。',
      };
    case 'agy':
      return {
        command: `mkdir -p ${dir} && chmod 700 ${dir} && ${bin} login --no-browser`,
        env: { HOME: authDir, BROWSER: 'echo', TERM: 'xterm-256color' },
        pty: true,
        instructions_key: 'agentLoginHintAgy',
        instructions: '打开下方 Google 授权链接完成 Antigravity 订阅登录，然后将浏览器返回的授权码（或完整回调 URL）粘贴回下方输入框提交。',
      };
    case 'opencode':
      return {
        command: `mkdir -p ${dir} && chmod 700 ${dir} && ${bin} auth login`,
        env: { XDG_DATA_HOME: authDir, BROWSER: 'echo', TERM: 'xterm-256color' },
        pty: true,
        instructions_key: 'agentLoginHintOpencode',
        instructions: '按终端提示完成 OpenCode 提供方登录。',
      };
    default:
      throw new StudioError('headless-login-unsupported', `headless subscription login is not supported by ${backend} CLI; sign in once on the host shell to enable ambient detection`);
  }
}

export function ingestLoginOutput(flow, chunk) {
  const cleaned = scrubOutput(chunk);
  if (!cleaned.trim()) return;
  for (const line of cleaned.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    flow.output_lines.push(t);
    if (flow.output_lines.length > 24) flow.output_lines.shift();
    const urls = t.match(URL_RE);
    if (urls && urls.length > 0 && !flow.auth_url) {
      flow.auth_url = urls[0].replace(/[.,;]+$/, '');
      if (flow.status === 'starting' || flow.status === 'running') flow.status = 'awaiting_browser';
    }
    const dm = t.match(DEVICE_CODE_RE);
    if (dm && !flow.device_code && !/^\d{4}-\d{2}/.test(dm[1])) {
      flow.device_code = dm[1];
      if (flow.status === 'starting' || flow.status === 'running') flow.status = 'awaiting_browser';
    }
    if (/paste|enter\s+(?:the\s+)?code|authorization\s+code|press\s+enter/i.test(t)) flow.needs_input = true;
  }
}
