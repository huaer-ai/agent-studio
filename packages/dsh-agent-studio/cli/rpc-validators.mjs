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
const MAX_ARGV_ITEMS = 256;
const MAX_ARGV_ITEM_LEN = 32_768;
const MAX_ENV_ITEMS = 128;
const MAX_ENV_VAL_LEN = 32_768;
const MAX_PROMPT_LEN = 256 * 1024;
const MAX_CLI_PATH_LEN = 1024;

export function cliPaths(value) {
  if (value === undefined) return undefined;
  requireThat(
    isPlainObject(value)
      && Object.entries(value).every(([key, val]) => ['claude', 'codex', 'agy', 'opencode'].includes(key)
        && (val === '' || (typeof val === 'string' && val.length <= MAX_CLI_PATH_LEN && !/[\u0000-\u001f\u007f]/.test(val)))),
    'invalid-executables',
    'executables may only map claude, codex, agy, or opencode to clean path strings (<= 1024 chars)',
  );
  return value;
}

export function validateDispatchArgs(input) {
  if (input.prompt !== undefined) {
    requireThat(
      typeof input.prompt === 'string' && input.prompt.length <= MAX_PROMPT_LEN && !input.prompt.includes('\0'),
      'invalid-input',
      `prompt must be a NUL-free string (<= ${MAX_PROMPT_LEN} chars)`,
    );
  }
  if (input.reasoning_effort !== undefined) {
    requireThat(
      typeof input.reasoning_effort === 'string' && input.reasoning_effort.length <= 64 && !/[\u0000-\u001f\u007f]/.test(input.reasoning_effort),
      'invalid-input',
      'reasoning_effort must be a clean string (<= 64 chars)',
    );
  }
  if (input.argv !== undefined) {
    requireThat(
      Array.isArray(input.argv) && input.argv.length > 0 && input.argv.length <= MAX_ARGV_ITEMS
        && input.argv.every(arg => typeof arg === 'string' && arg.length > 0 && arg.length <= MAX_ARGV_ITEM_LEN && !arg.includes('\0')),
      'invalid-input',
      `argv must be a non-empty array of 1..${MAX_ARGV_ITEMS} NUL-free strings (<= ${MAX_ARGV_ITEM_LEN} chars each)`,
    );
  }
  if (input.env !== undefined) {
    const entries = isPlainObject(input.env) ? Object.entries(input.env) : null;
    requireThat(
      entries !== null && entries.length <= MAX_ENV_ITEMS
        && entries.every(([k, v]) => ENV_KEY.test(k) && typeof v === 'string' && v.length <= MAX_ENV_VAL_LEN && !v.includes('\0')),
      'invalid-input',
      `env must be a plain object with at most ${MAX_ENV_ITEMS} valid POSIX variable names and NUL-free string values (<= ${MAX_ENV_VAL_LEN} chars)`,
    );
  }
}
