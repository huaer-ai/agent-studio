// Regression tests for Round-3 Batch G3 (#219, #220): ProfileService catalog notifications, RFC 7230 HTTP header names, and IPv6 SSRF guards.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, StudioError, now } from '../store.mjs';
import { ProfileService } from './profile-service.mjs';
import { HTTP_HEADER_NAME, normalizeContent } from './schema.mjs';
import { isLoopbackOrMetadataPluginHost, isPrivateOrLoopbackPluginHost, parseIPv6 } from './host-guard.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-r3-g3-prof-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function seedHost(store, host_id, name) {
  const at = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
  ).run(host_id, store.principal, name, 'ssh', name, '[]', HostState.ready, 1, at, at);
}

describe('R3 Batch G3 (#219): ProfileService emits onCatalogChange on host profile assign/switch/unassign/dropHost', () => {
  it('notifies protocols when binding, switching, unassigning, or dropping hosts (even if host_profiles row was deleted first)', async t => {
    const { store } = makeStore(t);
    seedHost(store, 'host-1', 'box-1');
    seedHost(store, 'host-2', 'box-2');

    const emitted = [];
    const profiles = new ProfileService({
      store,
      credentials: () => undefined,
      onCatalogChange: protocols => emitted.push([...protocols].sort()),
    });

    const pAnthropic = profiles.create(store.principal, {
      name: 'anthropic-prof',
      content: {
        model_config: {
          providers: { shared: { api: 'anthropic-messages', baseURL: 'https://api.anthropic.com', models: ['claude-sonnet-4'] } },
        },
      },
    });
    const pOpenAI = profiles.create(store.principal, {
      name: 'openai-prof',
      content: {
        model_config: {
          providers: { shared: { api: 'openai-responses', baseURL: 'https://api.openai.com/v1', models: ['gpt-5'] } },
        },
      },
    });
    const pOpenAIAlt = profiles.create(store.principal, {
      name: 'openai-prof-alt',
      content: {
        model_config: {
          providers: { shared: { api: 'openai-responses', baseURL: 'https://alt.openai.example/v1', models: ['gpt-5'] } },
        },
      },
    });
    emitted.length = 0;

    // 1. First bind emits newly bound profile's protocols.
    await profiles.assign(store.principal, 'host-1', pAnthropic.profile_id);
    assert.deepEqual(emitted, [['anthropic-messages']]);

    // 2. Re-assigning the exact same profile ID is a no-op for catalog notifications.
    emitted.length = 0;
    await profiles.assign(store.principal, 'host-1', pAnthropic.profile_id);
    assert.deepEqual(emitted, []);

    // 3. Switching profiles emits BOTH previous and next protocols.
    await profiles.assign(store.principal, 'host-1', pOpenAI.profile_id);
    assert.deepEqual(emitted, [['anthropic-messages', 'openai-responses']]);

    // 4. Switching between two distinct profiles with identical route/api/models still emits their protocol.
    emitted.length = 0;
    await profiles.assign(store.principal, 'host-1', pOpenAIAlt.profile_id);
    assert.deepEqual(emitted, [['openai-responses']]);

    // 5. Unassigning (null) emits previously bound profile's protocols.
    emitted.length = 0;
    await profiles.assign(store.principal, 'host-1', null);
    assert.deepEqual(emitted, [['openai-responses']]);

    // 6. dropHost emits protocols even when HostProvider.remove() already deleted host_profiles row!
    await profiles.assign(store.principal, 'host-2', pAnthropic.profile_id);
    emitted.length = 0;
    store.db.prepare('DELETE FROM host_profiles WHERE host_id=?').run('host-2');
    profiles.dropHost('host-2');
    assert.deepEqual(emitted, [['anthropic-messages']]);

    // 7. Second dropHost is idempotent (no duplicate emission).
    emitted.length = 0;
    profiles.dropHost('host-2');
    assert.deepEqual(emitted, []);

    // 8. Fresh ProfileService seeded from SQLite also notifies on dropHost after direct SQL deletion.
    await profiles.assign(store.principal, 'host-1', pOpenAI.profile_id);
    const restartedEmitted = [];
    const restarted = new ProfileService({
      store,
      credentials: () => undefined,
      onCatalogChange: protocols => restartedEmitted.push([...protocols].sort()),
    });
    store.db.prepare('DELETE FROM host_profiles WHERE host_id=?').run('host-1');
    restarted.dropHost('host-1');
    assert.deepEqual(restartedEmitted, [['openai-responses']]);
  });
});

