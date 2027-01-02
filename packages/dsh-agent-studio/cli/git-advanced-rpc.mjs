// Wave AA1-A / AA1-D: Advanced Git RPCs (Commit Graph, Stash, Cherry-Pick, Revert, Branch Delete)
// and Workspace-Confined Fast File/Content Search (`file.search`) over Zero-SSH GitService.
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { BASE_CONFIG, BASE_ENV, BRANCH, LIMITS, SHORT_OID, redact } from '../git/git-parse.mjs';
import { scrubCollabText } from './task-autonomy-helpers.mjs';

export const GIT_ADVANCED_RPC_METHODS = Object.freeze([
  'git.graph',
  'git.stash.list',
  'git.stash.push',
  'git.stash.pop',
  'git.stash.apply',
  'git.stash.drop',
  'git.cherry_pick',
  'git.revert',
  'git.branch.delete',
  'file.search',
]);

const ADVANCED_SET = new Set(GIT_ADVANCED_RPC_METHODS);
export const isGitAdvancedRpc = method => ADVANCED_SET.has(method);

const STASH_REF_RE = /^stash@\{\d{1,3}\}$/;
const MAX_STASHES = 50;
const MAX_SEARCH_FILES = 40;
const MAX_SEARCH_MATCHES = 60;
const SEARCH_BYTES = 256 * 1024;
const CTRL_RE = /[\u0000-\u001f\u007f]/;

function enqueueGitWrite(gitSvc, fn) {
  if (gitSvc?.queue && typeof gitSvc.queue.then === 'function') {
    const queued = gitSvc.queue.then(fn, fn);
    gitSvc.queue = queued.then(() => undefined, () => undefined);
    return queued;
  }
  return fn();
}

async function runRawGit(gitSvc, args, { readOnly = false, ok = [0], maxBytes = LIMITS.output, signal } = {}) {
  const res = await gitSvc.run([gitSvc.git, ...BASE_CONFIG, ...args], {
    cwd: gitSvc.root,
    env: { ...BASE_ENV, ...(readOnly ? { GIT_OPTIONAL_LOCKS: '0' } : {}) },
    maxBytes,
    signal,
  });
  if (!ok.includes(res.exitCode)) {
    const said = redact(String(res.stderr || res.stdout || ''), []).trim();
    const lines = said.split('\n');
    const marked = lines.filter(l => /^(?:fatal|error):/i.test(l));
    const detail = (marked.length > 0 ? marked.slice(0, 4) : lines.slice(-4)).join(' ').slice(0, 500);
    throw Object.assign(new StudioError('git-failed', detail || `git ${args[0]} exited ${res.exitCode}`), { exitCode: res.exitCode });
  }
  return res;
}

function requireConnectedGit(principal, workspaceId, { workspaces, git }) {
  const ws = workspaces.get(principal, text(workspaceId, 'workspace_id', 128));
  requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected,
    'environment-unavailable', 'workspace must be connected before running git operations');
  requireThat(Boolean(git?.for), 'git-unavailable', 'git service unavailable');
  return { ws, gitSvc: git.for(ws.anchor_path) };
}

