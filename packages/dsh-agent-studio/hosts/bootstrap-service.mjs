// One-liner zero-SSH host onboarding (`curl -fsSL <origin>/agent-studio/bootstrap.sh?token=... | bash`):
// issues short-lived single-use tokens, serves the matching static Go Host Daemon binary (amd64/arm64),
// registers the host back into dsh to mint a persistent per-host Bearer token, and starts the persistent
// Go Host Daemon connecting outbound via Reverse WebSocket (/agent-studio/daemon-ws) — zero SSH, zero Node.js!
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HostArch, StudioError, requireThat } from '../store.mjs';
import { binaryDigest } from './daemon-deployer.mjs';
import { DAEMON_WS_PATH } from './daemon-hub.mjs';

const TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE_TOKENS = 32;
const MAX_CALLBACK_BYTES = 64 * 1024;
const HOST_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SSH_ALIAS = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,127}$/;
const TAG_RULE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const BIN_BY_ARCH = Object.freeze({
  [HostArch.amd64]: 'agent-studio-daemon-linux-amd64',
  [HostArch.arm64]: 'agent-studio-daemon-linux-arm64',
});

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function cleanOrigin(raw) {
  requireThat(typeof raw === 'string' && raw.length > 0 && raw.length <= 512, 'invalid-origin', 'origin must be an http(s) URL');
  let parsed;
  try { parsed = new URL(raw); } catch { throw new StudioError('invalid-origin', 'origin must be a valid http(s) URL'); }
  requireThat(parsed.protocol === 'http:' || parsed.protocol === 'https:', 'invalid-origin', 'origin must use http or https');
  return parsed.origin;
}

function wsUrlFromOrigin(origin) {
  const parsed = new URL(origin);
  const proto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${parsed.host}${DAEMON_WS_PATH}`;
}

function normalizeTags(tags) {
  if (tags === undefined) return [];
  requireThat(Array.isArray(tags) && tags.length <= 20, 'invalid-tags');
  return [...new Set(tags.map(t => {
    requireThat(typeof t === 'string' && TAG_RULE.test(t), 'invalid-tags');
    return t;
  }))].sort();
}

export class BootstrapService {
  constructor({ hosts, profiles, daemons, daemonHub, distDir, getOrigin, syncBoundHosts = async () => {} }) {
    Object.assign(this, { hosts, profiles, daemons, daemonHub, distDir, getOrigin, syncBoundHosts });
    this.tokens = new Map();
    this.registerChains = new Map();
  }

  #serializeHost(principal, name, fn) {
    const key = `${principal}\0${name}`;
    const prev = this.registerChains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.registerChains.set(key, next);
    const cleanup = () => { if (this.registerChains.get(key) === next) this.registerChains.delete(key); };
    next.then(cleanup, cleanup);
    return next;
  }

  #prune() {
    const t = Date.now();
    for (const [k, entry] of this.tokens) {
      if (entry.expiresAt <= t) this.tokens.delete(k);
    }
  }

  #digests() {
    const out = {};
    for (const [arch, file] of Object.entries(BIN_BY_ARCH)) {
      const p = join(this.distDir, file);
      if (existsSync(p)) out[arch] = binaryDigest(p);
    }
    return out;
  }

  #findToken(raw) {
    this.#prune();
    if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/.test(raw)) return undefined;
    for (const [key, entry] of this.tokens) {
      if (safeEqual(key, raw)) return { key, entry };
    }
    return undefined;
  }

  issueToken(principal, { name, alias, tags = [], profile_id, origin } = {}) {
    requireThat(typeof name === 'string' && HOST_NAME.test(name), 'invalid-host-name');
    if (alias !== undefined && alias !== '') requireThat(typeof alias === 'string' && SSH_ALIAS.test(alias), 'invalid-ssh-alias');
    if (profile_id && this.profiles) {
      if (typeof this.profiles.getForExecution === 'function') this.profiles.getForExecution(principal, profile_id);
      else this.profiles.get(principal, profile_id);
    }
    const cleanTags = normalizeTags(tags);
    const digests = this.#digests();
    requireThat(Object.keys(digests).length > 0, 'daemon-binary-missing', 'no static Go Host Daemon binaries found in daemon/dist (run: make -C daemon verify-static)');
    const resolvedOrigin = cleanOrigin(origin ?? this.getOrigin());

    this.#prune();
    if (this.tokens.size >= MAX_ACTIVE_TOKENS) {
      const oldest = this.tokens.keys().next().value;
      if (oldest) this.tokens.delete(oldest);
    }
    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + TOKEN_TTL_MS;
    this.tokens.set(token, { principal, name, alias: alias || null, tags: cleanTags, profile_id: profile_id || null, origin: resolvedOrigin, digests, expiresAt });
    const script_url = `${resolvedOrigin}/agent-studio/bootstrap.sh?token=${token}`;
    return {
      token, expires_at: new Date(expiresAt).toISOString(), origin: resolvedOrigin, ws_url: wsUrlFromOrigin(resolvedOrigin),
      script_url, command: `curl -fsSL "${script_url}" | bash`, available_arches: Object.keys(digests),
    };
  }

  renderScript(rawToken) {
    const hit = this.#findToken(rawToken);
    requireThat(hit !== undefined, 'unauthorized', 'bootstrap token invalid or expired');
    const { entry } = hit;
    const shaAmd64 = entry.digests[HostArch.amd64] ?? '';
    const shaArm64 = entry.digests[HostArch.arm64] ?? '';
    return `#!/usr/bin/env bash
set -euo pipefail
ORIGIN=${JSON.stringify(entry.origin)}
TOKEN=${JSON.stringify(rawToken)}
HOST_NAME=${JSON.stringify(entry.name)}
SHA_AMD64=${JSON.stringify(shaAmd64)}
SHA_ARM64=${JSON.stringify(shaArm64)}

echo "==> Agent Studio Zero-SSH Host Bootstrap (\${HOST_NAME})"
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64) ARCH="linux/amd64"; BIN_NAME="agent-studio-daemon-linux-amd64"; EXPECTED_SHA="$SHA_AMD64" ;;
  aarch64|arm64) ARCH="linux/arm64"; BIN_NAME="agent-studio-daemon-linux-arm64"; EXPECTED_SHA="$SHA_ARM64" ;;
  *) echo "Unsupported Linux arch: $RAW_ARCH" >&2; exit 1 ;;
