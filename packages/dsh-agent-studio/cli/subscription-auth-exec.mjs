// Ephemeral host-side stdin-piped token refresh runners for SubscriptionAuthHub (v1.5).
// Guarantees refresh_token NEVER appears in argv, env, or persistent host files (I1/I10).
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { StudioError, requireThat } from '../store.mjs';
import { shellQuote } from './code-agents-auth.mjs';
import { extractConciseStderrError } from './dsh-llm-bridge-format.mjs';
import {
  buildOAuthRefreshRequest, normalizeInstallationId, parseOAuthRefreshResponse, parseRawSubscriptionAuth,
} from './subscription-auth-parse.mjs';

export async function runDaemonExecWithStdin(client, { execId, argv, env = {}, stdinText, timeoutMs = 25000 }) {
  let stdout = '';
  let stderr = '';
  let exitCode = -1;
  await new Promise((resolve, reject) => {
    let settled = false;
    const done = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub?.();
      if (err) reject(err); else resolve();
    };
    const killExec = () => {
      try {
        const p = typeof client.execKill === 'function'
          ? client.execKill({ id: execId })
          : client.call?.('exec.kill', { id: execId });
        p?.catch?.(() => {});
      } catch (err) { void err; }
    };
    const timer = setTimeout(() => { killExec(); done(new Error(`${execId} timed out`)); }, timeoutMs);
    const unsub = client.onNotification('exec.event', ev => {
      if (!ev || (ev.id ?? ev.exec_id) !== execId) return;
      if (ev.kind === 'stdout') {
        const b64 = typeof ev.data_b64 === 'string' ? ev.data_b64 : (typeof ev.data?.base64 === 'string' ? ev.data.base64 : '');
        stdout += b64 ? Buffer.from(b64, 'base64').toString('utf8') : (typeof ev.data?.text === 'string' ? ev.data.text : '');
      } else if (ev.kind === 'stderr') {
        const b64 = typeof ev.data_b64 === 'string' ? ev.data_b64 : (typeof ev.data?.base64 === 'string' ? ev.data.base64 : '');
        stderr += b64 ? Buffer.from(b64, 'base64').toString('utf8') : (typeof ev.data?.text === 'string' ? ev.data.text : '');
      } else if (ev.kind === 'exit' || ev.kind === 'exited') {
        exitCode = ev.exit_code ?? ev.data?.exit_code ?? 0;
        done();
      }
    });
    const startParams = { id: execId, argv, cwd: '/tmp', env, stdin_pipe: true };
    const startCall = typeof client.execStart === 'function'
      ? client.execStart(startParams, { timeoutMs: 10000 })
      : client.call('exec.start', startParams, { timeoutMs: 10000 });
    startCall.then(() => {
      const stdinPayload = { id: execId, data_b64: Buffer.from(stdinText, 'utf8').toString('base64'), eof: true };
      return typeof client.execStdin === 'function' ? client.execStdin(stdinPayload) : client.call('exec.stdin', stdinPayload);
    }).catch(done);
  });
  return { stdout, stderr, exitCode };
}

/**
 * Refresh Google Antigravity token via an ephemeral `agy usage` exec on ONE online host.
 * Preserves a stable non-secret `installation_id` across refreshes (anti-risk-control)
 * while piping `refresh_token` strictly over stdin into a 0700 temp dir wiped on exit.
 */
