// Unit & integration tests for Phase C · M7.2 Bidirectional IM Light Commands (I17, #162).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../dsh-agent-studio/ext-sdk.mjs';
import { ApprovalCallbackMode, NotificationChannelKind } from './constants.mjs';
import { NotifyService } from './notify-service.mjs';
import { normalizeImCommandText, parseImCommand, sanitizeImReply } from './im-commands.mjs';

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-m72-'));
  const store = new Store(join(dir, 'studio.db'));
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function signSlack(secret, ts, body) {
  return {
    'x-slack-request-timestamp': String(ts),
    'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`,
    'content-type': 'application/json',
  };
}

function signFeishu(secret, ts, nonce, body) {
  return {
    'x-lark-request-timestamp': String(ts),
    'x-lark-request-nonce': nonce,
    'x-lark-signature': createHash('sha256').update(`${ts}${nonce}${secret}${body}`).digest('hex'),
    'content-type': 'application/json',
  };
}

function signDingTalk(secret, tsMs) {
  return {
    timestamp: String(tsMs),
    sign: createHmac('sha256', secret).update(`${tsMs}\n${secret}`).digest('base64'),
    'content-type': 'application/json',
  };
}

function makeFixture({ commandsEnabled = true, kind = NotificationChannelKind.feishu, telegramPolling = false } = {}) {
  const { store, cleanup } = makeStore();
  const sentRequests = [];
  const dispatched = [];
  const controlled = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    sentRequests.push({ url, method: init?.method ?? 'GET', body });
    if (String(url).includes('/getUpdates')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result: [
            { update_id: 501, message: { message_id: 77, from: { id: 9001, is_bot: false }, chat: { id: 8801 }, text: '/status' } },
          ],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const credentials = {
    resolve: async ref => {
      // Match real @deepseek-ai/dsh-credentials-local `{ value, source }` return contract!
      if (ref === 'AGENT_STUDIO_SIGN') return { value: 'super-sign-secret-2026', source: 'file' };
      if (ref === 'AGENT_STUDIO_BOT') return { value: 'bot-secret-token-xyz', source: 'file' };
      return null;
    },
  };
  const workspaces = [
    { workspace_id: 'ws-api', name: 'api-service', host_id: 'h1', state: 'ready', connection: { state: 'connected' } },
    { workspace_id: 'ws-web', name: 'web-ui', host_id: 'h1', state: 'ready', connection: { state: 'connected' } },
  ];
  const runs = [
    { run_id: 'run-1', environment_id: 'ws-api', backend: 'claude', state: 'running', pending_approval_id: 'ap-9', label: 'fix-auth' },
    { run_id: 'run-2', environment_id: 'ws-web', backend: 'codex', state: 'completed' },
  ];
  const commandHost = {
    getStatus: () => ({
      hosts: { total: 2, ready: 2 },
      workspaces: { total: 2, connected: 2 },
      runs: { running: 1, pending_approvals: 1, failed_or_interrupted: 0 },
    }),
    listRuns: () => ({ runs, workspaces }),
    dispatchRun: async (_p, req) => {
      dispatched.push(req);
      return { run_id: `run-new-${dispatched.length}`, ...req, state: 'running' };
    },
    askRun: async (_p, req) => { controlled.push({ command: 'input', ...req }); return { accepted: true }; },
    cancelRun: async (_p, req) => { controlled.push({ command: 'interrupt', ...req }); return { state: 'interrupted' }; },
  };
  const svc = new NotifyService({
    store,
    coordinator: { controlAgentRun: async () => ({ applied: true }) },
    credentials,
    getCentralOrigin: () => 'https://studio.example.com',
    fetchImpl,
    commandHost,
  });
  const config = kind === NotificationChannelKind.telegram
    ? { chat_id: '8801', commands_enabled: commandsEnabled, telegram_polling: telegramPolling }
    : { webhook_url: 'https://im.example.com/hook', commands_enabled: commandsEnabled };
  const channel = svc.createChannel(store.principal, {
    kind,
    name: `test-${kind}`,
    config,
    secret_ref: 'AGENT_STUDIO_BOT',
    signing_secret_ref: telegramPolling ? undefined : 'AGENT_STUDIO_SIGN',
    allowed_user_ids: ['ou_owner', 'U_OWNER', '9001', 'staff_owner'],
    callback_mode: ApprovalCallbackMode.interactiveCallback,
  });
  return { store, svc, channel, commandHost, sentRequests, dispatched, controlled, cleanup };
}

describe('M7.2 IM Command Parser & Mention Normalization', () => {
  it('strips platform @Bot wrappers and parses supported commands', () => {
    assert.equal(normalizeImCommandText('<at user_id="ou_bot">@Studio</at> /status'), '/status');
    assert.equal(normalizeImCommandText('<@U99999> /runs attention'), '/runs attention');
    assert.equal(normalizeImCommandText('@StudioBot: /cancel run-42'), '/cancel run-42');

    assert.deepEqual(parseImCommand('/help'), { command: 'help' });
    assert.deepEqual(parseImCommand('status'), { command: 'status' });
    assert.deepEqual(parseImCommand('/runs all'), { command: 'runs', filter: 'all' });
    assert.deepEqual(parseImCommand('/ask run-1 please add tests'), { command: 'ask', runId: 'run-1', message: 'please add tests' });
    assert.deepEqual(parseImCommand('/cancel run-1'), { command: 'cancel', runId: 'run-1' });
    assert.deepEqual(
      parseImCommand('/dispatch api-service backend=harness:grok-build model=grok-3 fix flaky test'),
      { command: 'dispatch', workspace: 'api-service', backend: 'harness:grok-build', model: 'grok-3', prompt: 'fix flaky test' },
    );
    assert.equal(parseImCommand('hello team how is it going'), null);
  });

  it('strictly rejects plain-text approval commands (#162) and redacts secrets', () => {
    assert.deepEqual(parseImCommand('/approve ap-9'), { command: 'forbidden_approval', attempted: 'approve' });
    assert.deepEqual(parseImCommand('/allow run-1'), { command: 'forbidden_approval', attempted: 'allow' });
    const safe = sanitizeImReply('token bot-secret-token-xyz and ghp_1234567890abcdef1234567890', ['bot-secret-token-xyz']);
    assert.equal(safe.includes('bot-secret-token-xyz'), false);
    assert.equal(safe.includes('ghp_1234567890'), false);
  });
});

describe('M7.2 Signed IM Command Execution across Feishu, Slack, Telegram & DingTalk', () => {
  it('executes /status, /runs, /dispatch (with replay dedup), /ask, /cancel on signed Feishu webhook', async () => {
    const f = makeFixture({ kind: NotificationChannelKind.feishu, commandsEnabled: true });
    try {
      const nowMs = 1_750_000_000_000;
      const ts = Math.floor(nowMs / 1000);
      const sendFeishu = async (eventId, text, openId = 'ou_owner', senderType = 'user') => {
        const body = JSON.stringify({
          header: { event_id: eventId, event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_type: senderType, sender_id: { open_id: openId } },
            message: { message_id: `msg-${eventId}`, chat_id: 'oc_chat1', content: JSON.stringify({ text }) },
          },
        });
        return f.svc.handleImCallback({
          channelId: f.channel.channel_id,
          headers: signFeishu('super-sign-secret-2026', ts, `n-${eventId}`, body),
          rawBody: body,
          nowMs,
        });
      };

      const st = await sendFeishu('ev-1', '<at user_id="ou_bot">Bot</at> /status');
      assert.equal(st.status, 200);
      assert.equal(st.body.command, 'status');
      assert.match(st.body.reply, /Hosts: 2\/2 ready/);
      assert.equal(f.sentRequests.length, 1);

      const runs = await sendFeishu('ev-2', '/runs attention');
      assert.equal(runs.status, 200);
      assert.match(runs.body.reply, /run-1 .*NEEDS_APPROVAL/);

      // /dispatch + anti-replay duplicate event_id
      const d1 = await sendFeishu('ev-3', '/dispatch api-service backend=codex fix CI timeout');
      assert.equal(d1.status, 200);
      assert.equal(d1.body.run_id, 'run-new-1');
      assert.equal(f.dispatched.length, 1);
      assert.equal(f.dispatched[0].environment_id, 'ws-api');
      assert.equal(f.dispatched[0].backend, 'codex');
      assert.match(f.dispatched[0].op_id, /^imcmd:[a-f0-9]{16}$/);

      const d2 = await sendFeishu('ev-3', '/dispatch api-service backend=codex fix CI timeout');
      assert.equal(d2.status, 200);
      assert.equal(d2.body.deduplicated, true);
      assert.equal(f.dispatched.length, 1, 'duplicate event_id must not double-dispatch');

      // /ask MUST be rejected on run-1 while pending_approval_id is active (#162 defense-in-depth),
      // and succeed on run-2 (no pending approval).
      const askBlocked = await sendFeishu('ev-4a', '/ask run-1 yes allow it');
      assert.equal(askBlocked.status, 403);
      assert.match(askBlocked.body.reply, /pending approval/i);

      const ask = await sendFeishu('ev-4', '/ask run-2 focus on unit tests');
      assert.equal(ask.status, 200);
      assert.equal(f.controlled[0].command, 'input');
      assert.equal(f.controlled[0].run_id, 'run-2');
      assert.equal(f.controlled[0].text, 'focus on unit tests');

      const cancel = await sendFeishu('ev-5', '/cancel run-1');
      assert.equal(cancel.status, 200);
      assert.equal(f.controlled[1].command, 'interrupt');

      // #162: /approve MUST be rejected with 403
      const appr = await sendFeishu('ev-6', '/approve ap-9');
      assert.equal(appr.status, 403);
      assert.equal(appr.body.command, 'forbidden_approval');

      // Unauthorized user MUST be rejected with 403
      const denied = await sendFeishu('ev-7', '/status', 'ou_stranger');
      assert.equal(denied.status, 403);
      assert.equal(denied.body.reason, 'operator-not-allowed');

      // Bot messages MUST be ignored to avoid loops
      const botMsg = await sendFeishu('ev-8', '/status', 'ou_owner', 'app');
      assert.equal(botMsg.status, 200);
      assert.equal(botMsg.body.ignored, 'bot-message');
    } finally {
      f.cleanup();
    }
  });

  it('denies commands when opt-in config.commands_enabled is false', async () => {
    const f = makeFixture({ kind: NotificationChannelKind.slack, commandsEnabled: false });
    try {
      const nowMs = 1_750_000_000_000;
      const ts = Math.floor(nowMs / 1000);
      const body = JSON.stringify({
        type: 'event_callback',
        event_id: 'EvSlack1',
        event: { type: 'app_mention', user: 'U_OWNER', channel: 'C123', text: '<@U_BOT> /status' },
      });
      const res = await f.svc.handleImCallback({
        channelId: f.channel.channel_id,
        headers: signSlack('super-sign-secret-2026', ts, body),
        rawBody: body,
        nowMs,
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.reason, 'commands-disabled');
    } finally {
      f.cleanup();
    }
  });

  it('supports Slack url_verification, DingTalk signed text, and Telegram webhook + polling commands', async () => {
    // Slack challenge + app_mention
    const s = makeFixture({ kind: NotificationChannelKind.slack, commandsEnabled: true });
    try {
      const nowMs = 1_750_000_000_000;
      const ts = Math.floor(nowMs / 1000);
      const chalBody = JSON.stringify({ type: 'url_verification', challenge: 'slack-chal-1' });
      const chal = await s.svc.handleImCallback({
        channelId: s.channel.channel_id, headers: signSlack('super-sign-secret-2026', ts, chalBody), rawBody: chalBody, nowMs,
      });
      assert.equal(chal.status, 200);
      assert.equal(chal.body.challenge, 'slack-chal-1');

      const cmdBody = JSON.stringify({
        type: 'event_callback', event_id: 'EvSlack2',
        event: { type: 'app_mention', user: 'U_OWNER', channel: 'C123', text: '<@U_BOT> /help' },
      });
      const res = await s.svc.handleImCallback({
        channelId: s.channel.channel_id, headers: signSlack('super-sign-secret-2026', ts, cmdBody), rawBody: cmdBody, nowMs,
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.command, 'help');
    } finally {
      s.cleanup();
    }

    // DingTalk webhooks do not sign request bodies -> commands_enabled MUST be rejected
    assert.throws(
      () => makeFixture({ kind: NotificationChannelKind.dingtalk, commandsEnabled: true }),
      /DingTalk webhooks do not sign request bodies/,
    );

    // Telegram long-polling text command + paused channel enforcement
    const tg = makeFixture({ kind: NotificationChannelKind.telegram, commandsEnabled: true, telegramPolling: true });
    try {
      const polled = await tg.svc.pollTelegramUpdatesOnce(tg.store.principal, tg.channel.channel_id);
      assert.equal(polled.processed, 1);
      const replyPost = tg.sentRequests.find(r => String(r.url).includes('/sendMessage'));
      assert.ok(replyPost, 'Telegram bot should send outbound text reply');
      assert.match(replyPost.body.text, /Hosts: 2\/2 ready/);

      tg.svc.pauseChannel(tg.store.principal, tg.channel.channel_id);
      await assert.rejects(
        () => tg.svc.pollTelegramUpdatesOnce(tg.store.principal, tg.channel.channel_id),
        /not enabled/,
      );
    } finally {
      tg.cleanup();
    }
  });

  it('turns commandHost errors into sanitized 200 IM replies without leaking webhook/signing secrets and rejects trailing-hyphen harness IDs', async () => {
    const f = makeFixture({ kind: NotificationChannelKind.feishu, commandsEnabled: true });
    f.commandHost.cancelRun = async () => {
      const err = new Error('run-missing failed with super-sign-secret-2026 and bot-secret-token-xyz');
      err.code = 'run-not-found';
      throw err;
    };
    try {
      const nowMs = 1_750_000_000_000;
      const body1 = JSON.stringify({
        header: { event_type: 'im.message.receive_v1', event_id: 'ev-err-1' },
        event: { sender: { sender_id: { open_id: 'ou_owner' } }, message: { message_id: 'om_err_1', content: JSON.stringify({ text: '/cancel run-missing' }) } },
      });
      const r1 = await f.svc.handleImCallback({
        channelId: f.channel.channel_id, headers: signFeishu('super-sign-secret-2026', Math.floor(nowMs / 1000), 'n-err1', body1), rawBody: body1, nowMs,
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.body.ok, false);
      assert.equal(r1.body.command, 'cancel');
      assert.match(r1.body.reply, /run-not-found/);
      assert.ok(!r1.body.reply.includes('super-sign-secret-2026'), 'must redact signingSecret');
      assert.ok(!r1.body.reply.includes('bot-secret-token-xyz'), 'must redact bot secret');

      const body2 = JSON.stringify({
        header: { event_type: 'im.message.receive_v1', event_id: 'ev-err-2' },
        event: { sender: { sender_id: { open_id: 'ou_owner' } }, message: { message_id: 'om_err_2', content: JSON.stringify({ text: '/dispatch alpha backend=harness:bad- hello' }) } },
      });
      const r2 = await f.svc.handleImCallback({
        channelId: f.channel.channel_id, headers: signFeishu('super-sign-secret-2026', Math.floor(nowMs / 1000), 'n-err2', body2), rawBody: body2, nowMs,
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.body.ok, false);
      assert.match(r2.body.reply, /Unsupported backend/);
    } finally {
      f.cleanup();
    }
  });
});
