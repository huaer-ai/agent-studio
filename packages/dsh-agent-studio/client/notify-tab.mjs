// Mobile Approval PWA, WebPush Device Subscriptions & IM Channel settings tab (Phase C · M7 + v1.1 inline secrets).
// Inlined into /agent-studio-assets/profiles-tab.mjs by assets.mjs; keep top-level names prefixed with `nt`.
import { SI_REF_RE, createSecretRefInput, siFetchCredentialStatus } from './secret-input.mjs';
import { createAssistantPanel } from './assistant-panel.mjs';

const NT_KINDS = [
  ['feishu', 'Feishu / Lark'],
  ['slack', 'Slack'],
  ['telegram', 'Telegram'],
  ['dingtalk', 'DingTalk'],
  ['webhook_notify', 'Generic Webhook'],
];

function ntEmptyChannel() {
  return {
    channel_id: null, name: '', kind: 'feishu', webhook_url: '', chat_id: '', secret_ref: '',
    callback_mode: 'pwa_link_only', signing_secret_ref: '', allowed_user_ids: '',
    high_risk_require_pwa: true, commands_enabled: false, telegram_polling: false, push_delay_sec: '10', extra_config: {},
  };
}

function ntFormFromChannel(ch) {
  const { webhook_url, chat_id, commands_enabled, telegram_polling, ...restCfg } = (ch.config && typeof ch.config === 'object') ? ch.config : {};
  return {
    channel_id: ch.channel_id, name: ch.name ?? '', kind: ch.kind ?? 'feishu',
    webhook_url: webhook_url ?? '', chat_id: chat_id ?? '', secret_ref: ch.secret_ref ?? '',
    callback_mode: ch.callback_mode ?? 'pwa_link_only', signing_secret_ref: ch.signing_secret_ref ?? '',
    allowed_user_ids: Array.isArray(ch.allowed_user_ids) ? ch.allowed_user_ids.join(', ') : '',
    high_risk_require_pwa: ch.high_risk_require_pwa !== false,
    commands_enabled: commands_enabled === true, telegram_polling: telegram_polling === true,
    push_delay_sec: String(ch.push_delay_sec ?? 10), extra_config: restCfg,
  };
}

function ntBuildChannelPayload(form) {
  const supports7B = form.kind !== 'webhook_notify';
  const callbackMode = supports7B ? form.callback_mode : 'pwa_link_only';
  const config = { ...(form.extra_config && typeof form.extra_config === 'object' ? form.extra_config : {}) };
  if (form.kind === 'telegram') {
    delete config.webhook_url;
    if (form.chat_id.trim()) config.chat_id = form.chat_id.trim(); else delete config.chat_id;
    if (callbackMode === 'interactive_callback' && form.telegram_polling === true) config.telegram_polling = true; else delete config.telegram_polling;
  } else {
    delete config.chat_id; delete config.telegram_polling;
    if (form.webhook_url.trim()) config.webhook_url = form.webhook_url.trim(); else delete config.webhook_url;
  }
  if (callbackMode === 'interactive_callback' && form.commands_enabled === true) config.commands_enabled = true; else delete config.commands_enabled;
  const allowed = form.allowed_user_ids.split(',').map(s => s.trim()).filter(Boolean);
  const payload = {
    name: form.name.trim(), kind: form.kind, config, callback_mode: callbackMode,
    high_risk_require_pwa: form.high_risk_require_pwa !== false,
    push_delay_sec: Number(form.push_delay_sec) >= 0 ? Number(form.push_delay_sec) : 10,
  };
  if (form.channel_id) payload.channel_id = form.channel_id;
  if (form.secret_ref.trim()) payload.secret_ref = form.secret_ref.trim();
  if (callbackMode === 'interactive_callback') {
    if (form.signing_secret_ref.trim()) payload.signing_secret_ref = form.signing_secret_ref.trim();
    payload.allowed_user_ids = allowed;
  }
  return payload;
}

function ntOriginUrl(path) {
  const origin = globalThis.location?.origin;
  return origin && origin !== 'null' ? `${origin}${path}` : path;
}

