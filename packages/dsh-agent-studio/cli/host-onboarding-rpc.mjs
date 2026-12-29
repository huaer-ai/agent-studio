// Stage 8 Day-0 Onboarding RPCs: remote host folder creation (host.mkdir), direct Git URL clone
// (host.git.clone), and local Docker image discovery (host.docker.images) over existing daemon exec RPC.
import { posix } from 'node:path';
import { HostState, StudioError, fields, requireThat, text } from '../store.mjs';
import { BASE_CONFIG, redact } from '../git/git-parse.mjs';
import { isLoopbackOrMetadataPluginHost } from '../profiles/host-guard.mjs';

export const HOST_ONBOARDING_RPC_METHODS = Object.freeze([
  'host.mkdir',
  'host.git.clone',
  'host.docker.images',
  'host.docker.pull',
]);

export const DEFAULT_PREBUILT_SANDBOX_IMAGES = Object.freeze([
  Object.freeze({
    image: 'ghcr.io/huaer-ai/agent-studio-sandbox:all-in-one-v0.8.0',
    variant: 'all-in-one',
    clis: Object.freeze(['claude', 'codex', 'opencode']),
    platforms: Object.freeze(['linux/amd64', 'linux/arm64']),
    recommended: true,
  }),
  Object.freeze({
    image: 'ghcr.io/huaer-ai/agent-studio-sandbox:v0.8.0',
    variant: 'base',
    clis: Object.freeze([]),
    platforms: Object.freeze(['linux/amd64', 'linux/arm64']),
    recommended: false,
  }),
]);

const DOCKER_PULL_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$/;

export function validatePullImageRef(raw) {
  const image = text(raw, 'image', 255).trim();
  requireThat(
    image.length > 0 && !image.startsWith('-') && !/\s/.test(image) && !CTRL_RE.test(image) && !image.includes('..') && DOCKER_PULL_IMAGE_RE.test(image),
    'invalid-input',
    'image must be a valid OCI image reference',
  );
  if (image.includes('@sha256:')) {
    requireThat(/@sha256:[a-f0-9]{64}$/.test(image), 'invalid-input', 'invalid image digest format');
    return image;
  }
  const lastSlash = image.lastIndexOf('/');
  const tail = lastSlash >= 0 ? image.slice(lastSlash + 1) : image;
  const colon = tail.indexOf(':');
  const tag = colon > 0 ? tail.slice(colon + 1) : '';
  requireThat(tag.length > 0 && tag !== 'latest' && tag !== 'local', 'invalid-input', 'image must specify an immutable version tag (not :latest or :local)');
  return image;
}

export function getPrebuiltSandboxImages(env = process.env) {
  const custom = String(env?.AGENT_STUDIO_PREBUILT_SANDBOX_IMAGE ?? '').trim();
  if (!custom) return DEFAULT_PREBUILT_SANDBOX_IMAGES.map(x => ({ ...x, clis: [...x.clis], platforms: [...x.platforms] }));
  try {
    const valid = validatePullImageRef(custom);
    const base = DEFAULT_PREBUILT_SANDBOX_IMAGES
      .filter(x => x.image !== valid)
      .map(x => ({ ...x, clis: [...x.clis], platforms: [...x.platforms] }));
    return [{ image: valid, variant: 'custom', clis: ['claude', 'codex', 'opencode'], platforms: ['linux/amd64', 'linux/arm64'], recommended: true }, ...base];
  } catch {
    return DEFAULT_PREBUILT_SANDBOX_IMAGES.map(x => ({ ...x, clis: [...x.clis], platforms: [...x.platforms] }));
  }
}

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

const FORBIDDEN_HOST_PREFIXES = ['/etc', '/proc', '/sys', '/dev', '/boot', '/bin', '/sbin', '/usr', '/lib', '/lib64'];

function assertSafeTargetDir(absPath, fieldName) {
  requireThat(
    absPath !== '/' && !FORBIDDEN_HOST_PREFIXES.some(p => absPath === p || absPath.startsWith(`${p}/`)),
    'unsafe-path',
    `${fieldName} cannot target protected system path "${absPath}"`,
  );
  requireThat(
    !/(?:^|\/)(?:\.ssh|\.gnupg|\.agent-studio\/(?:daemon|daemon-state))(?:\/|$)/.test(absPath),
    'unsafe-path',
    `${fieldName} cannot target protected credentials or daemon state path`,
  );
  return absPath;
}

