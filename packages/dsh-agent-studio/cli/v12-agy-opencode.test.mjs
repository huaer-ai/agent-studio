// v1.2 Regression tests: bare-host backend proxy env (agy 10080), headless `agy login --no-browser`,
// and OpenCode built-in free models preserved alongside managed gateway routes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CodeAgentsService } from './code-agents.mjs';
import { ingestLoginOutput, resolveBareHostBackendEnv } from './code-agents-auth.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { formatEventObservation } from './dsh-llm-bridge-format.mjs';
import { checkRouteCredential, validateBackendModel } from './model-switch-helpers.mjs';
import { listCatalogModelsForBackend } from './plugin-helpers.mjs';
import { handleHostDiagnose } from './studio-ux-cockpit-rpc.mjs';

describe('v1.2 agy 10080 proxy env, headless agy login & OpenCode built-in free models', () => {
  it('propagates bare-host backend proxy env (agy 10080), supports headless agy login, and preserves OpenCode free models', async () => {
    const profileContent = {
      backends: { agy: { env: { HTTP_PROXY: 'http://127.0.0.1:10080', HTTPS_PROXY: 'http://127.0.0.1:10080' }, credentials: {} } },
      model_config: {
        providers: {
          'hroze-anthropic': { api: 'anthropic-messages', baseURL: 'https://cli.hroze.org', apiKeyRef: 'AGENT_STUDIO_HROZE_KEY', models: ['deepseek-v4.1-flash'] },
          'hroze-openai': { api: 'openai-responses', baseURL: 'https://cli.hroze.org/v1', apiKeyRef: 'AGENT_STUDIO_HROZE_KEY', models: ['deepseek-v4.1-flash'] },
        },
      },
    };
    const agyEnv = resolveBareHostBackendEnv(profileContent, 'agy');
    assert.equal(agyEnv.HTTPS_PROXY, 'http://127.0.0.1:10080');
    assert.equal(agyEnv.https_proxy, 'http://127.0.0.1:10080');
    assert.equal(agyEnv.NO_PROXY, '127.0.0.1,localhost');

    // Bare-host DshLlmBridgeAdapter injects backendEnv (10080 proxy) for agy subscription while stripping subscription/ prefix.
    const dispatched = [];
    const coordinator = {
      dispatchAgentRun: async (_p, params) => { dispatched.push(params); return { run_id: 'r-agy-1', state: 'completed', last_seq: 1 }; },
      controlAgentRun: async () => ({ run: { state: 'completed', exit_code: 0, last_seq: 1 }, events: [{ seq: 1, kind: 'exited', data: { exit_code: 0, state: 'completed' } }] }),
      get: () => ({ run_id: 'r-agy-1', state: 'completed', exit_code: 0 }),
      subscribe: () => () => {},
    };
    const adapter = new DshLlmBridgeAdapter({
      coordinator, principal: 'owner', modelsForBackend: async () => [],
      resolveSessionEnv: async () => ({
        environment_id: 'ws-bare', kind: 'host', permission_mode: 'auto_edit',
        backendEnv: b => resolveBareHostBackendEnv(profileContent, b),
      }),
    });
    for await (const _ of adapter.stream({ provider: 'studio:agy', model: 'subscription/gemini-helium-medium', sessionId: 's-agy', messages: [{ role: 'user', content: 'hi' }] })) { /* drain */ }
    assert.equal(dispatched[0].model, 'gemini-helium-medium');
    assert.equal(dispatched[0].env.HTTPS_PROXY, 'http://127.0.0.1:10080');
    assert.equal(dispatched[0].env.NO_PROXY, '127.0.0.1,localhost');

    // Headless agy login --no-browser captures Google OAuth URL intact and receives profile proxy env.
    const agyFlow = { status: 'running', auth_url: '', device_code: '', needs_input: false, output_lines: [] };
    const sampleAgyUrl = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=884354919052.apps.googleusercontent.com&response_type=code&state=abc123';
    ingestLoginOutput(agyFlow, `Open this URL in a browser:\n  ${sampleAgyUrl}\nPaste the authorization code (or full callback URL) and press Enter:\n`);
    assert.equal(agyFlow.auth_url, sampleAgyUrl);
    assert.equal(agyFlow.needs_input, true);

    const execStarts = [];
    const hostRow = { host_id: 'h1', name: 'rb', state: 'ready', managed_config_dir: '/home/u/.as/managed', tools: { agy: '/usr/bin/agy', opencode: '/usr/bin/opencode' } };
    const codeAgents = new CodeAgentsService({
      hosts: { list: () => [hostRow], get: () => hostRow },
      profiles: { assigned: () => 'p1', get: () => ({ profile_id: 'p1', content: profileContent }), list: () => [{ profile_id: 'p1', content: profileContent }] },
      daemons: {
        getClient: () => ({
          closed: false,
          onNotification: () => () => {},
          async fsLstat() { throw new Error('ENOENT'); },
          async execStart(p) { execStarts.push(p); return { pid: 99 }; },
          async execKill() { return { ok: true }; },
        }),
      },
    });
    const loginRes = await codeAgents.startLogin('owner', { host_id: 'h1', backend: 'agy' });
    assert.equal(execStarts[0].env.HTTPS_PROXY, 'http://127.0.0.1:10080');
    assert.ok(execStarts[0].argv[2].includes('login --no-browser'));
    await codeAgents.cancelLogin('owner', { host_id: 'h1', flow_id: loginRes.flow_id });

    // OpenCode built-in free models pass validateBackendModel & checkRouteCredential (zero API key) and appear alongside gateway models.
    assert.doesNotThrow(() => validateBackendModel(profileContent, 'opencode', 'opencode/deepseek-v4.1-flash-free'));
    assert.doesNotThrow(() => validateBackendModel(profileContent, 'opencode', 'hroze-anthropic/deepseek-v4.1-flash'));
    assert.throws(() => validateBackendModel(profileContent, 'claude-code', 'opencode/deepseek-v4.1-flash-free'), { code: 'unknown-model-provider' });
    await assert.doesNotReject(() => checkRouteCredential(profileContent, 'opencode', 'opencode/deepseek-v4.1-flash-free', async () => false));
    const ocCatalog = listCatalogModelsForBackend({ list: () => [{ profile_id: 'p1', content: profileContent }], assigned: () => 'p1' }, 'owner', 'opencode', { hostId: 'h1', codeAgents });
    assert.ok(ocCatalog.some(m => m.id === 'hroze-anthropic/deepseek-v4.1-flash'));
    assert.ok(ocCatalog.some(m => m.id === 'opencode/deepseek-v4.1-flash-free'));
    // Pure profile catalog (without codeAgents) or hosts without opencode CLI MUST NOT inject phantom built-in free models.
    const profileOnly = listCatalogModelsForBackend({ list: () => [{ profile_id: 'p1', content: profileContent }], assigned: () => 'p1' }, 'owner', 'opencode');
    assert.deepEqual(profileOnly.map(m => m.id).sort(), ['hroze-anthropic/deepseek-v4.1-flash', 'hroze-openai/deepseek-v4.1-flash']);
    const noOcHost = { host_id: 'h2', name: 'no-oc', state: 'ready', tools: { claude: '/usr/bin/claude' } };
    const noOcAgents = new CodeAgentsService({ hosts: { list: () => [noOcHost], get: () => noOcHost }, profiles: { assigned: () => null, list: () => [] } });
    assert.deepEqual(listCatalogModelsForBackend({ list: () => [], assigned: () => null }, 'owner', 'opencode', { hostIds: ['h2'], codeAgents: noOcAgents }), []);

    // Codex harmless stdin banner stderr is suppressed; real stderr errors remain visible.
    assert.deepEqual(formatEventObservation({ kind: 'stderr', data: { text: 'Reading additional input from stdin...' } }, new Map(), 'codex'), {});
    assert.equal(formatEventObservation({ kind: 'stderr', data: { text: 'fatal: auth error' } }, new Map(), 'codex').text, '[stderr] fatal: auth error\n');

    // host.diagnose counts synced configured DSH Unified Models (no false no_model_providers warning).
    const diag = await handleHostDiagnose('owner', { host_id: 'h1' }, {
      hosts: { get: () => ({ host_id: 'h1', name: 'rb', state: 'ready', docker_ready: true, docker_rootless: true, daemon_online: true, tools: { codex: '/usr/bin/codex' } }) },
      profiles: {
        assigned: () => 'p1',
        get: () => ({ profile_id: 'p1', name: 'rb-default', content: { egress_rules: [] } }),
        check: async () => ({ compatible: true, credentials: [] }),
      },
      daemons: { getClient: () => null },
      workspaces: { list: () => [] },
      dshModelSync: { getSnapshot: () => ({ providers: [{ route: 'hroze-openai', sync_enabled: true, configured: true, routable: true, models: [{ id: 'deepseek-v4.1-flash' }] }] }) },
    });
    assert.equal(diag.profile.providers_count, 1);
    assert.equal(diag.findings.some(f => f.code === 'no_model_providers'), false);
    assert.equal(diag.findings[0].code, 'all_healthy');
  });
});
