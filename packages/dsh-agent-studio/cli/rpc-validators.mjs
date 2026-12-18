// Shared pure validators and anchor/router checks for CLI control-plane tools and RPC dispatch.
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { requireThat } from '../store.mjs';

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isUnderAnchorsRoot(anchorsRoot, cwd) {
  if (typeof anchorsRoot !== 'string' || anchorsRoot === '' || !anchorsRoot.startsWith('/')) return false;
  if (typeof cwd !== 'string' || cwd === '' || cwd.includes('\0')) return false;
  let candidate = cwd.startsWith('//') ? cwd.replace(/^\/+/, '/') : cwd;
  if (candidate === '~' || candidate.startsWith('~/')) {
    const home = homedir();
    candidate = candidate === '~' ? home : `${home}${candidate.slice(1)}`;
  } else if (candidate === '/~' || candidate.startsWith('/~/')) {
    const home = homedir();
    candidate = candidate === '/~' ? home : `${home}${candidate.slice(2)}`;
  }
  if (!candidate.startsWith('/')) return false;
  let root = posix.normalize(anchorsRoot.replace(/^\/+/, '/'));
  if (root.length > 1 && root.endsWith('/')) root = root.slice(0, -1);
  const norm = posix.normalize(candidate.replace(/^\/+/, '/'));
  const prefix = root === '/' ? '/' : `${root}/`;
  return norm === root || norm.startsWith(prefix);
}

export function isAnchorServing(router, anchor) {
  if (!router || typeof router.serving !== 'function' || typeof anchor !== 'string' || !anchor) return false;
  try {
    router.serving(anchor);
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function cliPaths(value) {
  if (value === undefined) return undefined;
  requireThat(
    value !== null && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).every(key => ['claude', 'codex', 'agy', 'opencode'].includes(key)),
    'invalid-executables',
    'executables may only name claude, codex, agy, or opencode',
  );
  return value;
}

export function validateDispatchArgs(input) {
  if (input.argv !== undefined) {
    requireThat(
      Array.isArray(input.argv) && input.argv.length > 0
        && input.argv.every(arg => typeof arg === 'string' && arg.length > 0 && !arg.includes('\0')),
      'invalid-input',
      'argv must be a non-empty array of non-empty strings',
    );
  }
  if (input.env !== undefined) {
    requireThat(
      isPlainObject(input.env)
        && Object.entries(input.env).every(([k, v]) => ENV_KEY.test(k) && typeof v === 'string' && !v.includes('\0')),
      'invalid-input',
      'env must be a plain object with valid POSIX variable names and NUL-free string values',
    );
  }
}