export async function refreshAgyViaHostCli({ client, cliPath, proxyEnv = {}, rec, installationId = '', nowSec }) {
  const cleanInstallId = normalizeInstallationId(installationId);
  const seedDoc = JSON.stringify({
    auth_method: rec.auth_method || 'oauth-personal',
    ...(rec.email ? { id_token_email: rec.email } : {}),
    token: {
      access_token: rec.access_token,
      token_type: rec.token_type || 'Bearer',
      expires_in: 1,
      expiry: '2020-01-01T00:00:00Z',
      refresh_token: rec.refresh_token,
    },
  });
  const execId = `sub-refresh-agy-${randomUUID().slice(0, 8)}`;
  const scriptParts = [
    'set -eu',
    'umask 077',
    'BASE="${HOME:-/tmp}/.agent-studio/tmp"',
    'mkdir -p "$BASE" && chmod 700 "$BASE"',
    'T=$(mktemp -d "$BASE/agy-XXXXXX")',
    'chmod 700 "$T"',
    'trap \'rm -rf "$T"\' EXIT INT TERM',
    'mkdir -p "$T/.gemini/antigravity-cli"',
  ];
  if (cleanInstallId) {
    scriptParts.push(`printf '%s' ${shellQuote(cleanInstallId)} > "$T/.gemini/antigravity-cli/installation_id"`);
  }
  scriptParts.push(
    'cat > "$T/.gemini/antigravity-cli/antigravity-oauth-token"',
    `HOME="$T" ${shellQuote(cliPath)} usage >&2 || true`,
    'cat "$T/.gemini/antigravity-cli/antigravity-oauth-token"',
  );
  const { stdout, stderr, exitCode } = await runDaemonExecWithStdin(client, {
    execId, argv: ['/bin/sh', '-c', scriptParts.join('; ')], env: proxyEnv, stdinText: seedDoc, timeoutMs: 25000,
  });
  const detail = extractConciseStderrError(stderr);
  const detailSuffix = detail ? ` (${detail.slice(0, 180)})` : '';
  requireThat(exitCode === 0 && stdout.trim().startsWith('{'), 'subscription-refresh-failed', `agy refresh helper exited with code ${exitCode}${detailSuffix}`);
  const refreshed = parseRawSubscriptionAuth('agy', stdout);
  requireThat(refreshed.expires_at > nowSec() + 60, 'subscription-refresh-failed', `agy token did not advance expiry during refresh (check host proxy or re-authenticate)${detailSuffix}`);
  return refreshed;
}

/**
 * Fallback OAuth token refresh for Codex / Claude Code routed through an online host's
 * configured backend proxy (`backends.<backend>.env`) when Central cannot reach upstream directly.
 * Uses `curl --data-binary @-` so `refresh_token` travels strictly over stdin (NEVER argv/env/disk!).
 */
export async function refreshOAuthViaHostProxy({ backend, client, proxyEnv = {}, rec, nowSec }) {
  const req = buildOAuthRefreshRequest(backend, rec.refresh_token);
  const execId = `sub-refresh-${backend}-${randomUUID().slice(0, 8)}`;
  const cmd = `curl -fsS --max-time 15 -X POST -H ${shellQuote(`content-type: ${req.contentType}`)} --data-binary @- ${shellQuote(req.url)}`;
  const { stdout, exitCode } = await runDaemonExecWithStdin(client, {
    execId, argv: ['/bin/sh', '-c', cmd], env: proxyEnv, stdinText: req.body, timeoutMs: 20000,
  });
  requireThat(exitCode === 0 && stdout.trim().startsWith('{'), 'subscription-refresh-failed', `${backend} host-proxy refresh exited with code ${exitCode}`);
  let data;
  try { data = JSON.parse(stdout); }
  catch { throw new StudioError('subscription-refresh-failed', `${backend} host-proxy refresh returned invalid JSON`); }
  return parseOAuthRefreshResponse(backend, data, rec, nowSec);
}

/** Read a small UTF-8 auth file from an execution host via Daemon RPC without throwing on ENOENT. */
export async function readHostAuthTextFile(client, path) {
  try {
    const root = posix.dirname(path);
    if (typeof client.fsReadText === 'function') {
      const res = await client.fsReadText({ targetKey: path, displayPath: path }, { root, timeoutMs: 8000 });
      if (typeof res?.text === 'string' && res.text.trim()) return res.text;
      if (typeof res?.content === 'string' && res.content.trim()) return res.content;
    } else if (typeof client.call === 'function') {
      const res = await client.call('fs.readText', { target: { targetKey: path, displayPath: path }, root }, { timeoutMs: 8000 });
      if (typeof res?.text === 'string' && res.text.trim()) return res.text;
    }
  } catch (err) {
    void err;
  }
  return null;
}

/** Enumerate managed + ambient subscription auth file paths on a host for adoption. */
export function buildHostAuthAdoptCandidates(host, backend, inst, { authDirForHost, authMarkerPaths, ambientMarkerPaths }) {
  let authDir = '';
  try { authDir = authDirForHost(host, backend, inst); } catch (err) { void err; }
  const candidates = [];
  if (authDir) {
    for (const p of authMarkerPaths(authDir, backend)) candidates.push({ path: p, managed: true });
    if (backend === 'agy') candidates.push({ path: `${authDir}/.gemini/antigravity-cli/antigravity-oauth-token`, managed: true });
  }
  const m = String(host?.managed_config_dir ?? '').match(/^(\/home\/[^/]+|\/root)\//);
  const home = m ? m[1] : '';
  if (home) {
    for (const p of ambientMarkerPaths(home, backend)) candidates.push({ path: p, managed: false });
  }
  return { authDir, candidates };
}
