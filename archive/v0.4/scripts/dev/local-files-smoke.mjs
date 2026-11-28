#!/usr/bin/env node
// Portable local-files smoke for the sidebar file operations.
//
// Drives the REAL wire surface a browser session uses — cookie login from the
// preview's login.url, JSON /sidebar/api/* calls and the raw /sidebar/write
// upload — against a running preview root, then verifies the bytes on local
// disk. Runs on any machine that hosts the preview (Linux/macOS); the target
// binding must be a local-managed one so disk verification can read the file
// directly.
//
// Usage:
//   node scripts/dev/local-files-smoke.mjs [--root <preview-root>]
//
// Environment:
//   AGENT_STUDIO_PREVIEW_ROOT  preview root override (default: fresh root)
//   AGENT_STUDIO_SDK / AGENT_STUDIO_SIDEBAR  launcher source roots
//
// Checks (each exits non-zero on failure):
//   1. session.list finds one ready local-managed session
//   2. fs.createFile creates an empty file; the created path is returned
//   3. a second fs.createFile on the same name is refused WITHOUT truncating
//   4. fs.read sees the empty content; fs.readPage pages it (eof immediately)
//   5. /sidebar/write saves text through the mtime baseline; fs.read reads it back
//   6. fs.mkdir + fs.createFile inside the new directory land on disk
//   7. disk bytes equal the saved content (direct filesystem read)
//   8. fs.rename / fs.remove return the explicit unsupported code

