// Pure Git parsing, path/cursor validation, config safety checks, and credential helpers.
import { posix } from 'node:path';
import { StudioError, requireThat } from '../store.mjs';

export const LIMITS = Object.freeze({ output: 1 << 20, diff: 512 * 1024, log: 200, paths: 500, message: 10000 });
export const BASE_CONFIG = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', '-c', 'core.editor=:',
  '-c', 'core.alternateRefsCommand=', '-c', 'commit.gpgSign=false', '-c', 'protocol.ext.allow=never',
  '-c', 'credential.helper=', '-c', 'advice.detachedHead=false', '-c', 'color.ui=false',
  '-c', 'gpg.program=false', '-c', 'gpg.openpgp.program=false', '-c', 'gpg.x509.program=false',
  '-c', 'gpg.ssh.program=false', '-c', 'log.showSignature=false', '-c', 'submodule.recurse=false',
  '-c', 'diff.external=',
];
// The only filter commands accepted from a repository's own configuration: git-lfs as it installs itself.
const LFS_FILTERS = new Set([
  'git-lfs clean -- %f', 'git-lfs smudge -- %f', 'git-lfs smudge --skip -- %f',
  'git-lfs filter-process', 'git-lfs filter-process --skip',
]);
export const GUARD_TTL_MS = 1000;
export const IDENTITY_UNKNOWN = /author identity unknown|empty ident name|unable to auto-detect email address|please tell me who you are/i;
export const BASE_ENV = {
  LC_ALL: 'C',
  GIT_TERMINAL_PROMPT: '0',
  GIT_LITERAL_PATHSPECS: '1',
  GIT_PAGER: 'cat',
  GIT_EDITOR: ':',
  GIT_ASKPASS: '/bin/false',
  GIT_SSH_COMMAND: '/bin/false',
  GIT_PROXY_COMMAND: '/bin/false',
  GIT_ALLOW_PROTOCOL: '',
};
export const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
export const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const SHORT_OID = /^[0-9a-f]{7,64}$/;
export const HISTORY_BYTES = 8 * 1024 * 1024;
export const GRAPH_MAX_OFFSET = 10000;
export const GRAPH_MAX_TAGS = 5000;
export const GRAPH_MAX_BRANCHES = 1000;
export const GRAPH_MAX_AUTHORS = 1000;
const AUTHOR_IDENTITY = /^([^<>]+) <([^<>]*)>$/;
export const NETWORK_TIMEOUT_MS = 5 * 60 * 1000;
export const NETWORK_ENV = Object.freeze({
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ClearAllForwardings=yes',
  GIT_ALLOW_PROTOCOL: 'ssh:https:file',
});
export const LOG_FORMAT = '%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s%x1e';

export const graphFailure = (code, message) => new StudioError(code, message);

