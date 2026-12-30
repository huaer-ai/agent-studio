// Wave C Pure-Node Extensions Regression Suite:
// - C2-1: enhanced ZH/EN negation-preserving DRAFT_RULES & question filtering
// - C2-2: I17 IM reply sanitization (diff collapse + pre-slice secret redaction + clean truncation)
// - C3: Playbook bundle builtin-skip on re-import (while blocking overwrite/direct target)
// - C4: Mobile PWA Workflows tab HTML & 2x2 responsive 390px CSS grid
// - C5: Role read_only defense-in-depth prompt contract
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../dsh-agent-studio/ext-sdk.mjs';
import { PlaybookRegistry } from '../../agent-studio-assistant/index.mjs';
import { buildRolePrompt } from '../../agent-studio-assistant/index.mjs';
import { extractMemoryDrafts } from '../../agent-studio-assistant/index.mjs';
import { sanitizeImAssistantReply } from './notify-assistant-push.mjs';
import { MOBILE_HTML } from './mobile-pwa-assets.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-wave-c-ext-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

test('Wave C2-1/C2-2/C5 extensions: DRAFT_RULES negation/CJK/questions, I17 IM reply scrub & read_only prompt', () => {
  const drafts = extractMemoryDrafts(
    '好的，以后默认用 pnpm。请不要自动推送到 main。记住昨天那个 bug 了吗？From now on, never run destructive git reset.',
  );
  const vals = drafts.map(d => d.value);
  assert.ok(vals.some(v => v.includes('pnpm')), `expected pnpm preference: ${JSON.stringify(vals)}`);
  assert.ok(vals.some(v => v.includes('不要自动推送')), `negation must be preserved: ${JSON.stringify(vals)}`);
  assert.ok(vals.some(v => /never run destructive git reset/i.test(v)), `English negation must be preserved: ${JSON.stringify(vals)}`);
  assert.ok(!vals.some(v => v.includes('昨天那个 bug')), `question must be ignored: ${JSON.stringify(vals)}`);

  const secret = 'sk-ant-api03-verySecretTokenValue999999999999';
  const rawReply = `Summary ready.\ndiff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,3 +1,3 @@\n-old\n+new\nToken=${secret}\n` + 'x'.repeat(2000);
  const safe = sanitizeImAssistantReply(rawReply, { secrets: [secret], maxChars: 600 });
  assert.ok(!safe.includes(secret), 'secret must be redacted');
  assert.ok(!safe.includes('diff --git'), 'unified diff must be omitted');
  assert.ok(safe.includes('[diff omitted'), 'diff placeholder expected');
  assert.ok(safe.length <= 600, `reply must respect maxChars (got ${safe.length})`);

  const prompt = buildRolePrompt({ read_only: true, allowed_tools: ['Read', 'Grep'], allowed_mcp: ['github'] }, 'Audit repo');
  assert.match(prompt, /\[Role Read-Only\]/);
});

test('Wave C3/C4 extensions: Playbook bundle builtin-skip & Mobile PWA Workflows HTML/CSS', t => {
  const store = makeStore(t);
  const p = store.principal;
  const reg = new PlaybookRegistry({ store });
  reg.register(p, {
    playbook_id: 'custom-pack',
    name: 'Custom Pack',
    roles: { coder: { backend: 'claude-code' } },
    stages: [{ id: 's1', kind: 'agent', role: 'coder', prompt_template: '{{goal}}' }],
  });

  const bundle = reg.exportBundle(p, { include_builtin: true });
  assert.ok(bundle.playbooks.some(pb => pb.playbook_id === 'default-general'));
  const store2 = makeStore(t);
  const reg2 = new PlaybookRegistry({ store: store2 });
  const dry = reg2.importBundle(store2.principal, bundle, { dry_run: true, overwrite: false });
  assert.equal(dry.items.find(i => i.playbook_id === 'default-general')?.action, 'skip');
  assert.equal(dry.items.find(i => i.playbook_id === 'custom-pack')?.action, 'create');
  const applied = reg2.importBundle(store2.principal, bundle, { dry_run: false, overwrite: false });
  assert.equal(applied.count, 1);
  assert.ok(applied.skipped.includes('default-general'));

  assert.throws(
    () => reg2.importBundle(store2.principal, bundle, { dry_run: false, overwrite: true }),
    err => err?.code === 'playbook-builtin-immutable',
  );

  assert.match(MOBILE_HTML, /data-testid="mobile-tab-workflows"/);
  assert.match(MOBILE_HTML, /id="workflows-pane"/);
  assert.match(MOBILE_HTML, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
});
