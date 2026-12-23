// v1.4 Unit tests: Central Single-Point Subscription Auth Custody, Mutex Refresh,
// Zero-refresh_token Wire Projection, Agy Auto-Egress Proxy Rules, and Sandbox Gating.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { SubscriptionAuthHub } from './subscription-auth-hub.mjs';
import { buildAgySandboxEgressRules, parseRawSubscriptionAuth, subCredRef, subMetaKey, toWireProjection } from './subscription-auth-parse.mjs';
import { DshModelSyncService } from './dsh-model-sync.mjs';
import { CodeAgentsService } from './code-agents.mjs';
import { dispatchCodeAgentRpc } from './code-agents-wire.mjs';
import { resolveSubscriptionModelDispatch } from './dsh-llm-bridge-state.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';

function makeTestJwt(exp, extra = {}) {
  const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const pay = Buffer.from(JSON.stringify({ exp, ...extra })).toString('base64url');
  return `${hdr}.${pay}.sig`;
}

function makeMockCreds() {
  const map = new Map();
  return {
    map,
    async describe(ref) { return { configured: map.has(ref), writable: true }; },
    async resolve(ref) { return map.has(ref) ? { value: map.get(ref), source: 'store' } : undefined; },
    async set(ref, val) { map.set(ref, typeof val === 'string' ? val : val?.value); },
    async unset(ref) { map.delete(ref); },
  };
}

