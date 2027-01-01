// Wave P regression tests: generic multi-channel access registry, QR byte-budgeted alt bundling & desktop QR card.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dispatchMobileChatRpc } from './mobile-chat-rpc.mjs';
import { dispatchAssistantRpc, isAssistantRpc } from './phase2-assistant-rpc.mjs';
import { OWNER_ONLY_GOVERNANCE_METHODS } from './governance-guard.mjs';
import { listAccessChannels, normalizeChannelOrigin, saveAccessChannels } from './mobile-channels.mjs';
import { installClientAssets } from '../client/assets.mjs';

function makeStore(dir) {
  const dbPath = join(dir, 'bindings.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS deployment (key TEXT PRIMARY KEY, value TEXT)');
  const audits = [];
  return {
    path: dbPath,
    db,
    audit(principal, action, target, status, detail) {
      audits.push({ principal, action, target, status, detail });
    },
    audits,
    close() { db.close(); },
  };
}

test('Wave P: mobile-channels validates origins, skips virtual/tailscale interfaces & deduplicates saved/discovered channels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-wave-p-ch-'));
  const store = makeStore(dir);
  try {
    assert.equal(normalizeChannelOrigin('https://Studio.Example.com:8443/path?x=1'), 'https://studio.example.com:8443');
    assert.throws(() => normalizeChannelOrigin('https://user:pass@studio.example.com'), /without embedded credentials/);
    assert.throws(() => normalizeChannelOrigin('ftp://studio.example.com'), /http\(s\)/);

    const saved = saveAccessChannels('owner', {
      channels: [
        { label: '公网 HTTPS', origin: 'https://studio.example.com' },
        { label: '办公内网', origin: 'http://192.168.10.20:3091/' },
        { label: '重复项', origin: 'https://studio.example.com/' },
      ],
    }, { store });
    assert.equal(saved.channels.length, 2);
    assert.equal(store.audits.length, 1);

    const listed = listAccessChannels('owner', {
      store,
      loginOrigin: 'http://10.147.18.30:3091',
      currentOrigin: 'https://studio.example.com',
      interfacesFn: () => ({
        lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
        docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
        tailscale0: [{ address: '100.64.0.9', family: 'IPv4', internal: false }],
        eth0: [{ address: '192.168.10.20', family: 'IPv4', internal: false }],
        wlan0: [{ address: '192.168.50.8', family: 'IPv4', internal: false }],
      }),
    });
    const origins = listed.channels.map(c => c.origin);
    assert.ok(origins.includes('https://studio.example.com'), 'saved HTTPS channel present');
    assert.ok(origins.includes('http://192.168.10.20:3091'), 'saved LAN channel present');
    assert.ok(origins.includes('http://10.147.18.30:3091'), 'default login origin present');
    assert.ok(origins.includes('http://192.168.50.8:3091'), 'physical NIC discovered');
    assert.ok(!origins.some(o => o.includes('100.64.0.9') || o.includes('172.17.0.1') || o.includes('127.0.0.1')),
      'virtual docker/loopback/tailscale interfaces must be excluded');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave P: mobile.pair.info bundles alt channels within QR v10 byte ceiling and enforces owner-only ACL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-wave-p-qr-'));
  const store = makeStore(dir);
  try {
    writeFileSync(join(dir, 'login.url'), 'http://10.147.18.30:3091/?token=tok_wave_p_secret_123456\n');

    await assert.rejects(
      () => dispatchAssistantRpc('mobile.channels.save', { channels: [] }, undefined, 'owner', { store, via: 'mcp' }),
      { code: 'owner-only-governance' },
    );

    assert.equal(isAssistantRpc('mobile.channels.list'), true);
    assert.equal(isAssistantRpc('mobile.channels.save'), true);
    assert.equal(OWNER_ONLY_GOVERNANCE_METHODS.has('mobile.channels.list'), true);
    assert.equal(OWNER_ONLY_GOVERNANCE_METHODS.has('mobile.channels.save'), true);

    const savedViaTop = await dispatchAssistantRpc('mobile.channels.save', {
      channels: [
        { label: '公网 HTTPS', origin: 'https://studio.example.com' },
        { label: '备用 FRP', origin: 'https://frp.example.com:8443' },
        { label: '超长备用域名', origin: 'https://very-long-secondary-reverse-proxy-node-03.internal.example.org:9443' },
      ],
    }, undefined, 'owner', { store });
    assert.equal(savedViaTop.channels.length, 3);

    const listedViaTop = await dispatchAssistantRpc('mobile.channels.list', {
      current_origin: 'https://studio.example.com',
    }, undefined, 'owner', { store });
    assert.ok(Array.isArray(listedViaTop.channels) && listedViaTop.channels.length >= 3);

    const pair = await dispatchAssistantRpc('mobile.pair.info', {
      public_origin: 'https://studio.example.com',
      label: '家庭节点',
    }, undefined, 'owner', { store });

    assert.equal(pair.origin, 'https://studio.example.com');
    assert.ok(pair.qr && pair.qr.version >= 1 && pair.qr.version <= 10, 'QR version within v1..v10');
    assert.ok(Buffer.byteLength(pair.deep_link, 'utf8') <= 271, 'deep_link stays within ISO QR v10 byte limit');
    assert.ok(pair.alt_origins.length >= 1, 'at least one backup channel bundled in QR alt param');
    assert.match(pair.deep_link, /&alt=/);
    assert.ok(pair.channels.length >= 3, 'full channel list returned for desktop & mobile sync');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave P: profiles-tab bundled asset includes multi-channel mobile QR controls with valid ESM syntax', () => {
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: {
      register(entry) {
        routes.set(entry.path, entry.handler);
        return () => routes.delete(entry.path);
      },
    },
    admit: () => true,
  });
  let body = '';
  try {
    const handler = routes.get('/agent-studio-assets/profiles-tab.mjs');
    assert.ok(handler, 'profiles-tab.mjs route should register');
    handler(
      { method: 'GET', headers: {} },
      { statusCode: 0, setHeader() {}, end(buf) { body = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? ''); } },
    );
  } finally {
    dispose();
  }
  assert.match(body, /mobile\.channels\.save/);
  assert.match(body, /android-qr-channels/);
  assert.match(body, /android-ch-probe-btn/);
  assert.ok(!/tailscale/i.test(body), 'profiles-tab mobile QR must not reference Tailscale');
  const tmpFile = join(tmpdir(), `wave-p-profiles-tab-${process.pid}.mjs`);
  writeFileSync(tmpFile, body);
  try {
    execFileSync(process.execPath, ['--check', tmpFile]);
  } finally {
    unlinkSync(tmpFile);
  }
});
