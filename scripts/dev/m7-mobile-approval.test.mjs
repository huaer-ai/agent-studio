// Acceptance tests for Phase C · M7 Mobile Approval: WebPush PWA & IM Interactive Cards (E30, E31).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CURRENT_SCHEMA_VERSION, Store } from '../../packages/dsh-agent-studio/store.mjs';
import {
  ApprovalCallbackMode, NotificationChannelKind, PushSubscriptionState,
} from '../../packages/agent-studio-extensions/notify/constants.mjs';
import {
  decryptWebPushPayload, toB64Url, validatePushEndpoint,
} from '../../packages/agent-studio-extensions/notify/webpush-crypto.mjs';
import { createMobileApprovalHttp } from '../../packages/agent-studio-extensions/notify/mobile-pwa.mjs';
import { NotifyService } from '../../packages/agent-studio-extensions/notify/notify-service.mjs';

function makeDevice() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    uaPrivateKeyBuf: ecdh.getPrivateKey(),
    uaPublicKeyBuf: ecdh.getPublicKey(),
    p256dh: toB64Url(ecdh.getPublicKey()),
    auth_secret: toB64Url(auth),
  };
}

describe('M7 Mobile Approval Acceptance Suite (E30, E31)', () => {
  it('E30: pure-Node RFC 8291/8292 WebPush encrypts zero-secret payload, blocks SSRF endpoints & gates Mobile PWA by I5 (E30)', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m7-e30-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    t.after(() => store.close());
    assert.ok(CURRENT_SCHEMA_VERSION >= 18, 'Schema 18+ required for M7 mobile approval tables');

    const sent = [];
    const service = new NotifyService({
      store,
      coordinator: {},
      getCentralOrigin: () => 'https://studio.example.com',
      getDesktopClientCount: () => 0,
      fetchImpl: async (url, init) => { sent.push({ url, init }); return { status: 201, ok: true }; },
      endpointValidator: url => validatePushEndpoint(url, {
        lookup: async host => (host === 'push.example.net' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '169.254.169.254', family: 4 }]),
      }),
    });
    t.after(() => service.dispose());

    const dev = makeDevice();
    await assert.rejects(() => service.subscribePush(store.principal, {
      endpoint: 'https://metadata.evil.local/sub', p256dh: dev.p256dh, auth_secret: dev.auth_secret,
    }), { code: 'notify-endpoint-forbidden' });

    const sub = await service.subscribePush(store.principal, {
      endpoint: 'https://push.example.net/v1/abc', p256dh: dev.p256dh, auth_secret: dev.auth_secret, label: 'Phone',
    });
    assert.equal(sub.state, PushSubscriptionState.active);

    await service.notifyApproval(store.principal, {
      type: 'approval_required',
      run_id: 'run-e30',
      approval_id: 'ap-e30',
      workspace_name: 'payments',
      host_name: 'prod-1',
      tool_name: 'bash',
      command: 'cat /etc/shadow && export API_KEY=sk-secret99999999999999',
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].init.headers['Content-Encoding'], 'aes128gcm');
    assert.match(sent[0].init.headers.Authorization, /^vapid t=.+, k=.+$/);

    const plaintext = decryptWebPushPayload({
      body: sent[0].init.body,
      uaPrivateKeyBuf: dev.uaPrivateKeyBuf,
      uaPublicKeyBuf: dev.uaPublicKeyBuf,
      authSecretBase64Url: dev.auth_secret,
    });
    assert.equal(plaintext.includes('/etc/shadow'), false, 'raw command must not leak into push payload');
    assert.equal(plaintext.includes('sk-secret'), false, 'secret must not leak into push payload');
    const parsed = JSON.parse(plaintext);
    assert.equal(parsed.approval_id, 'ap-e30');
    assert.match(parsed.path, /^\/agent-studio-mobile\/\?run_id=run-e30&approval_id=ap-e30$/);

    const pwa = createMobileApprovalHttp({ notifyService: service, admit: req => (req.headers.cookie === 'owner=1' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }) });
    const resUnauth = { statusCode: 0, setHeader() {}, end() {} };
    pwa.handlePwa({ method: 'GET', url: '/agent-studio-mobile/', headers: {} }, resUnauth);
    assert.equal(resUnauth.statusCode, 401);
  });

  it('E31: Mode 7B Feishu IM callback verifies signature, operator allowlist, single-use nonce anti-replay & #162 high-risk PWA fallback (E31)', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m7-e31-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    t.after(() => store.close());

    const controls = [];
    const coordinator = { async controlAgentRun(_p, input) { controls.push(input); return { applied: true }; } };
    const sent = [];
    const signingSecret = 'feishu-encrypt-key-2026';
    const service = new NotifyService({
      store,
      coordinator,
      credentials: { resolve: async ref => (ref === 'AGENT_STUDIO_FEISHU_SIGN' ? signingSecret : 'feishu-tok') },
      getCentralOrigin: () => 'https://studio.example.com',
      getDesktopClientCount: () => 0,
      fetchImpl: async (url, init) => { sent.push({ url, init }); return { status: 200, ok: true }; },
    });
    t.after(() => service.dispose());

    const ch = service.createChannel(store.principal, {
      kind: NotificationChannelKind.feishu,
      name: 'owner-feishu',
      config: { webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test' },
      secret_ref: 'AGENT_STUDIO_FEISHU_BOT',
      signing_secret_ref: 'AGENT_STUDIO_FEISHU_SIGN',
      callback_mode: ApprovalCallbackMode.interactiveCallback,
      allowed_user_ids: ['ou_owner'],
      high_risk_require_pwa: true,
      push_delay_sec: 0,
    });

    // 1) High-risk command omits Allow button on Feishu card (#162).
    await service.notifyApproval(store.principal, {
      run_id: 'run-hi', approval_id: 'ap-hi', workspace_name: 'core', host_name: 'h1',
      tool_name: 'bash', command: 'sudo rm -rf /tmp/build', summary: 'Remove directory',
    });
    const hiCard = JSON.parse(sent[0].init.body);
    const hiActions = hiCard.card.elements.find(e => e.tag === 'action').actions;
    assert.equal(hiActions.some(a => a.text.content === 'Allow'), false);
    assert.equal(hiActions.some(a => a.text.content === 'Deny'), true);

    // 2) Safe command exposes Allow/Deny -> verify signature, allowlist (403), single-use consume (200), replay (410).
    await service.notifyApproval(store.principal, {
      run_id: 'run-ok', approval_id: 'ap-ok', workspace_name: 'core', host_name: 'h1',
      tool_name: 'bash', command: 'npm test', summary: 'Run tests',
    });
    const okCard = JSON.parse(sent[1].init.body);
    const allowAction = okCard.card.elements.find(e => e.tag === 'action').actions.find(a => a.text.content === 'Allow');
    const nonce = allowAction.value.action_nonce;

    const makeFeishuReq = (openId, sigOverride) => {
      const ts = String(Math.floor(Date.now() / 1000));
      const nHdr = 'n1';
      const rawBody = JSON.stringify({ operator: { open_id: openId }, action: { value: { action_nonce: nonce } } });
      const sig = sigOverride ?? createHash('sha256').update(`${ts}${nHdr}${signingSecret}${rawBody}`).digest('hex');
      return { rawBody, headers: { 'x-lark-request-timestamp': ts, 'x-lark-request-nonce': nHdr, 'x-lark-signature': sig } };
    };

    assert.equal((await service.handleImCallback({ channelId: ch.channel_id, ...makeFeishuReq('ou_owner', 'bad') })).status, 401);
    assert.equal((await service.handleImCallback({ channelId: ch.channel_id, ...makeFeishuReq('ou_other') })).status, 403);
    const first = await service.handleImCallback({ channelId: ch.channel_id, ...makeFeishuReq('ou_owner') });
    assert.equal(first.status, 200);
    assert.equal(first.body.decision, 'allow');
    assert.equal(controls.length, 1);
    assert.equal((await service.handleImCallback({ channelId: ch.channel_id, ...makeFeishuReq('ou_owner') })).status, 410);
  });
});