export function parseStashList(stdout) {
  const raw = String(stdout ?? '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [];
  return raw.split('\n').slice(0, MAX_STASHES).map(line => {
    const [ref = '', hash = '', message = '', date = ''] = line.split('\x1f');
    return { ref: ref.trim(), hash: hash.trim(), message: message.trim().slice(0, 240), date: date.trim() };
  }).filter(item => STASH_REF_RE.test(item.ref));
}

async function listStashes(gitSvc, signal) {
  const repo = await gitSvc.repository(signal);
  if (!repo.repository) return { repository: false, stashes: [] };
  const res = await runRawGit(gitSvc, ['stash', 'list', '--format=%gd%x1f%h%x1f%gs%x1f%ai'], { readOnly: true, ok: [0, 1], signal });
  return { repository: true, stashes: parseStashList(res.stdout) };
}

async function runWorkspaceSearch(gitSvc, { query, mode = 'both', signal }) {
  const cleanQ = String(query ?? '').trim();
  requireThat(cleanQ.length >= 1 && cleanQ.length <= 200 && !CTRL_RE.test(cleanQ), 'invalid-input', 'query must be 1..200 printable characters');
  const repo = await gitSvc.repository(signal);
  if (!repo.repository) return { query: cleanQ, files: [], matches: [], truncated: false };

  const needle = cleanQ.toLowerCase();
  let files = [];
  let matches = [];
  let truncated = false;

  if (mode === 'files' || mode === 'both') {
    const lsRes = await runRawGit(gitSvc, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      readOnly: true, ok: [0, 1], maxBytes: SEARCH_BYTES, signal,
    });
    if (lsRes.truncated) truncated = true;
    const allPaths = String(lsRes.stdout ?? '').split('\0').filter(Boolean);
    const ranked = [];
    for (const p of allPaths) {
      const lower = p.toLowerCase();
      const idx = lower.indexOf(needle);
      if (idx < 0) continue;
      const base = lower.slice(lower.lastIndexOf('/') + 1);
      const score = base.startsWith(needle) ? 0 : (base.includes(needle) ? 1 : 2);
      ranked.push({ path: p, score, len: p.length });
    }
    ranked.sort((a, b) => a.score - b.score || a.len - b.len || a.path.localeCompare(b.path));
    if (ranked.length > MAX_SEARCH_FILES) truncated = true;
    files = ranked.slice(0, MAX_SEARCH_FILES).map(r => r.path);
  }

  if (mode === 'content' || mode === 'both') {
    const grepRes = await runRawGit(
      gitSvc,
      ['grep', '-n', '-I', '-F', '-i', '--no-color', '--max-count=5', '-e', cleanQ, '--', '.'],
      { readOnly: true, ok: [0, 1], maxBytes: SEARCH_BYTES, signal },
    );
    if (grepRes.truncated) truncated = true;
    if (grepRes.exitCode === 0) {
      const lines = String(grepRes.stdout ?? '').replace(/\r\n/g, '\n').split('\n').filter(Boolean);
      for (const ln of lines) {
        if (matches.length >= MAX_SEARCH_MATCHES) { truncated = true; break; }
        const firstColon = ln.indexOf(':');
        if (firstColon <= 0) continue;
        const secondColon = ln.indexOf(':', firstColon + 1);
        if (secondColon <= firstColon) continue;
        const path = ln.slice(0, firstColon);
        const lineNo = Number(ln.slice(firstColon + 1, secondColon));
        const snippet = scrubCollabText(ln.slice(secondColon + 1), 220);
        if (path && Number.isInteger(lineNo) && lineNo > 0) {
          matches.push({ path, line: lineNo, text: snippet });
        }
      }
    }
  }

  return { query: cleanQ, files, matches, truncated };
}

