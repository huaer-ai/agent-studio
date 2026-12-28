import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REPO } from '../../../scripts/dev/test-env.mjs';
import { SessionRouter, routeWorkspaceFiles } from '../router/session-router.mjs';
import { localHelperDigest, openSshEnvironment, provisionHelper } from './ssh-host.mjs';

const fixturePath = process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO, '.fixtures/ssh/fixture.json');
const modules = process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO, '.deps/ssh/node_modules');
const sdk = process.env.AGENT_STUDIO_SDK ?? join(REPO, '.deps/lib/node_modules/@deepseek-ai/dsh');
const workspaceFiles = join(sdk, 'node_modules/@deepseek-ai/dsh-api-workspace-files/lib/index.js');
const skip = !existsSync(fixturePath) ? 'requires the loopback SSH fixture' :
  !existsSync(workspaceFiles) || !existsSync(join(modules, '@deepseek-ai/dsh-ssh/lib/helper.js')) ? 'requires DSH and SSH packages' : false;

test('#154: native SSH text reads preserve versions, file checks, paging and cancellation', { skip, timeout: 120000 }, async context => {
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const [host] = fixture.hosts;
  const probe = spawnSync(join(fixture.bin, 'ssh'), [host.alias, 'true'], { timeout: 10000, stdio: 'ignore' });
  if (probe.status !== 0) return context.skip('loopback SSH fixture is not running');
  const { WorkspaceFiles } = await import(workspaceFiles);
  const service = Object.assign(Object.create(WorkspaceFiles.prototype), {
    ctx: { logger: console, get: () => undefined }, config: { maxBytes: 2 * 1024 * 1024, maxLines: 5000 },
  });
  const router = new SessionRouter();
  const routing = routeWorkspaceFiles(service, router);
  const originalPath = process.env.PATH;
  let environment;
  context.after(async () => {
    router.unbind('read');
    routing.dispose();
    try { await environment?.close(); } finally { process.env.PATH = originalPath; }
  });
  process.env.PATH = `${fixture.bin}:${originalPath}`;
  const project = mkdtempDisposableSync(join(host.workspace, 'read-'));
  context.after(() => project.remove());
  const anchor = mkdtempDisposableSync(join(tmpdir(), 'read-anchor-'));
  context.after(() => anchor.remove());
  const { version, sha256 } = await localHelperDigest(modules);
  const helper = await provisionHelper(host.alias, { version, expectedSha256: sha256, node: process.execPath,
    installRoot: join(host.workspace, '..', 'helper'), upload: modules });
  environment = await openSshEnvironment({ alias: host.alias, workspace: project.path, modules, helper });
  const scope = { sessionId: 'read', roots: [{ host: { kind: 'local' }, rootDir: anchor.path }] };
  router.bind(scope.sessionId, { key: host.alias, anchor: anchor.path, root: project.path, fs: environment.fs, subprocess: environment.subprocess });
  const read = (path, range = {}, signal) => service.read(scope, { path: join(anchor.path, path) }, range, signal);
  const note = join(project.path, 'note.txt');
  writeFileSync(note, 'original');
  const original = await read('note.txt');
  writeFileSync(note, 'external edit');
  const updated = await read('note.txt');
  assert.equal(updated.text, 'external edit');
  assert.notEqual(updated.version, original.version);
  const target = await environment.fs.resolve('note.txt', { cwd: project.path });
  await assert.rejects(environment.fs.writeText(target, 'stale', { kind: 'replaceIfVersion', version: original.version }), { code: 'FS_STALE_VERSION' });
  assert.equal(readFileSync(note, 'utf8'), 'external edit');
  symlinkSync('note.txt', join(project.path, 'link.txt'));
  await assert.rejects(read('link.txt'), { code: 'workspace-file/not-regular-file' });
  for (const data of ['nul\0byte', Buffer.from([0xc0, 0xff])]) {
    writeFileSync(join(project.path, 'binary.txt'), data);
    await assert.rejects(read('binary.txt'), { code: 'workspace-file/not-text' });
  }

  const large = '大文件.txt';
  writeFileSync(join(project.path, large), `first\n${'z'.repeat(service.config.maxBytes + 1)}\nlast\n`);
  const first = await read(large, { limit: 1 });
  assert.equal(first.text, 'first');
  assert.equal(first.eof, false);
  await assert.rejects(read(large, { offset: 2, limit: 1 }), { code: 'workspace-file/too-large' });
  const last = await read(large, { offset: 3, limit: 1 });
  assert.equal(last.text, 'last');
  assert.equal(last.eof, true);

  const controller = new AbortController();
  const pending = read('note.txt', {}, controller.signal);
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError' || error.code === 'FS_ABORTED');
  assert.equal((await read('note.txt')).text, updated.text);
});
