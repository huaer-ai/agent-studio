// Owner RPC dispatcher for Phase C · M7 Mobile Approval (WebPush PWA & IM Channels).
import { StudioError, fields, requireThat, text } from '../store.mjs';

const CHANNEL_FIELDS = [
  'kind', 'name', 'config', 'secret_ref', 'signing_secret_ref',
  'allowed_user_ids', 'callback_mode', 'high_risk_require_pwa', 'push_delay_sec', 'paused',
];

export async function dispatchNotifyRpc(method, input, _signal, principal, { notify }) {
  requireThat(Boolean(notify), 'notify-unavailable', 'mobile notification service is not enabled');
  switch (method) {
    case 'notify.vapid_public_key':
      fields(input, []);
      return notify.getVapidPublicKey();
    case 'notify.push.subscribe':
      fields(input, ['endpoint', 'p256dh', 'auth_secret', 'label', 'user_agent'], ['endpoint', 'p256dh', 'auth_secret']);
      return notify.subscribePush(principal, input);
    case 'notify.push.unsubscribe':
      fields(input, ['sub_id'], ['sub_id']);
      return notify.unsubscribePush(principal, text(input.sub_id, 'sub_id'));
    case 'notify.push.list':
      fields(input, []);
      return notify.listPushSubscriptions(principal);
    case 'notify.push.test':
      fields(input, ['sub_id'], ['sub_id']);
      return notify.testPush(principal, text(input.sub_id, 'sub_id'));
    case 'notify.channel.create':
      fields(input, CHANNEL_FIELDS, ['kind', 'name']);
      return notify.createChannel(principal, input);
    case 'notify.channel.update':
      fields(input, ['channel_id', ...CHANNEL_FIELDS], ['channel_id']);
      return notify.updateChannel(principal, text(input.channel_id, 'channel_id'), input);
    case 'notify.channel.list':
      fields(input, []);
      return notify.listChannels(principal);
    case 'notify.channel.test':
      fields(input, ['channel_id'], ['channel_id']);
      return notify.testChannel(principal, text(input.channel_id, 'channel_id'));
    case 'notify.channel.pause':
      fields(input, ['channel_id'], ['channel_id']);
      return notify.pauseChannel(principal, text(input.channel_id, 'channel_id'));
    case 'notify.channel.resume':
      fields(input, ['channel_id'], ['channel_id']);
      return notify.resumeChannel(principal, text(input.channel_id, 'channel_id'));
    case 'notify.channel.remove':
      fields(input, ['channel_id'], ['channel_id']);
      return notify.removeChannel(principal, text(input.channel_id, 'channel_id'));
    default:
      throw new StudioError('unknown-method', `unknown notify RPC method: ${method}`);
  }
}
