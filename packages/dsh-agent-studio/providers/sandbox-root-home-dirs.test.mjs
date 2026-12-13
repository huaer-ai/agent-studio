// Follow-up to #83/#86: per-user credential and start-up folders are never sandbox roots.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateSandboxRoot } from './workspace-helpers.mjs';

const host = { managed_config_dir: '/srv/svc/.agent-studio-daemon/managed' };

describe('sandbox root guard: home credential folders', () => {
  it('refuses ~/.ssh, ~/.config and similar folders, also for the daemon user home', () => {
    for (const root of ['/home/alice/.ssh', '/home/alice/.config', '/home/alice/.config/systemd/user', '/Users/bob/.aws',
      '/home/alice/.local/share', '/home/alice/.docker', '/srv/svc/.ssh']) {
      assert.throws(() => validateSandboxRoot(root, host), err => err.code === 'unsafe-sandbox-root', root);
    }
  });
  it('still allows ordinary project folders', () => {
    for (const root of ['/home/alice/projects/app', '/home/alice/.sshx', '/srv/app/.config', '/srv/svc/projects/app']) {
      assert.doesNotThrow(() => validateSandboxRoot(root, host), root);
    }
  });
});
