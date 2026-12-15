// Follow-up to #83/#86: per-user credential and start-up folders are never sandbox roots.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSandboxPayload, validateSandboxRoot, validateWorkspaceCreate } from './workspace-helpers.mjs';
import { EnvironmentKind, HostState } from '../store.mjs';

const host = { managed_config_dir: '/srv/svc/.agent-studio-daemon/managed' };

describe('sandbox root guard: home credential folders', () => {
  it('refuses ~/.ssh, ~/.config and similar folders, also for the daemon user home', () => {
    for (const root of ['/home/alice/.ssh', '/home/alice/.config', '/home/alice/.config/systemd/user', '/Users/bob/.aws',
      '/home/alice/.local/share', '/home/alice/.docker', '/srv/svc/.ssh']) {
      assert.throws(() => validateSandboxRoot(root, host), err => err.code === 'unsafe-sandbox-root', root);
    }
  });
  it('#160 blocks backend homes, not project-local settings, including custom daemon homes', () => {
    for (const home of ['/home/alice', '/Users/bob', '/srv/svc']) {
      for (const dir of ['.claude', '.codex', '.dsh', '.agents', '.gemini', '.antigravity', '.opencode', '.azure']) {
        for (const root of [`${home}/${dir}`, `${home}/${dir}/project`]) {
          assert.throws(() => validateSandboxRoot(root, host), { code: 'unsafe-sandbox-root', message: /credential/ });
        }
      }
    }
  });
  it('#160 protects the configured dsh home only on the same machine', () => {
    const dshHome = '/srv/central/custom-home';
    const validate = (root, identity) => validateWorkspaceCreate({
      name: 'demo', kind: EnvironmentKind.sandbox, image: 'demo:1', root, dshHome, centralIdentity: 'local',
      hosts: { get: () => ({ ...host, identity, state: HostState.ready, docker_ready: true }) },
    });
    for (const root of [dshHome, '/srv/central', `${dshHome}/profiles`]) {
      assert.throws(() => validate(root, 'local'), { code: 'unsafe-sandbox-root', message: /dsh home/ });
      assert.equal('protected_dsh_home' in buildSandboxPayload(validate(root, 'remote')), false);
    }
    assert.equal(buildSandboxPayload(validate(`${dshHome}-project`, 'local')).protected_dsh_home, dshHome);
  });
  it('still allows ordinary project folders', () => {
    for (const root of ['/home/alice/projects/app', '/home/alice/.sshx', '/srv/app/.config', '/srv/svc/projects/app',
      '/home/alice/projects/app/.claude', '/home/alice/.dsh-project', '/srv/svc/.codex-dev']) {
      assert.doesNotThrow(() => validateSandboxRoot(root, host), root);
    }
  });
});