export function validateGitCloneUrl(raw) {
  const url = text(raw, 'repo_url', 2048).trim();
  requireThat(url.length > 0 && !/\s/.test(url) && !CTRL_RE.test(url), 'invalid-input', 'repo_url must not contain spaces or control characters');
  requireThat(!url.startsWith('-'), 'invalid-input', 'repo_url must not start with "-"');
  if (SCP_GIT_RE.test(url)) {
    const scpHost = url.slice(url.indexOf('@') + 1, url.indexOf(':'));
    requireThat(!isLoopbackOrMetadataPluginHost(scpHost), 'egress-ssrf-blocked', `repo_url host "${scpHost}" is forbidden`);
    return { url, sanitized: url };
  }
  let parsed;
  try { parsed = new URL(url); } catch {
    throw new StudioError('invalid-input', 'repo_url must be a valid https://, http://, ssh://, or git@host:org/repo URL');
  }
  requireThat(['https:', 'http:', 'ssh:'].includes(parsed.protocol), 'invalid-input', `unsupported git protocol "${parsed.protocol}"`);
  requireThat(Boolean(parsed.hostname), 'invalid-input', 'repo_url must include a host');
  const hasEmbeddedSecret = Boolean(parsed.password) || (parsed.protocol !== 'ssh:' && Boolean(parsed.username));
  requireThat(!hasEmbeddedSecret, 'secret-in-plain-value', 'repo_url must not embed credentials; configure Git credentials in Profile instead');
  requireThat(!isLoopbackOrMetadataPluginHost(parsed.hostname), 'egress-ssrf-blocked', `repo_url host "${parsed.hostname}" is forbidden`);
  return { url: parsed.href, sanitized: parsed.href };
}

