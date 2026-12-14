import { posix } from 'node:path';
import { toEnvironmentPath } from '../router/agent-routing.mjs';
import { requireThat } from '../store.mjs';

// S3 / E17: a shell's per-call workdir never goes through workingDirectory.set.
// Check it after native approval, before a foreground or detached job can start.
// This controls the starting directory, not what a bare-host shell can do.
export function guardCommandWorkdir(ctx, router) {
  return ctx.on('tools/execute', async (exec, next) => {
    const workdir = exec.arguments?.workdir;
    if ((exec.name !== 'bash' && exec.name !== 'pwsh') || typeof workdir !== 'string') return next();
    const hit = router.locate(exec.agent?.session?.header?.cwd);
    if (!hit) return next();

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