esac
[ -n "$EXPECTED_SHA" ] || { echo "Central dsh has no static daemon binary for $ARCH" >&2; exit 1; }

DAEMON_DIR="$HOME/.agent-studio/daemon"
STATE_DIR="$HOME/.agent-studio/daemon-state"
BIN_PATH="$DAEMON_DIR/agent-studio-daemon"
SOCK_PATH="$STATE_DIR/daemon.sock"
TOKEN_FILE="$STATE_DIR/host.token"
mkdir -p "$DAEMON_DIR" "$STATE_DIR"
chmod 0700 "$DAEMON_DIR" "$STATE_DIR"

CUR_SHA=""
if [ -x "$BIN_PATH" ]; then CUR_SHA="$(sha256sum "$BIN_PATH" | awk '{print $1}')"; fi
if [ "$CUR_SHA" != "$EXPECTED_SHA" ]; then
  echo "==> Downloading static Go Host Daemon ($ARCH) from $ORIGIN"
  TMP_BIN="$BIN_PATH.tmp.$$"
  curl -fsSL "$ORIGIN/agent-studio/bin/$BIN_NAME?token=$TOKEN" -o "$TMP_BIN"
  GOT_SHA="$(sha256sum "$TMP_BIN" | awk '{print $1}')"
  if [ "$GOT_SHA" != "$EXPECTED_SHA" ]; then
    rm -f "$TMP_BIN"
    echo "SHA-256 mismatch: expected $EXPECTED_SHA got $GOT_SHA" >&2
    exit 1
  fi
  chmod 0755 "$TMP_BIN"
  mv -f "$TMP_BIN" "$BIN_PATH"
fi