export function deriveCloneFolderName(repoUrl) {
  const cleaned = String(repoUrl ?? '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const tail = cleaned.split(/[/:]/).filter(Boolean).pop() ?? '';
  return tail.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'repo';
}

function resolveCloneProxyEnv(profiles, principal, host) {
  const env = { GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' };
  let proxyUrl = '';
  try {
    const prof = profiles?.assignedForExecution
      ? profiles.assignedForExecution(principal, host.host_id)
      : (host.profile_id ? profiles?.get?.(principal, host.profile_id) : null);
    const rules = Array.isArray(prof?.content?.egress_rules) ? prof.content.egress_rules : [];
    const proxyRule = rules.find(r => (r?.action === 'upstream_proxy' || r?.action === 'proxy') && typeof r.upstream === 'string' && r.upstream.trim());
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

const CLI_TOKEN_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

export function parseDockerCliLabels(stdout) {
  const byId = new Map();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const idx = rawLine.indexOf('\t');
    if (idx <= 0) continue;
    const rawId = rawLine.slice(0, idx).trim();
    const rawJson = rawLine.slice(idx + 1).trim();
    if (!rawId || !rawJson.startsWith('{')) continue;
    try {
      const cfg = JSON.parse(rawJson);
      const rawClis = cfg?.Labels?.['org.agent-studio.sandbox.clis'];
      if (typeof rawClis !== 'string' || !rawClis.trim()) continue;
      const clis = rawClis.split(',').map(s => s.trim().toLowerCase()).filter(s => CLI_TOKEN_RE.test(s));
      if (clis.length > 0) byId.set(rawId.replace(/^sha256:/, ''), [...new Set(clis)]);
    } catch (err) {
      void err;
    }
  }
  return byId;
}

export function parseDockerImagesOutput(stdout, clisById = null) {
  const seen = new Set();
  const list = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [refRaw = '', size = '', idRaw = ''] = line.split('\t');
    const image = refRaw.trim();
    if (!image || image.includes('<none>')) continue;
    if (seen.has(image)) continue;
    seen.add(image);
    const id = idRaw.trim();
    const recommended = /agent-studio-sandbox/i.test(image);
    let clis = [];
    if (clisById && id) {
      const cleanId = id.replace(/^sha256:/, '');
      for (const [fullId, found] of clisById.entries()) {
        if (fullId === cleanId || fullId.startsWith(cleanId) || cleanId.startsWith(fullId)) { clis = found; break; }
      }
    }
    list.push({ image, size: size.trim(), id, recommended, ...(clis.length > 0 ? { clis } : {}) });
  }
  list.sort((a, b) =>
    Number(b.recommended) - Number(a.recommended)
    || (b.clis?.length ?? 0) - (a.clis?.length ?? 0)
    || a.image.localeCompare(b.image),
  );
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
  const parent = assertSafeTargetDir(validateAbsDir(input.path, 'path'), 'path');
  const name = validateFolderSegment(input.name, 'name');
  const target = assertSafeTargetDir(posix.join(parent, name), 'path');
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
  assertSafeTargetDir(parentDir, 'parent_dir');
  const folderName = input.folder_name
    ? validateFolderSegment(input.folder_name, 'folder_name')
    : validateFolderSegment(deriveCloneFolderName(url), 'folder_name');
  const branch = input.branch ? text(input.branch, 'branch', 128).trim() : '';
  if (branch) {
    requireThat(!branch.startsWith('-') && BRANCH_RE.test(branch), 'invalid-input', 'invalid git branch name');
  }
  const target = assertSafeTargetDir(posix.join(parentDir, folderName), 'target');

  const prep = await execCmd(daemon, [
    '/bin/sh', '-c',
    'mkdir -p -- "$1" && if [ -e "$2" ] && [ -n "$(ls -A "$2" 2>/dev/null)" ]; then echo "TARGET_EXISTS" >&2; exit 2; fi',
    '_', parentDir, target,
  ], { timeoutMs: 10_000 });
  requireThat(prep.exitCode !== 2, 'target-exists', `directory "${target}" already exists and is not empty`);
  requireThat(!prep.timedOut && prep.exitCode === 0, 'clone-prep-failed', prep.stderr.trim() || 'failed to prepare clone directory');

  const argv = ['git', ...BASE_CONFIG, '-c', 'core.symlinks=false', 'clone', '--no-recurse-submodules'];
  if (input.shallow === true) argv.push('--depth', '1');
  if (branch) argv.push('--branch', branch);
  argv.push('--', url, target);
  const env = resolveCloneProxyEnv(deps.profiles, principal, host);
  const cloned = await execCmd(daemon, argv, { cwd: parentDir, env, timeoutMs: 120_000 });
  if (cloned.timedOut) throw new StudioError('git-clone-timeout', 'git clone timed out after 120s');
  requireThat(cloned.exitCode === 0, 'git-clone-failed', redact(cloned.stderr || cloned.stdout, []).trim().slice(0, 400) || `git clone exited ${cloned.exitCode}`);

  deps.store?.audit?.(principal, 'host.git.clone', hostId, 'cloned', { path: target, repo_url: sanitized, branch: branch || null });
  return { host_id: hostId, path: target, name: folderName, repo_url: sanitized, branch: branch || null };
}

export async function handleHostDockerImages(principal, input, deps, execCmd) {
  fields(input, ['host_id'], ['host_id']);
  const hostId = text(input.host_id, 'host_id');
  const prebuilt = getPrebuiltSandboxImages();
  const { host, daemon } = resolveReadyHostDaemon(principal, hostId, deps);
  if (!host.docker_ready) return { host_id: hostId, docker_ready: false, images: [], prebuilt };
  const res = await execCmd(daemon, ['docker', 'images', '--format', '{{.Repository}}:{{.Tag}}\t{{.Size}}\t{{.ID}}'], { timeoutMs: 10_000 });
  if (res.timedOut || res.exitCode !== 0) {
    return { host_id: hostId, docker_ready: true, images: [], prebuilt, error: (res.stderr || '').trim().slice(0, 200) || 'docker images failed' };
  }
  const baseImages = parseDockerImagesOutput(res.stdout);
  const recRefs = baseImages.filter(x => x.recommended && !x.image.startsWith('-')).map(x => x.image).slice(0, 10);
  if (recRefs.length === 0) return { host_id: hostId, docker_ready: true, images: baseImages, prebuilt };
  const insp = await execCmd(daemon, [
    'docker', 'image', 'inspect', '--format', '{{.Id}}\t{{json .Config}}', ...recRefs,
  ], { timeoutMs: 5_000 });
  const clisById = !insp.timedOut && insp.exitCode === 0 ? parseDockerCliLabels(insp.stdout) : null;
  return { host_id: hostId, docker_ready: true, images: clisById && clisById.size > 0 ? parseDockerImagesOutput(res.stdout, clisById) : baseImages, prebuilt };
}

export async function handleHostDockerPull(principal, input, deps, execCmd) {
  fields(input, ['host_id', 'image'], ['host_id', 'image']);
  const hostId = text(input.host_id, 'host_id');
  const image = validatePullImageRef(input.image);
  const { host, daemon } = resolveReadyHostDaemon(principal, hostId, deps);
  requireThat(Boolean(host.docker_ready), 'docker-unavailable', `Docker is not ready on host ${host.name}`);
  const env = resolveCloneProxyEnv(deps.profiles, principal, host);
  const pulled = await execCmd(daemon, ['docker', 'pull', image], { env, timeoutMs: 300_000 });
  if (pulled.timedOut) throw new StudioError('docker-pull-timeout', `docker pull timed out after 300s for ${image}`);
  requireThat(
    pulled.exitCode === 0,
    'docker-pull-failed',
    (pulled.stderr || pulled.stdout).trim().slice(-400) || `docker pull exited ${pulled.exitCode}`,
  );
  deps.store?.audit?.(principal, 'host.docker.pull', hostId, 'pulled', { image });
  const refreshed = await handleHostDockerImages(principal, { host_id: hostId }, deps, execCmd);
  return { host_id: hostId, image, pulled: true, images: refreshed.images, prebuilt: refreshed.prebuilt };
}

export async function dispatchHostOnboardingRpc(method, input, principal, deps, execCmd) {
  switch (method) {
    case 'host.mkdir': return handleHostMkdir(principal, input, deps, execCmd);
    case 'host.git.clone': return handleHostGitClone(principal, input, deps, execCmd);
    case 'host.docker.images': return handleHostDockerImages(principal, input, deps, execCmd);
    case 'host.docker.pull': return handleHostDockerPull(principal, input, deps, execCmd);
    default: throw new StudioError('unknown-method');
  }
}