describe('R3 Batch G3 (#220): RFC 7230 HTTP header validation for MCP credentials & headers', () => {
  it('accepts valid RFC 7230 header names in remote HTTP/SSE MCP credentials and provider/MCP headers while enforcing ENV_NAME on env', () => {
    assert.equal(HTTP_HEADER_NAME.test('X-API-Key'), true);
    assert.equal(HTTP_HEADER_NAME.test('X-Custom.Header_1!'), true);
    assert.equal(HTTP_HEADER_NAME.test('Bad Header'), false);
    assert.equal(HTTP_HEADER_NAME.test('Bad:Header'), false);

    const normalized = normalizeContent({
      model_config: {
        providers: {
          corp: {
            api: 'openai-responses',
            baseURL: 'https://llm.corp.example/v1',
            headers: { 'X-Corp-Tenant': 'acme', 'X-Trace.Id_1': 'abc' },
            models: ['gpt-5'],
          },
        },
      },
      mcp_servers: {
        remote_http: {
          transport: 'http',
          url: 'https://mcp.corp.example/rpc',
          headers: { 'X-Tenant-Id': 'team-a' },
          credentials: {
            'X-API-Key': 'AGENT_STUDIO_MCP_API_KEY',
            Authorization: 'AGENT_STUDIO_MCP_AUTH',
            'X-Custom.Token_1': 'AGENT_STUDIO_MCP_CUSTOM',
          },
        },
        remote_sse: {
          transport: 'sse',
          url: 'https://sse.corp.example/events',
          credentials: { 'X-SSE-Key': 'AGENT_STUDIO_SSE_KEY' },
        },
      },
    });
    assert.equal(normalized.mcp_servers.remote_http.credentials['X-API-Key'], 'AGENT_STUDIO_MCP_API_KEY');
    assert.equal(normalized.mcp_servers.remote_sse.credentials['X-SSE-Key'], 'AGENT_STUDIO_SSE_KEY');
    assert.equal(normalized.model_config.providers.corp.headers['X-Corp-Tenant'], 'acme');

    // Invalid header names rejected in provider headers, MCP headers, and HTTP MCP credentials.
    for (const badHeader of ['Bad Header', 'Bad:Header', 'Bad\r\nHeader', '']) {
      assert.throws(
        () => normalizeContent({
          model_config: { providers: { p: { api: 'openai-responses', baseURL: 'https://api.example/v1', headers: { [badHeader]: '1' } } } },
        }),
        err => err instanceof StudioError && err.code === 'invalid-profile',
      );
      assert.throws(
        () => normalizeContent({
          mcp_servers: { m: { transport: 'http', url: 'https://mcp.example/rpc', headers: { [badHeader]: '1' } } },
        }),
        err => err instanceof StudioError && err.code === 'invalid-profile',
      );
      assert.throws(
        () => normalizeContent({
          mcp_servers: { m: { transport: 'http', url: 'https://mcp.example/rpc', credentials: { [badHeader]: 'AGENT_STUDIO_KEY' } } },
        }),
        err => err instanceof StudioError && err.code === 'invalid-profile',
      );
    }

    // Plain secret headers remain forbidden in headers maps.
    assert.throws(
      () => normalizeContent({
        mcp_servers: { m: { transport: 'http', url: 'https://mcp.example/rpc', headers: { 'X-API-Key': 'plain-value' } } },
      }),
      err => err instanceof StudioError && err.code === 'secret-in-plain-value',
    );

    // Case-insensitive collisions between plain headers and credentials or within credentials are rejected.
    assert.throws(
      () => normalizeContent({
        mcp_servers: {
          m: {
            transport: 'http',
            url: 'https://mcp.example/rpc',
            headers: { 'X-Custom': 'plain' },
            credentials: { 'x-custom': 'AGENT_STUDIO_KEY' },
          },
        },
      }),
      err => err instanceof StudioError && err.code === 'invalid-profile',
    );
    assert.throws(
      () => normalizeContent({
        mcp_servers: {
          m: {
            transport: 'http',
            url: 'https://mcp.example/rpc',
            credentials: { 'X-API-Key': 'AGENT_STUDIO_A', 'x-api-key': 'AGENT_STUDIO_B' },
          },
        },
      }),
      err => err instanceof StudioError && err.code === 'invalid-profile',
    );

    // ENV_NAME stays strictly enforced on env maps and stdio MCP credentials remain rejected.
    assert.throws(
      () => normalizeContent({ env: { 'X-HYPHEN-VAR': '1' } }),
      err => err instanceof StudioError && err.code === 'invalid-profile-variable',
    );
    assert.throws(
      () => normalizeContent({ mcp_servers: { local: { transport: 'stdio', command: 'node', env: { 'X-HYPHEN': '1' } } } }),
      err => err instanceof StudioError && err.code === 'invalid-profile-variable',
    );
    assert.throws(
      () => normalizeContent({
        mcp_servers: { local: { transport: 'stdio', command: 'node', credentials: { MY_KEY: 'AGENT_STUDIO_KEY' } } },
      }),
      err => err instanceof StudioError && err.code === 'unsupported-stdio-mcp-credentials',
    );
  });
});

