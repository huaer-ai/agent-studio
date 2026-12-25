import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ChannelState, EnvironmentState, HostState, Store } from '../store.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { dispatchStudioUxRpc, isStudioUxRpc } from './studio-ux-rpc.mjs';
import { createSuperAgentGuard } from './super-agent.mjs';

function makeCredentialStore() {
  const map = new Map();
  return {
    map,
    async set(ref, val) { map.set(ref, val); },
    async unset(ref) { map.delete(ref); },
    async resolve(ref) { return map.get(ref) ?? null; },
    async describe(ref) {
      return { configured: map.has(ref), writable: true };
    },
  };
}

describe('v1.0 Studio UX RPCs (profile.presets, profile.quick_setup, profile.test_provider, session.cockpit.status)', () => {
  it('exposes presets and blocks governance quick_setup / test_provider under Super Agent guardrails', async () => {
    assert.equal(isStudioUxRpc('profile.presets'), true);
    assert.equal(isStudioUxRpc('profile.quick_setup'), true);
    assert.equal(isStudioUxRpc('profile.test_provider'), true);
    assert.equal(isStudioUxRpc('session.cockpit.status'), true);

    const presets = await dispatchStudioUxRpc('profile.presets', {}, null, 'local-owner', {});
    assert.ok(presets.providers.length >= 8);
    assert.ok(presets.providers.some(p => p.id === 'deepseek'));
    assert.ok(presets.providers.some(p => p.id === 'anthropic'));
    assert.ok(presets.dev_egress_hosts.includes('github.com'));
    assert.ok(presets.dev_egress_hosts.includes('registry.npmjs.org'));
    assert.ok(presets.harnesses.length >= 5);

    const guard = createSuperAgentGuard({ ctx: {} });
    const saExec = { agent: { agentPreset: 'super-agent' } };
    assert.throws(() => guard(saExec, { method: 'profile.quick_setup' }), err => err.code === 'super-agent-governance-forbidden');
    assert.throws(() => guard(saExec, { method: 'profile.test_provider' }), err => err.code === 'super-agent-governance-forbidden');
    assert.throws(() => guard(saExec, { method: 'session.policy.set' }), err => err.code === 'super-agent-governance-forbidden');
  });

  it('profile.quick_setup stores secrets ONLY in CredentialStore, merges egress rules, binds hosts, and syncs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-ux-rpc-'));
    const store = new Store(join(dir, 'studio.db'));
    try {
      const creds = makeCredentialStore();
      const now = new Date().toISOString();
      store.db.prepare(
        `INSERT INTO hosts (host_id,principal_id,name,transport,alias,state,tags_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run('h-arm64', 'local-owner', 'rb-arm64', 'ssh', 'rb-arm64', HostState.ready, '[]', now, now);

      const profiles = new ProfileService({
        store,
        credentials: () => creds,
        hostExists: (principal, hid) => hid === 'h-arm64' && principal === 'local-owner',
      });
      const synced = [];
      const hosts = {
        list: () => [{ host_id: 'h-arm64', name: 'rb-arm64', state: HostState.ready, arch: 'arm64', docker_ready: true }],
        get: (_p, hid) => ({ host_id: hid, name: 'rb-arm64', state: HostState.ready, arch: 'arm64', docker_ready: true }),
      };

      const SECRET = 'sk-deepseek-SUPER-SECRET-987654';
      const GIT_SECRET = 'ghp_SUPER_SECRET_GIT_12345';
      const res = await dispatchStudioUxRpc('profile.quick_setup', {
        profile_name: 'default',
        preset_id: 'deepseek',
        api_key: SECRET,
        models: ['deepseek-chat', 'deepseek-reasoner'],
        default_model: 'deepseek-reasoner',
        reasoning_effort: 'high',
        harnesses: ['grok-build'],
        dev_egress: true,
        git_hosts: ['github.com'],
        git_token: GIT_SECRET,
        sandbox_image: 'agent-studio-sandbox:local',
        bind_mode: 'all',
      }, null, 'local-owner', {
        store,
        hosts,
        profiles,
        getCredentialProvider: () => creds,
        syncHosts: async (ids, opts) => { synced.push({ ids, opts }); return { all_synced: true, hosts: [] }; },
      });

      assert.equal(creds.map.get('AGENT_STUDIO_DEEPSEEK_KEY'), SECRET);
      assert.equal(creds.map.get('AGENT_STUDIO_GIT_TOKEN'), GIT_SECRET);
      assert.deepEqual(res.bound_host_ids, ['h-arm64']);
      assert.equal(synced.length, 1);
      assert.deepEqual(synced[0].ids, ['h-arm64']);
      assert.equal(profiles.assigned('h-arm64'), res.profile.profile_id);

      // Verify zero plaintext secret leakage in SQLite environment_profiles table (I1, I2)
      const rawRow = store.db.prepare('SELECT content_json FROM environment_profiles WHERE profile_id=?').get(res.profile.profile_id);
      assert.equal(rawRow.content_json.includes(SECRET), false, 'SQLite must NEVER contain plaintext API key');
      assert.equal(rawRow.content_json.includes(GIT_SECRET), false, 'SQLite must NEVER contain plaintext Git token');

      const doc = res.profile.content;
      assert.equal(doc.model_config.providers.deepseek.apiKeyRef, 'AGENT_STUDIO_DEEPSEEK_KEY');
      assert.equal(doc.model_config.backend_bindings.opencode.model, 'deepseek-reasoner');
      assert.equal(doc.model_config.backend_bindings.opencode.reasoningEffort, 'high');
      assert.ok(doc.harnesses['grok-build']);
      assert.equal(doc.sandbox_spec.image, 'agent-studio-sandbox:local');
      const matches = doc.egress_rules.map(r => r.match);
      assert.ok(matches.includes('api.deepseek.com'));
      assert.ok(matches.includes('github.com'));
      assert.ok(matches.includes('registry.npmjs.org'));
      assert.equal(doc.egress_rules.at(-1).match, '*');
      assert.equal(doc.egress_rules.at(-1).action, 'deny');

      // Second quick_setup merges anthropic without losing deepseek
      const res2 = await dispatchStudioUxRpc('profile.quick_setup', {
        profile_name: 'default',
        preset_id: 'anthropic',
        api_key: 'sk-ant-test-key',
        bind_mode: 'all',
      }, null, 'local-owner', {
        store, hosts, profiles, getCredentialProvider: () => creds,
        syncHosts: async () => ({ all_synced: true, hosts: [] }),
      });
      assert.ok(res2.profile.content.model_config.providers.deepseek);
      assert.ok(res2.profile.content.model_config.providers.anthropic);
      assert.equal(res2.profile.content.model_config.backend_bindings['claude-code'].provider, 'anthropic');

      // session.cockpit.status reports ready model catalog + workspace/host/diff facts
      const anchor = '/tmp/anchors/w1';
      const cockpit = await dispatchStudioUxRpc('session.cockpit.status', { session_id: 'sess-1' }, null, 'local-owner', {
        ctx: { sessions: new Map([['sess-1', { header: { cwd: anchor } }]]) },
        router: { locate: cwd => (cwd === anchor ? { anchor } : null) },
        hosts,
        profiles,
        workspaces: {
          anchorsRoot: '/tmp/anchors',
          byAnchor: () => ({
            workspace_id: 'w1', dsh_workspace_id: 'dsh-w1', host_id: 'h-arm64', name: 'rb-sandbox',
            kind: 'sandbox', remote_root: '/home/ubuntu/src', state: EnvironmentState.ready,
            connection: { state: ChannelState.connected }, worktree: { branch: 'feat/v10' },
          }),
        },
        coordinator: {
          list: () => [{ run_id: 'r1', session_id: 'sess-1', state: 'completed', diff_summary: { insertions: 42, deletions: 7, files: [{ path: 'a.js', insertions: 42, deletions: 7 }] } }],
          activeForSession: () => null,
        },
      });
      assert.equal(cockpit.needs_model_setup, false);
      assert.equal(cockpit.workspace.name, 'rb-sandbox');
      assert.equal(cockpit.workspace.worktree.branch, 'feat/v10');
      assert.equal(cockpit.diff_summary.insertions, 42);
      assert.ok(cockpit.profile.providers.length >= 2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('profile.test_provider enforces SSRF guards and discovers upstream models with auth headers', async () => {
    const creds = makeCredentialStore();
    await creds.set('AGENT_STUDIO_ANTHROPIC_KEY', 'sk-ant-probe-key');

    for (const badUrl of [
      'http://127.0.0.1:8080/v1',
      'https://localhost:8443/v1',
      'http://169.254.169.254/latest/meta-data',
      'http://10.147.18.30:8000/v1',
    ]) {
      await assert.rejects(
        () => dispatchStudioUxRpc('profile.test_provider', { api: 'openai-completions', baseURL: badUrl }, null, 'local-owner', { getCredentialProvider: () => creds }),
        err => err.code === 'egress-ssrf-blocked',
        `expected SSRF block for ${badUrl}`,
      );
    }

    let seenReq = null;
    const probe = await dispatchStudioUxRpc('profile.test_provider', {
      api: 'anthropic-messages',
      baseURL: 'https://api.anthropic.com',
      apiKeyRef: 'AGENT_STUDIO_ANTHROPIC_KEY',
    }, null, 'local-owner', {
      getCredentialProvider: () => creds,
      fetchImpl: async (url, init) => {
        seenReq = { url, init };
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }, { id: 'claude-opus-4-6' }] });
          },
        };
      },
    });
    assert.equal(probe.ok, true);
    assert.equal(probe.credential_configured, true);
    assert.deepEqual(probe.discovered_models, ['claude-sonnet-4-6', 'claude-opus-4-6']);
    assert.equal(seenReq.url, 'https://api.anthropic.com/v1/models');
    assert.equal(seenReq.init.redirect, 'error');
    assert.equal(seenReq.init.headers['x-api-key'], 'sk-ant-probe-key');
  });

  it('v1.1 supports local-lan keyless gateway (allow_private_gateway), live workspace diff fallback, session.policy.set & host.diagnose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-ux-v11-'));
    const store = new Store(join(dir, 'studio.db'));
    try {
      const creds = makeCredentialStore();
      const now = new Date().toISOString();
      store.db.prepare(
        `INSERT INTO hosts (host_id,principal_id,name,transport,alias,state,tags_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run('h-lan', 'local-owner', 'rb-arm64', 'ssh', 'rb-arm64', HostState.ready, '[]', now, now);

      const profiles = new ProfileService({
        store, credentials: () => creds,
        hostExists: (p, hid) => hid === 'h-lan' && p === 'local-owner',
      });
      const hostObj = {
        host_id: 'h-lan', name: 'rb-arm64', state: HostState.ready, arch: 'arm64',
        transport: 'daemon', daemon_online: true, docker_ready: true, docker_rootless: false,
        tools: { opencode: '/usr/bin/opencode', git: '/usr/bin/git' },
      };
      const hosts = { list: () => [hostObj], get: () => hostObj };

      // 1) host.diagnose before profile setup surfaces actionable no_profile finding
      const diagBefore = await dispatchStudioUxRpc('host.diagnose', { host_id: 'h-lan' }, null, 'local-owner', {
        hosts, profiles, workspaces: { list: () => [] },
        daemons: { getClient: () => ({ closed: false, info: async () => ({ harness_support: true, docker_ready: true, docker_rootless: false }) }) },
      });
      assert.equal(diagBefore.harness_support, true);
      assert.ok(diagBefore.findings.some(f => f.code === 'no_profile' && f.action === 'quick_setup'));

      // 2) allow_private_gateway permits LAN IP http://10.147.18.30:3091/v1 while STILL blocking 127.0.0.1 & cloud metadata
      for (const stillBlocked of ['http://127.0.0.1:11434/v1', 'http://169.254.169.254/latest/meta-data']) {
        await assert.rejects(
          () => dispatchStudioUxRpc('profile.test_provider', {
            api: 'openai-completions', baseURL: stillBlocked, allow_private_gateway: true,
          }, null, 'local-owner', { getCredentialProvider: () => creds }),
          err => err.code === 'egress-ssrf-blocked',
        );
      }
      const lanProbe = await dispatchStudioUxRpc('profile.test_provider', {
        api: 'openai-completions', baseURL: 'http://10.147.18.30:3091/v1', allow_private_gateway: true,
      }, null, 'local-owner', {
        getCredentialProvider: () => creds,
        fetchImpl: async url => {
          assert.equal(url, 'http://10.147.18.30:3091/v1/models');
          return { ok: true, status: 200, async text() { return JSON.stringify({ data: [{ id: 'qwen-local-3091' }] }); } };
        },
      });
      assert.equal(lanProbe.ok, true);
      assert.deepEqual(lanProbe.discovered_models, ['qwen-local-3091']);

      // 3) Keyless local-lan quick_setup creates clean profile with no false missing_credentials
      const lanSaved = await dispatchStudioUxRpc('profile.quick_setup', {
        profile_name: 'lan-qwen',
        preset_id: 'local-lan',
        baseURL: 'http://10.147.18.30:3091/v1',
        models: ['qwen-local-3091'],
        default_model: 'qwen-local-3091',
        bind_mode: 'all',
      }, null, 'local-owner', {
        store, hosts, profiles, getCredentialProvider: () => creds,
        syncHosts: async () => ({ all_synced: true, hosts: [] }),
      });
      assert.equal(lanSaved.api_key_ref, null);
      assert.equal(lanSaved.profile.content.model_config.providers['local-lan'].apiKeyRef, undefined);

      // 4) session.cockpit.status computes live workspace git diff fallback & session.policy.set updates policy
      const anchor = '/tmp/anchors/w-lan';
      const sessionDefaults = new Map();
      const fakeGit = {
        for: () => ({
          git: 'git', root: '/home/ubuntu/as-rb-demo',
          status: async () => ({ branch: { head: 'main', oid: 'abc123' }, entries: [{ path: 'src/app.mjs', staged: false, unstaged: true }] }),
          run: async args => ({ exitCode: 0, stdout: args.includes('--numstat') ? '14\t3\tsrc/app.mjs\0' : '' }),
        }),
      };
      const wsDeps = {
        ctx: { sessions: new Map([['sess-lan', { header: { cwd: anchor } }]]) },
        router: { locate: cwd => (cwd === anchor ? { anchor } : null) },
        hosts, profiles, store, git: fakeGit, sessionDefaults,
        workspaces: {
          anchorsRoot: '/tmp/anchors',
          byAnchor: () => ({
            workspace_id: 'w-lan', dsh_workspace_id: 'dsh-w-lan', host_id: 'h-lan', name: 'as-rb-demo',
            kind: 'host', remote_root: '/home/ubuntu/as-rb-demo', state: EnvironmentState.ready,
            connection: { state: ChannelState.connected },
          }),
        },
        coordinator: { list: () => [], activeForSession: () => null },
        profileForSession: async () => profiles.assignedForExecution('local-owner', 'h-lan')?.content,
        checkCredentialConfigured: async () => true,
      };
      const cockpit1 = await dispatchStudioUxRpc('session.cockpit.status', { session_id: 'sess-lan' }, null, 'local-owner', wsDeps);
      assert.equal(cockpit1.needs_model_setup, false);
      assert.equal(cockpit1.diff_source, 'workspace');
      assert.equal(cockpit1.diff_summary.additions, 14);
      assert.equal(cockpit1.diff_summary.deletions, 3);
      assert.equal(cockpit1.session_policy.permission_mode, 'auto_edit');

      const setRes = await dispatchStudioUxRpc('session.policy.set', {
        session_id: 'sess-lan', backend: 'opencode', model: 'qwen-local-3091', reasoning_effort: 'high', permission_mode: 'read_only',
      }, null, 'local-owner', wsDeps);
      assert.equal(setRes.policy.permission_mode, 'read_only');
      assert.equal(setRes.policy.model, 'qwen-local-3091');
      assert.equal(setRes.model_switch.mode, 'configured');

      const cockpit2 = await dispatchStudioUxRpc('session.cockpit.status', { session_id: 'sess-lan' }, null, 'local-owner', wsDeps);
      assert.equal(cockpit2.session_policy.permission_mode, 'read_only');
      assert.equal(cockpit2.session_policy.reasoning_effort, 'high');

      // 4b) Connected live workspace git diff (including clean 0-file working tree) takes precedence over stale latestRun.diff_summary
      const cleanGit = {
        for: () => ({
          git: 'git', root: '/home/ubuntu/as-rb-demo',
          status: async () => ({ branch: { head: 'main', oid: 'abc123' }, entries: [] }),
          run: async () => ({ exitCode: 0, stdout: '' }),
        }),
      };
      const staleRunCoord = {
        list: () => [{ run_id: 'r-old', session_id: 'sess-lan', backend: 'opencode', model: 'hroze-anthropic/deepseek-v4.1-flash', state: 'completed', diff_summary: { total_files: 1, additions: 2, deletions: 0, files: [{ path: 'src/math_utils.py', additions: 2, deletions: 0 }] } }],
        activeForSession: () => null,
      };
      const cockpitLiveClean = await dispatchStudioUxRpc('session.cockpit.status', { session_id: 'sess-lan', refresh_diff: true }, null, 'local-owner', {
        ...wsDeps, sessionDefaults: new Map(), git: cleanGit, coordinator: staleRunCoord,
      });
      assert.equal(cockpitLiveClean.diff_source, 'workspace');
      assert.equal(cockpitLiveClean.diff_summary.total_files, 0);
      assert.equal(cockpitLiveClean.diff_summary.additions, 0);
      assert.equal(cockpitLiveClean.session_policy.backend, 'opencode');
      assert.equal(cockpitLiveClean.context_meter.backend, 'opencode');

      // 5) host.diagnose now reports profile healthy (zero missing_credentials)
      const diagAfter = await dispatchStudioUxRpc('host.diagnose', { host_id: 'h-lan' }, null, 'local-owner', {
        hosts, profiles, workspaces: { list: () => [] },
        daemons: { getClient: () => ({ closed: false, info: async () => ({ harness_support: true, docker_ready: true, docker_rootless: false }) }) },
      });
      assert.equal(diagAfter.profile.name, 'lan-qwen');
      assert.deepEqual(diagAfter.profile.missing_credentials, []);
      assert.ok(diagAfter.findings.some(f => f.code === 'all_healthy'));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
