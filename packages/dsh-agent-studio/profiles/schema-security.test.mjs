import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeContent } from './schema.mjs';

const code = expected => err => err?.code === expected;

test('#52: FORBIDDEN_ENV rejects lowercase/mixed proxy, DOCKER_*, and backend config redirection vars', () => {
  for (const key of [
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY',
    'DOCKER_HOST', 'docker_config', 'CLAUDE_CONFIG_DIR', 'claude_settings_path',
    'CODEX_HOME', 'codex_home', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'ld_preload', 'path',
  ]) {
    assert.throws(
      () => normalizeContent({ env: { [key]: 'val' } }),
      code('invalid-profile-variable'),
      `expected ${key} to be rejected in Profile.env`,
    );
  }
  for (const key of [
    'DOCKER_HOST', 'docker_config', 'CLAUDE_CONFIG_DIR', 'claude_settings_path',
    'CODEX_HOME', 'codex_home', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'ld_preload', 'path',
  ]) {
    assert.throws(
      () => normalizeContent({ backends: { codex: { env: { [key]: 'val' } } } }),
      code('invalid-profile-variable'),
      `expected ${key} to be rejected in backends.codex.env`,
    );
  }
});

test('#52: rejects plaintext secrets in headers (hyphenated), compat, params, and plugins[].config', () => {
  assert.throws(() => normalizeContent({
    model_config: {
      providers: {
        p1: { api: 'openai-responses', baseURL: 'https://api.example.com', headers: { 'X-Api-Key': 'raw-value' } },
      },
    },
  }), code('secret-in-plain-value'));

  assert.throws(() => normalizeContent({
    model_config: {
      providers: {
        p1: { api: 'openai-responses', baseURL: 'https://api.example.com', headers: { Authorization: 'Bearer abc' } },
      },
    },
  }), code('secret-in-plain-value'));

  assert.throws(() => normalizeContent({
    model_config: {
      providers: {
        p1: { api: 'openai-responses', baseURL: 'https://api.example.com', compat: { nested: { apiKey: 'sk-123456789012345' } } },
      },
    },
  }), code('secret-in-plain-value'));

  assert.throws(() => normalizeContent({
    model_config: {
      providers: { p1: { api: 'openai-responses', baseURL: 'https://api.example.com', models: ['gpt-5'] } },
      backend_bindings: { codex: { provider: 'p1', model: 'gpt-5', params: { auth_token: 'secret-val' } } },
    },
  }), code('secret-in-plain-value'));

  assert.throws(() => normalizeContent({
    plugins: [{ name: 'p', backend: 'opencode', source_kind: 'npm', config: { nested: { secret: 'val' } } }],
  }), code('secret-in-plain-value'));
});

test('#52: rejects unsafe source_kind=git URLs, leading-dash refs, and invalid egress upstream URLs', () => {
  for (const badSource of [
    'file:///etc/passwd',
    'ext::sh -c id',
    '--upload-pack=id',
    'http://example.com/org/repo.git',
    'https://127.0.0.1/org/repo.git',
    'https://169.254.169.254/org/repo.git',
    'https://localhost/org/repo.git',
    'https://user:pass@git.example.com/org/repo.git',
  ]) {
    assert.throws(
      () => normalizeContent({ plugins: [{ name: 'bad', backend: 'opencode', source_kind: 'git', source: badSource }] }),
      err => err?.code === 'invalid-profile' || err?.code === 'secret-in-plain-value',
      `expected ${badSource} to be rejected`,
    );
  }

  assert.throws(
    () => normalizeContent({ plugins: [{ name: 'bad-ref', backend: 'opencode', source_kind: 'github', repo: 'org/repo', ref: '--upload-pack=id' }] }),
    code('invalid-profile'),
  );

  assert.throws(
    () => normalizeContent({ egress_rules: [{ match: '*', action: 'upstream_proxy' }] }),
    code('invalid-profile'),
  );
  assert.throws(
    () => normalizeContent({ egress_rules: [{ match: '*', action: 'upstream_proxy', upstream: 'socks5://proxy.corp:1080' }] }),
    code('invalid-profile'),
  );
  assert.throws(
    () => normalizeContent({ mcp_servers: { '../escape': { transport: 'http', url: 'https://mcp.example.com' } } }),
    code('invalid-profile'),
  );
});
