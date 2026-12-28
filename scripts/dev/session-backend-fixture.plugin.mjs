// Test-only session-backend plugin fixture for backends.test.mjs & session-plugins.test.mjs.
// Registers a `dsh-llm` provider (`claude-code` or `codex`) with a selectable `default` model
// and spawns the configured executable via `ctx.subprocess` in the session's cwd with `process.env`,
// verifying Agent Studio's transparent subprocess routing, shim rewriting, and credential scrubbing
// without depending on third-party community plugins pinned to older DSH releases.
export const inject = ['llm', 'subprocess', 'sessions'];

export function apply(ctx, config = {}) {
  const provider = config.provider;
  const executable = config.executable;
  const args = Array.isArray(config.args) ? config.args : [];
  const label = config.label ?? provider;

  class SessionBackendFixture {
    providerInfo(id) { return { id, name: label }; }
    providerRetryPolicy() { return undefined; }
    imageRequestPricing() { return undefined; }
    imageRequestTarget() { return undefined; }
    async listModels(id) { return [await this.resolveModel(id, 'default')]; }
    async resolveModel(id, model) { return { provider: id, id: model, name: `${label} (${model})` }; }
    async prepareCall(id, model) {
      return { model: await this.resolveModel(id, model), stream: options => this.stream(options) };
    }
    async *stream({ sessionId, signal }) {
      signal?.throwIfAborted();
      const session = sessionId ? ctx.sessions.get(sessionId) : undefined;
      const cwd = session?.header?.cwd ?? process.cwd();
      const handle = await ctx.subprocess.spawn({
        argv: [executable, ...args],
        cwd,
        env: { ...process.env },
        graceMs: 1000,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      });
      handle.stdout?.resume?.();
      handle.stderr?.resume?.();
      await handle.done;
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }

  const dispose = ctx.llm.registerAdapter([provider], new SessionBackendFixture());
  ctx.effect(() => () => dispose?.());
}