HOST_SHORT="$(hostname -s 2>/dev/null || hostname)"
PLATFORM="$(uname -s) $(uname -m)"
MID=""
for f in /etc/machine-id /var/lib/dbus/machine-id; do [ -r "$f" ] && MID="$(tr -d '\\n' < "$f")" && break; done
IDENTITY="$(printf '%s\\n%s\\n' "\${MID:-$HOST_SHORT}" "$HOST_SHORT" | sha256sum | awk '{print $1}')"
DOCKER_READY="false"
ROOTLESS="false"
if command -v docker >/dev/null 2>&1 && DINFO="$(docker info --format '{{.ServerVersion}}|{{.SecurityOptions}}' 2>/dev/null)"; then
  DOCKER_READY="true"
  echo "$DINFO" | grep -qi rootless && ROOTLESS="true"
fi
NODE_PATH="$(command -v node 2>/dev/null || true)"
NODE_VER=""
[ -n "$NODE_PATH" ] && NODE_VER="$("$NODE_PATH" -v 2>/dev/null || true)"
RG_BIN="$(command -v rg 2>/dev/null || true)"
GIT_BIN="$(command -v git 2>/dev/null || true)"
CLAUDE_BIN="$(command -v claude 2>/dev/null || true)"
CODEX_BIN="$(command -v codex 2>/dev/null || true)"
AGY_BIN="$(command -v agy 2>/dev/null || true)"
OPENCODE_BIN="$(command -v opencode 2>/dev/null || true)"
SSH_USER="$(id -un)"

jstr() { printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g'; }
PAYLOAD="$(cat <<JSON
{
  "token": "$(jstr "$TOKEN")",
  "identity": "$IDENTITY",
  "hostname": "$(jstr "$HOST_SHORT")",
  "platform": "$(jstr "$PLATFORM")",
  "arch": "$ARCH",
  "daemon_sha256": "$EXPECTED_SHA",
  "docker_ready": $DOCKER_READY,
  "rootless": $ROOTLESS,
  "managed_config_dir": "$(jstr "$STATE_DIR/managed")",
  "ssh_user": "$(jstr "$SSH_USER")",
  "node_path": "$(jstr "$NODE_PATH")",
  "node_version": "$(jstr "$NODE_VER")",
  "tools": {
    "rg": "$(jstr "$RG_BIN")",
    "git": "$(jstr "$GIT_BIN")",
    "claude": "$(jstr "$CLAUDE_BIN")",
    "codex": "$(jstr "$CODEX_BIN")",
    "agy": "$(jstr "$AGY_BIN")",
    "opencode": "$(jstr "$OPENCODE_BIN")"
  }
}
JSON
)"

