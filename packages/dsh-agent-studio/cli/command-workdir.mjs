import { posix } from 'node:path';
import { toEnvironmentPath } from '../router/agent-routing.mjs';
import { StudioError, requireThat } from '../store.mjs';
import { isUnderAnchorsRoot } from './rpc-validators.mjs';

const FORBIDDEN_CENTRAL_TOOLS = new Set([
  'cua',
  'cua_run_code',
  'web_fetch',
  'web_search',
  'plugin_manager',
  'plugin_market',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'cordis_inspect',
  'session_send_message',
  'sidebar_open',
  'load_workspace_dependencies',
  'enter_worktree',
  'exit_worktree',
  'document_render',
  'document_convert',
  'document_recalculate',
]);

const CENTRAL_MCP_TOOLS = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
]);

const isForbiddenCentralTool = name => typeof name === 'string' && FORBIDDEN_CENTRAL_TOOLS.has(name);
const isCentralMcpTool = name => typeof name === 'string'
  && (CENTRAL_MCP_TOOLS.has(name) || name.startsWith('mcp__'));
const liveEntryFor = (router, anchor) => {
  try { return router.serving(anchor); } catch { return undefined; }
};

// S3 / E17 / #191 / #208 / #217: guard tool execution in managed workspace sessions:
//  - block central-host-only DSH tools (Computer Use, central web fetch/search, plugin manager/market,
//    central schedules, Cordis inspection, cross-session message injection, sidebar/worktree/dependency
//    helpers) in all managed workspace sessions (I2/I3/I4);
//  - block central MCP client/resource bridges (`mcp__*`, `*_mcp_resource*`) inside Docker sandboxes,
//    suspended/disconnected bindings, and orphaned anchors (allowing them only on live bare-host
//    workspaces where `isolation === 'none'`, matching the CLI/MCP client E2E contract);
//  - fail closed for post-restore orphaned sessions whose cwd lies under anchorsRoot;
//  - check a shell's per-call workdir (which never goes through workingDirectory.set)
//    after native approval, before a foreground or detached job can start.
export function guardCommandWorkdir(ctx, router, { anchorsRoot } = {}) {
  return ctx.on('tools/execute', async (exec, next) => {
    const session = exec.agent?.session;
    const headerCwd = session?.header?.cwd;
    const liveCwd = session ? ctx.workingDirectory?.get?.(session) : undefined;
    const hit = router.locate(headerCwd) ?? (liveCwd && liveCwd !== headerCwd ? router.locate(liveCwd) : undefined);
    if (!hit) {
      if (isUnderAnchorsRoot(anchorsRoot, headerCwd) || isUnderAnchorsRoot(anchorsRoot, liveCwd)) {
        requireThat(!isForbiddenCentralTool(exec.name) && !isCentralMcpTool(exec.name), 'forbidden-in-workspace-session',
          `tool ${exec.name} is forbidden inside a managed remote/sandbox workspace session`);
        throw new StudioError('workspace-removed', 'workspace anchor is no longer registered; cannot execute tools on the central host');
      }
      return next();
    }
    requireThat(!isForbiddenCentralTool(exec.name), 'forbidden-in-workspace-session',
      `tool ${exec.name} is forbidden inside a managed remote/sandbox workspace session`);
    if (isCentralMcpTool(exec.name)) {
      const live = liveEntryFor(router, hit.anchor);
      requireThat(live?.isolation === 'none', 'forbidden-in-workspace-session',
        `tool ${exec.name} is forbidden inside a managed sandbox or disconnected workspace session`);
    }
    const requestedDir = (exec.name === 'bash' || exec.name === 'pwsh')
      ? exec.arguments?.workdir
      : exec.name === 'terminal_open'
        ? exec.arguments?.cwd
        : undefined;
    if (typeof requestedDir !== 'string') return next();

    const { agent, signal } = exec;
    const entry = router.serving(hit.anchor);
    let path = requestedDir;
    if (!posix.isAbsolute(path)) {
      // Match the native shell, including recovery of a vanished session cwd.
      const cwd = await ctx.workingDirectory.ensure(agent, signal);
      requireThat(router.locate(cwd)?.anchor === hit.anchor, 'working-directory-outside-workspace');
      path = `${cwd}/${requestedDir}`;
    }
    // Check the requested location before any provider can default an invalid
    // Docker cwd to /workspace. Then compare actual, uncached provider targets
    // (the project root itself may be a symlink). Never resolve on central.
    const requested = toEnvironmentPath(hit, entry, path);
    const relative = posix.relative(entry.root, requested);
    requireThat(relative !== '..' && !relative.startsWith('../'), 'working-directory-outside-workspace');
    const fs = entry.raw ?? entry.fs;
    const [root, target] = await Promise.all([
      fs.resolve(entry.root, { signal }), fs.resolve(requested, { signal }),
    ]);
    signal.throwIfAborted();
    requireThat(router.serving(hit.anchor) === entry, 'workspace-unavailable');
    requireThat(fs.contains(root, target), 'working-directory-outside-workspace');
    return next();
  });
}
