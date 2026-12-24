// Stage 8 Day-0 Onboarding RPCs: remote host folder creation (host.mkdir), direct Git URL clone
// (host.git.clone), and local Docker image discovery (host.docker.images) over existing daemon exec RPC.
import { posix } from 'node:path';
import { HostState, StudioError, fields, requireThat, text } from '../store.mjs';

export const HOST_ONBOARDING_RPC_METHODS = Object.freeze([
  'host.mkdir',
  'host.git.clone',
  'host.docker.images',
]);

const CTRL_RE = /[\u0000-\u001f\u007f]/;
const SCP_GIT_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9._/@-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/@-]+$/;

function validateAbsDir(raw, fieldName) {
  const s = text(raw, fieldName, 4096).trim();
  requireThat(s.startsWith('/') && !CTRL_RE.test(s), 'invalid-input', `${fieldName} must be an absolute POSIX path`);
  const parts = s.split('/');
  requireThat(!parts.includes('..'), 'invalid-input', `${fieldName} must not contain ".." segments`);
  return posix.normalize(s);
}

function validateFolderSegment(raw, fieldName) {
  const s = text(raw, fieldName, 120).trim();
  requireThat(
    s.length > 0 && s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\\') && !CTRL_RE.test(s),
    'invalid-input',
    `${fieldName} must be a single valid folder name`,
  );
  return s;
}

export function validateGitCloneUrl(raw) {
  const url = text(raw, 'repo_url', 2048).trim();
  requireThat(url.length > 0 && !/\s/.test(url) && !CTRL_RE.test(url), 'invalid-input', 'repo_url must not contain spaces or control characters');
  requireThat(!url.startsWith('-'), 'invalid-input', 'repo_url must not start with "-"');
  if (SCP_GIT_RE.test(url)) return { url, sanitized: url };
  let parsed;
  try { parsed = new URL(url); } catch {
    throw new StudioError('invalid-input', 'repo_url must be a valid https://, http://, ssh://, or git@host:org/repo URL');
  }
  requireThat(['https:', 'http:', 'ssh:'].includes(parsed.protocol), 'invalid-input', `unsupported git protocol "${parsed.protocol}"`);
  requireThat(Boolean(parsed.hostname), 'invalid-input', 'repo_url must include a host');
  const safe = new URL(parsed.href);
  if (safe.password) safe.password = '***';
  return { url, sanitized: safe.href };
}

export function deriveCloneFolderName(repoUrl) {
  const cleaned = String(repoUrl ?? '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const tail = cleaned.split(/[/:]/).filter(Boolean).pop() ?? '';
  return tail.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'repo';
}

function resolveCloneProxyEnv(profiles, principal, host) {
  const env = { GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '0' };
  let proxyUrl = '';
  try {
    const prof = profiles?.assignedForExecution
      ? profiles.assignedForExecution(principal, host.host_id)
      : (host.profile_id ? profiles?.get?.(principal, host.profile_id) : null);
    const rules = Array.isArray(prof?.content?.egress_rules) ? prof.content.egress_rules : [];
    const proxyRule = rules.find(r => r?.action === 'proxy' && typeof r.upstream === 'string' && r.upstream.trim());
    if (proxyRule) proxyUrl = proxyRule.upstream.trim();
  } catch (err) {
    console.warn('host-onboarding: proxy profile lookup skipped:', err?.message ?? err);
  }
  if (!proxyUrl && typeof host?.proxy_url === 'string' && host.proxy_url.trim()) proxyUrl = host.proxy_url.trim();
  if (proxyUrl && /^https?:\/\//i.test(proxyUrl)) {
    env.HTTPS_PROXY = proxyUrl;
    env.HTTP_PROXY = proxyUrl;
    env.https_proxy = proxyUrl;
    env.http_proxy = proxyUrl;
  }
  return env;
}

export function parseDockerImagesOutput(stdout) {
  const seen = new Set();
  const list = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [refRaw = '', size = '', id = ''] = line.split('\t');
    const image = refRaw.trim();
    if (!image || image.includes('<none>')) continue;
    if (seen.has(image)) continue;
    seen.add(image);
    const recommended = /agent-studio-sandbox/i.test(image);
    list.push({ image, size: size.trim(), id: id.trim(), recommended });
  }
  list.sort((a, b) => Number(b.recommended) - Number(a.recommended) || a.image.localeCompare(b.image));
  return list;
}

function resolveReadyHostDaemon(principal, hostId, { hosts, daemons }) {
  const host = hosts.get(principal, hostId);
  requireThat(host.state === HostState.ready, 'host-not-ready', `host ${host.name} is not ready`);
  const daemon = daemons?.getClient?.(host.host_id);
  requireThat(daemon && !daemon.closed, 'daemon-offline', `host ${host.name} daemon is not connected`);
  return { host, daemon };
}