echo "==> Registering host with central dsh ($ORIGIN)"
RESP="$(curl -fsSL -X POST "$ORIGIN/agent-studio/register-callback" -H 'content-type: application/json' -d "$PAYLOAD")"
jget() { printf '%s' "$RESP" | sed -n "s/.*\\"$1\\":\\"\\([^\\"]*\\)\\".*/\\1/p"; }
HOST_ID="$(jget host_id)"
HOST_TOKEN="$(jget host_token)"
WS_URL="$(jget ws_url)"
[ -n "$HOST_ID" ] && [ -n "$HOST_TOKEN" ] && [ -n "$WS_URL" ] || { echo "Invalid registration response: $RESP" >&2; exit 1; }

(umask 077; printf '%s\\n' "$HOST_TOKEN" > "$TOKEN_FILE")
chmod 0600 "$TOKEN_FILE"

echo "==> Starting persistent Go Host Daemon (Reverse WS -> $WS_URL, UDS: $SOCK_PATH)"
if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/agent-studio-daemon.service" <<UNIT
[Unit]
Description=Agent Studio Host Daemon (Reverse WS)
After=network-online.target

[Service]
Environment="PATH=$PATH"
\${DOCKER_HOST:+Environment="DOCKER_HOST=$DOCKER_HOST"}
ExecStart="$BIN_PATH" --state-dir "$STATE_DIR" --listen-uds "$SOCK_PATH" --connect-url "$WS_URL" --host-id "$HOST_ID" --token-file "$TOKEN_FILE"
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now agent-studio-daemon.service
  systemctl --user restart agent-studio-daemon.service
else
  if [ -f "$STATE_DIR/daemon.pid" ]; then kill "$(cat "$STATE_DIR/daemon.pid")" >/dev/null 2>&1 || true; rm -f "$STATE_DIR/daemon.pid"; fi
  rm -f "$SOCK_PATH"
  nohup "$BIN_PATH" --state-dir "$STATE_DIR" --listen-uds "$SOCK_PATH" --connect-url "$WS_URL" --host-id "$HOST_ID" --token-file "$TOKEN_FILE" >"$STATE_DIR/daemon.log" 2>&1 </dev/null &
  echo $! > "$STATE_DIR/daemon.pid"
fi

for _ in $(seq 1 40); do [ -S "$SOCK_PATH" ] && break; sleep 0.1; done
[ -S "$SOCK_PATH" ] || { echo "Go Host Daemon socket did not appear at $SOCK_PATH" >&2; exit 1; }
echo "==> Done! Host $HOST_NAME ($HOST_ID) started; dialing zero-SSH Reverse WebSocket -> $WS_URL"
`;
  }

  binaryForToken(rawToken, arch) {
    const hit = this.#findToken(rawToken);
    requireThat(hit !== undefined, 'unauthorized', 'bootstrap token invalid or expired');
    const filename = BIN_BY_ARCH[arch];
    requireThat(filename !== undefined, 'unsupported-host-arch');
    const fullPath = join(this.distDir, filename);
    requireThat(existsSync(fullPath), 'daemon-binary-missing');
    return { fullPath, filename };
  }

  async completeCallback(payload, remoteAddress) {
    requireThat(payload !== null && typeof payload === 'object' && !Array.isArray(payload), 'invalid-input');
    const hit = this.#findToken(payload.token);
    requireThat(hit !== undefined, 'unauthorized', 'bootstrap token invalid, expired, or already used');
    this.tokens.delete(hit.key);
    const { entry } = hit;

    const arch = payload.arch;
    const expectedSha = entry.digests[arch];
    requireThat(expectedSha !== undefined, 'unsupported-host-arch', `unsupported arch: ${String(arch)}`);
    requireThat(payload.daemon_sha256 === expectedSha, 'daemon-digest-mismatch', 'reported daemon sha256 does not match central release');
    const ws_url = wsUrlFromOrigin(entry.origin);

    const cleanRemoteIp = String(remoteAddress ?? '').replace(/^::ffff:/, '').replace(/[^a-zA-Z0-9._-]/g, '');
    const sshUser = typeof payload.ssh_user === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(payload.ssh_user) ? payload.ssh_user : '';
    const fallbackAlias = cleanRemoteIp ? (sshUser ? `${sshUser}@${cleanRemoteIp}` : cleanRemoteIp) : (typeof payload.hostname === 'string' ? payload.hostname : entry.name);
    const alias = entry.alias ?? fallbackAlias;

    const rawTools = payload.tools && typeof payload.tools === 'object' ? payload.tools : {};
    const absTool = key => (typeof rawTools[key] === 'string' && rawTools[key].startsWith('/') && !/[\0\r\n]/.test(rawTools[key])
      ? { [key]: rawTools[key].slice(0, 1024) } : {});
    const tools = { ...absTool('rg'), ...absTool('git'), ...absTool('claude'), ...absTool('codex'), ...absTool('agy'), ...absTool('opencode') };

    // Serialize same-(principal, name) callbacks & defer all durable commits until credentials + token staging succeed (#4817352390, #4817453269, #4817540788).
    return this.#serializeHost(entry.principal, entry.name, async () => {
      const validateProfile = () => {
        if (!entry.profile_id || !this.profiles) return;
        if (typeof this.profiles.getForExecution === 'function') this.profiles.getForExecution(entry.principal, entry.profile_id);
        else this.profiles.get(entry.principal, entry.profile_id);
      };
      validateProfile();
      const hasCustomAssign = Boolean(this.profiles && Object.hasOwn(this.profiles, 'assign'));
      const hasCustomIssue = Boolean(this.daemonHub && Object.hasOwn(this.daemonHub, 'issueHostToken'));
      const canAtomic = !hasCustomAssign && !hasCustomIssue
        && (!entry.profile_id || !this.profiles || (typeof this.profiles.prepareAssignment === 'function' && typeof this.profiles.writeAssignmentInTx === 'function'))
        && (!this.daemonHub || typeof this.daemonHub.stageHostToken === 'function');
      const regPayload = {
        name: entry.name, alias, tags: entry.tags, identity: payload.identity,
        hostname: typeof payload.hostname === 'string' ? payload.hostname.slice(0, 255) : null,
        platform: typeof payload.platform === 'string' ? payload.platform.slice(0, 128) : null,
        arch, daemon_sha256: expectedSha, docker_ready: payload.docker_ready === true, docker_rootless: payload.rootless === true,
        managed_config_dir: typeof payload.managed_config_dir === 'string' ? payload.managed_config_dir.slice(0, 1024) : null,
        node_path: typeof payload.node_path === 'string' && payload.node_path ? payload.node_path.slice(0, 1024) : null,
        node_version: typeof payload.node_version === 'string' && payload.node_version ? payload.node_version.slice(0, 64) : null,
        tools, deferSideEffects: true,
      };
      if (canAtomic) {
        // Phase 1: async credential pre-check off-DB so concurrent host.tags / profile.assign are never overwritten if bootstrap fails.
        if (entry.profile_id && this.profiles) await this.profiles.prepareAssignment(entry.principal, entry.profile_id);
        validateProfile();
        // Phase 2: synchronous atomic commit (pre-flight stage -> single SQLite tx committing hosts + host_profiles + tokenHash -> commit).
        const prevSnapshot = this.hosts.captureBootstrapSnapshot?.(entry.principal, entry.name) ?? null;
        const targetHostId = prevSnapshot?.host?.host_id ?? `host-${randomUUID()}`;
        const changed = Boolean(prevSnapshot && prevSnapshot.host.identity !== null && prevSnapshot.host.identity !== payload.identity);
        const nextGen = prevSnapshot ? prevSnapshot.host.generation + (changed ? 1 : 0) : 1;
        const staged = this.daemonHub ? this.daemonHub.stageHostToken(targetHostId) : null;
        let host;
        try {
          host = await this.hosts.registerBootstrapped(entry.principal, {
            ...regPayload, hostId: targetHostId, tokenHash: staged?.hash,
            onTransaction: entry.profile_id && this.profiles
              ? hid => { this.profiles.writeAssignmentInTx(entry.principal, hid, entry.profile_id); }
              : undefined,
          });
        } catch (err) { staged?.rollback(); throw err; }
        staged?.commit();
        // Always refresh post-commit under refreshSeq generation fence so rotated/revoked credentials are never overwritten by stale prepared values (#4817595158).
        if (entry.profile_id && this.profiles) await this.profiles.refresh(host.host_id);
        if (changed) { try { await this.hosts.finalizeIdentityChange?.(host.host_id, nextGen); } catch (finErr) { console.warn('bootstrap identity finalize failed', finErr); } }
        if (entry.profile_id && this.profiles) { try { await this.profiles.onChange?.([host.host_id]); } catch (chErr) { console.warn('bootstrap profile onChange failed', chErr); } }
        return { ...host, host_token: staged?.token ?? null, ws_url };
      }
      const prevSnapshot = this.hosts.captureBootstrapSnapshot?.(entry.principal, entry.name) ?? null;
      const host = await this.hosts.registerBootstrapped(entry.principal, regPayload);
      const written = { tags_json: JSON.stringify(entry.tags), profile_id: entry.profile_id ?? undefined };
      const changed = Boolean(prevSnapshot && prevSnapshot.host.identity !== null && prevSnapshot.host.identity !== payload.identity);
      const nextGen = prevSnapshot ? prevSnapshot.host.generation + (changed ? 1 : 0) : 1;
      let host_token = null;
      try {
        if (entry.profile_id && this.profiles) await this.profiles.assign(entry.principal, host.host_id, entry.profile_id);
        host_token = this.daemonHub ? this.daemonHub.issueHostToken(host.host_id) : null;
      } catch (err) {
        try {
          if (typeof this.hosts.restoreBootstrapSnapshot === 'function') await this.hosts.restoreBootstrapSnapshot(entry.principal, host.host_id, prevSnapshot, written);
          else if (!prevSnapshot) await this.hosts.remove?.(entry.principal, host.host_id);
        } catch (rbErr) { console.warn('bootstrap rollback host restore failed', rbErr); }
        try {
          if (!prevSnapshot) this.profiles?.dropHost?.(host.host_id);
          else {
            await this.profiles?.refresh?.(host.host_id);
            if (entry.profile_id && prevSnapshot.profile?.profile_id !== entry.profile_id) await this.profiles?.onChange?.([host.host_id]);
          }
        } catch (profErr) { console.warn('bootstrap rollback profile restore failed', profErr); }
        throw err;
      }
      if (changed) { try { await this.hosts.finalizeIdentityChange?.(host.host_id, nextGen); } catch (finErr) { console.warn('bootstrap identity finalize failed', finErr); } }
      return { ...host, host_token, ws_url };
    });
  }
}

function readJsonBody(req, limit = MAX_CALLBACK_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { req.destroy(); reject(new StudioError('payload-too-large', `body exceeds ${limit} bytes`)); return; }
      chunks.push(chunk);
    });
    req.on('error', err => reject(new StudioError('bad-request', err.message)));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new StudioError('invalid-json', 'body must be valid JSON')); }
    });
  });
}

function respondError(res, err) {
  const code = err instanceof StudioError ? err.code : 'internal';
  res.statusCode = code === 'unauthorized' ? 401 : code === 'payload-too-large' ? 413 : 400;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ ok: false, error: { code: `agent-studio/${code}`, message: err?.message ?? 'bootstrap request failed' } }));
}

export function installBootstrapRoutes({ webServer, bootstrap }) {
  const disposers = [];
  disposers.push(webServer.register({
    kind: 'exact', path: '/agent-studio/bootstrap.sh',
    handler: (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end('method not allowed'); return; }
      try {
        const script = bootstrap.renderScript(new URL(req.url ?? '/', 'http://localhost').searchParams.get('token'));
        res.statusCode = 200; res.setHeader('content-type', 'text/x-shellscript; charset=utf-8'); res.setHeader('cache-control', 'no-store');
        res.end(req.method === 'HEAD' ? undefined : script);
      } catch (err) { respondError(res, err); }
    },
  }));
  for (const [arch, file] of Object.entries(BIN_BY_ARCH)) {
    disposers.push(webServer.register({
      kind: 'exact', path: `/agent-studio/bin/${file}`,
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end('method not allowed'); return; }
        try {
          const { fullPath } = bootstrap.binaryForToken(new URL(req.url ?? '/', 'http://localhost').searchParams.get('token'), arch);
          const stat = statSync(fullPath);
          res.statusCode = 200; res.setHeader('content-type', 'application/octet-stream'); res.setHeader('content-length', String(stat.size)); res.setHeader('cache-control', 'no-store');
          if (req.method === 'HEAD') { res.end(); return; }
          const stream = createReadStream(fullPath);
          stream.on('error', err => { if (!res.headersSent) respondError(res, err); else res.destroy(err); });
          stream.pipe(res);
        } catch (err) { respondError(res, err); }
      },
    }));
  }
  disposers.push(webServer.register({
    kind: 'exact', path: '/agent-studio/register-callback',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.statusCode = 405; res.end('method not allowed'); return; }
      try {
        const result = await bootstrap.completeCallback(await readJsonBody(req), req.socket?.remoteAddress);
        res.statusCode = 200; res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('cache-control', 'no-store');
        res.end(JSON.stringify({
          ok: true, host_id: result.host_id, name: result.name, state: result.state, transport: result.transport,
          arch: result.arch, docker_ready: result.docker_ready, host_token: result.host_token, ws_url: result.ws_url,
        }));
      } catch (err) { respondError(res, err); }
    },
  }));
  return () => { for (const dispose of disposers) dispose(); };
}