describe('v1.4 Central Subscription Custody, Mutex Refresh & Agy Sandbox', () => {
  it('stores full credentials encrypted in CredentialStore, keeps SQLite secret-free, and strips refresh_token on wire', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v14-'));
    const store = new Store(dir);
    try {
      const creds = makeMockCreds();
      let changeCount = 0;
      const now = 1_900_000_000;
      const hub = new SubscriptionAuthHub({
        store,
        getCredentialProvider: () => creds,
        nowSecFn: () => now,
        proactiveIntervalMs: 0,
        onTokensChanged: () => { changeCount += 1; },
      });

      const agyRaw = JSON.stringify({
        auth_method: 'oauth-personal',
        id_token_email: 'dev@example.com',
        token: {
          access_token: 'ya29.super-short-lived-access',
          token_type: 'Bearer',
          expires_in: 3599,
          expiry: new Date((now + 3500) * 1000).toISOString(),
          refresh_token: '1//0e-LONG-LIVED-SECRET-REFRESH',
        },
      });
      const meta = await hub.storeFromRawJson('agy', 'default', agyRaw, { originHostId: 'host-1' });
      assert.equal(changeCount, 1);
      assert.equal(meta.email, 'dev@example.com');
      assert.equal(meta.has_refresh, true);
      assert.equal(meta.expired, false);

      // 1. Central CredentialStore holds the full encrypted record (including refresh_token).
      const storedRaw = creds.map.get(subCredRef('agy', 'default'));
      assert.ok(storedRaw && storedRaw.includes('1//0e-LONG-LIVED-SECRET-REFRESH'));

      // 2. SQLite deployment table contains ZERO access_token or refresh_token!
      const sqlRow = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(subMetaKey('agy', 'default'));
      assert.ok(sqlRow?.value);
      assert.ok(!sqlRow.value.includes('ya29.super-short-lived-access'));
      assert.ok(!sqlRow.value.includes('1//0e-LONG-LIVED-SECRET-REFRESH'));

      // 3. Wire projection strictly strips refresh_token!
      const syncTokens = await hub.buildSyncSubscriptionTokens();
      assert.equal(syncTokens.agy.access_token, 'ya29.super-short-lived-access');
      assert.equal(syncTokens.agy.email, 'dev@example.com');
      assert.equal(Object.hasOwn(syncTokens.agy, 'refresh_token'), false);
      assert.ok(!JSON.stringify(syncTokens).includes('1//0e-LONG-LIVED-SECRET-REFRESH'));

      // 4. augmentHostSyncPayload merges Agy 4 Google domains with host proxy & attaches stripped subscription_tokens!
      const syncSvc = new DshModelSyncService({ root: dir, ctx: {}, getCredentialProvider: () => creds });
      const basePayload = {
        profile_id: 'prof-1',
        digest: 'base-d',
        content: {
          backends: { agy: { env: { HTTPS_PROXY: 'http://127.0.0.1:10080' } } },
          egress_rules: [
            { match: 'www.googleapis.com', action: 'direct' },
            { match: '*', action: 'deny' },
          ],
        },
        resolved_secrets: {},
      };
      const agyRules = buildAgySandboxEgressRules(basePayload.content);
      assert.equal(agyRules.length, 4);
      assert.equal(agyRules[0].action, 'upstream_proxy');
      assert.equal(agyRules[0].upstream, 'http://127.0.0.1:10080');

      const out = await syncSvc.augmentHostSyncPayload(basePayload, {
        extraEgressRules: agyRules,
        subscriptionTokens: syncTokens,
      });
      assert.equal(out.subscription_tokens.agy.access_token, 'ya29.super-short-lived-access');
      assert.equal(Object.hasOwn(out.subscription_tokens.agy, 'refresh_token'), false);
      // Explicit user rule for www.googleapis.com ('direct') is preserved, while daily-cloudcode-pa gets upstream_proxy before '*'.
      const rules = out.content.egress_rules;
      assert.equal(rules.at(-1).match, '*');
      assert.equal(rules.find(r => r.match === 'www.googleapis.com').action, 'direct');
      assert.equal(rules.find(r => r.match === 'daily-cloudcode-pa.googleapis.com').action, 'upstream_proxy');
      assert.equal(rules.find(r => r.match === 'daily-cloudcode-pa.googleapis.com').upstream, 'http://127.0.0.1:10080');

      // 5. Revoke clears CredentialStore, SQLite metadata, and projections.
      await hub.revoke('agy', 'default');
      assert.equal(creds.map.has(subCredRef('agy', 'default')), false);
      assert.equal(hub.getMeta('agy', 'default'), null);
      assert.deepEqual(await hub.buildSyncSubscriptionTokens(), {});
      hub.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent Codex refreshes with single-flight mutex and persists rotated refresh_token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v14-mux-'));
    const store = new Store(dir);
    try {
      const creds = makeMockCreds();
      const now = 1_900_000_000;
      let fetchCalls = 0;
      const freshJwt = makeTestJwt(now + 7200, { 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-new' } });
      const hub = new SubscriptionAuthHub({
        store,
        getCredentialProvider: () => creds,
        nowSecFn: () => now,
        proactiveIntervalMs: 0,
        fetchImpl: async (url, opts) => {
          fetchCalls += 1;
          assert.equal(url, 'https://auth.openai.com/oauth/token');
          assert.ok(String(opts.body).includes('refresh_token=rt-old-1'));
          await new Promise(r => setTimeout(r, 25));
          return {
            ok: true,
            status: 200,
            async json() { return { access_token: freshJwt, refresh_token: 'rt-rotated-2', expires_in: 7200 }; },
          };
        },
      });

      const expiringJwt = makeTestJwt(now + 120, { 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-old' } });
      await hub.storeFromRawJson('codex', 'default', JSON.stringify({
        tokens: { access_token: expiringJwt, refresh_token: 'rt-old-1', account_id: 'acct-old' },
      }));

      // Fire 8 concurrent refreshes -> mutex ensures ONLY ONE upstream OAuth refresh executes!
      const results = await Promise.all(Array.from({ length: 8 }, () => hub.ensureFreshProjection('codex', 'default')));
      assert.equal(fetchCalls, 1);
      for (const r of results) {
        assert.equal(r.access_token, freshJwt);
        assert.equal(r.account_id, 'acct-new');
        assert.equal(Object.hasOwn(r, 'refresh_token'), false);
      }
      // Rotated refresh_token was saved to Central CredentialStore.
      const saved = JSON.parse(creds.map.get(subCredRef('codex', 'default')));
      assert.equal(saved.refresh_token, 'rt-rotated-2');
      hub.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refreshes Agy token via single-host ephemeral stdin-piped CLI (zero secrets in argv/env) & adopts/revokes via RPC', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v14-agy-'));
    const store = new Store(dir);
    try {
      const creds = makeMockCreds();
      const now = 1_900_000_000;
      const execCalls = [];
      let execListener = null;
      const refreshedDoc = JSON.stringify({
        auth_method: 'oauth-personal',
        id_token_email: 'user@google.com',
        token: {
          access_token: 'ya29.fresh-agy-token',
          token_type: 'Bearer',
          expires_in: 3599,
          expiry: new Date((now + 3599) * 1000).toISOString(),
          refresh_token: '1//agy-rt-keep',
        },
      });
      const ambientAgy = JSON.stringify({
        auth_method: 'oauth-personal',
        id_token_email: 'user@google.com',
        token: {
          access_token: 'ya29.expiring-agy-token',
          token_type: 'Bearer',
          expires_in: 60,
          expiry: new Date((now + 60) * 1000).toISOString(),
          refresh_token: '1//agy-rt-keep',
        },
      });
      const fakeClient = {
        closed: false,
        sandboxInfo: { subscription_proxy_support: true, agy_sandbox_token_support: true },
        onNotification: (method, fn) => {
          if (method === 'exec.event') execListener = fn;
          return () => { if (execListener === fn) execListener = null; };
        },
        async fsLstat(p) {
          return { info: { type: p.endsWith('antigravity-oauth-token') && p.includes('/.gemini/') ? 'file' : 'missing' } };
        },
        async fsReadText(target) {
          if (target.targetKey === '/home/ubuntu/.gemini/antigravity-cli/antigravity-oauth-token') return { text: ambientAgy };
          throw new Error('ENOENT');
        },
        async execStart(params) { execCalls.push({ kind: 'start', params }); return { id: params.id }; },
        async execStdin(params) {
          execCalls.push({ kind: 'stdin', params });
          setImmediate(() => {
            execListener?.({ id: params.id, kind: 'stdout', data_b64: Buffer.from(refreshedDoc).toString('base64') });
            execListener?.({ id: params.id, kind: 'exited', exit_code: 0 });
          });
          return { accepted: true };
        },
      };
      const hostRow = {
        host_id: 'h1', name: 'arm-box', state: 'ready',
        managed_config_dir: '/home/ubuntu/.agent-studio-daemon/managed',
        tools: { agy: '/home/ubuntu/.local/bin/agy' },
      };
      const hosts = { list: () => [hostRow], get: (_p, id) => { assert.equal(id, 'h1'); return hostRow; } };
      const profiles = {
        assigned: () => 'p1',
        get: () => ({ content: { backends: { agy: { env: { HTTPS_PROXY: 'http://127.0.0.1:10080' } } } } }),
      };
      const daemons = { getClient: id => (id === 'h1' ? fakeClient : undefined) };
      const hub = new SubscriptionAuthHub({ store, hosts, profiles, daemons, getCredentialProvider: () => creds, nowSecFn: () => now, proactiveIntervalMs: 0 });
      const codeAgents = new CodeAgentsService({ hosts, profiles, daemons, subAuthHub: hub });
      let syncedHosts = 0;

      // 1. Adopt ambient host login via RPC.
      const adoptRes = await dispatchCodeAgentRpc('agent_auth.adopt_cluster', { host_id: 'h1', backend: 'agy' }, 'owner-1', {
        hosts, daemons, codeAgents, store,
        syncHosts: async ids => { syncedHosts += ids.length; return { synced: ids, pending: [], failed: [] }; },
      });
      assert.equal(adoptRes.adopted, true);
      assert.equal(adoptRes.source_kind, 'ambient');
      assert.equal(syncedHosts, 1);

      // 2. Refresh via RPC invokes ephemeral `agy usage` with proxy in env and refresh_token ONLY in stdin!
      const refRes = await dispatchCodeAgentRpc('agent_auth.refresh_cluster', { backend: 'agy', force: true }, 'owner-1', {
        hosts, daemons, codeAgents, store,
        syncHosts: async ids => { syncedHosts += ids.length; return { synced: ids, pending: [], failed: [] }; },
      });
      assert.equal(refRes.refreshed, true);
      assert.equal(syncedHosts, 2);
      const startCall = execCalls.find(c => c.kind === 'start');
      assert.ok(startCall);
      assert.equal(startCall.params.env.HTTPS_PROXY, 'http://127.0.0.1:10080');
      assert.ok(!JSON.stringify(startCall.params).includes('1//agy-rt-keep'), 'refresh_token MUST NOT appear in argv or env');
      const stdinCall = execCalls.find(c => c.kind === 'stdin');
      assert.ok(Buffer.from(stdinCall.params.data_b64, 'base64').toString('utf8').includes('1//agy-rt-keep'));
      const wire = await hub.buildSyncSubscriptionTokens();
      assert.equal(wire.agy.access_token, 'ya29.fresh-agy-token');
      assert.equal(Object.hasOwn(wire.agy, 'refresh_token'), false);

      // 3. Catalog reports cluster_auth & agy_sandbox_token_support for UI.
      const cat = await codeAgents.buildCatalog('owner-1', { host_id: 'h1' });
      const agyAgent = cat.agents.find(a => a.id === 'agy');
      assert.equal(agyAgent.cluster_auth.email, 'user@google.com');
      assert.equal(agyAgent.hosts[0].subscription_source, 'cluster');
      assert.equal(agyAgent.hosts[0].sandbox_proxy_ready, true);
      assert.equal(agyAgent.hosts[0].agy_sandbox_token_support, true);
      hub.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gates agy sandbox dispatch on agy_sandbox_token_support and calls ensureFreshSubscription pre-dispatch', async () => {
    // 1. Older daemon (agy_sandbox_token_support: false) fails closed in sandbox.
    assert.throws(
      () => resolveSubscriptionModelDispatch('subscription/gemini-helium-medium', 'agy', { kind: 'sandbox', agy_sandbox_token_support: false }),
      err => err?.code === 'subscription-sandbox-unsupported',
    );
    // 2. Upgraded daemon (agy_sandbox_token_support: true) permits agy inside --network none sandbox.
    const ok = resolveSubscriptionModelDispatch('subscription/gemini-helium-medium', 'agy', { kind: 'sandbox', agy_sandbox_token_support: true });
    assert.equal(ok.effectiveModel, 'subscription/gemini-helium-medium');
    assert.equal(ok.isSubscription, true);

    // 3. DshLlmBridgeAdapter awaits ensureFreshSubscription before coordinator.dispatchAgentRun.
    const order = [];
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner-1',
      modelsForBackend: async () => [],
      resolveSessionEnv: async () => ({
        environment_id: 'env-sb', kind: 'sandbox', agy_sandbox_token_support: true,
        ensureFreshSubscription: async b => { order.push(`refresh:${b}`); },
      }),
      coordinator: {
        async dispatchAgentRun(_p, params) { order.push(`dispatch:${params.backend}:${params.model}`); return { run_id: 'r1' }; },
        subscribe: () => () => {},
        async controlAgentRun() { return { run: { state: 'completed', exit_code: 0, last_seq: 1 }, events: [{ seq: 1, kind: 'exited', data: { state: 'completed', exit_code: 0 } }] }; },
        get: () => ({ state: 'completed' }),
      },
    });
    for await (const _ of adapter.stream({
      provider: 'studio:agy', model: 'subscription/gemini-helium-medium', sessionId: 's-agy-sb',
      messages: [{ role: 'user', content: 'hi' }],
    })) { /* drain */ }
    assert.deepEqual(order, ['refresh:agy', 'dispatch:agy:subscription/gemini-helium-medium']);

    // Sanity check parseRawSubscriptionAuth + toWireProjection for claude-code.
    const parsedClaude = parseRawSubscriptionAuth('claude-code', {
      claudeAiOauth: { accessToken: 'sk-ant-oat-1', refreshToken: 'rt-claude', expiresAt: 1_900_003_600_000 },
    });
    assert.equal(parsedClaude.expires_at, 1_900_003_600);
    assert.equal(Object.hasOwn(toWireProjection(parsedClaude), 'refresh_token'), false);
  });
});
