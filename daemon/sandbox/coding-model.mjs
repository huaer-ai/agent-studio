// Test-only dsh model. Copied into the disposable profile by verify-coding-session.
// No model traffic or credentials: only the tool choices are scripted. The real
// AgentLoop must execute the calls and return their actual results in sequence.
import { writeFileSync } from 'node:fs';

export const inject = ['llm'];
const bash = (description, command) => ['bash', { description, command }];
const read = file_path => ['read', { file_path }];
const edit = (file_path, old_string, new_string) => ['edit', { file_path, old_string, new_string, replace_all: false }];
const steps = [
  [...bash('Confirm container, project and initial failures', 'pwd && test -e /.dockerenv && node --test'), /\/workspace[\s\S]*# fail 2/],
  ['glob', { pattern: 'src/*.mjs' }, /src\/total\.mjs/],
  ['grep', { pattern: 'function receipt', path: 'src' }, /receipt\.mjs/],
  [...read('src/total.mjs'), /price \* qty/],
  [...read('src/receipt.mjs'), /total\(order\)/],
  [...edit('src/total.mjs', 'price * qty;', 'price * qty - (order.discount ?? 0);'), /updated successfully/],
  [...edit('src/receipt.mjs', 'total(order);', '(total(order) / 100).toFixed(2);'), /updated successfully/],
  ['write', { file_path: 'test/discount.test.mjs', content:
    "import {test} from 'node:test';\nimport assert from 'node:assert/strict';\nimport {total} from '../src/total.mjs';\n" +
    "test('one discount per line', () => assert.equal(total({price:375,qty:3,discount:125}),1000));\n" }, /Created file/],
  [...bash('Test, build and run the order CLI', "node --test && node build.mjs && node dist/cli.mjs '订单 01.json'"), /# pass 4[\s\S]*# fail 0[\s\S]*USD 24\.75/],
  [...bash('Review patch and preserve existing work', 'git diff --check && git diff -- src && git status --porcelain'), /MM notes\.md[\s\S]*\?\? test\/discount\.test\.mjs/],
  [...bash('Commit only the receipt fix', 'git add src/total.mjs src/receipt.mjs test/discount.test.mjs && git commit --only -m "Fix receipts" -- src/total.mjs src/receipt.mjs test/discount.test.mjs'), /3 files changed/],
];

export function apply(ctx, { marker }) {
  // Supply the same structural adapter interface as the Studio bridge. The
  // fixture needs neither a core import nor a deployed model credential.
  class ReceiptModel {
    providerInfo(id) { return { id, name: 'Coding fixture' }; }
    providerRetryPolicy() { return undefined; }
    imageRequestPricing() { return undefined; }
    imageRequestTarget() { return undefined; }
    async listModels(provider) { return [await this.resolveModel(provider, 'receipt')]; }
    async resolveModel(provider, id) { return { provider, id, name: 'Local receipt check' }; }
    async prepareCall(provider, id) {
      return { model: await this.resolveModel(provider, id), stream: options => this.stream(options) };
    }
    async *stream({ messages, purpose, signal }) {
      const user = messages.findLastIndex(m => m.role === 'user' && m.content.some(b => b.text?.includes('fixture:fix-receipt')));
      const task = !purpose && user >= 0;
      if (task) {
        signal?.throwIfAborted();
        const results = messages.slice(user + 1).filter(m => m.role === 'tool');
        console.info('[receipt check] results', results.length, results.at(-1)?.toolCallId);
        const bad = results.findIndex((m, i) => !steps[i] || m.toolCallId !== `receipt-${i}` ||
          (i !== 0 && m.isError) || !steps[i][2].test(m.content.map(b => b.text ?? '').join('')));
        if (bad === -1 && results.length < steps.length) {
          const [name, args] = steps[results.length];
          const id = `receipt-${results.length}`, json = JSON.stringify(args);
          yield { type: 'block-start', index: 0, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json };
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        const failure = bad === -1 ? undefined : { step: bad + 1, tool: steps[bad]?.[0], error: results[bad].isError === true };
        writeFileSync(marker, JSON.stringify({ failure, calls: results.length }) + '\n', { mode: 0o600, flag: 'wx' });
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['coding-fixture'], new ReceiptModel());
}
