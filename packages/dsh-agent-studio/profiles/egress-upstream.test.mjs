// egress_rules[].upstream must be a plain http(s) proxy URL (#51): the gateway fails closed on anything else.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeContent } from './schema.mjs';

const rule = (extra) => ({ egress_rules: [{ match: 'github.com', action: 'upstream_proxy', credential_ref: 'AGENT_STUDIO_PROXY_CRED', ...extra }] });

describe('egress upstream proxy URL', () => {
  it('accepts http and https proxy URLs', () => {
    for (const upstream of ['http://corp-proxy:3128', 'https://proxy.corp', 'http://10.0.0.5:3128/']) {
      assert.doesNotThrow(() => normalizeContent(rule({ upstream })), upstream);
    }
  });

  it('rejects a missing scheme, other schemes, credentials in the URL, paths and queries', () => {
    for (const upstream of ['corp-proxy:3128', 'socks5://proxy:1080', 'http://user:pw@proxy:3128', 'http://proxy:3128/x', 'http://proxy:3128?a=1', 'http://']) {
      assert.throws(() => normalizeContent(rule({ upstream })), (err) => err.code === 'invalid-profile' || err.code === 'secret-in-plain-value', upstream);
    }
  });

  it('requires an upstream for upstream_proxy rules', () => {
    assert.throws(() => normalizeContent(rule({})), (err) => err.code === 'invalid-profile');
    assert.doesNotThrow(() => normalizeContent({ egress_rules: [{ match: '*', action: 'deny' }] }));
  });
});