describe('R3 Batch G3 (#220): IPv6 SSRF guard bypass prevention in host-guard.mjs', () => {
  it('blocks unbracketed, compressed, leading-zero, IPv4-mapped/compat, link-local, multicast, discard, NAT64, and malformed IPv6', () => {
    assert.deepEqual(parseIPv6('::1'), [0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(parseIPv6('::ffff:127.0.0.1'), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001]);
    assert.deepEqual(parseIPv6('0:0:0:0:0:ffff:127.0.0.1'), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001]);
    assert.equal(parseIPv6('::1::2'), null);

    // Blocked by BOTH private/loopback and loopback/metadata guards.
    const alwaysBlocked = [
      '::1', '::', '[::1]', '[::1]:443', '[0::1]', '[::0001]:8443', '0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0',
      '::ffff:127.0.0.1', '[::ffff:127.0.0.1]:443', '[::ffff:169.254.169.254]', '0:0:0:0:0:ffff:127.0.0.1',
      '[fe80::1]', '[fe80::1%25eth0]', '[febf::1]:443', '[ff02::1]',
      '::127.0.0.1', '[::8.8.8.8]', '[100::1]',
      '[64:ff9b::127.0.0.1]', '[64:ff9b::8.8.8.8]', '[64:ff9b:1::1]',
      // Malformed IPv6 strings fail closed.
      '[::1::2]', '::1::2', ':1', '[zzzz::1]', '[1:::127.0.0.1]',
    ];
    for (const host of alwaysBlocked) {
      assert.equal(isPrivateOrLoopbackPluginHost(host), true, `expected private/loopback block for ${host}`);
      assert.equal(isLoopbackOrMetadataPluginHost(host), true, `expected loopback/meta block for ${host}`);
    }

    // Private ULA and RFC1918 IPv4-mapped: blocked for public github/git, allowed for self-hosted GitLab.
    const privateOnly = ['[fc00::1]', '[fd12:3456:789a::1]:443', '::ffff:10.0.0.1', '[::ffff:192.168.1.5]:443', '[::ffff:172.16.0.1]'];
    for (const host of privateOnly) {
      assert.equal(isPrivateOrLoopbackPluginHost(host), true, `expected private block for ${host}`);
      assert.equal(isLoopbackOrMetadataPluginHost(host), false, `expected self-hosted private allow for ${host}`);
    }

    // Public IPv6, IPv4-mapped public IPv4, and public hostnames remain allowed.
    const publicHosts = ['[2606:4700:4700::1111]', '[2606:4700:4700::1111]:443', '2001:4860:4860::8888', '::ffff:8.8.8.8', '[::ffff:8.8.8.8]:443', 'github.com', 'gitlab.corp.example:8443'];
    for (const host of publicHosts) {
      assert.equal(isPrivateOrLoopbackPluginHost(host), false, `expected public allow for ${host}`);
      assert.equal(isLoopbackOrMetadataPluginHost(host), false, `expected public allow for ${host}`);
    }
  });
});
