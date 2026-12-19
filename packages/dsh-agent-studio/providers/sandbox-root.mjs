import { posix } from 'node:path';
import { StudioError } from '../store.mjs';
import { localHostIdentity } from '../hosts/ssh-host.mjs';

const SANDBOX_EXACT_FORBIDDEN = new Set(['/', '/home', '/Users', '/tmp']);
const SANDBOX_SYSTEM_SUBTREES = Object.freeze([
  '/etc', '/usr', '/var', '/root', '/bin', '/sbin',
  '/lib', '/lib32', '/lib64', '/libx32', '/boot', '/dev', '/proc', '/sys', '/run',
]);
const sameOrWithinPosix = (child, parent) => (parent === '/' ? child === '/' : child === parent || child.startsWith(`${parent}/`));

const HOME_SENSITIVE_DIRS = new Set([
  '.ssh', '.gnupg', '.config', '.local', '.docker', '.kube', '.aws', '.azure',
  '.claude', '.codex', '.dsh', '.agents', '.gemini', '.antigravity', '.opencode',
  '.password-store', '.pki', '.kaggle', '.oci', '.terraform.d', '.netrc', '.npmrc', '.git-credentials', '.cache', '.gcloud', '.cargo',
]);

const SAFE_ENV_ID = /^[A-Za-z0-9._-]+$/;

function isOwnManagedWorktreeRoot(clean, managedWorktreeEnvId) {
  if (typeof managedWorktreeEnvId !== 'string' || !SAFE_ENV_ID.test(managedWorktreeEnvId)) return false;
  const segs = clean.split('/').filter(Boolean);
  if (segs.length < 4) return false;
  if (segs[segs.length - 3] !== '.agent-studio' || segs[segs.length - 2] !== 'worktrees' || segs[segs.length - 1] !== managedWorktreeEnvId) {
    return false;
  }
  return !segs.slice(0, -3).some(seg => seg === '.agent-studio' || seg === '.agent-studio-daemon');
}

export function validateSandboxRoot(root, host, dshHome = process.env.DSH_HOME, privateRoots = [], { managedWorktreeEnvId } = {}) {
  const clean = posix.normalize(root).replace(/\/+$/, '') || '/';
  const ownWorktree = isOwnManagedWorktreeRoot(clean, managedWorktreeEnvId);
  const worktreeStudioBase = ownWorktree ? posix.dirname(posix.dirname(clean)) : null;
  const homes = new Set();
  const protectedDirs = new Set();
  if (typeof host?.managed_config_dir === 'string' && host.managed_config_dir.startsWith('/')) {
    const managedDir = posix.normalize(host.managed_config_dir).replace(/\/+$/, '') || '/';
    if (managedDir !== '/') protectedDirs.add(managedDir);
    if (posix.basename(managedDir) === 'managed') {
      const stateDir = posix.dirname(managedDir);
      if (stateDir !== '/') {
        protectedDirs.add(stateDir);
        protectedDirs.add(posix.join(stateDir, 'egress'));
      }
      if (posix.basename(stateDir) === '.agent-studio-daemon') {
        const home = posix.dirname(stateDir);
        if (home !== '/') homes.add(home);
      }
      if (posix.basename(posix.dirname(stateDir)) === '.agent-studio') {
        const studioBase = posix.dirname(stateDir);
        if (studioBase !== '/') {
          protectedDirs.add(studioBase);
          protectedDirs.add(posix.join(studioBase, 'daemon'));
          const home = posix.dirname(studioBase);
          if (home !== '/') homes.add(home);
        }
      }
    }
  }
  const reject = reason => { throw new StudioError('unsafe-sandbox-root', `unsafe sandbox workspace root ${root}: ${reason}`); };
  if (SANDBOX_EXACT_FORBIDDEN.has(clean) || /^\/(?:home|Users)\/[^/]+$/.test(clean) || homes.has(clean)) {
    reject('cannot mount root, /tmp, or user home directory');
  }
  for (const sysDir of SANDBOX_SYSTEM_SUBTREES) {
    if (ownWorktree && sysDir === '/root' && clean === `/root/.agent-studio/worktrees/${managedWorktreeEnvId}`) continue;
    if (sameOrWithinPosix(clean, sysDir)) reject(`cannot mount system directory ${sysDir}`);
  }
  // Per-user credential and start-up folders (e.g. ~/.ssh, systemd user units in ~/.config) are never sandbox roots.
  const parts = clean.split('/').filter(Boolean);
  if (parts.length >= 3 && ['home', 'Users'].includes(parts[0])) homes.add(`/${parts[0]}/${parts[1]}`);
  for (const home of homes) {
    if (!clean.startsWith(`${home}/`)) continue;
    const dir = clean.slice(home.length + 1).split('/', 1)[0];
    if (HOME_SENSITIVE_DIRS.has(dir)) reject(`overlaps a home credential or configuration directory ~/${dir}`);
  }
  for (const path of [dshHome, ...privateRoots]) {
    if (!path?.startsWith('/')) continue;
    const dir = posix.normalize(path).replace(/\/+$/, '') || '/';
    if (dir === '/' || sameOrWithinPosix(clean, dir) || sameOrWithinPosix(dir, clean)) {
      reject(path === dshHome ? 'overlaps the dsh home directory' : 'overlaps a private control-plane directory');
    }
  }
  if (!ownWorktree && clean.split('/').some(seg => seg === '.agent-studio' || seg === '.agent-studio-daemon')) {
    reject('cannot mount agent-studio daemon directory');
  }
  for (const dir of protectedDirs) {
    if (ownWorktree && dir === worktreeStudioBase) continue;
    if (dir !== '/' && (sameOrWithinPosix(clean, dir) || sameOrWithinPosix(dir, clean))) {
      reject(`overlaps daemon directory ${dir}`);
    }
  }
}

export function sandboxProtection(root, host, { centralIdentity, dshHome = process.env.DSH_HOME, privateRoots = [], managedWorktreeEnvId } = {}) {
  const remote = centralIdentity && host.identity && centralIdentity !== host.identity;
  const dirs = remote ? [] : [...new Set(privateRoots.filter(path => typeof path === 'string' && path.startsWith('/') && path !== dshHome))];
  validateSandboxRoot(root, host, remote ? null : dshHome, dirs, { managedWorktreeEnvId });
  if (!centralIdentity || host.identity !== centralIdentity) return {};
  return { protectedDshHome: dshHome, protectedRoots: dirs };
}

export async function existingSandboxGuard(row, { hosts, privateRoots, dshHome }) {
  const centralIdentity = await localHostIdentity();
  const host = hosts.get(row.principal_id, row.host_id);
  const managedWorktreeEnvId = row.worktree_meta ? row.workspace_id : undefined;
  const { protectedDshHome, protectedRoots = [] } = sandboxProtection(row.remote_root, host, { centralIdentity, dshHome, privateRoots, managedWorktreeEnvId });
  const roots = [protectedDshHome, ...protectedRoots].filter(Boolean);
  return { workspace_root: row.remote_root, ...(roots.length ? { protected_roots: roots } : {}) };
}
