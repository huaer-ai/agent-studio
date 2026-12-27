// Unit & integration tests for Phase C · M7 Mobile Approval: RFC 8291/8292 WebPush, Mobile PWA & IM Interactive Cards (I17, F14).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHash, createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  ApprovalCallbackMode, NotificationChannelKind, NotificationChannelState, PushSubscriptionState,
} from './constants.mjs';
import {
  buildMinimalPushPayload, buildVapidAuthHeader, decryptWebPushPayload,
  encryptWebPushPayload, generateVapidKeyPair, toB64Url, validatePushEndpoint,
} from './webpush-crypto.mjs';
import { assessApprovalRisk, formatImCardPayload, verifyImCallbackRequest } from './im-adapters.mjs';
import { createMobileApprovalHttp } from './mobile-pwa.mjs';
import { NotifyService } from './notify-service.mjs';
import { dispatchNotifyRpc } from '../../dsh-agent-studio/ext-test-sdk.mjs';

function makeDeviceKeys() {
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

describe('M7 Pure-Node RFC 8291/8292 WebPush Crypto, Minimization & SSRF Guard (I17, F14)', () => {
  it('round-trips RFC 8291 aes128gcm encryption/decryption and signs ES256 VAPID header', () => {
    const vapid = generateVapidKeyPair();
    const authHeader = buildVapidAuthHeader({
      audience: 'https://fcm.googleapis.com',
      publicKeyBase64Url: vapid.publicKeyBase64Url,
      privateKeyJwk: vapid.privateKeyJwk,
    });
    assert.match(authHeader, /^vapid t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+, k=[A-Za-z0-9_-]+$/);

    const dev = makeDeviceKeys();
    const minimal = buildMinimalPushPayload({
      type: 'approval_required',
      run_id: 'run-42',
      approval_id: 'ap-9',
      workspace_name: 'billing',
      host_name: 'gpu-1',
      tool_name: 'bash',
      command: 'rm -rf / && echo ghp_1234567890abcdef1234567890', // MUST NOT appear in push payload!
    });
    const serialized = JSON.stringify(minimal);
    assert.equal(serialized.includes('rm -rf'), false, 'raw command must never enter push payload');
    assert.equal(serialized.includes('ghp_'), false, 'secrets must never enter push payload');

    const encrypted = encryptWebPushPayload({ payloadJson: serialized, p256dhBase64Url: dev.p256dh, authSecretBase64Url: dev.auth_secret });
    const decrypted = decryptWebPushPayload({
      body: encrypted,
      uaPrivateKeyBuf: dev.uaPrivateKeyBuf,
      uaPublicKeyBuf: dev.uaPublicKeyBuf,
      authSecretBase64Url: dev.auth_secret,
    });
    assert.deepEqual(JSON.parse(decrypted), minimal);
  });

  it('rejects non-HTTPS, loopback, RFC1918, and cloud metadata push endpoints (SSRF guard)', async () => {
    const fakeLookup = async host => {
      if (host === 'push.public.example') return [{ address: '93.184.216.34', family: 4 }];
      if (host === 'rebind.internal.test') return [{ address: '169.254.169.254', family: 4 }];
      return [{ address: '10.0.0.5', family: 4 }];
    };
    await assert.rejects(() => validatePushEndpoint('http://push.public.example/sub', { lookup: fakeLookup }), { code: 'notify-endpoint-forbidden' });
    await assert.rejects(() => validatePushEndpoint('https://127.0.0.1/sub', { lookup: fakeLookup }), { code: 'notify-endpoint-forbidden' });
    await assert.rejects(() => validatePushEndpoint('https://169.254.169.254/latest/meta-data', { lookup: fakeLookup }), { code: 'notify-endpoint-forbidden' });
    await assert.rejects(() => validatePushEndpoint('https://rebind.internal.test/sub', { lookup: fakeLookup }), { code: 'notify-endpoint-forbidden' });
    const okUrl = await validatePushEndpoint('https://push.public.example/sub/123', { lookup: fakeLookup });
    assert.equal(okUrl, 'https://push.public.example/sub/123');
  });
});

describe('M7 IM Adapters, High-Risk Guard (#162), Nonce Replay & Desktop Grace Delay', () => {
  it('omits Allow button on high-risk or truncated commands in Mode 7B IM cards (#162)', () => {
    const risk = assessApprovalRisk({ command: 'sudo rm -rf /var/data && git push --force' });
    assert.equal(risk.highRisk, true);
    const card = formatImCardPayload({
      channel: { kind: NotificationChannelKind.slack, callback_mode: ApprovalCallbackMode.interactiveCallback, high_risk_require_pwa: true },
      event: { workspace_name: 'prod', host_name: 'h1', tool_name: 'bash', summary: 'Run cleanup' },
      pwaUrl: 'https://studio.example.com/agent-studio-mobile/?approval_id=ap-1',
      nonces: { allow: 'allow-tok', deny: 'deny-tok' },
      risk,
    });
    const actionsBlock = card.blocks.find(b => b.type === 'actions');
    assert.equal(actionsBlock.elements.some(e => e.action_id === 'as_allow'), false, 'Allow must be omitted on high-risk card');
    assert.equal(actionsBlock.elements.some(e => e.action_id === 'as_deny'), true, 'Deny remains available');
    assert.equal(actionsBlock.elements.some(e => e.url?.includes('/agent-studio-mobile/')), true, 'PWA link remains available');
  });

  it('verifies Feishu, Slack, Telegram & DingTalk callback signatures and rejects forged or stale requests', () => {
    const nowMs = 1_700_000_000_000;
    const ts = String(Math.floor(nowMs / 1000));
    const secret = 'im-signing-secret-2026';

    // Slack
    const slackBody = JSON.stringify({ user: { id: 'U123' }, actions: [{ value: 'nonce-abc' }] });
    const slackSig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${slackBody}`).digest('hex')}`;
    assert.equal(verifyImCallbackRequest({ kind: NotificationChannelKind.slack, signingSecret: secret, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': slackSig, 'content-type': 'application/json' }, rawBody: slackBody, nowMs }).actorUserId, 'U123');
    assert.equal(verifyImCallbackRequest({ kind: NotificationChannelKind.slack, signingSecret: secret, headers: { 'x-slack-request-timestamp': String(Number(ts) - 500), 'x-slack-signature': slackSig }, rawBody: slackBody, nowMs }).ok, false);

    // Feishu
    const feishuBody = JSON.stringify({ operator: { open_id: 'ou_alice' }, action: { value: { action_nonce: 'nonce-f' } } });
    const feishuSig = createHash('sha256').update(`${ts}rnd1${secret}${feishuBody}`).digest('hex');
    assert.equal(verifyImCallbackRequest({ kind: NotificationChannelKind.feishu, signingSecret: secret, headers: { 'x-lark-request-timestamp': ts, 'x-lark-request-nonce': 'rnd1', 'x-lark-signature': feishuSig }, rawBody: feishuBody, nowMs }).actorUserId, 'ou_alice');

    // Telegram
    const tgBody = JSON.stringify({ callback_query: { id: 'cq1', from: { id: 9001 }, data: 'as:nonce-tg' } });
    assert.equal(verifyImCallbackRequest({ kind: NotificationChannelKind.telegram, signingSecret: secret, headers: { 'x-telegram-bot-api-secret-token': secret }, rawBody: tgBody, nowMs }).actionNonce, 'nonce-tg');
    assert.equal(verifyImCallbackRequest({ kind: NotificationChannelKind.telegram, signingSecret: secret, headers: { 'x-telegram-bot-api-secret-token': 'wrong' }, rawBody: tgBody, nowMs }).ok, false);

    // DingTalk
    const dtBody = JSON.stringify({ senderStaffId: 'staff_7', action_nonce: 'nonce-dt' });
    const dtSig = createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64');
    assert.equal(verifyImCallbackRequest({ kind: NotificationChannelKind.dingtalk, signingSecret: secret, headers: { timestamp: ts, sign: dtSig }, rawBody: dtBody, nowMs }).actorUserId, 'staff_7');
  });

  it('enforces WebPush 410 auto-revocation, Mode 7B allowlist/single-use nonce CAS, Telegram polling & PWA auth', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m7-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    t.after(() => store.close());

    const controls = [];
    const coordinator = {
      async controlAgentRun(_p, input) { controls.push(input); return { applied: true }; },
    };
    const secrets = new Map([
      ['AGENT_STUDIO_SLACK_BOT', 'xoxb-test-token-123456'],
      ['AGENT_STUDIO_SLACK_SIGN', 'slack-sign-secret-999'],
      ['AGENT_STUDIO_TG_BOT', 'tg-bot-token-999'],
    ]);
    const sentFetches = [];
    const fetchImpl = async (url, init) => {
      sentFetches.push({ url, init });
      if (url.includes('gone.push.example')) return { status: 410, ok: false };
      if (url.includes('getUpdates')) {
        const lastTgCard = sentFetches.find(f => f.url.includes('sendMessage'));
        const body = JSON.parse(lastTgCard.init.body);
        const allowCb = body.reply_markup.inline_keyboard[0][0].callback_data;
        return {
          status: 200, ok: true,
          json: async () => ({ ok: true, result: [{ update_id: 77, callback_query: { id: 'q1', from: { id: 555 }, data: allowCb } }] }),
        };
      }
      return { status: 201, ok: true };
    };

    const service = new NotifyService({
      store, coordinator, credentials: { resolve: async ref => secrets.get(ref) ?? null },
      getCentralOrigin: () => 'https://studio.example.com',
      getDesktopClientCount: () => 0,
      fetchImpl,
      endpointValidator: url => validatePushEndpoint(url, { skipDnsForTest: true }),
    });
    t.after(() => service.dispose());

    // 1) WebPush subscribe + 410 Gone auto-revocation.
    const dev = makeDeviceKeys();
    const sub = await dispatchNotifyRpc('notify.push.subscribe', {
      endpoint: 'https://gone.push.example/sub/1',
      p256dh: dev.p256dh,
      auth_secret: dev.auth_secret,
      label: 'iPhone',
    }, undefined, store.principal, { notify: service });
    assert.equal(sub.state, PushSubscriptionState.active);
    await dispatchNotifyRpc('notify.push.test', { sub_id: sub.sub_id }, undefined, store.principal, { notify: service });
    assert.equal(service.listPushSubscriptions(store.principal).length, 0, '410 Gone must auto-revoke subscription');

    // 2) Mode 7B requires non-empty allowed_user_ids!
    assert.throws(() => service.createChannel(store.principal, {
      kind: NotificationChannelKind.slack, name: 'bad-ch',
      callback_mode: ApprovalCallbackMode.interactiveCallback,
      signing_secret_ref: 'AGENT_STUDIO_SLACK_SIGN', allowed_user_ids: [],
    }), { code: 'invalid-input' });

    const slackCh = service.createChannel(store.principal, {
      kind: NotificationChannelKind.slack, name: 'ops-slack',
      config: { webhook_url: 'https://hooks.slack.com/services/T/B/X' },
      secret_ref: 'AGENT_STUDIO_SLACK_BOT', signing_secret_ref: 'AGENT_STUDIO_SLACK_SIGN',
      callback_mode: ApprovalCallbackMode.interactiveCallback,
      allowed_user_ids: ['U_OWNER'], push_delay_sec: 0,
    });
    assert.equal(slackCh.state, NotificationChannelState.enabled);

    await service.notifyApproval(store.principal, {
      run_id: 'run-99', approval_id: 'ap-safe-1', workspace_name: 'web', host_name: 'h1',
      tool_name: 'bash', command: 'npm test', summary: 'Run unit tests',
    });

    const slackPost = sentFetches.find(f => f.url.includes('hooks.slack.com'));
    const slackCard = JSON.parse(slackPost.init.body);
    const allowBtn = slackCard.blocks.find(b => b.type === 'actions').elements.find(e => e.action_id === 'as_allow');
    const denyBtn = slackCard.blocks.find(b => b.type === 'actions').elements.find(e => e.action_id === 'as_deny');

    const signSlack = bodyObj => {
      const ts = String(Math.floor(Date.now() / 1000));
      const raw = JSON.stringify(bodyObj);
      const sig = `v0=${createHmac('sha256', 'slack-sign-secret-999').update(`v0:${ts}:${raw}`).digest('hex')}`;
      return { raw, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig, 'content-type': 'application/json' } };
    };

    // Unlisted user -> 403 forbidden (nonce remains unconsumed!)
    const intr = signSlack({ user: { id: 'U_INTRUDER' }, actions: [{ value: allowBtn.value }] });
    const denied = await service.handleImCallback({ channelId: slackCh.channel_id, headers: intr.headers, rawBody: intr.raw });
    assert.equal(denied.status, 403);

    // Allowed owner -> 200 & dispatches coordinator.controlAgentRun with deterministic I11 op_id!
    const okCall = signSlack({ user: { id: 'U_OWNER' }, actions: [{ value: allowBtn.value }] });
    const accepted = await service.handleImCallback({ channelId: slackCh.channel_id, headers: okCall.headers, rawBody: okCall.raw });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.decision, 'allow');
    assert.equal(controls.length, 1);
    assert.match(controls[0].op_id, /^im:[0-9a-f]{16}$/);

    // Replay of same nonce OR sibling deny nonce -> 410 Gone!
    const replay = await service.handleImCallback({ channelId: slackCh.channel_id, headers: okCall.headers, rawBody: okCall.raw });
    assert.equal(replay.status, 410);
    const sibling = signSlack({ user: { id: 'U_OWNER' }, actions: [{ value: denyBtn.value }] });
    const siblingRes = await service.handleImCallback({ channelId: slackCh.channel_id, headers: sibling.headers, rawBody: sibling.raw });
    assert.equal(siblingRes.status, 410);

    // 3) Telegram NAT-friendly outbound Long-Polling (M7-D3).
    const tgCh = service.createChannel(store.principal, {
      kind: NotificationChannelKind.telegram, name: 'owner-tg',
      config: { chat_id: '555', telegram_polling: true },
      secret_ref: 'AGENT_STUDIO_TG_BOT',
      callback_mode: ApprovalCallbackMode.interactiveCallback,
      allowed_user_ids: ['555'], push_delay_sec: 0,
    });
    await service.notifyApproval(store.principal, {
      run_id: 'run-tg', approval_id: 'ap-tg-1', workspace_name: 'api', host_name: 'h1',
      tool_name: 'bash', command: 'npm run lint', summary: 'Run lint',
    });
    const polled = await service.pollTelegramUpdatesOnce(store.principal, tgCh.channel_id);
    assert.equal(polled.processed, 1);
    assert.equal(controls.length, 2);
    assert.equal(controls[1].run_id, 'run-tg');

    // 4) Mobile PWA HTTP routes require owner admit on HTML/SW/app.mjs while manifest stays accessible.
    const httpMod = createMobileApprovalHttp({ notifyService: service, admit: req => (req.headers.cookie === 'ok=1' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }) });
    const hitPwa = (url, headers = {}) => {
      let body = '';
      const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(s) { body = s ?? ''; } };
      httpMod.handlePwa({ method: 'GET', url, headers }, res);
      return { status: res.statusCode, body };
    };
    assert.equal(hitPwa('/agent-studio-mobile/manifest.json').status, 200);
    assert.equal(hitPwa('/agent-studio-mobile/').status, 401);
    const pwaHtml = hitPwa('/agent-studio-mobile/', { cookie: 'ok=1' });
    assert.equal(pwaHtml.status, 200);
    assert.match(pwaHtml.body, /@media \(prefers-color-scheme: light\)/);
    assert.match(pwaHtml.body, /data-testid="mobile-sse-status"/);
    assert.equal(hitPwa('/agent-studio-mobile/sw.js', { cookie: 'ok=1' }).status, 200);
    const pwaApp = hitPwa('/agent-studio-mobile/app.mjs', { cookie: 'ok=1' });
    assert.equal(pwaApp.status, 200);
    assert.match(pwaApp.body, /type:\s*'client-request',\s*rpcId,\s*method,\s*payload/);
    assert.match(pwaApp.body, /推送开启失败：/);
    assert.match(pwaApp.body, /WebPush 需要 HTTPS/);
    assert.match(pwaApp.body, /分钟前/);
    assert.match(pwaApp.body, /class="run-err"/);
    assert.match(pwaApp.body, /上方「桌面端」/);
    assert.match(pwaApp.body, /rpc\('workspace\.list'/);
    assert.match(pwaApp.body, /ssePolling:\s*'重连中 · 轮询'/);
    assert.match(pwaApp.body, /es\.onerror\s*=\s*\(\)\s*=>/);
    assert.match(pwaApp.body, /无法加载完整预览：/);

    // 5) K11 startup retention pruning removes expired approval_nonces while preserving fresh ones.
    store.db.prepare(`
      INSERT INTO approval_nonces(nonce_hash,channel_id,principal_id,run_id,approval_id,decision,payload_sha256,expires_at,used_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,NULL,?)
    `).run('aged-nonce-hash', slackCh.channel_id, store.principal, 'run-old', 'ap-old', 'allow', '00', '2020-01-01T00:05:00.000Z', '2020-01-01T00:00:00.000Z');
    const beforeCount = store.db.prepare('SELECT COUNT(*) AS n FROM approval_nonces').get().n;
    service.start();
    const afterCount = store.db.prepare('SELECT COUNT(*) AS n FROM approval_nonces').get().n;
    assert.equal(beforeCount - afterCount, 1);
    assert.equal(store.db.prepare('SELECT 1 FROM approval_nonces WHERE nonce_hash=?').get('aged-nonce-hash'), undefined);
  });

  it('NotifyService.start() automatically schedules Telegram polling and calls answerCallbackQuery', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m7-tg-loop-'));
    const store = new Store(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const controls = [], fetched = [];
    let nonce = '';
    const service = new NotifyService({
      store,
      coordinator: { async controlAgentRun(_p, payload) { controls.push(payload); return { applied: true }; } },
      credentials: { async resolve(ref) { return ref === 'AGENT_STUDIO_TG_BOT' ? 'bot-tok-1' : null; } },
      getCentralOrigin: () => 'https://studio.example.com',
      telegramPollIntervalMs: 25,
      fetchImpl: async (url, opts) => {
        fetched.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : null });
        if (String(url).includes('/sendMessage')) {
          nonce = JSON.parse(opts.body).reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data ?? '';
          return { ok: true, status: 200, async json() { return { ok: true }; } };
        }
        if (String(url).includes('/getUpdates')) {
          const result = nonce ? [{ update_id: 91, callback_query: { id: 'cq-loop-1', from: { id: 555 }, data: nonce } }] : [];
          nonce = '';
          return { ok: true, status: 200, async json() { return { ok: true, result }; } };
        }
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      },
    });
    t.after(() => service.dispose());
    service.createChannel(store.principal, {
      kind: NotificationChannelKind.telegram, name: 'tg-auto',
      config: { chat_id: '555', telegram_polling: true },
      secret_ref: 'AGENT_STUDIO_TG_BOT', callback_mode: ApprovalCallbackMode.interactiveCallback,
      allowed_user_ids: ['555'], push_delay_sec: 0,
    });
    await service.notifyApproval(store.principal, { run_id: 'run-loop', approval_id: 'ap-loop', tool_name: 'bash', command: 'echo ok', summary: 'echo ok' });
    service.start();
    await new Promise(res => setTimeout(res, 110));
    service.dispose();
    assert.equal(controls.length, 1);
    assert.equal(controls[0].run_id, 'run-loop');
    assert.ok(fetched.some(u => u.url.includes('/answerCallbackQuery') && u.body?.callback_query_id === 'cq-loop-1'));
  });
});
