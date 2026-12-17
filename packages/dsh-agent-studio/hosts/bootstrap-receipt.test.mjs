import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostArch, Store } from '../store.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { BootstrapService } from './bootstrap-service.mjs';
import { binaryDigest } from './daemon-deployer.mjs';

test('#137: same-name bootstrap commands have independent receipts; only the committed registration is published', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-bootstrap-receipt-'));
  const binary = join(dir, 'agent-studio-daemon-linux-arm64');
  writeFileSync(binary, 'fixture');
  const store = new Store(join(dir, 'db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = store.principal;
  const hosts = new HostProvider({ store });
  const profiles = new ProfileService({ store, credentials: () => undefined });
  const bootstrap = new BootstrapService({ hosts, profiles, distDir: dir, getOrigin: () => 'https://studio.example' });
  const issue = (name, opts = {}) => {
    const profile_id = profiles.create(owner, { name, content: { backends: {} } }).profile_id;
    return { ...bootstrap.issueToken(owner, { name: 'lab', profile_id, ...opts }), profile_id };
  };
  const a = issue('profile-a', { replace_host: true }), b = issue('profile-b');
  assert.match(a.registration_id, /^[a-f0-9-]{36}$/);
  assert.notEqual(a.registration_id, b.registration_id);
  assert.deepEqual(hosts.list(owner), []);
  const complete = ({ token }) => bootstrap.completeCallback({
    token, identity: 'a'.repeat(64), arch: HostArch.arm64, daemon_sha256: binaryDigest(binary),
    tools: { git: '/bin/git', registration_id: 'ignored' },
  }, '127.0.0.1');
  const verify = (host_id, issued) => {
    const [host] = hosts.list(owner);
    assert.equal(host.host_id, host_id);
    assert.equal(host.registration_id, issued.registration_id);
    assert.equal(hosts.get(owner, host_id).registration_id, issued.registration_id);
    assert.equal(profiles.assigned(host_id), issued.profile_id);
    assert.equal(host.tools.git, '/bin/git');
    assert.ok(!('registration_id' in host.tools));
    assert.ok(!JSON.stringify(host).includes(issued.token));
  };
  const { host_id } = await complete(b);
  verify(host_id, b);
  const stale = issue('profile-old', { replace_host: true });
  profiles.remove(owner, stale.profile_id);
  await assert.rejects(complete(stale), { code: 'profile-not-found' });
  verify(host_id, b);
  await complete(a);
  verify(host_id, a);
});
