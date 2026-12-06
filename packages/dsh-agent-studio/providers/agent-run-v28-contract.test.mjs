// Contract tests for PR #3 review #6211780926 (v28, 1 P1 + 1 P2 findings):
// - #4817645089 (P1): DaemonHub.revokeHostToken & issueHostToken commit to authoritative SQLite first and NEVER report success when DB write fails; revocations persist across restarts even with stale daemon-tokens.json
// - #4817645095 (P2): backupState -> verifyBackup -> restoreState unify token validation with DaemonHub (accepting SQLite daemon_token_hash after pre-JSON-mirror crash while preserving legacy JSON-only backup compatibility)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HostArch, HostState, Store } from '../store.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { binaryDigest } from '../hosts/daemon-deployer.mjs';
import { BootstrapService } from '../hosts/bootstrap-service.mjs';
import { DaemonHub } from '../hosts/daemon-hub.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';

const REPO = resolve(new URL('../../..', import.meta.url).pathname);
const DIST_DIR = join(REPO, 'daemon/dist');
const ARCH_NAME = process.arch === 'arm64' ? 'arm64' : 'amd64';
const ARCH = process.arch === 'arm64' ? HostArch.arm64 : HostArch.amd64;
const DAEMON_BIN = join(DIST_DIR, `agent-studio-daemon-linux-${ARCH_NAME}`);

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v28-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  return {
    dir, stateDir, store, principal: store.principal,
    cleanup: () => { try { store.close(); } catch (e) { void e; } rmSync(dir, { recursive: true, force: true }); },
  };
}