export async function handleHostMkdir(principal, input, deps, execCmd) {
  fields(input, ['host_id', 'path', 'name'], ['host_id', 'path', 'name']);
  const hostId = text(input.host_id, 'host_id');
  const parent = validateAbsDir(input.path, 'path');
  const name = validateFolderSegment(input.name, 'name');
  const target = posix.join(parent, name);
  const { daemon } = resolveReadyHostDaemon(principal, hostId, deps);
  const res = await execCmd(daemon, ['mkdir', '-p', '--', target], { timeoutMs: 10_000 });
  requireThat(!res.timedOut && res.exitCode === 0, 'mkdir-failed', res.stderr.trim() || `mkdir failed (exit=${res.exitCode})`);
  deps.store?.audit?.(principal, 'host.mkdir', hostId, 'created', { path: target });
  return { host_id: hostId, path: target, parent, name };
}

export async function handleHostGitClone(principal, input, deps, execCmd) {
  fields(input, ['host_id', 'repo_url', 'parent_dir', 'folder_name', 'branch', 'shallow'], ['host_id', 'repo_url']);
  const hostId = text(input.host_id, 'host_id');
  const { url, sanitized } = validateGitCloneUrl(input.repo_url);
  const { host, daemon } = resolveReadyHostDaemon(principal, hostId, deps);
  let parentDir = input.parent_dir ? validateAbsDir(input.parent_dir, 'parent_dir') : '';
  if (!parentDir) {
    const home = await daemon.hostBrowse(undefined, false, { timeoutMs: 10_000 });
    parentDir = validateAbsDir(home?.path || home?.home || '/tmp', 'parent_dir');
  }
  const folderName = input.folder_name
    ? validateFolderSegment(input.folder_name, 'folder_name')
    : validateFolderSegment(deriveCloneFolderName(url), 'folder_name');
  const branch = input.branch ? text(input.branch, 'branch', 128).trim() : '';
  if (branch) {
    requireThat(!branch.startsWith('-') && BRANCH_RE.test(branch), 'invalid-input', 'invalid git branch name');
  }
  const target = posix.join(parentDir, folderName);

  const prep = await execCmd(daemon, [
    '/bin/sh', '-c',
    'mkdir -p -- "$1" && if [ -e "$2" ] && [ -n "$(ls -A "$2" 2>/dev/null)" ]; then echo "TARGET_EXISTS" >&2; exit 2; fi',
    '_', parentDir, target,
  ], { timeoutMs: 10_000 });
  requireThat(prep.exitCode !== 2, 'target-exists', `directory "${target}" already exists and is not empty`);
  requireThat(!prep.timedOut && prep.exitCode === 0, 'clone-prep-failed', prep.stderr.trim() || 'failed to prepare clone directory');

  const argv = ['git', 'clone', '--no-recurse-submodules'];
  if (input.shallow === true) argv.push('--depth', '1');
  if (branch) argv.push('--branch', branch);
  argv.push('--', url, target);
  const env = resolveCloneProxyEnv(deps.profiles, principal, host);
  const cloned = await execCmd(daemon, argv, { cwd: parentDir, env, timeoutMs: 120_000 });
  if (cloned.timedOut) throw new StudioError('git-clone-timeout', 'git clone timed out after 120s');
  requireThat(cloned.exitCode === 0, 'git-clone-failed', (cloned.stderr || cloned.stdout).trim().slice(0, 400) || `git clone exited ${cloned.exitCode}`);

  deps.store?.audit?.(principal, 'host.git.clone', hostId, 'cloned', { path: target, repo_url: sanitized, branch: branch || null });
  return { host_id: hostId, path: target, name: folderName, repo_url: sanitized, branch: branch || null };
}

export async function handleHostDockerImages(principal, input, deps, execCmd) {
  fields(input, ['host_id'], ['host_id']);
  const hostId = text(input.host_id, 'host_id');
  const { host, daemon } = resolveReadyHostDaemon(principal, hostId, deps);
  if (!host.docker_ready) return { host_id: hostId, docker_ready: false, images: [] };
  const res = await execCmd(daemon, ['docker', 'images', '--format', '{{.Repository}}:{{.Tag}}\t{{.Size}}\t{{.ID}}'], { timeoutMs: 10_000 });
  if (res.timedOut || res.exitCode !== 0) {
    return { host_id: hostId, docker_ready: true, images: [], error: (res.stderr || '').trim().slice(0, 200) || 'docker images failed' };
  }
  return { host_id: hostId, docker_ready: true, images: parseDockerImagesOutput(res.stdout) };
}

export async function dispatchHostOnboardingRpc(method, input, principal, deps, execCmd) {
  switch (method) {
    case 'host.mkdir': return handleHostMkdir(principal, input, deps, execCmd);
    case 'host.git.clone': return handleHostGitClone(principal, input, deps, execCmd);
    case 'host.docker.images': return handleHostDockerImages(principal, input, deps, execCmd);
    default: throw new StudioError('unknown-method');
  }
}
