import { posix } from 'node:path';
import { StudioError } from '../store.mjs';

// SDK 0.2.2-rc.5 Linux plans. Match the entire wrapper AND payload so a
// changed runner dialect or an unexpected host write grant fails closed.
const BWRAP = [
  'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc',
  '--die-with-parent', '--tmpfs', '/tmp',
];
const LANDLOCK_BIN = /\/node_modules\/@deepseek-ai\/node-addon-system-linux-(?:arm64|x64)\/bin\/landlock-run$/u;
const absolute = path => typeof path === 'string' && path.startsWith('/') && !path.includes('\0') && posix.resolve('/', path) === path;
const within = (root, path) => path === root || path.startsWith(`${root}/`);
const sameArgv = (actual, expected) => actual.length === expected.length && expected.every((arg, i) => actual[i] === arg);
const defaultUnavailable = detail => new StudioError('sandbox-unavailable', `SSH workspace-write: ${detail}; refusing to run the command unconfined`);

/** Narrow workspace-write on the SSH host; other modes keep the official provider's behavior. */
export function sshWorkspaceSandbox({ sandbox, fs, subprocess, remote, unavailable = defaultUnavailable }) {
  // The ready handshake has the helper's realpath, not the central anchor or
  // the caller's spelling. The helper resolves the policy again at confine time.
  const { platform, workspace: root } = remote;
  const usableRunnerPath = path => absolute(path) && !within(root, path);
  async function prepare(operation, detail, signal) {
    try {
      const value = await operation();
      signal?.throwIfAborted();
      return value;
    } catch (cause) {
      signal?.throwIfAborted();
      const error = unavailable(detail);
      error.cause = cause;
      throw error;
    }
  }

  return {
    async confine(argv, policy, signal) {
      if (policy.mode !== 'workspace-write') return sandbox.confine(argv, policy, signal);
      signal?.throwIfAborted();
      if (platform !== 'linux') throw unavailable('no supported SSH workspace confinement on this platform');
      if (!absolute(root) || root === '/' || root === '/tmp') throw unavailable('a dedicated project directory is required');
      if (policy.additionalWritableRoots?.length) throw unavailable('extra writable roots are not supported over SSH');

      // The official provider probes the backend in the trusted helper's own
      // environment. This adapter verifies the payload plan, not helper provenance.
      const payload = [...argv];
      const plan = await prepare(() => sandbox.confine([...payload], policy, signal), 'the SSH host could not prepare a sandbox', signal);
      if (plan?.enforcement !== 'full' || !Array.isArray(plan.argv)) {
        throw unavailable('the SSH host did not return a fully enforced sandbox plan');
      }
      const wrapped = plan.argv;
      const bubblewrap = [...BWRAP, '--bind', root, root, '--', ...payload];
      if (sameArgv(wrapped, bubblewrap)) {
        // /tmp is a private mount here. Resolve bwrap on the host using the
        // helper's environment, not the payload's PATH or working directory.
        const runner = await prepare(async () => {
          const path = await subprocess.resolveExecutable('bwrap', undefined, signal);
          return usableRunnerPath(path) ? fs.processPath(await fs.resolve(path, { signal })) : undefined;
        }, 'could not resolve bubblewrap on the SSH host', signal);
        if (!usableRunnerPath(runner)) throw unavailable('bubblewrap must be an absolute host executable outside the project');
        return { ...plan, argv: [runner, ...bubblewrap.slice(1)] };
      }

      const launcher = wrapped[0];
      const grants = [launcher, '--ro', '/', '--rw', '/dev/null'];
      if (usableRunnerPath(launcher) && LANDLOCK_BIN.test(launcher) &&
          sameArgv(wrapped, [...grants, '--rw', '/tmp', '--rw', root, '--', ...payload])) {
        // Unlike bwrap's private tmpfs, Landlock's standing /tmp grant permits
        // writes to the host's real /tmp. Drop it, including when the project
        // is itself below /tmp; the dedicated project grant stays intact.
        return { ...plan, argv: [...grants, '--rw', root, '--', ...payload] };
      }
      throw unavailable('unsupported SSH sandbox plan or mismatched project write grant');
    },
  };
}
