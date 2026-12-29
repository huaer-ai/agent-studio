// Control-plane Git helpers for M2 managed worktrees:
// - target-side status (runs inside container when sandbox=true, never touches host .git)
// - settle push via Egress Gateway in sandbox mode (zero host secrets, I10) with explicit worktree-no-upstream guard
// - strict whitelist parser + SHA-256 confirmation digest for .agent-studio/worktree.json
import { createHash } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import {
  BASE_CONFIG, BASE_ENV, BRANCH, LIMITS, NETWORK_ENV, NETWORK_TIMEOUT_MS, OID,
  credentialConfig, gatewayGitConfig, literalPath, redact,
} from './git-parse.mjs';

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_BASE_REF = /^[A-Za-z0-9][A-Za-z0-9._/@^-]{0,199}$/;
const ALLOWED_INIT_KEYS = new Set(['setup_commands', 'readonly_caches']);
const MAX_INIT_COMMANDS = 16;
const MAX_INIT_CMD_LEN = 1024;
const MAX_INIT_CACHES = 16;

function validateBaseSpec(baseCommit, baseRef) {
  if (typeof baseCommit === 'string' && baseCommit.trim() !== '') {
    const clean = baseCommit.trim();
    requireThat(OID.test(clean), 'invalid-git-ref', `invalid base_commit: ${clean.slice(0, 64)}`);
    return clean;
  }
  if (typeof baseRef === 'string' && baseRef.trim() !== '') {
    const clean = baseRef.trim();
    requireThat(SAFE_BASE_REF.test(clean) && !clean.includes('..') && !clean.includes('@{'), 'invalid-git-ref', `invalid base_ref: ${clean.slice(0, 64)}`);
    return clean;
  }
  return '';
}

