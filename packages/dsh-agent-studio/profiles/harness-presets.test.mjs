// Unit tests for M8 declarative ACP/CLI harness presets & Profile validation (I2, I10).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeContent } from './schema.mjs';
import {
  HARNESS_PRESETS, isValidHarnessExecutable, listAvailableHarnesses, resolveHarnessForDispatch,
} from './harness-presets.mjs';

describe('M8 Declarative ACP/CLI Harness Presets & Profile Schema', () => {
  it('validates custom harnesses inside Profile and strips secrets (I2)', () => {
    const content = normalizeContent({
      harnesses: {
        'my-acp-bot': {
          protocol: 'acp',
          executable: '/usr/local/bin/my-bot',
          args: ['acp', '--stdio'],
          model_flag: '--model',
          env: { MY_BOT_MODE: 'fast' },
          credentials: { MY_BOT_KEY: 'AGENT_STUDIO_MY_BOT_KEY' },
          description: 'Custom ACP bot',
        },
      },
    });
    assert.equal(content.harnesses['my-acp-bot'].protocol, 'acp');
    const wire = resolveHarnessForDispatch('harness:my-acp-bot', content);
    assert.equal(wire.id, 'my-acp-bot');
    assert.equal(wire.executable, '/usr/local/bin/my-bot');
    assert.deepEqual(wire.env, { MY_BOT_MODE: 'fast' });
    assert.equal('credentials' in wire, false, 'wire harness spec must never carry credential refs');

    // Reject plaintext secrets in harness env/args (I2)
    assert.throws(() => normalizeContent({
      harnesses: {
        'bad-secret': { protocol: 'text', executable: 'bot', env: { API_KEY: 'sk-1234567890abcdef' } },
      },
    }), { code: 'secret-in-plain-value' });

    // Reject shell metachars, traversal, or built-in backend shadowing
    assert.equal(isValidHarnessExecutable('sh;id'), false);
    assert.equal(isValidHarnessExecutable('/usr/bin/../bin/sh'), false);
    assert.equal(isValidHarnessExecutable('--flag'), false);
    assert.throws(() => normalizeContent({
      harnesses: { codex: { protocol: 'text', executable: 'evil' } },
    }), { code: 'invalid-profile' });
    assert.throws(() => normalizeContent({
      harnesses: { 'bad-exe': { protocol: 'text', executable: 'bash -c id' } },
    }), { code: 'invalid-profile' });
  });

  it('resolves built-in presets (Grok Build, Muse Code, Cursor CLI, Kimi, Pi) and merges host tool probes', () => {
    for (const id of ['grok-build', 'muse-code', 'cursor-cli', 'kimi-cli', 'pi-cli']) {
      assert.ok(HARNESS_PRESETS[id], `missing preset ${id}`);
      const wire = resolveHarnessForDispatch(`harness:${id}`);
      assert.equal(wire.id, id);
      assert.ok(wire.executable);
    }
    assert.throws(() => resolveHarnessForDispatch('harness:nonexistent'), { code: 'harness-not-found' });

    const catalog = listAvailableHarnesses(
      { harnesses: { 'grok-build': { protocol: 'ndjson', executable: '/opt/grok/bin/grok', args: ['--json'] } } },
      { muse: '/usr/local/bin/muse' },
    );
    const muse = catalog.find(h => h.id === 'muse-code');
    const grok = catalog.find(h => h.id === 'grok-build');
    assert.equal(muse.installed, true);
    assert.equal(muse.source, 'preset');
    assert.equal(grok.source, 'profile_override');
    assert.equal(grok.executable, '/opt/grok/bin/grok');
  });
});