describe('Authoritative SQLite token commit/revoke & unified backup/verify/restore v28 (#6211780926)', () => {
  it('P1: issueHostToken & revokeHostToken fail when SQLite write fails (no silent drift), AND successful revoke persists across restarts (#4817645089)', async () => {
    const env = makeTempEnv();
    const sha = binaryDigest(DAEMON_BIN);
    try {
      const hosts = new HostProvider({ store: env.store });
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      const hub = new DaemonHub({ root: env.stateDir, store: env.store });
      const bootstrap = new BootstrapService({
        hosts, profiles, daemonHub: hub, distDir: DIST_DIR, getOrigin: () => 'http://127.0.0.1:8787',
      });

      const tok = bootstrap.issueToken(env.principal, { name: 'auth-box' });
      const host = await bootstrap.completeCallback({ token: tok.token, arch: ARCH, daemon_sha256: sha, identity: 'a'.repeat(64) }, '10.0.0.40');
      assert.equal(hub.verifyToken(host.host_id, host.host_token), true);

      // 1. Force real SQLite read-only mode -> BOTH revokeHostToken and issueHostToken MUST throw and keep prior token intact!
      env.store.db.exec('PRAGMA query_only = ON');
      try {
        assert.throws(() => hub.revokeHostToken(host.host_id));
        assert.throws(() => hub.issueHostToken(host.host_id));
      } finally {
        env.store.db.exec('PRAGMA query_only = OFF');
      }
      assert.equal(hub.verifyToken(host.host_id, host.host_token), true, 'failed DB revoke/issue must not mutate memory token');
      const restartedAfterFail = new DaemonHub({ root: env.stateDir, store: env.store });
      assert.equal(restartedAfterFail.verifyToken(host.host_id, host.host_token), true, 'failed DB revoke/issue must preserve prior token across restart');

      // 2. Successful revoke persists across restart AND overrides any stale daemon-tokens.json entry!
      hub.revokeHostToken(host.host_id);
      assert.equal(hub.verifyToken(host.host_id, host.host_token), false);
      const restartedRevoked = new DaemonHub({ root: env.stateDir, store: env.store });
      assert.equal(restartedRevoked.verifyToken(host.host_id, host.host_token), false, 'revoked token must remain invalid after restart');

      // Simulate stale daemon-tokens.json still containing old hash after SQLite committed revoke -> SQLite null remains authoritative!
      const oldHash = createHash('sha256').update(host.host_token, 'utf8').digest('hex');
      writeFileSync(join(env.stateDir, 'daemon-tokens.json'), JSON.stringify({ [host.host_id]: oldHash }), { mode: 0o600 });
      const restartedWithStaleJson = new DaemonHub({ root: env.stateDir, store: env.store });
      assert.equal(restartedWithStaleJson.verifyToken(host.host_id, host.host_token), false, 'authoritative SQLite revoke must defeat stale JSON mirror');

      // 3. Direct issueHostToken rotates authoritatively and survives restart!
      const rotated = hub.issueHostToken(host.host_id);
      const restartedRotated = new DaemonHub({ root: env.stateDir, store: env.store });
      assert.equal(restartedRotated.verifyToken(host.host_id, rotated), true);
      assert.equal(restartedRotated.verifyToken(host.host_id, host.host_token), false);
    } finally { env.cleanup(); }
  });

  it('P2: backupState -> verifyBackup -> restoreState succeed after pre-JSON-mirror crash AND preserve legacy JSON-only backup compatibility (#4817645095)', async () => {
    const sha = binaryDigest(DAEMON_BIN);

    // Part A: First registration commits SQLite (with daemon_token_hash) and crashes BEFORE daemon-tokens.json is written!
    const envA = makeTempEnv();
    try {
      const hosts = new HostProvider({ store: envA.store });
      const hub = new DaemonHub({ root: envA.stateDir, store: envA.store });
      const hostId = 'host-crash-before-json';
      const staged = hub.stageHostToken(hostId);
      await hosts.registerBootstrapped(envA.principal, {
        name: 'crash-first', alias: '10.0.0.41', tags: [], identity: 'b'.repeat(64), arch: ARCH,
        daemon_sha256: sha, hostId, tokenHash: staged.hash, deferSideEffects: true,
      });
      // Do NOT call staged.commit(); remove probe so daemon-tokens.json does NOT exist on disk!
      staged.rollback();
      assert.equal(existsSync(join(envA.stateDir, 'daemon-tokens.json')), false, 'precondition: daemon-tokens.json absent at crash point');

      // Runtime Hub recovers token from SQLite, and backup -> verify -> restore ALL succeed!
      const hubRecovered = new DaemonHub({ root: envA.stateDir, store: envA.store });
      assert.equal(hubRecovered.verifyToken(hostId, staged.token), true);

      const backupDir = join(envA.dir, 'backup-a');
      const manifest = backupState({ state: envA.stateDir, out: backupDir });
      assert.equal(manifest.daemon_tokens_sha256, undefined);
      verifyBackup(backupDir);

      envA.store.close();
      restoreState({ from: backupDir, state: envA.stateDir });
      const reopened = new Store(envA.stateDir);
      try {
        const hubRestored = new DaemonHub({ root: envA.stateDir, store: reopened });
        assert.equal(hubRestored.verifyToken(hostId, staged.token), true, 'restored state must preserve SQLite-committed daemon token');
      } finally { reopened.close(); }
    } finally { envA.cleanup(); }

    // Part B: Legacy reverse-WS backup (token ONLY in daemon-tokens.json, no daemon_token_hash in SQLite) remains compatible,
    // and missing daemon-tokens.json for such a legacy host is STILL rejected as backup-corrupt!
    const envB = makeTempEnv();
    try {
      const legacyToken = 'f'.repeat(64);
      const legacyHash = createHash('sha256').update(legacyToken, 'utf8').digest('hex');
      envB.store.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,tools_json,created_at,updated_at)
         VALUES('host-legacy',?,'legacy-box','ssh','10.0.0.42','[]',?,1,?,?, 't','t')`,
      ).run(envB.principal, HostState.ready, 'c'.repeat(64), JSON.stringify({ reverse_ws: true }));

      // Missing daemon-tokens.json for legacy host MUST fail with backup-corrupt!
      assert.throws(
        () => backupState({ state: envB.stateDir, out: join(envB.dir, 'backup-fail') }),
        err => err instanceof StateError && err.code === 'backup-corrupt',
      );

      // Present daemon-tokens.json for legacy host succeeds backup -> verify -> restore!
      writeFileSync(join(envB.stateDir, 'daemon-tokens.json'), JSON.stringify({ 'host-legacy': legacyHash }), { mode: 0o600 });
      const backupOk = join(envB.dir, 'backup-legacy');
      const mLegacy = backupState({ state: envB.stateDir, out: backupOk });
      assert.ok(mLegacy.daemon_tokens_sha256);
      verifyBackup(backupOk);
      envB.store.close();
      restoreState({ from: backupOk, state: envB.stateDir });
      const reopenedB = new Store(envB.stateDir);
      try {
        const hubB = new DaemonHub({ root: envB.stateDir, store: reopenedB });
        assert.equal(hubB.verifyToken('host-legacy', legacyToken), true);
      } finally { reopenedB.close(); }
    } finally { envB.cleanup(); }
  });
});
