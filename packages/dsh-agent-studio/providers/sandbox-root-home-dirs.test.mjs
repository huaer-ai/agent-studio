// Follow-up to #83/#86: per-user credential and start-up folders are never sandbox roots.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSandboxPayload, ensureSandboxRunning, validateSandboxRoot, validateWorkspaceCreate } from './workspace-helpers.mjs';
import { EnvironmentKind, HostState } from '../store.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { localHostIdentity } from '../hosts/ssh-host.mjs';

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
  it('#169 protects custom central directories only on the matching host, including their ancestors', () => {
    const privateRoots = ['/srv/custom/state', '/opt/users/agents', '/data/skills'];
    const validate = (root, identity) => validateWorkspaceCreate({ root, privateRoots, name: 'app', image: 'app:1',
      kind: EnvironmentKind.sandbox, centralIdentity: 'here', dshHome: '/srv/dsh',
      hosts: { get: () => ({ ...host, identity, state: HostState.ready, docker_ready: true }) },
    });
    for (const dir of privateRoots) {
      for (const root of [dir, dir.slice(0, dir.lastIndexOf('/')), `${dir}/child`]) {
        assert.throws(() => validate(root, 'here'), { code: 'unsafe-sandbox-root' });
        assert.equal('protected_roots' in buildSandboxPayload(validate(root, 'remote')), false);
      }
      assert.deepEqual(buildSandboxPayload(validate(`${dir}-project`, 'here')).protected_roots, privateRoots);
    }
    for (const dir of ['.pki', '.password-store', '.cargo', '.gcloud', '.cache']) {
      assert.throws(() => validateSandboxRoot(`/home/alice/${dir}/nested`, host), { code: 'unsafe-sandbox-root' });
      assert.doesNotThrow(() => validateSandboxRoot(`/home/alice/project/${dir}`, host));
    }
  });
  it('#169 sends the same guards to inspect and restart, never to an outdated or different host', async () => {
    const identity = await localHostIdentity();
    const row = { kind: 'sandbox', container_id: 'cid', host_id: 'host', remote_root: '/srv/project' };
    const provider = { hosts: { get: () => ({ identity }) }, dshHome: '/custom/dsh', privateRoots: ['/custom/state'] };
    for (const [info, expected] of [[{ identity }, 'sandbox-guard-unavailable'],
      [{ identity: 'other', sandbox_root_guard: true }, 'host-identity-changed'], [{ identity, sandbox_root_guard: true }, null]]) {
      const requests = [];
      const client = new DaemonClient({ onLine() {} });
      client.call = async (method, params) => {
        if (method === 'daemon.info') return info;
        requests.push({ method, params });
        return { exists: true, running: method === 'sandbox.start' };
      };
      const connect = () => ensureSandboxRunning({ daemons: { getClient: () => client }, provider, row, startStopped: true });
      if (expected) {
        await assert.rejects(connect, { code: expected });
        assert.deepEqual(requests, []);
      } else {
        await connect();
        assert.deepEqual(requests, ['sandbox.inspect', 'sandbox.start'].map(method => ({ method, params: {
          container_id: 'cid', workspace_root: row.remote_root, protected_roots: ['/custom/dsh', '/custom/state'],
        } })));
      }
      client.close();
    }
  });
  it('still allows ordinary project folders', () => {
    for (const root of ['/home/alice/projects/app', '/home/alice/.sshx', '/srv/app/.config', '/srv/svc/projects/app',
      '/home/alice/projects/app/.claude', '/home/alice/.dsh-project', '/srv/svc/.codex-dev']) {
      assert.doesNotThrow(() => validateSandboxRoot(root, host), root);
    }
  });
});
