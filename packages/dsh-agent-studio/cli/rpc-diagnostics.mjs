// Test-only diagnostic RPC handlers (gated behind AGENT_STUDIO_DIAG_RPC === '1' or legacy AGENT_STUDIO_DIAGNOSTICS === '1').
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { isDiagRpcEnabled } from './health-routes.mjs';

export async function dispatchDiagnostic({
  ctx, hosts, workspaces, router, method, input, signal, principal, loadPreStepModules, diagnosticSessions, diagnosticWatches,
}) {
  requireThat(isDiagRpcEnabled(), 'unknown-method');
  if (method === 'diag.session.create') {
    fields(input, ['workspace_id'], ['workspace_id']);
    const workspace = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    const sessionId = randomUUID();
    diagnosticSessions.set(sessionId, await ctx.agents.create({ sessionId, meta: { cwd: workspace.anchor_path } }));
    await ctx.workspaceRegistry.get(workspace.dsh_workspace_id).attachSession(sessionId);
    return { session_id: sessionId };
  }
  if (method === 'diag.session.close') {
    fields(input, ['session_id'], ['session_id']);
    await diagnosticSessions.get(input.session_id)?.dispose();
    diagnosticSessions.delete(input.session_id);
    return { closed: true };
  }
  if (method === 'diag.spawn') {
    fields(input, ['cwd', 'argv', 'env'], ['cwd', 'argv']);
    // #53: never allow diag.spawn to execute directly on the central dsh host outside a bound remote workspace anchor.
    requireThat(typeof input.cwd === 'string' && router?.locate?.(input.cwd) !== undefined, 'outside-workspace', 'diag.spawn requires a cwd inside a bound remote workspace anchor');
    const handle = ctx.subprocess.spawn({ argv: input.argv, cwd: input.cwd, graceMs: 1000, env: input.env ?? {}, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } });
    let stdout = '';
    for await (const chunk of handle.stdout) stdout += chunk;
    handle.stderr.resume();
    return { stdout, exit_code: (await handle.done).exitCode };
  }
  if (method === 'diag.tool') {
    fields(input, ['session_id', 'name', 'args'], ['session_id', 'name', 'args']);
    const agent = ctx.agents.get(input.session_id);
    requireThat(agent !== undefined, 'session-not-live');
    const batch = await agent.ctx.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: `diag-${randomUUID()}`, name: input.name, arguments: JSON.stringify(input.args) }] });
    const { result } = batch.results[0];
    return { is_error: result.isError === true, content: result.content, meta: result.meta ?? null, value: result.value ?? null };
  }
  if (method === 'diag.search') {
    return [...hosts.environments.values()].map(environment => ({ key: environment.key, search: environment.search?.state ?? 'none' }));
  }
  if (method === 'diag.watch.open') {
    fields(input, ['workspace_id', 'path'], ['workspace_id']);
    const workspace = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    const controller = new AbortController(), frames = [], watch_id = randomUUID();
    const rawPath = input.path ?? '.';
    const targetPath = rawPath.startsWith('/') ? rawPath : resolve(workspace.anchor_path, rawPath);
    const feed = ctx.workspaceFiles.changes(
      { sessionId: `diag-${watch_id}`, roots: [{ host: { kind: 'local' }, rootDir: workspace.anchor_path }] },
      { path: targetPath },
      controller.signal,
    );
    void (async () => {
      try { for await (const frame of feed) frames.push(frame); }
      catch (error) { frames.push({ kind: 'error', message: String(error?.message ?? error) }); }
    })();
    diagnosticWatches.set(watch_id, { controller, frames });
    return { watch_id };
  }
  if (method === 'diag.watch.frames') {
    fields(input, ['watch_id'], ['watch_id']);
    return { frames: diagnosticWatches.get(input.watch_id)?.frames ?? [] };
  }
  if (method === 'diag.watch.close') {
    fields(input, ['watch_id'], ['watch_id']);
    diagnosticWatches.get(input.watch_id)?.controller.abort();
    diagnosticWatches.delete(input.watch_id);
    return { closed: true };
  }
  if (method === 'diag.preStep') {
    fields(input, ['session_id'], ['session_id']);
    const agent = ctx.agents.get(input.session_id);
    requireThat(agent !== undefined, 'session-not-live');
    const [{ createUserMessage }, { scopeTarget }] = await loadPreStepModules();
    const message = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } });
    const decision = await ctx.agents.withInitiator(agent, () => ctx.waterfall(
      scopeTarget(agent, agent),
      'agent/pre-step',
      { agent, messages: [message], turn: 1, step: 1, signal, modelSelection: {} },
      async () => ({ kind: 'enter', messages: [message] }),
    ));
    return { kind: decision.kind, texts: (decision.messages ?? []).flatMap(entry => entry.content.filter(block => block.type === 'text').map(block => block.text)) };
  }
  if (method === 'diag.prompt') {
    fields(input, ['session_id'], ['session_id']);
    const agent = ctx.agents.get(input.session_id);
    requireThat(agent !== undefined, 'session-not-live');
    const assembly = await agent.ctx.systemPrompt.assemble({ agent, signal });
    return { text: [...assembly.sections, ...assembly.contexts].map(entry => `${entry.name}: ${entry.text}`).join('\n') };
  }
  if (method === 'diag.terminal') {
    fields(input, ['session_id', 'action', 'terminal_id'], ['session_id', 'action']);
    const agent = ctx.agents.get(input.session_id), controller = agent?.ctx.get('terminalController');
    requireThat(controller !== undefined, 'terminal-unavailable');
    if (input.action === 'shells') return (await controller.shells(agent, signal)).map(shell => ({ name: shell.name, path: shell.path }));
    if (input.action === 'create') return controller.create(agent, { id: input.terminal_id, cols: 80, rows: 24 }, signal);
    if (input.action === 'close') { await controller.close(agent, input.terminal_id); return { closed: true }; }
    throw new StudioError('unknown-method');
  }
  fields(input, ['namespace', 'method', 'args'], ['namespace', 'method', 'args']);
  return ctx.typertGateway.invoke({ namespace: input.namespace, method: input.method, args: input.args, peer: ctx.connection.browserPeer, signal });
}