export async function dispatchGitAdvancedRpc(method, input, signal, principal, deps = {}) {
  const { workspaces, git, store } = deps;
  switch (method) {
    case 'git.graph': {
      fields(input ?? {}, ['workspace_id', 'branch', 'count', 'cursor'], ['workspace_id']);
      const { ws, gitSvc } = requireConnectedGit(principal, input.workspace_id, { workspaces, git });
      const count = input.count === undefined ? 50 : Math.max(1, Math.min(200, Math.round(Number(input.count) || 50)));
      const res = await gitSvc.graph({
        ...(input.branch !== undefined ? { branch: text(input.branch, 'branch', 256) } : {}),
        ...(input.cursor !== undefined ? { cursor: text(input.cursor, 'cursor', 512) } : {}),
        count,
      }, signal);
      return { workspace_id: ws.workspace_id, ...res };
    }
    case 'git.stash.list': {
      fields(input ?? {}, ['workspace_id'], ['workspace_id']);
      const { ws, gitSvc } = requireConnectedGit(principal, input.workspace_id, { workspaces, git });
      return { workspace_id: ws.workspace_id, ...(await listStashes(gitSvc, signal)) };
    }
    case 'git.stash.push': {
      fields(input ?? {}, ['workspace_id', 'message', 'include_untracked'], ['workspace_id']);
      const { ws, gitSvc } = requireConnectedGit(principal, input.workspace_id, { workspaces, git });
      const msg = input.message ? text(input.message, 'message', 160).trim() : '';
      const includeUntracked = input.include_untracked === true;
      return enqueueGitWrite(gitSvc, async () => {
        await gitSvc.guard(signal, { fresh: true });
        const args = ['stash', 'push', ...(includeUntracked ? ['--include-untracked'] : []), ...(msg ? ['-m', msg] : [])];
        const res = await runRawGit(gitSvc, args, { signal });
        const stashes = (await listStashes(gitSvc, signal)).stashes;
        const status = await gitSvc.status(signal, { trusted: true });
        store?.audit?.(principal, 'git.stash.push', ws.workspace_id, 'pushed', { include_untracked: includeUntracked });
        return { workspace_id: ws.workspace_id, output: String(res.stdout || res.stderr || '').trim().slice(0, 400), stashes, status };
      });
    }
    case 'git.stash.pop':
    case 'git.stash.apply':
    case 'git.stash.drop': {
      const action = method.split('.').pop();
      fields(input ?? {}, ['workspace_id', 'ref', 'confirm'], ['workspace_id']);
      const { ws, gitSvc } = requireConnectedGit(principal, input.workspace_id, { workspaces, git });
      const ref = input.ref ? text(input.ref, 'ref', 24).trim() : 'stash@{0}';
      requireThat(STASH_REF_RE.test(ref), 'invalid-input', 'ref must be stash@{N}');
      if (action === 'drop') requireThat(input.confirm === true, 'confirmation-required', 'confirm: true is required to drop a stash');
      return enqueueGitWrite(gitSvc, async () => {
        await gitSvc.guard(signal, { fresh: true });
        const res = await runRawGit(gitSvc, ['stash', action, ref], { signal });
        const stashes = (await listStashes(gitSvc, signal)).stashes;
        const status = await gitSvc.status(signal, { trusted: true });
        store?.audit?.(principal, method, ws.workspace_id, action, { ref });
        return { workspace_id: ws.workspace_id, ref, output: String(res.stdout || res.stderr || '').trim().slice(0, 400), stashes, status };
      });
    }
    case 'git.cherry_pick': {
      fields(input ?? {}, ['workspace_id', 'hash'], ['workspace_id', 'hash']);
      const { ws, gitSvc } = requireConnectedGit(principal, input.workspace_id, { workspaces, git });
      const hash = text(input.hash, 'hash', 64).trim();
      requireThat(SHORT_OID.test(hash), 'invalid-git-ref', 'hash must be a valid git commit SHA');
      const status = await gitSvc.cherryPick({ hash }, signal);
      store?.audit?.(principal, 'git.cherry_pick', ws.workspace_id, 'done', { hash: hash.slice(0, 12) });
      return { workspace_id: ws.workspace_id, hash, status };
    }
    case 'git.revert': {
      fields(input ?? {}, ['workspace_id', 'hash'], ['workspace_id', 'hash']);
      const { ws, gitSvc } = requireConnectedGit(principal, input.workspace_id, { workspaces, git });
      const hash = text(input.hash, 'hash', 64).trim();
      requireThat(SHORT_OID.test(hash), 'invalid-git-ref', 'hash must be a valid git commit SHA');
      const status = await gitSvc.revert({ hash }, signal);
      store?.audit?.(principal, 'git.revert', ws.workspace_id, 'done', { hash: hash.slice(0, 12) });
      return { workspace_id: ws.workspace_id, hash, status };
    }
    case 'git.branch.delete': {
      fields(input ?? {}, ['workspace_id', 'branch', 'force', 'confirm'], ['workspace_id', 'branch']);
      const { ws, gitSvc } = requireConnectedGit(principal, input.workspace_id, { workspaces, git });
      const branch = text(input.branch, 'branch', 200).trim();
      requireThat(BRANCH.test(branch) && !branch.startsWith('-') && branch !== 'HEAD', 'invalid-git-ref', `invalid branch name "${branch}"`);
      const force = input.force === true;
      if (force) requireThat(input.confirm === true, 'confirmation-required', 'confirm: true is required to force-delete a branch');
      return enqueueGitWrite(gitSvc, async () => {
        await gitSvc.guard(signal, { fresh: true });
        const cur = await gitSvc.status(signal, { trusted: true });
        requireThat(cur.branch?.head !== branch, 'invalid-state', `cannot delete currently checked-out branch "${branch}"`);
        await runRawGit(gitSvc, ['branch', force ? '-D' : '-d', '--', branch], { signal });
        const branches = await gitSvc.branches(signal);
        store?.audit?.(principal, 'git.branch.delete', ws.workspace_id, force ? 'force_deleted' : 'deleted', { branch });
        return { workspace_id: ws.workspace_id, branch, deleted: true, branches };
      });
    }
    case 'file.search': {
      fields(input ?? {}, ['workspace_id', 'query', 'mode'], ['workspace_id', 'query']);
      const { ws, gitSvc } = requireConnectedGit(principal, input.workspace_id, { workspaces, git });
      const mode = input.mode ? text(input.mode, 'mode', 16).trim() : 'both';
      requireThat(mode === 'files' || mode === 'content' || mode === 'both', 'invalid-input', 'mode must be files, content, or both');
      return { workspace_id: ws.workspace_id, ...(await runWorkspaceSearch(gitSvc, { query: input.query, mode, signal })) };
    }
    default:
      throw new StudioError('unknown-method', `unknown git advanced method: ${method}`);
  }
}
