// Regression tests for state backup/restore token file handling (review #6204449248).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { backupState, restoreState } from './state.mjs';

describe('state restore daemon-tokens.json archive semantics', () => {
  it('moves active daemon-tokens.json into previous-* when restoring a snapshot that contains no token file', () => {
    const root = mkdtempSync(join(tmpdir(), 'as-state-tokens-'));
    const stateDir = join(root, 'state');
    const snapWithoutTokens = join(root, 'backup-no-tokens');
    const snapWithTokens = join(root, 'backup-with-tokens');
    try {
      const store = new Store(stateDir);
      store.close();

      // 1. Snapshot BEFORE daemon-tokens.json existed.
      const mfNoTok = backupState({ state: stateDir, out: snapWithoutTokens, clock: () => new Date('2026-12-05T10:00:00Z') });
      assert.equal(mfNoTok.daemon_tokens_sha256, undefined);

      // 2. Later, daemon-tokens.json is added in the active state directory; take a second backup with tokens.
      const tokenPath = join(stateDir, 'daemon-tokens.json');
      writeFileSync(tokenPath, JSON.stringify({ h1: { hash: 'new-token-hash' } }), { mode: 0o600 });
      const mfWithTok = backupState({ state: stateDir, out: snapWithTokens, clock: () => new Date('2026-12-05T10:05:00Z') });
      assert.ok(mfWithTok.daemon_tokens_sha256);

      // 3. Restore the earlier tokenless snapshot: active daemon-tokens.json MUST be removed from active dir and archived in previous-*!
      const res1 = restoreState({ from: snapWithoutTokens, state: stateDir, clock: () => new Date('2026-12-05T10:10:00Z') });
      assert.equal(existsSync(tokenPath), false, 'active daemon-tokens.json must not survive restoring a tokenless snapshot');
      assert.ok(res1.previous_state, 'previous_state directory must be recorded');
      const archived = join(res1.previous_state, 'daemon-tokens.json');
      assert.equal(existsSync(archived), true, 'prior active daemon-tokens.json must be moved into previous-*');
      assert.equal(JSON.parse(readFileSync(archived, 'utf8')).h1.hash, 'new-token-hash');

      // 4. Restore the snapshot that DOES include daemon-tokens.json -> restored cleanly into active dir!
      restoreState({ from: snapWithTokens, state: stateDir, clock: () => new Date('2026-12-05T10:15:00Z') });
      assert.equal(existsSync(tokenPath), true);
      assert.equal(JSON.parse(readFileSync(tokenPath, 'utf8')).h1.hash, 'new-token-hash');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