function parseAheadBehind(raw) {
  const parts = String(raw ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { behind: 0, ahead: 0 };
  const behind = Number.parseInt(parts[0], 10);
  const ahead = Number.parseInt(parts[1], 10);
  return {
    behind: Number.isFinite(behind) && behind >= 0 ? behind : 0,
    ahead: Number.isFinite(ahead) && ahead >= 0 ? ahead : 0,
  };
}

function parseWorktreeCommits(raw) {
  const out = [];
  for (const line of String(raw ?? '').trim().split('\n')) {
    if (!line) continue;
    const [hash, short, date, subject] = line.split('\x1f');
    if (!hash || !short) continue;
    out.push({ hash, short, date: date ?? '', subject: subject ?? '' });
  }
  return out;
}

/**
 * Compute worktree dirty/ahead/behind/commits strictly through the target GitService
 * (runs inside the container when gitService.sandbox === true, honoring M2 execution-location separation).
 */
export async function worktreeStatusOnTarget(gitService, { baseCommit, baseRef, hasUpstream = false, upstreamUrl = null, signal } = {}) {
  requireThat(gitService && typeof gitService.status === 'function' && typeof gitService.run === 'function', 'invalid-git-service');
  const baseSpec = validateBaseSpec(baseCommit, baseRef);
  const status = await gitService.status(signal);
  const entries = Array.isArray(status.entries) ? status.entries : [];
  let staged = 0, unstaged = 0, untracked = 0;
  for (const e of entries) {
    if (e.kind === 'untracked') untracked += 1;
    else {
      if (e.staged) staged += 1;
      if (e.unstaged) unstaged += 1;
    }
  }

  let ahead = 0, behind = 0, commits = [];
  if (baseSpec) {
    const runOpts = { cwd: gitService.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: LIMITS.output, signal };
    const ab = await gitService.run([gitService.git, ...BASE_CONFIG, 'rev-list', '--left-right', '--count', `${baseSpec}...HEAD`], runOpts);
    if (ab.exitCode === 0) ({ ahead, behind } = parseAheadBehind(ab.stdout));
    const log = await gitService.run([gitService.git, ...BASE_CONFIG, 'log', '--no-ext-diff', '--no-textconv', '--format=%H%x1f%h%x1f%aI%x1f%s', '-n', '50', `${baseSpec}..HEAD`], runOpts);
    if (log.exitCode === 0) commits = parseWorktreeCommits(log.stdout);
  }

  return {
    branch: status.branch?.head ?? null,
    head: status.branch?.oid ?? null,
    dirty: staged > 0 || unstaged > 0 || untracked > 0,
    staged,
    unstaged,
    untracked,
    ahead,
    behind,
    commits,
    has_upstream: hasUpstream === true,
    upstream_url: hasUpstream && typeof upstreamUrl === 'string' ? upstreamUrl : null,
    execution_location: gitService.sandbox ? 'container' : 'host',
  };
}

/**
 * Push a managed worktree task branch to its upstream remote.
 * - Fails explicitly with `worktree-no-upstream` when the source repo had no remote upstream.
 * - Inside Docker sandboxes (`gitService.sandbox === true`), ALWAYS routes through container-external
 *   Egress Gateway (`gatewayGitConfig`) so real tokens NEVER enter the container (I10).
 */
export async function worktreeSettlePush(gitService, {
  branch,
  commitSha,
  hasUpstream = false,
  remote = 'origin',
  setUpstream = true,
  credentials = [],
  gatewayHosts,
  signal,
} = {}) {
  requireThat(gitService && typeof gitService.guard === 'function' && typeof gitService.run === 'function', 'invalid-git-service');
  if (hasUpstream !== true) {
    throw new StudioError('worktree-no-upstream', 'This worktree was created from a local repository without a remote upstream; configure a remote or export patches manually.');
  }
  requireThat(typeof branch === 'string' && branch !== 'HEAD' && BRANCH.test(branch) && !branch.startsWith('-') && !branch.includes('..') && !branch.includes('@{'), 'invalid-git-ref', 'invalid branch name');
  if (commitSha !== undefined && commitSha !== null) {
    requireThat(typeof commitSha === 'string' && OID.test(commitSha), 'invalid-git-ref', 'invalid commitSha');
  }
  requireThat(typeof remote === 'string' && REMOTE_NAME.test(remote), 'invalid-git-ref', 'invalid remote name');

  const execPush = async () => {
    signal?.throwIfAborted();
    await gitService.guard(signal, { fresh: true, network: true });
    signal?.throwIfAborted();

    const useGateway = gitService.sandbox === true || Array.isArray(gatewayHosts);
    const scheme = gitService.credentialScheme ?? 'https';
    let auth;
    if (useGateway) {
      const hosts = Array.isArray(gatewayHosts)
        ? gatewayHosts.map(h => (typeof h === 'string' ? h : h?.host)).filter(Boolean)
        : (Array.isArray(credentials) ? credentials.map(c => c?.host).filter(Boolean) : []);
      auth = gatewayGitConfig(hosts, { scheme });
    } else {
      auth = credentialConfig(credentials, scheme);
    }

    const allowProtocol = gitService.protocols ?? (useGateway ? 'http:https' : NETWORK_ENV.GIT_ALLOW_PROTOCOL);
    const srcRef = commitSha ? commitSha : `refs/heads/${branch}`;
    const refspec = `${srcRef}:refs/heads/${branch}`;
    const pushArgs = [
      ...auth.config,
      'push',
      ...(setUpstream ? ['--set-upstream'] : []),
      '--no-recurse-submodules',
      '--',
      remote,
      refspec,
    ];
    const result = await gitService.run([gitService.git, ...BASE_CONFIG, ...pushArgs], {
      cwd: gitService.root,
      env: { ...BASE_ENV, ...NETWORK_ENV, GIT_ALLOW_PROTOCOL: allowProtocol, ...auth.env },
      maxBytes: LIMITS.output,
      timeoutMs: NETWORK_TIMEOUT_MS,
      signal,
    });
    const output = redact(String(result.stderr || result.stdout || ''), auth.secrets).trim().slice(-2000);
    if (result.exitCode !== 0) {
      throw Object.assign(new StudioError('git-failed', output || `git push exited ${result.exitCode}`), {
        exitCode: result.exitCode,
        stderr: redact(String(result.stderr ?? ''), auth.secrets),
      });
    }
    return { pushed: true, remote, branch, ...(commitSha ? { commit_sha: commitSha } : {}), output };
  };

  if (gitService.queue && typeof gitService.queue.then === 'function') {
    const queued = gitService.queue.then(execPush);
    gitService.queue = queued.then(() => undefined, () => undefined);
    return queued;
  }
  return execPush();
}

/**
 * Strictly parse repo-authored `.agent-studio/worktree.json` using an explicit whitelist:
 * ONLY `setup_commands` and `readonly_caches` are accepted (M2 §3.2).
 */
export function parseWorktreeInitConfig(rawInput) {
  let doc = rawInput;
  if (typeof rawInput === 'string') {
    requireThat(rawInput.length <= 64 * 1024, 'invalid-worktree-config', '.agent-studio/worktree.json exceeds 64 KiB');
    try {
      doc = JSON.parse(rawInput);
    } catch {
      throw new StudioError('invalid-worktree-config', '.agent-studio/worktree.json is not valid JSON');
    }
  }
  requireThat(doc !== null && typeof doc === 'object' && !Array.isArray(doc), 'invalid-worktree-config', 'worktree.json must be a JSON object');
  for (const key of Object.keys(doc)) {
    requireThat(ALLOWED_INIT_KEYS.has(key), 'invalid-worktree-config', `unsupported key in .agent-studio/worktree.json: ${key}`);
  }

  const setup_commands = [];
  if (doc.setup_commands !== undefined) {
    requireThat(Array.isArray(doc.setup_commands) && doc.setup_commands.length <= MAX_INIT_COMMANDS, 'invalid-worktree-config', `setup_commands must be an array of at most ${MAX_INIT_COMMANDS} commands`);
    for (const cmd of doc.setup_commands) {
      requireThat(typeof cmd === 'string' && cmd.trim().length > 0 && cmd.length <= MAX_INIT_CMD_LEN && !cmd.includes('\0'), 'invalid-worktree-config', 'each setup command must be a non-empty string without NUL bytes');
      setup_commands.push(cmd);
    }
  }

  const readonly_caches = [];
  if (doc.readonly_caches !== undefined) {
    requireThat(Array.isArray(doc.readonly_caches) && doc.readonly_caches.length <= MAX_INIT_CACHES, 'invalid-worktree-config', `readonly_caches must be an array of at most ${MAX_INIT_CACHES} relative paths`);
    for (const rel of doc.readonly_caches) {
      readonly_caches.push(literalPath(rel));
    }
  }

  return { setup_commands, readonly_caches: [...new Set(readonly_caches)] };
}

/** Deterministic SHA-256 confirmation digest for repo-authored `.agent-studio/worktree.json` setup hooks. */
export function worktreeInitDigest(config) {
  const canonical = JSON.stringify({
    setup_commands: config.setup_commands ?? [],
    readonly_caches: config.readonly_caches ?? [],
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Enforce M2 §3.2 trust boundary for repo-authored `setup_commands`:
 * - `sandbox` workspaces run inside `--network none` isolation with zero host secrets.
 * - `host` workspaces MUST require explicit user confirmation of the exact command SHA-256 digest.
 */
export function requireWorktreeInitApproval(config, { kind, confirmedDigest } = {}) {
  const digest = worktreeInitDigest(config);
  if (!config.setup_commands || config.setup_commands.length === 0) {
    return { approved: true, digest, requires_confirmation: false };
  }
  if (kind === 'sandbox') {
    return { approved: true, digest, requires_confirmation: false };
  }
  if (confirmedDigest === digest) {
    return { approved: true, digest, requires_confirmation: true };
  }
  throw Object.assign(
    new StudioError('worktree-init-confirmation-required', 'Host worktree setup_commands require explicit user confirmation before execution.'),
    { digest, commands: config.setup_commands },
  );
}
