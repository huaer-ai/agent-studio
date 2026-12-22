// Headless remote Subscription / OAuth Login (BYOS) flow primitives & Code Agent specifications.
import { dirname, posix } from 'node:path';
import { StudioError, requireThat } from '../store.mjs';
import { BACKEND_PROTOCOLS } from '../profiles/schema.mjs';

export const AUTH_BACKENDS = Object.freeze(['claude-code', 'codex', 'agy', 'opencode']);
const INSTANCE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const URL_RE = /https:\/\/[^\s"'<>)\]]+/g;
export const DEVICE_CODE_RE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;
const SECRET_SCRUB_RE = /(?:sk-[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?|gh[pousr]_[A-Za-z0-9]{16,})/g;

export const CODE_AGENT_SPECS = Object.freeze([
  {
    id: 'dsh', name: 'DSH 原生', name_en: 'DSH Native', icon: '◈', dsh_provider: null, cli_name: null,
    supports_subscription: false, subscription_label: null, protocols: BACKEND_PROTOCOLS.dsh, subscription_models: [],
  },
  {
    id: 'claude-code', name: 'Claude Code', name_en: 'Claude Code', icon: '✴', dsh_provider: 'studio:claude-code', cli_name: 'claude',
    supports_subscription: true, subscription_label: 'Claude Pro / Max 订阅', protocols: BACKEND_PROTOCOLS['claude-code'],
    subscription_models: [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', reasoningEfforts: ['low', 'medium', 'high'] },
    ],
  },
  {
    id: 'codex', name: 'Codex', name_en: 'Codex', icon: '◎', dsh_provider: 'studio:codex', cli_name: 'codex',
    supports_subscription: true, subscription_label: 'ChatGPT Plus / Pro 订阅', protocols: BACKEND_PROTOCOLS.codex,
    subscription_models: [
      { id: 'gpt-5.4', name: 'GPT-5.4', reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'gpt-5-codex', name: 'GPT-5 Codex', reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'o3', name: 'o3', reasoningEfforts: ['low', 'medium', 'high'] },
    ],
  },
  {
    id: 'agy', name: 'Antigravity', name_en: 'Antigravity', icon: '▲', dsh_provider: 'studio:agy', cli_name: 'agy',
    supports_subscription: true, subscription_label: 'Google Antigravity 订阅', protocols: BACKEND_PROTOCOLS.agy,
    subscription_models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', reasoningEfforts: ['low', 'medium', 'high'] },
    ],
  },
  {
    id: 'opencode', name: 'OpenCode', name_en: 'OpenCode', icon: '▣', dsh_provider: 'studio:opencode', cli_name: 'opencode',
    supports_subscription: false, subscription_label: null, protocols: BACKEND_PROTOCOLS.opencode, subscription_models: [],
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
  const stateRoot = managed ? dirname(managed) : '/tmp/agent-studio-daemon';
  return posix.join(stateRoot, 'auth', backend, instance);
}

export function authMarkerPaths(authDir, backend) {
  switch (backend) {
    case 'claude-code':
      return [posix.join(authDir, '.credentials.json'), posix.join(authDir, 'credentials.json'), posix.join(authDir, '.claude.json')];
    case 'codex':
      return [posix.join(authDir, 'auth.json')];
    case 'agy':
      return [posix.join(authDir, 'antigravity-acp', 'antigravity-oauth-token'), posix.join(authDir, 'antigravity-oauth-token'), posix.join(authDir, 'oauth_creds.json')];
    case 'opencode':
      return [posix.join(authDir, 'opencode', 'auth.json'), posix.join(authDir, 'auth.json')];
    default:
      return [];
  }
}

export function ambientMarkerPaths(home, backend) {
  switch (backend) {
    case 'claude-code': return [posix.join(home, '.claude', '.credentials.json'), posix.join(home, '.claude.json')];
    case 'codex': return [posix.join(home, '.codex', 'auth.json')];
    case 'agy': return [posix.join(home, '.gemini', 'antigravity-oauth-token'), posix.join(home, '.gemini', 'oauth_creds.json')];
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
        env: { CLAUDE_CONFIG_DIR: authDir, BROWSER: 'echo', TERM: 'dumb' },
        instructions: '打开下方 Anthropic 授权链接完成登录；若页面给出授权码，粘贴回下方输入框提交。',
      };
    case 'codex':
      return {
        command: `mkdir -p ${dir} && chmod 700 ${dir} && ${bin} login --device-auth`,
        env: { CODEX_HOME: authDir, BROWSER: 'echo', TERM: 'dumb' },
        instructions: '打开下方 OpenAI 验证链接并输入一次性验证码完成 ChatGPT 订阅登录。',
      };
    case 'agy':
      return {
        command: `mkdir -p ${dir} && chmod 700 ${dir} && ${bin} --gemini-dir ${dir} login`,
        env: { BROWSER: 'echo', TERM: 'dumb' },
        instructions: '打开下方 Google OAuth 链接完成 Antigravity 订阅授权。',
      };
    case 'opencode':
      return {
        command: `mkdir -p ${dir} && chmod 700 ${dir} && ${bin} auth login`,
        env: { XDG_DATA_HOME: authDir, BROWSER: 'echo', TERM: 'dumb' },
        instructions: '按终端提示完成 OpenCode 提供方登录。',
      };
    default:
      throw new StudioError('invalid-backend', `subscription login unsupported for ${backend}`);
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