async function ntCopyText(text) {
  const str = String(text ?? '');
  if (!str) return false;
  const clip = globalThis.navigator?.clipboard;
  if (typeof clip?.writeText === 'function') {
    try { await clip.writeText(str); return true; } catch (err) { console.debug?.('[agent-studio] clipboard write fallback', err); }
  }
  const doc = globalThis.document;
  if (!doc?.body || typeof doc.execCommand !== 'function') return false;
  const ta = doc.createElement('textarea');
  ta.value = str;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;left:-9999px;top:0';
  doc.body.appendChild(ta);
  try {
    ta.select();
    return Boolean(doc.execCommand('copy'));
  } catch (err) {
    console.debug?.('[agent-studio] execCommand copy failed', err);
    return false;
  } finally {
    ta.remove();
  }
}

function ntEndpointHost(endpoint) {
  try { return new URL(endpoint).host; }
  catch (err) { return `${String(endpoint).slice(0, 32)} (${err.name})`; }
}

function ntBase64UrlToBytes(b64u) {
  const pad = '='.repeat((4 - (b64u.length % 4)) % 4);
  const raw = globalThis.atob((b64u + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, ch => ch.charCodeAt(0));
}

export function createNotifyTab({ React, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;

  const SecretRefInput = createSecretRefInput({ React, call, Button });
  const AssistantPanel = createAssistantPanel({ React, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead });

  function ChannelForm({ t, initial, busy, onCancel, onSubmit }) {
    const [form, setForm] = useState(() => initial ? ntFormFromChannel(initial) : ntEmptyChannel());
    const [secretVal, setSecretVal] = useState('');
    const [signingVal, setSigningVal] = useState('');
    const [credMap, setCredMap] = useState({});
    const set = (k, v) => setForm(prev => ({ ...prev, [k]: v }));
    const supports7B = form.kind !== 'webhook_notify';
    const is7B = supports7B && form.callback_mode === 'interactive_callback';
    const isTgPolling = form.kind === 'telegram' && is7B && form.telegram_polling === true;
    const defaultTokenRef = `AGENT_STUDIO_${String(form.kind || 'IM').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;
    const defaultSignRef = `AGENT_STUDIO_${String(form.kind || 'IM').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_SIGN_KEY`;
    const effSecretRef = form.secret_ref.trim() || (secretVal.trim() ? defaultTokenRef : '');
    const effSigningRef = form.signing_secret_ref.trim() || (signingVal.trim() ? defaultSignRef : '');
    const allowedCount = form.allowed_user_ids.split(',').map(s => s.trim()).filter(Boolean).length;
    const canSave = Boolean(form.name.trim())
      && (!is7B || ((Boolean(effSigningRef) || isTgPolling) && allowedCount > 0));

    useEffect(() => {
      const refs = [form.secret_ref.trim() || defaultTokenRef, is7B ? (form.signing_secret_ref.trim() || defaultSignRef) : ''].filter(r => SI_REF_RE.test(r));
      if (!refs.length) return undefined;
      let alive = true;
      void siFetchCredentialStatus(call, refs).then(m => { if (alive) setCredMap(prev => ({ ...prev, ...m })); });
      return () => { alive = false; };
    }, [form.kind, form.secret_ref, form.signing_secret_ref, is7B]);

    const handleFormSubmit = event => {
      event.preventDefault();
      if (!canSave) return;
      const nextForm = {
        ...form,
        ...(secretVal.trim() && !form.secret_ref.trim() ? { secret_ref: defaultTokenRef } : {}),
        ...(is7B && signingVal.trim() && !form.signing_secret_ref.trim() ? { signing_secret_ref: defaultSignRef } : {}),
      };
      const secrets = [];
      if (secretVal.trim() && nextForm.secret_ref.trim()) secrets.push({ ref: nextForm.secret_ref.trim(), value: secretVal.trim() });
      if (is7B && signingVal.trim() && nextForm.signing_secret_ref.trim()) secrets.push({ ref: nextForm.signing_secret_ref.trim(), value: signingVal.trim() });
      return onSubmit(ntBuildChannelPayload(nextForm), secrets);
    };

    return h('form', {
      className: 'as-card',
      'data-testid': 'notify-channel-form',
      onSubmit: handleFormSubmit,
    },
      h('div', { className: 'as-section-head' },
        h('h3', null, form.channel_id ? t.notifyEditChannel : t.notifyNewChannel),
        h('span', { className: 'as-grow' }),
        h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: onCancel, testId: 'notify-form-cancel' })),
      h('div', { className: 'as-form' },
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.notifyChannelName },
            h(TextInput, { value: form.name, onChange: v => set('name', v), placeholder: 'owner-feishu', testId: 'notify-channel-name' })),
          h(Field, { label: t.notifyChannelKind },
            h('select', { className: 'as-input', value: form.kind, 'data-testid': 'notify-channel-kind', onChange: e => set('kind', e.target.value) },
              ...NT_KINDS.map(([v, label]) => h('option', { key: v, value: v }, t.notifyKinds?.[v] ?? label))))),
        form.kind === 'telegram'
          ? h(Field, { label: t.notifyTelegramChat, wide: true },
            h(TextInput, { value: form.chat_id, onChange: v => set('chat_id', v), placeholder: '123456789', mono: true, testId: 'notify-chat-id' }))
          : h(Field, { label: t.notifyWebhookUrl, wide: true },
            h(TextInput, { value: form.webhook_url, onChange: v => set('webhook_url', v), type: 'password', placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...', mono: true, testId: 'notify-webhook-url' })),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.notifySecretRef },
            h(TextInput, { value: form.secret_ref, onChange: v => set('secret_ref', v.toUpperCase()), placeholder: defaultTokenRef, mono: true, testId: 'notify-secret-ref' })),
          h(Field, { label: t.notifyPushDelay },
            h(TextInput, { value: form.push_delay_sec, onChange: v => set('push_delay_sec', v), testId: 'notify-push-delay' })),
          h('div', { className: 'as-wide' }, h(SecretRefInput, {
            t, compact: true, disabled: busy !== null,
            label: t.ntSecretValue ?? 'Bot token / webhook secret value',
            refName: form.secret_ref, defaultRef: defaultTokenRef,
            value: secretVal, onChangeValue: setSecretVal,
            configured: credMap[form.secret_ref.trim() || defaultTokenRef]?.configured === true,
            onSaved: r => setCredMap(prev => ({ ...prev, [r]: { configured: true, writable: true } })),
            testIdPrefix: 'notify-inline-secret',
          }))),
        h(Field, { label: t.notifyCallbackMode, wide: true },
          h('select', { className: 'as-input', value: supports7B ? form.callback_mode : 'pwa_link_only', 'data-testid': 'notify-callback-mode', onChange: e => set('callback_mode', e.target.value) },
            h('option', { value: 'pwa_link_only' }, t.notifyMode7A),
            supports7B ? h('option', { value: 'interactive_callback' }, t.notifyMode7B) : null)),
        is7B && form.kind === 'telegram' ? h('label', { className: 'as-row as-wide', style: { gap: '8px' } },
          h('input', { type: 'checkbox', checked: form.telegram_polling, 'data-testid': 'notify-telegram-polling', onChange: e => set('telegram_polling', e.target.checked) }),
          h('span', null, t.notifyTelegramPolling ?? 'Use outbound Telegram polling (getUpdates — no inbound HTTPS webhook required)')) : null,
        is7B ? h('div', { className: 'as-grid-2' },
          h(Field, { label: t.notifySigningRef },
            h(TextInput, { value: form.signing_secret_ref, onChange: v => set('signing_secret_ref', v.toUpperCase()), placeholder: defaultSignRef, mono: true, testId: 'notify-signing-ref' })),
          h(Field, { label: t.notifyAllowedUsers },
            h(TextInput, { value: form.allowed_user_ids, onChange: v => set('allowed_user_ids', v), placeholder: 'ou_owner', mono: true, testId: 'notify-allowed-users' })),
          h('div', { className: 'as-wide' }, h(SecretRefInput, {
            t, compact: true, disabled: busy !== null,
            label: t.ntSigningSecretValue ?? 'Callback signing key value',
            refName: form.signing_secret_ref, defaultRef: defaultSignRef,
            value: signingVal, onChangeValue: setSigningVal,
            configured: credMap[form.signing_secret_ref.trim() || defaultSignRef]?.configured === true,
            onSaved: r => setCredMap(prev => ({ ...prev, [r]: { configured: true, writable: true } })),
            testIdPrefix: 'notify-inline-signing',
          }))) : null,
        is7B ? h('label', { className: 'as-row as-wide', style: { gap: '8px' } },
          h('input', { type: 'checkbox', checked: form.high_risk_require_pwa, 'data-testid': 'notify-high-risk-pwa', onChange: e => set('high_risk_require_pwa', e.target.checked) }),
          h('span', null, t.notifyHighRiskPwa)) : null,
        is7B ? h('label', { className: 'as-row as-wide', style: { gap: '8px' } },
          h('input', { type: 'checkbox', checked: form.commands_enabled, 'data-testid': 'notify-commands-enabled', onChange: e => set('commands_enabled', e.target.checked) }),
          h('span', null, t.notifyCommandsEnabled)) : null,
        !canSave ? h('div', { className: 'as-muted as-wide', style: { fontSize: '12px' }, role: 'status', 'data-testid': 'notify-form-missing' },
          !form.name.trim()
            ? (t.notifyMissingName ?? 'Enter a channel name to save.')
            : (t.notifyMissing7B ?? 'Mode 7B requires a signing key ref and at least one allowed operator user ID.')) : null,
        h('div', { className: 'as-actions as-wide' },
          h(Button, { label: t.save, variant: 'primary', submit: true, disabled: busy !== null || !canSave, testId: 'notify-channel-save' }))));
  }

  return function NotifyTab({ t, run, busy, go, intent, consumeIntent, eventTick = 0, onOpenAssistant }) {
    const [subView, setSubView] = useState(() => (intent?.view === 'assistant' ? 'assistant' : 'mobile'));
    const [subs, setSubs] = useState([]);
    const [channels, setChannels] = useState([]);
    const [vapidKey, setVapidKey] = useState(null);
    const [loaded, setLoaded] = useState(false);
    const [localError, setLocalError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [editing, setEditing] = useState(null);
    const [copiedId, setCopiedId] = useState(null);
    const [confirmId, setConfirmId] = useState(null);
    const alive = useRef(true);
    const seqRef = useRef(0);
    const ctrlRef = useRef(null);

    const refresh = useCallback(async () => {
      ctrlRef.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      ctrlRef.current = ctrl;
      const seq = ++seqRef.current;
      try {
        const [pushList, chanList, vapid] = await Promise.all([
          call('notify.push.list', {}, { signal: ctrl?.signal ?? null }),
          call('notify.channel.list', {}, { signal: ctrl?.signal ?? null }),
          call('notify.vapid_public_key', {}, { signal: ctrl?.signal ?? null }),
        ]);
        if (alive.current && seqRef.current === seq) {
          setSubs(Array.isArray(pushList) ? pushList : []);
          setChannels(Array.isArray(chanList) ? chanList : []);
          setVapidKey(vapid?.public_key ?? null);
          setLoaded(true);
          setLocalError(null);
        }
      } catch (err) {
        if (alive.current && seqRef.current === seq && err?.code !== 'aborted') {
          setLoaded(true);
          setLocalError(err);
        }
      }
    }, []);

    useEffect(() => {
      if (!intent) return;
      if (intent.view === 'assistant' || intent.view === 'mobile') setSubView(intent.view);
      consumeIntent?.();
    }, [intent]);

    useEffect(() => {
      alive.current = true;
      refresh();
      return () => { alive.current = false; ctrlRef.current?.abort(); };
    }, [refresh]);

    const copyUrl = async (id, path) => {
      const full = ntOriginUrl(path);
      const ok = await ntCopyText(full);
      if (ok) {
        setCopiedId(id);
        setTimeout(() => { if (alive.current) setCopiedId(c => (c === id ? null : c)); }, 1500);
      } else {
        setNotice(`${t.copyManually} (${full})`);
      }
    };

    const waitForActiveSw = async (reg, timeoutMs = 10_000) => {
      if (reg?.active?.state === 'activated') return reg;
      const sw = reg?.installing || reg?.waiting || reg?.active;
      if (!sw || typeof sw.addEventListener !== 'function') return reg;
      await new Promise((resolve, reject) => {
        let settled = false;
        const done = err => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sw.removeEventListener?.('statechange', onState);
          if (err) reject(err); else resolve();
        };
        const onState = () => {
          if (sw.state === 'activated') done(null);
          else if (sw.state === 'redundant') done(new Error('Service worker failed to activate'));
        };
        const timer = setTimeout(() => done(Object.assign(new Error('Service worker activation timed out'), { code: 'sw-activation-timeout' })), timeoutMs);
        timer.unref?.();
        sw.addEventListener('statechange', onState);
        onState();
      });
      return reg;
    };

    const subscribeThisBrowser = () => run('notify-webpush-subscribe', async () => {
      const nav = globalThis.navigator;
      if (!nav?.serviceWorker || !globalThis.PushManager || !globalThis.Notification || !vapidKey) {
        throw Object.assign(new Error(t.notifyPushUnsupported), { code: 'webpush-unsupported' });
      }
      const reg = await waitForActiveSw(await nav.serviceWorker.register('/agent-studio-mobile/sw.js', { scope: '/agent-studio-mobile/' }));
      const perm = await globalThis.Notification.requestPermission();
      if (perm !== 'granted') throw Object.assign(new Error('Notification permission denied'), { code: 'permission-denied' });
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: ntBase64UrlToBytes(vapidKey) });
      const json = sub?.toJSON?.() ?? {};
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw Object.assign(new Error('Browser returned incomplete PushSubscription keys'), { code: 'webpush-incomplete' });
      }
      await call('notify.push.subscribe', {
        endpoint: json.endpoint,
        p256dh: json.keys.p256dh,
        auth_secret: json.keys.auth,
        label: nav.platform || 'Browser',
      });
      setNotice(t.notifyPushSubscribed);
      await refresh();
    });

    const pwaUrl = ntOriginUrl('/agent-studio-mobile/');
    const subSwitch = h('div', { className: 'as-seg' },
      h(Button, { label: `📱 ${t.ntSubMobile ?? t.notify}`, small: true, pressed: subView === 'mobile', onClick: () => setSubView('mobile'), testId: 'nt-sub-mobile' }),
      h(Button, { label: `🧠 ${t.ntSubAssistant ?? 'Assistant · Digest & Memory'}`, small: true, pressed: subView === 'assistant', onClick: () => setSubView('assistant'), testId: 'nt-sub-assistant' }));
    if (subView === 'assistant') {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' }, 'data-testid': 'notify-tab' },
        subSwitch, h(AssistantPanel, { t, run, busy, eventTick, onOpenAssistant, onOpenWorkflows: () => go?.('autopilot', { view: 'workflows' }) }));
    }

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' }, 'data-testid': 'notify-tab' },
      subSwitch,
      h(SectionHead, { title: t.notify },
        h(Button, { label: t.refresh, small: true, variant: 'ghost', disabled: busy !== null, onClick: refresh, testId: 'notify-refresh' })),
      h('div', { className: 'as-muted' }, t.notifyHint),
      localError ? h(Problem, { t, error: localError, testId: 'notify-error', className: 'as-banner' }) : null,
      notice ? h('div', { className: 'as-note', role: 'status', 'data-testid': 'notify-notice' }, notice) : null,

      // Mobile PWA card
      h('div', { className: 'as-card', 'data-testid': 'notify-pwa-card' },
        h('div', { className: 'as-row' },
          h('strong', null, t.notifyMobileTitle),
          h('span', { className: 'as-grow' }),
          h('a', { href: '/agent-studio-mobile/', target: '_blank', rel: 'noopener noreferrer', className: 'as-btn as-btn-primary as-btn-small', 'data-testid': 'notify-open-pwa' }, t.notifyOpenPwa),
          h(Button, { label: copiedId === 'pwa' ? t.copied : t.notifyCopyPwaUrl, small: true, variant: 'ghost', onClick: () => copyUrl('pwa', '/agent-studio-mobile/'), testId: 'notify-copy-pwa' }),
          h(Button, {
            label: busy === 'notify-webpush-subscribe' ? t.notifySubscribing : t.notifyEnableThisBrowser,
            small: true, disabled: busy !== null || !vapidKey, onClick: subscribeThisBrowser, testId: 'notify-subscribe-browser',
          })),
        h('div', { className: 'as-muted', style: { marginTop: '6px' } }, t.notifyMobileDesc),
        h('div', { className: 'as-mono as-muted', style: { marginTop: '4px' } }, pwaUrl)),

      // Push subscriptions
      h(SectionHead, { title: t.notifyPushTitle, count: subs.length }),
      loaded && subs.length === 0 ? h(Empty, { text: t.notifyNoPush }) : null,
      ...subs.map(sub => {
        const confirming = confirmId === `push:${sub.sub_id}`;
        return h('div', { key: sub.sub_id, className: 'as-card', 'data-testid': 'notify-push-row', 'data-sub-id': sub.sub_id },
          h('div', { className: 'as-row' },
            h('strong', null, sub.label || sub.sub_id),
            h(Badge, { state: sub.state, label: t.apStates?.[sub.state] ?? t.state?.[sub.state] ?? sub.state }),
            h('code', { className: 'as-mono as-muted' }, ntEndpointHost(sub.endpoint)),
            h('span', { className: 'as-grow' }),
            h(Button, {
              label: t.notifySendTest, small: true, disabled: busy !== null, testId: `notify-push-test-${sub.sub_id}`,
              onClick: () => run(`notify-push-test:${sub.sub_id}`, async () => {
                await call('notify.push.test', { sub_id: sub.sub_id });
                setNotice(t.notifyTestSent);
              }),
            }),
            !confirming
              ? h(Button, {
                  label: t.notifyRevoke, small: true, variant: 'danger', disabled: busy !== null, testId: `notify-push-revoke-${sub.sub_id}`,
                  onClick: () => setConfirmId(`push:${sub.sub_id}`),
                })
              : h(React.Fragment, null,
                  h(Button, {
                    label: t.notifyConfirmRevokeBtn ?? 'Confirm revoke', small: true, variant: 'danger', disabled: busy !== null, testId: `notify-push-revoke-confirm-${sub.sub_id}`,
                    onClick: () => {
                      setConfirmId(null);
                      return run(`notify-push-revoke:${sub.sub_id}`, async () => {
                        await call('notify.push.unsubscribe', { sub_id: sub.sub_id });
                        await refresh();
                      });
                    },
                  }),
                  h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmId(null), testId: `notify-push-revoke-cancel-${sub.sub_id}` }))));
      }),

      // IM channels
      h(SectionHead, { title: t.notifyChannelsTitle, count: channels.length },
        h(Button, { label: t.notifyNewChannel, small: true, variant: 'primary', disabled: busy !== null, onClick: () => setEditing('new'), testId: 'notify-new-channel' })),
      editing ? h(ChannelForm, {
        key: editing === 'new' ? 'new' : (editing?.channel_id ?? 'new'),
        t, initial: editing === 'new' ? null : editing, busy,
        onCancel: () => setEditing(null),
        onSubmit: (payload, secrets = []) => run('notify-channel-save', async () => {
          for (const s of secrets) if (s.ref && s.value) await call('credential.set', { ref: s.ref, value: s.value });
          const method = payload.channel_id ? 'notify.channel.update' : 'notify.channel.create';
          await call(method, payload);
          setEditing(null);
          await refresh();
        }),
      }) : null,
      loaded && channels.length === 0 && !editing ? h(Empty, { text: t.notifyNoChannels }) : null,
      ...channels.map(ch => {
        const isPaused = ch.state === 'paused';
        const confirming = confirmId === `ch:${ch.channel_id}`;
        const cbPath = `/agent-studio/im-callback/${ch.channel_id}`;
        return h('div', { key: ch.channel_id, className: 'as-card', 'data-testid': 'notify-channel-row', 'data-channel-id': ch.channel_id },
          h('div', { className: 'as-row' },
            h('strong', null, ch.name),
            h(Badge, { state: ch.state, label: t.apStates?.[ch.state] ?? t.state?.[ch.state] ?? ch.state }),
            h('span', { className: 'as-chip' }, t.notifyKinds?.[ch.kind] ?? ch.kind),
            h('span', { className: 'as-chip' }, ch.callback_mode === 'interactive_callback'
              ? (ch.config?.commands_enabled ? (t.notifyModeChip7BCmd ?? 'Mode 7B + Cmd') : (t.notifyModeChip7B ?? 'Mode 7B'))
              : (t.notifyModeChip7A ?? 'Mode 7A')),
            h('span', { className: 'as-grow' }),
            h(Button, {
              label: t.notifySendTest, small: true, disabled: busy !== null || isPaused, testId: `notify-channel-test-${ch.channel_id}`,
              onClick: () => run(`notify-channel-test:${ch.channel_id}`, async () => {
                await call('notify.channel.test', { channel_id: ch.channel_id });
                setNotice(t.notifyTestSent);
              }),
            }),
            h(Button, {
              label: isPaused ? t.autopilotResume : t.autopilotPause, small: true, disabled: busy !== null, testId: `notify-channel-toggle-${ch.channel_id}`,
              onClick: () => run(`notify-channel-toggle:${ch.channel_id}`, async () => {
                await call(isPaused ? 'notify.channel.resume' : 'notify.channel.pause', { channel_id: ch.channel_id });
                await refresh();
              }),
            }),
            h(Button, { label: t.edit, small: true, variant: 'ghost', disabled: busy !== null, onClick: () => setEditing(ch), testId: `notify-channel-edit-${ch.channel_id}` }),
            !confirming
              ? h(Button, {
                  label: t.remove, small: true, variant: 'danger', disabled: busy !== null, testId: `notify-channel-remove-${ch.channel_id}`,
                  onClick: () => setConfirmId(`ch:${ch.channel_id}`),
                })
              : h(React.Fragment, null,
                  h(Button, {
                    label: t.notifyConfirmRemoveBtn ?? 'Confirm remove', small: true, variant: 'danger', disabled: busy !== null, testId: `notify-channel-remove-confirm-${ch.channel_id}`,
                    onClick: () => {
                      setConfirmId(null);
                      return run(`notify-channel-remove:${ch.channel_id}`, async () => {
                        await call('notify.channel.remove', { channel_id: ch.channel_id });
                        await refresh();
                      });
                    },
                  }),
                  h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmId(null), testId: `notify-channel-remove-cancel-${ch.channel_id}` }))),
          ch.callback_mode === 'interactive_callback' ? h('div', { className: 'as-row', style: { marginTop: '6px', gap: '8px', alignItems: 'center' } },
            h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t.notifyCallbackUrl}:`),
            h('code', { className: 'as-mono as-grow', style: { minWidth: '180px', wordBreak: 'break-all', fontSize: '12px' } }, ntOriginUrl(cbPath)),
            h(Button, { label: copiedId === ch.channel_id ? t.copied : t.autopilotCopyUrl, small: true, variant: 'ghost', onClick: () => copyUrl(ch.channel_id, cbPath), testId: `notify-channel-copy-cb-${ch.channel_id}` })) : null);
      }));
  };
}
