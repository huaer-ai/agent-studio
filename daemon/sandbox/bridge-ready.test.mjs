import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForBridgeReady } from './bridge-ready.mjs';

test('bridge never ready: crossing the deadline between attempts rejects with the last failure', async () => {
  const failure = new Error('connection refused');
  await assert.rejects(waitForBridgeReady(() => { throw failure; }, 25), err =>
    err.cause === failure && /did not become ready/.test(err.message));
});

test('bridge becomes ready on a retry within the original budget', async () => {
  const budgets = [];
  await waitForBridgeReady(remaining => {
    budgets.push(remaining);
    if (budgets.length === 1) throw new Error('not listening yet');
  });
  assert.equal(budgets.length, 2);
  assert.ok(budgets[1] > 0 && budgets[1] < budgets[0]);
});