import {readFileSync, writeFileSync, mkdirSync, existsSync, statSync} from 'node:fs';
import {join, dirname, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const root = process.env.AGENT_STUDIO_PREVIEW_ROOT
  ? resolve(process.env.AGENT_STUDIO_PREVIEW_ROOT)
  : join(repo, '.preview/agent-studio-fresh/dsh');
if (!existsSync(join(root, 'ready.json'))) {
  console.error(`smoke: preview is not running at ${root} (no ready.json); start it first`);
  process.exit(1);
}

const {authenticate, requestRpc} = await import(join(repo, 'scripts/dev/preview.mjs'));
const auth = await authenticate(root);

const failures = [];
const ok = name => console.log(`  ok  ${name}`);
const fail = (name, detail) => { failures.push(name); console.error(`FAIL  ${name}${detail ? ': ' + detail : ''}`); };
const step = async (name, body) => {
  try { const value = await body(); ok(name); return value; }
  catch (error) { fail(name, error.message); return undefined; }
};

console.log(`smoke: root ${root}`);
const session = await step('1. one ready local-managed session', async () => {
  const sessions = await requestRpc(auth, 'session.list');
  for (const row of sessions.filter(row => row.state === 'ready')) {
    try {
      const binding = await requestRpc(auth, 'binding.get', {binding_id: row.binding_id, version: row.version});
      const environment = await requestRpc(auth, 'environment.get', {environment_id: binding.environment_id});
      if (environment.kind === 'local' && environment.provider === 'local-managed') {
        return {...row, binding, target_root: binding.target_root};
      }
    } catch (error) { /* skip sessions that fail binding/environment lookup */ }
  }
  throw new Error('no ready local-managed session; run start-local.sh prepare + a demo first');
});
if (failures.length) { console.error('smoke: aborting (step 1 failed)'); process.exit(1); }
const sessionId = session.session_id;
const targetRoot = session.target_root;

// The sidebar scope: cwd must be the binding root the product knows.
const scope = {sessionId, cwd: targetRoot};
const call = async (method, payload) => {
  const response = await fetch(`${auth.origin}/sidebar/api/${method}`, {
    method: 'POST', headers: {'content-type': 'application/json', cookie: auth.cookie, origin: auth.origin},
    body: JSON.stringify({...scope, ...payload})});
  const envelope = await response.json().catch(() => null);
  if (!response.ok || envelope === null || envelope.ok !== true) {
    const error = new Error(envelope?.error?.message ?? `HTTP ${response.status}`);
    error.code = envelope?.error?.code;
    throw error;
  }
  return envelope.value;
};
const rawWrite = async (path, content, expectedMtimeMs) => {
  const query = new URLSearchParams({sessionId, path, ...(expectedMtimeMs === undefined ? {} : {expectedMtimeMs: String(expectedMtimeMs)})});
  const response = await fetch(`${auth.origin}/sidebar/write?${query}`, {
    method: 'POST', headers: {'content-type': 'text/plain; charset=utf-8', cookie: auth.cookie, origin: auth.origin},
    body: content});
  const envelope = await response.json().catch(() => null);
  if (!response.ok || envelope === null || envelope.ok !== true) {
    const error = new Error(envelope?.error?.message ?? `HTTP ${response.status}`);
    error.code = envelope?.error?.code;
    throw error;
  }
  return envelope.value;
};

const name = `smoke-${randomUUID().slice(0, 8)}.txt`;
if (failures.length) { console.error('smoke: aborting (early steps failed)'); process.exit(1); }
const relative = await step('2. fs.createFile creates an empty file', async () => {
  const created = await call('fs.createFile', {path: '', name});
  if (typeof created?.path !== 'string' || !created.path.endsWith(name)) throw new Error('missing created path: ' + JSON.stringify(created));
  return {path: created.path, relative: created.path.startsWith(targetRoot + '/') ? created.path.slice(targetRoot.length + 1) : name};
});

await step('3. second createFile refused without truncating', async () => {
  const refused = await call('fs.createFile', {path: '', name}).then(() => null, error => error);
  if (refused === null) throw new Error('duplicate createFile unexpectedly succeeded');
  const bytes = readFileSync(join(targetRoot, relative.relative));
  if (bytes.length !== 0) throw new Error(`existing file truncated: ${bytes.length} bytes after refused create`);
  if (!refused.code) throw new Error('refusal carried no wire code');
});

await step('4. fs.read empty + fs.readPage eof', async () => {
  const read = await call('fs.read', {path: relative.relative});
  if (read.content !== '') throw new Error('new file not empty: ' + JSON.stringify(read.content).slice(0, 80));
  const page = await call('fs.readPage', {path: relative.relative, offset: 0});
  if (page.text !== '' || page.eof !== true || page.size !== 0) throw new Error('unexpected first page: ' + JSON.stringify(page));
});

const saved = `smoke round-trip ${randomUUID()}\nsecond line\n`;
await step('5. /sidebar/write save + fs.read read-back', async () => {
  const read = await call('fs.read', {path: relative.relative});
  await rawWrite(relative.relative, saved, read.mtimeMs);
  const after = await call('fs.read', {path: relative.relative});
  if (after.content !== saved) throw new Error('read-back mismatch');
  const page = await call('fs.readPage', {path: relative.relative, offset: 0});
  if (page.text !== saved || page.eof !== true || page.size !== Buffer.byteLength(saved)) throw new Error('page mismatch: ' + JSON.stringify(page));
  const partial = await call('fs.readPage', {path: relative.relative, offset: 12});
  if (partial.text !== saved.slice(12) || partial.nextOffset !== page.size) throw new Error('offset page mismatch: ' + JSON.stringify(partial));
});

const folder = `smoke-dir-${randomUUID().slice(0, 8)}`;
await step('6. fs.mkdir + createFile inside it land on disk', async () => {
  await call('fs.mkdir', {path: '', name: folder});
  const nested = await call('fs.createFile', {path: folder, name: 'nested.txt'});
  const diskFolder = join(targetRoot, folder);
  if (!statSync(diskFolder).isDirectory()) throw new Error('mkdir missing on disk');
  if (!existsSync(join(diskFolder, 'nested.txt'))) throw new Error('nested file missing: ' + JSON.stringify(nested));
});

await step('7. disk bytes equal saved content', () => {
  const bytes = readFileSync(join(targetRoot, relative.relative), 'utf8');
  if (bytes !== saved) throw new Error(`disk mismatch: ${JSON.stringify(bytes.slice(0, 60))}`);
});

await step('8. fs.rename renames on disk; duplicate-name rename refused; fs.remove deletes', async () => {
  const renamed = relative.relative.replace(name, 'renamed-' + name);
  const out = await call('fs.rename', {path: relative.relative, name: 'renamed-' + name});
  if (out.path !== join(targetRoot, renamed)) throw new Error('rename response path mismatch: ' + JSON.stringify(out));
  if (!existsSync(join(targetRoot, renamed))) throw new Error('renamed file missing on disk');
  if (existsSync(join(targetRoot, relative.relative))) throw new Error('old name still present after rename');
  const taken = await call('fs.rename', {path: renamed, name: 'renamed-' + name}).then(() => null, error => error);
  if (taken === null) throw new Error('rename onto itself unexpectedly succeeded');
  const content = readFileSync(join(targetRoot, renamed), 'utf8');
  if (content !== saved) throw new Error('rename altered file bytes');
  await call('fs.remove', {path: renamed});
  if (existsSync(join(targetRoot, renamed))) throw new Error('removed file still on disk');
  const gone = await call('fs.remove', {path: renamed}).then(() => null, error => error);
  if (gone === null || !gone.code) throw new Error('second remove did not refuse with a code');
});

if (failures.length) {
  console.error(`smoke: ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('smoke: all checks passed');