/** A relative path inside the workspace that git must treat literally; anything else is refused. */
export function literalPath(value) {
  requireThat(typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0') && !value.includes('\n'), 'invalid-git-path');
  requireThat(!value.startsWith('/'), 'invalid-git-path', `not a relative path: ${value.slice(0, 80)}`);
  const normalized = posix.normalize(value), bare = normalized.replace(/\/+$/, '');
  requireThat(bare !== '' && bare !== '.' && bare !== '..' && !bare.startsWith('../'), 'invalid-git-path', `outside the workspace: ${value.slice(0, 80)}`);
  return normalized;
}

export const literalPaths = values => {
  requireThat(Array.isArray(values) && values.length > 0 && values.length <= LIMITS.paths, 'invalid-git-path', `between 1 and ${LIMITS.paths} paths`);
  return [...new Set(values.map(literalPath))];
};

/** `git diff --numstat -z --no-renames` as `{path: {additions,deletions} | {binary:true}}`. */
export function parseNumstat(output) {
  const counts = {};
  for (const record of String(output).split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record);
    if (match) {
      const value = match[1] === '-' ? { binary: true } : { additions: Number(match[1]), deletions: Number(match[2]) };
      Object.defineProperty(counts, match[3], { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return counts;
}

export const encodeCursor = (fingerprint, offset) => Buffer.from(JSON.stringify({ version: 1, fingerprint, offset })).toString('base64url');

export function decodeCursor(value) {
  if (value === undefined) return undefined;
  try {
    requireThat(typeof value === 'string' && value.length <= 512, 'bad-request');
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    requireThat(parsed?.version === 1 && /^[a-f0-9]{64}$/.test(parsed.fingerprint) && Number.isSafeInteger(parsed.offset) && parsed.offset >= 1 && parsed.offset <= GRAPH_MAX_OFFSET, 'bad-request');
    return parsed;
  } catch { throw graphFailure('bad-request', 'Invalid graph cursor'); }
}

/** Validate a `"Name <email>"` author identity sent by the commit graph picker. */
export function parseAuthorIdentity(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw graphFailure('bad-request', 'Expected an author identity "Name <email>"');
  }
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code === 0x7f) throw graphFailure('bad-request', 'Expected an author identity "Name <email>"');
  }
  const match = AUTHOR_IDENTITY.exec(value);
  if (!match) throw graphFailure('bad-request', 'Expected an author identity "Name <email>"');
  return { name: match[1], email: match[2] };
}

/** Exact anchored ERE pattern (`git log -E --use-mailmap --author=...`) with all regex metacharacters escaped. */
export function authorRegexPattern(name, email) {
  const esc = text => text.replace(/[\\.[\]^$*+?(){}|]/g, ch => `\\${ch}`);
  return `^${esc(name)} <${esc(email)}>$`;
}

/** Parse `git shortlog -s -n -e --group=author` output into deduplicated `{ name, email }` pairs. */
export function parseShortlogAuthors(output) {
  const authors = [], seen = new Set();
  for (const line of String(output ?? '').split('\n')) {
    const match = /^\s*\d+\t(.*) <([^<>]*)>$/.exec(line);
    if (!match) continue;
    const key = `${match[1]} <${match[2]}>`;
    if (seen.has(key)) continue;
    seen.add(key);
    authors.push({ name: match[1], email: match[2] });
    if (authors.length >= GRAPH_MAX_AUTHORS) break;
  }
  return authors;
}

/** Parse `for-each-ref refs/heads/ refs/remotes/` lines for the commit graph. */
export function parseGraphBranches(raw, { enforceBranchLimit = true } = {}) {
  const branches = String(raw).trimEnd().split('\n').filter(Boolean).map(line => {
    const [ref, hashFull] = line.split('\0');
    if (!ref || !OID.test(hashFull ?? '')) throw graphFailure('git-failed', 'Invalid Git reference output');
    return { ref, name: ref.replace(/^refs\/(heads|remotes)\//, ''), hashFull };
  });
  if (enforceBranchLimit && branches.length > GRAPH_MAX_BRANCHES) {
    throw graphFailure('graph-limit', `Too many branches for graph (limit ${GRAPH_MAX_BRANCHES})`);
  }
  return branches;
}

/** Parse `for-each-ref refs/tags/` lines for graph commit decorations. */
export function parseGraphTags(raw) {
  return String(raw).trimEnd().split('\n').filter(Boolean).flatMap(line => {
    const [ref, object, type, peeled, peeledType] = line.split('\0');
    const hashFull = peeled || object;
    if ((peeled ? peeledType : type) !== 'commit') return [];
    if (!ref?.startsWith('refs/tags/') || !OID.test(hashFull ?? '')) throw graphFailure('git-failed', 'Invalid Git tag output');
    return [{ name: `tag: ${ref.slice('refs/tags/'.length)}`, hashFull }];
  });
}

/** Build one Better Sidebar 0.36+ `GitRepository` summary row from read-only git probe outputs. */
export function buildRepositorySummary({ root, branch, tag = '', rawRemotes = '', rawDirs = '' }) {
  let head;
  if (branch.head && !branch.detached) head = { type: 'branch', name: branch.head, hash: branch.oid ?? '' };
  else if (branch.detached && branch.oid) head = tag ? { type: 'tag', name: tag, hash: branch.oid } : { type: 'commit', name: branch.oid.slice(0, 8), hash: branch.oid };
  const dirLines = String(rawDirs).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let kind = 'repository';
  if (dirLines.length >= 2) {
    const gitDir = posix.resolve(root, dirLines[0]), commonDir = posix.resolve(root, dirLines[1]);
    if (gitDir !== commonDir) kind = gitDir.includes('/worktrees/') ? 'worktree' : 'submodule';
  }
  const hasRemotes = String(rawRemotes).split(/\r?\n/).some(l => l.trim() !== '');
  const cleanRoot = root.replace(/\/+$/, '') || '/';
  return {
    root, name: posix.basename(cleanRoot) || cleanRoot, kind,
    ...(head ? { head } : {}),
    ...(branch.upstream ? { upstream: branch.upstream, ahead: branch.ahead, behind: branch.behind } : {}),
    hasRemotes,
  };
}

/** Records of `git log --format=%H%x00%P%x00%an%x00%ai%x00%s%x00%B%x00`: six NUL-terminated fields each. */
export function parseGraphRecords(output, decorations) {
  const fields = String(output).split('\0'), entries = [];
  for (let at = 0; at + 5 < fields.length; at += 6) {
    const hashFull = fields[at].trim(), parents = fields[at + 1].split(' ').filter(Boolean);
    if (!OID.test(hashFull) || parents.some(parent => !OID.test(parent))) throw graphFailure('git-failed', 'Invalid Git history output');
    entries.push({ hash: hashFull.slice(0, 7), hashFull, parents, author: fields[at + 2], date: fields[at + 3], subject: fields[at + 4], message: fields[at + 5], refs: decorations?.get(hashFull) ?? [] });
  }
  return entries;
}

const KINDS = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'conflicted' };

/** Parse `git status --porcelain=v2 --branch -z` into the branch and a flat list of changed paths. */
export function parseStatus(output, prefix = '') {
  const branch = { head: null, oid: null, upstream: null, ahead: 0, behind: 0, detached: false };
  const entries = [];
  const fields = output.split('\0');
  const inside = path => prefix === '' ? path : path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
  for (let at = 0; at < fields.length; at++) {
    const field = fields[at];
    if (field === '') continue;
    if (field.startsWith('# ')) {
      const [key, ...rest] = field.slice(2).split(' ');
      const value = rest.join(' ');
      if (key === 'branch.head') { branch.head = value; branch.detached = value === '(detached)'; }
      else if (key === 'branch.oid') branch.oid = value === '(initial)' ? null : value;
      else if (key === 'branch.upstream') branch.upstream = value;
      else if (key === 'branch.ab') { const [ahead, behind] = value.split(' '); branch.ahead = Number(ahead.slice(1)); branch.behind = Number(behind.slice(1)); }
      continue;
    }
    const type = field[0];
    if (type === '?') {
      const path = inside(field.slice(2));
      if (path !== undefined) entries.push({ path, index: '.', worktree: '?', kind: 'untracked', staged: false, unstaged: true });
    } else if (type === '1' || type === '2' || type === 'u') {
      const parts = field.split(' ');
      const xy = parts[1];
      const skip = type === '1' ? 8 : type === '2' ? 9 : 10;
      const path = parts.slice(skip).join(' ');
      let orig;
      if (type === '2') orig = fields[++at];
      const relative = inside(path);
      if (relative === undefined) continue;
      const [index, worktree] = [xy[0], xy[1]];
      const conflicted = type === 'u';
      const letter = conflicted ? 'U' : index !== '.' ? index : worktree;
      entries.push({
        path: relative, ...(orig !== undefined ? { orig: inside(orig) ?? orig } : {}), index, worktree,
        kind: conflicted ? 'conflicted' : KINDS[letter] ?? 'modified', staged: !conflicted && index !== '.', unstaged: conflicted || worktree !== '.',
      });
    }
  }
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { branch, entries };
}

/** Parse `git log` records written with the separators of {@link LOG_FORMAT}. */
export function parseLog(output) {
  return output.split('\x1e').map(record => record.replace(/^\n/, '')).filter(Boolean).map(record => {
    const [hash, short, author, email, date, parents, refs, subject] = record.split('\x1f');
    return { hash, short, author, email, date, parents: parents ? parents.split(' ') : [], refs: refs ? refs.split(', ').filter(Boolean) : [], subject };
  });
}

/** Entries of `git config --show-scope --list -z`. */
export function parseConfigList(text) {
  const parts = String(text).split('\0'), entries = [];
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const newline = parts[at + 1].indexOf('\n');
    entries.push({ scope: parts[at], key: (newline === -1 ? parts[at + 1] : parts[at + 1].slice(0, newline)).toLowerCase(), value: newline === -1 ? '' : parts[at + 1].slice(newline + 1) });
  }
  return entries;
}

const ALWAYS_UNSAFE_KEYS = /^include\.path$|^includeif\..+\.path$|^core\.(?:worktree|alternaterefscommand)$|^merge\..+\.driver$|^diff\..+\.(?:command|textconv|driver)$|^extensions\.partialclone$|^remote\..+\.(?:promisor|partialclonefilter)$|^ssh\.variant$|^gpg\.ssh\.defaultkeycommand$|^submodule\.recurse$|^submodule\..+\.update$|^alias\..+$|^lfs\..+$/s;
const EXTENSIONS_KEY = /^extensions\..+$/s;
const NETWORK_KEYS = /^core\.(?:sshcommand|gitproxy|askpass)$|^remote\..+\.(?:uploadpack|receivepack|vcs|proxy)$|^credential\.(?:.+\.)?helper$|^protocol\.(?:.+\.)?allow$|^http\.(?:.+\.)?(?:proxy|proxyauthmethod|sslverify|sslcainfo|sslcapath|sslkey|sslcert|sslbackend|schannelcheckrevoke|extraheader|cookiefile|followredirects)$|^url\..+\.(?:push)?insteadof$/s;
const UNSAFE_KEY_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const FILTER_KEY = /^filter\..+\.(?:clean|smudge|process)$/s;

export function unsafeConfigKeys(entries, { network = false } = {}) {
  const bad = [];
  for (const { scope, key, value } of entries) {
    if (scope !== 'local' && scope !== 'worktree') continue;
    if (UNSAFE_KEY_CHARS.test(key)) { bad.push(key.replace(UNSAFE_KEY_CHARS, '?')); continue; }
    const valTrim = String(value ?? '').trim();
    if (key === 'core.repositoryformatversion') {
      if (valTrim !== '0' && valTrim !== '1') bad.push(key);
    } else if (EXTENSIONS_KEY.test(key)) {
      const valLower = valTrim.toLowerCase();
      if (key !== 'extensions.objectformat' || (valLower !== 'sha1' && valLower !== 'sha256')) bad.push(key);
    } else if (FILTER_KEY.test(key)) { if (!LFS_FILTERS.has(valTrim)) bad.push(key); }
    else if (ALWAYS_UNSAFE_KEYS.test(key)) bad.push(key);
    else if (network && NETWORK_KEYS.test(key)) bad.push(key);
  }
  return [...new Set(bad)];
}

const REMOTE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const GENERIC_SECRET_PATTERNS = [
  [/((?:https?|ssh):\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1***@'],
  [/(Authorization:\s*(?:Bearer|Basic|Token)\s+)[^\s'"]+/gi, '$1***'],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-(?:ant-)?[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g, '***'],
];
export const redact = (text, secrets = []) => {
  let out = String(text ?? '');
  for (const secret of Array.isArray(secrets) ? secrets : []) {
    if (!secret) continue;
    out = out.split(secret).join('***');
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) out = out.split(encoded).join('***');
  }
  for (const [re, rep] of GENERIC_SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
};

/** Scoped per-host Git credential helper passed via env only (bare host only — NEVER used in Docker sandboxes). */
export function credentialConfig(credentials, scheme = 'https') {
  requireThat(Array.isArray(credentials) && credentials.length <= 16, 'invalid-credentials', 'at most 16 credentials');
  const config = ['-c', 'credential.helper='], env = {};
  credentials.forEach((credential, index) => {
    requireThat(credential !== null && typeof credential === 'object' && typeof credential.host === 'string' && REMOTE_HOST.test(credential.host), 'invalid-credentials', 'a credential names a host like github.com');
    requireThat(typeof credential.token === 'string' && credential.token.length >= 1 && credential.token.length <= 16384 && !CONTROL.test(credential.token), 'invalid-credentials', 'the token is not usable');
    requireThat(typeof credential.username === 'string' && credential.username.length >= 1 && credential.username.length <= 200 && !CONTROL.test(credential.username), 'invalid-credentials', 'the user name is not usable');
    const user = 'AGENT_STUDIO_GIT_USER_' + index, secret = 'AGENT_STUDIO_GIT_TOKEN_' + index;
    env[user] = credential.username;
    env[secret] = credential.token;
    const helper = '!f() { test "$1" = get && printf \'username=%s\\npassword=%s\\n\' "$' + user + '" "$' + secret + '"; }; f';
    config.push('-c', 'credential.' + scheme + '://' + credential.host + '.helper=' + helper);
  });
  return { config, env, secrets: credentials.map(credential => credential.token) };
}

/**
 * Zero-secret Git gateway rewrite for Docker --network none sandboxes (I10):
 * redirects HTTPS remotes to the container-external Egress Gateway (`/_git/<host>/`) so tokens never enter the container.
 */
export function gatewayGitConfig(hosts, { gatewayBase = 'http://127.0.0.1:18080/_git', scheme = 'https' } = {}) {
  requireThat(Array.isArray(hosts) && hosts.length <= 16, 'invalid-credentials', 'at most 16 git hosts');
  const config = ['-c', 'credential.helper='];
  for (const raw of hosts) {
    const host = typeof raw === 'string' ? raw : raw?.host;
    requireThat(typeof host === 'string' && REMOTE_HOST.test(host), 'invalid-credentials', 'a git gateway host must look like github.com');
    const lower = host.toLowerCase();
    const prefix = `url.${gatewayBase}/${lower}/.insteadOf=`;
    config.push('-c', `${prefix}${scheme}://${host}/`);
    config.push('-c', `${prefix}${scheme}://git@${host}/`);
    config.push('-c', `${prefix}${scheme}://x-access-token@${host}/`);
    config.push('-c', `${prefix}${scheme}://oauth2@${host}/`);
    if (scheme === 'https') {
      config.push('-c', `${prefix}git@${host}:`);
      config.push('-c', `${prefix}ssh://git@${host}/`);
    }
  }
  return { config, env: {}, secrets: [] };
}
