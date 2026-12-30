// Shared untrusted-text sanitization & plaintext secret detection/redaction primitives (I12, I18, I19).
// Pure Node (N1); imports only `redact` from control_plane's exported SDK surface.
import { redact } from '../dsh-agent-studio/ext-sdk.mjs';

export const FORGE_SANITIZE_LIMITS = Object.freeze({
  maxCheckSummaryBytes: 4 * 1024,
  maxFailedChecks: 10,
  maxLogLines: 120,
  maxLogBytes: 16 * 1024,
  maxCommentBytes: 4 * 1024,
  maxComments: 20,
});

// Strip ANSI CSI/OSC sequences, HTML comments, C0/DEL controls (keep \n/\r/\t), and Unicode BiDi/Trojan-Source controls.
const ANSI_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
const CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const BIDI_INVISIBLE_RE = /[\u202a-\u202e\u2066-\u2069\u200b-\u200f\u061c\ufeff]/g;

/** Linear-time O(N) HTML comment stripper (avoids quadratic ReDoS on unclosed `<!--` sequences). */
function stripHtmlComments(s) {
  if (!s.includes('<!--')) return s;
  let out = '';
  let idx = 0;
  while (idx < s.length) {
    const start = s.indexOf('<!--', idx);
    if (start < 0) { out += s.slice(idx); break; }
    out += s.slice(idx, start);
    const end = s.indexOf('-->', start + 4);
    if (end < 0) { out += s.slice(start); break; }
    idx = end + 3;
  }
  return out;
}

const GENERIC_SECRET_PATTERNS = [
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{16,}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/g,
  /(?<![A-Za-z0-9])glpat-[A-Za-z0-9._-]{16,}(?![A-Za-z0-9._-])/g,
  /(?<![A-Za-z0-9])sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9])sk_(?:live|test)_[A-Za-z0-9]{12,}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])A(?:KIA|SIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]{10,}(?![A-Za-z0-9-])/g,
  /(?<![A-Za-z0-9])(?:hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|ya29\.[A-Za-z0-9._-]{20,})(?![A-Za-z0-9._-])/g,
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
  /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]{4,}@[^\s/]+/gi,
  /(?<![A-Za-z0-9])(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /(?<![A-Za-z0-9_])(?:aws_secret_access_key|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd)\s*[:=]\s*["']?[^\s"',;]{8,}/gi,
];

/** Strip ANSI escape codes, HTML comments, control chars, and Unicode BiDi overrides from untrusted external text. */
export function stripUnsafeText(raw) {
  return stripHtmlComments(String(raw ?? '').replace(ANSI_RE, ''))
    .replace(BIDI_INVISIBLE_RE, '')
    .replace(CTRL_RE, '');
}

/** True if raw text matches any plaintext credential, API token, JWT, URL password, or private key pattern. */
export function containsForgeSecret(text) {
  const s = String(text ?? '');
  for (const re of GENERIC_SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(s)) return true;
  }
  return false;
}

/** Redact both known runtime secrets and common Forge/LLM token patterns before persisting or forwarding to an Agent. */
export function redactForgeSecrets(text, extraSecrets = []) {
  let out = redact(String(text ?? ''), extraSecrets);
  for (const re of GENERIC_SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

function truncateUtf8Prefix(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString('utf8')}\n...[truncated]`;
}

function truncateUtf8Tail(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return `...[truncated prefix]\n${buf.subarray(start).toString('utf8')}`;
}

export function sanitizeCheckSummary(raw, { maxBytes = FORGE_SANITIZE_LIMITS.maxCheckSummaryBytes, secrets = [] } = {}) {
  const cleaned = redactForgeSecrets(stripUnsafeText(raw), secrets).trim();
  return truncateUtf8Prefix(cleaned, maxBytes);
}

export function sanitizeCommentBody(raw, { maxBytes = FORGE_SANITIZE_LIMITS.maxCommentBytes, secrets = [] } = {}) {
  const cleaned = redactForgeSecrets(stripUnsafeText(raw), secrets).trim();
  return truncateUtf8Prefix(cleaned, maxBytes);
}

export function sanitizeLogExcerpt(raw, {
  maxLines = FORGE_SANITIZE_LIMITS.maxLogLines,
  maxBytes = FORGE_SANITIZE_LIMITS.maxLogBytes,
  secrets = [],
} = {}) {
  const cleaned = redactForgeSecrets(stripUnsafeText(raw), secrets).replace(/\r\n/g, '\n');
  const lines = cleaned.split('\n');
  const sliced = lines.length > maxLines ? lines.slice(-maxLines).join('\n') : cleaned;
  return truncateUtf8Tail(sliced.trim(), maxBytes);
}
