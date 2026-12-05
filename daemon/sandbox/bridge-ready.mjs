import { setTimeout as delay } from 'node:timers/promises';

// Give docker exec only the remaining budget, not a fresh timeout on every retry.
export async function waitForBridgeReady(probe, timeoutMs = 8000) {
  const deadline = performance.now() + timeoutMs;
  let cause;
  for (let remaining; (remaining = deadline - performance.now()) > 0;) {
    try {
      await probe(Math.ceil(remaining));
      return;
    } catch (err) {
      cause = err;
    }
    await delay(Math.max(0, Math.min(100, deadline - performance.now())));
  }
  const detail = cause ? `: ${cause.message}` : '';
  throw new Error(`uds-bridge 127.0.0.1:18080 did not become ready within ${timeoutMs}ms${detail}`, { cause });
}
