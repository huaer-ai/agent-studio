// Wave T: Self-hosted authenticated Android APK release metadata & binary download tests.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANDROID_APK_DOWNLOAD_PATH,
  ANDROID_RELEASE_META_PATH,
  inspectStagedApk,
  installMobileApkRoutes,
} from './mobile-apk-route.mjs';

function makeMiniServer(routes) {
  return createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const handler = routes.get(url.pathname);
    if (!handler) { res.writeHead(404); res.end('not found'); return; }
    handler(req, res);
  });
}

describe('Wave T: self-hosted Android APK release & download routes', () => {
  it('enforces owner auth, rejects non-ZIP files, and serves verified APK + metadata', async t => {
    const root = mkdtempSync(join(tmpdir(), 'as-apk-route-'));
    const routes = new Map();
    const webServer = {
      register({ path, handler }) {
        routes.set(path, handler);
        return () => routes.delete(path);
      },
    };
    const admit = req => (req.headers['x-owner'] === '1'
      ? { peer: { principal: { kind: 'owner', id: 'owner-1' } } }
      : { rejection: 401 });

    const dispose = installMobileApkRoutes({ webServer, admit, root, env: {} });
    const srv = makeMiniServer(routes);
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    t.after(() => {
      dispose();
      srv.close();
      rmSync(root, { recursive: true, force: true });
    });

    // 1. Unauthenticated caller rejected on both endpoints
    const rUnauthMeta = await fetch(`${base}${ANDROID_RELEASE_META_PATH}`);
    assert.equal(rUnauthMeta.status, 401);
    const rUnauthApk = await fetch(`${base}${ANDROID_APK_DOWNLOAD_PATH}`);
    assert.equal(rUnauthApk.status, 401);

    // 2. When no APK is staged
    const rEmpty = await fetch(`${base}${ANDROID_RELEASE_META_PATH}`, { headers: { 'x-owner': '1' } });
    assert.equal(rEmpty.status, 200);
    assert.equal((await rEmpty.json()).available, false);
    const rMissingApk = await fetch(`${base}${ANDROID_APK_DOWNLOAD_PATH}`, { headers: { 'x-owner': '1' } });
    assert.equal(rMissingApk.status, 404);

    // 3. Non-ZIP file rejected fail-closed
    const apkDir = join(root, 'android');
    mkdirSync(apkDir, { recursive: true });
    const apkFile = join(apkDir, 'agent-studio-latest.apk');
    writeFileSync(apkFile, 'not-a-valid-zip-apk');
    assert.equal(inspectStagedApk({ root, env: {} }).available, false);

    // 4. Valid ZIP-magic APK + release.json served with exact SHA-256 and headers
    const apkBytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('fake-dex-payload-wave-t')]);
    const expectedSha = createHash('sha256').update(apkBytes).digest('hex');
    writeFileSync(apkFile, apkBytes);
    writeFileSync(join(apkDir, 'release.json'), JSON.stringify({
      version_code: 245,
      version_name: '0.2.145-lite',
      filename: 'agent-studio-android-0.2.145-lite.apk',
      run_id: '53126137604',
    }));

    const rMeta = await fetch(`${base}${ANDROID_RELEASE_META_PATH}`, { headers: { 'x-owner': '1' } });
    assert.equal(rMeta.status, 200);
    const meta = await rMeta.json();
    assert.equal(meta.available, true);
    assert.equal(meta.version_code, 245);
    assert.equal(meta.version_name, '0.2.145-lite');
    assert.equal(meta.size_bytes, apkBytes.length);
    assert.equal(meta.sha256, expectedSha);
    assert.equal(meta.download_path, ANDROID_APK_DOWNLOAD_PATH);
    assert.equal('apk_path' in meta, false, 'must never leak host filesystem path');

    const rHead = await fetch(`${base}${ANDROID_APK_DOWNLOAD_PATH}`, { method: 'HEAD', headers: { 'x-owner': '1' } });
    assert.equal(rHead.status, 200);
    assert.equal(rHead.headers.get('x-content-sha256'), expectedSha);
    assert.equal(rHead.headers.get('content-type'), 'application/vnd.android.package-archive');

    const rDownload = await fetch(`${base}${ANDROID_APK_DOWNLOAD_PATH}`, { headers: { 'x-owner': '1' } });
    assert.equal(rDownload.status, 200);
    const body = Buffer.from(await rDownload.arrayBuffer());
    assert.deepEqual(body, apkBytes);

    // 5. Desktop QR pairing card integrates self-hosted APK check
    const qrCardSrc = readFileSync(new URL('../client/mobile-qr-card.mjs', import.meta.url), 'utf8');
    assert.ok(qrCardSrc.includes('/agent-studio/android-release.json'));
    assert.ok(qrCardSrc.includes('android-apk-download'));
  });
});
