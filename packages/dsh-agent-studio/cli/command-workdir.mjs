import { posix } from 'node:path';
import { toEnvironmentPath } from '../router/agent-routing.mjs';
import { requireThat } from '../store.mjs';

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
]);

// S3 / E17 / #191 / #208: guard tool execution in managed workspace sessions:
//  - block central-host-only DSH tools (Computer Use, central web fetch/search, plugin manager/market,
//    central schedules, Cordis inspection, cross-session message injection) as defense-in-depth (I2/I3/I4);
//  - check a shell's per-call workdir (which never goes through workingDirectory.set)
//    after native approval, before a foreground or detached job can start.
export function guardCommandWorkdir(ctx, router) {
  return ctx.on('tools/execute', async (exec, next) => {
    const hit = router.locate(exec.agent?.session?.header?.cwd);
    if (!hit) return next();
    requireThat(!FORBIDDEN_CENTRAL_TOOLS.has(exec.name), 'forbidden-in-workspace-session',
      `tool ${exec.name} is forbidden inside a managed remote/sandbox workspace session`);
    const workdir = exec.arguments?.workdir;
    if ((exec.name !== 'bash' && exec.name !== 'pwsh') || typeof workdir !== 'string') return next();

    const { agent, signal } = exec;
    const entry = router.serving(hit.anchor);
    let path = workdir;
    if (!posix.isAbsolute(path)) {
      // Match the native shell, including recovery of a vanished session cwd.
      const cwd = await ctx.workingDirectory.ensure(agent, signal);
      requireThat(router.locate(cwd)?.anchor === hit.anchor, 'working-directory-outside-workspace');
      path = `${cwd}/${workdir}`;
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
