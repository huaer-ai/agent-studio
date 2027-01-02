// Owner-only native mobile chat & pairing RPC bridge (`session.chat.{history,send,cancel}`, `mobile.pair.info`; Q22).
// Bridges authenticated mobile clients to DSH 0.4 `sessionController` without forking DSH core or exposing agent-callable prompt injection.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { readSessionTitles } from './attention-inbox.mjs';
import { inspectSession } from './session-inspect.mjs';
import { encodeQrMatrix } from './qr-encoder.mjs';
import { generateWorkspaceReviewGuide } from './pr-review-guide.mjs';
import { handleAvailableModels, handleSessionFork } from './mobile-session-fork.mjs';
import { listAccessChannels, normalizeChannelOrigin, pickAltOrigins, saveAccessChannels } from './mobile-channels.mjs';

export const MOBILE_CHAT_RPC_METHODS = Object.freeze([
  'session.chat.history',
  'session.chat.send',
  'session.chat.cancel',
  'session.chat.image',
  'session.fork',
  'session.models.available',
  'mobile.pair.info',
  'mobile.channels.list',
  'mobile.channels.save',
  'pr.review_guide',
]);

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_PROMPT_CHARS = 16_000;
const MAX_IMAGES = 4;
const MAX_IMAGE_B64_CHARS = 5_600_000; // ~4.2 MiB decoded ceiling per image
const MAX_HISTORY_MESSAGES = 80;
const MAX_MSG_TEXT_CHARS = 12_000;
const MAX_TOOL_TEXT_CHARS = 1_600;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const clip = (value, max) => {
  const s = String(value ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

function extractContentParts(raw, maxText = MAX_MSG_TEXT_CHARS) {
  if (typeof raw === 'string') return { text: clip(raw, maxText), reasoning: '', images: [], toolCalls: [] };
  if (!Array.isArray(raw)) return { text: '', reasoning: '', images: [], toolCalls: [] };
  const textChunks = [];
  const reasoningChunks = [];
  const images = [];
  const toolCalls = [];
  for (const part of raw) {
    if (!part || typeof part !== 'object') continue;
    const type = String(part.type ?? '');
    if (type === 'text' && typeof part.text === 'string') {
      textChunks.push(part.text);
    } else if ((type === 'reasoning' || type === 'thinking') && typeof (part.text ?? part.reasoning ?? part.thinking) === 'string') {
      reasoningChunks.push(part.text ?? part.reasoning ?? part.thinking);
    } else if (type === 'image') {
      const ref = part.attachment && typeof part.attachment === 'object' ? part.attachment : part;
      const attId = typeof ref.attachmentId === 'string' ? ref.attachmentId : (typeof ref.attachment_id === 'string' ? ref.attachment_id : '');
      images.push({
        index: images.length,
        name: typeof ref.name === 'string' ? ref.name : 'image',
        media_type: typeof ref.mediaType === 'string' ? ref.mediaType : (typeof ref.media_type === 'string' ? ref.media_type : 'image/png'),
        ...(attId ? { attachment_id: attId } : {}),
      });
    } else if (type === 'tool-call' || type === 'tool_use' || type === 'toolCall') {
      const name = String(part.toolName ?? part.name ?? 'tool');
      toolCalls.push(name);
    }
  }
  return {
    text: clip(textChunks.join('\n').trim(), maxText),
    reasoning: clip(reasoningChunks.join('\n').trim(), MAX_TOOL_TEXT_CHARS * 2),
    images,
    toolCalls,
  };
}

export function normalizeHistoryRecords(records = []) {
  const out = [];
  for (const rec of (Array.isArray(records) ? records : [])) {
    if (!rec || typeof rec !== 'object') continue;
    const type = String(rec.type ?? '');
    const seq = Number.isInteger(rec.seq) ? rec.seq : 0;
    const ts = Number.isFinite(rec.time) ? rec.time : 0;
    const data = rec.data && typeof rec.data === 'object' ? rec.data : {};

    if (type === 'user/message') {
      const msg = data.message && typeof data.message === 'object' ? data.message : data;
      const { text: body, images } = extractContentParts(msg.content ?? msg.text ?? '');
      if (!body && images.length === 0) continue;
      out.push({
        seq, role: 'user', text: body,
        ...(images.length > 0 ? { images } : {}),
        timestamp_ms: ts,
      });
    } else if (type === 'assistant/message') {
      const msg = data.message && typeof data.message === 'object' ? data.message : data;
      const { text: body, reasoning, toolCalls } = extractContentParts(msg.content ?? msg.text ?? '');
      if (!body && !reasoning && toolCalls.length === 0) continue;
      out.push({
        seq, role: 'assistant', text: body,
        ...(reasoning ? { reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls.slice(0, 12) } : {}),
        ...(data.interrupted === true ? { interrupted: true } : {}),
        timestamp_ms: ts,
      });
    } else if (type === 'tool/result') {
      const msg = data.message && typeof data.message === 'object' ? data.message : data;
      const toolName = String(msg.toolName ?? msg.name ?? 'tool');
      const { text: body } = extractContentParts(msg.content ?? '', MAX_TOOL_TEXT_CHARS);
      out.push({
        seq, role: 'tool', tool_name: toolName,
        tool_is_error: Boolean(msg.isError || data.error),
        text: body || (data.error?.reason ? clip(data.error.reason, MAX_TOOL_TEXT_CHARS) : ''),
        timestamp_ms: ts,
      });
    }
  }
  return out;
}

function getSessionController(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
}

function matchesImageMagic(mediaType, b64) {
  const head = Buffer.from(b64.slice(0, 24), 'base64');
  if (mediaType === 'image/png') return head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  if (mediaType === 'image/jpeg') return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  if (mediaType === 'image/gif') return head.length >= 4 && head.subarray(0, 4).toString('ascii') === 'GIF8';
  if (mediaType === 'image/webp') return head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

function validatePromptImages(rawImages) {
  if (rawImages === undefined || rawImages === null) return [];
  requireThat(Array.isArray(rawImages), 'invalid-input', 'images must be an array');
  requireThat(rawImages.length <= MAX_IMAGES, 'invalid-input', `at most ${MAX_IMAGES} images are allowed per message`);
  const parts = [];
  for (let i = 0; i < rawImages.length; i += 1) {
    const item = rawImages[i];
    requireThat(item && typeof item === 'object' && !Array.isArray(item), 'invalid-input', `images[${i}] must be an object`);
    const mediaType = String(item.media_type ?? item.mediaType ?? '').trim().toLowerCase();
    requireThat(ALLOWED_IMAGE_MIMES.has(mediaType), 'invalid-input', `unsupported image media_type: ${mediaType || '(empty)'}`);
    const data = String(item.data_base64 ?? item.data ?? '').replace(/\s+/g, '');
    requireThat(data.length > 0 && data.length <= MAX_IMAGE_B64_CHARS, 'invalid-input', `images[${i}] payload size out of bounds`);
    requireThat(data.length % 4 === 0 && BASE64_RE.test(data), 'invalid-input', `images[${i}] must be valid base64`);
    requireThat(matchesImageMagic(mediaType, data), 'invalid-input', `images[${i}] payload does not match declared ${mediaType} header`);
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 120) : `mobile-image-${i + 1}`;
    parts.push({ type: 'image', mediaType, data, name });
  }
  return parts;
}

export async function dispatchMobileChatRpc(method, input, signal, principal, deps = {}) {
  const { ctx, via = null } = deps;
  const serverActor = (via === 'orchestrator' || via === 'mcp') ? 'assistant_action' : 'owner';
  const requireOwner = op => {
    requireThat(serverActor === 'owner', 'owner-only-governance', `${op} requires direct human owner confirmation (cannot be invoked via ${via || 'agent'})`);
  };

  if (method === 'session.chat.history') {
    requireOwner('session.chat.history');
    fields(input ?? {}, ['session_id', 'before_seq', 'max_messages'], ['session_id']);
    const sessionId = text(input.session_id, 'session_id', 160);
    const beforeSeq = input.before_seq === undefined || input.before_seq === null ? undefined : Number(input.before_seq);
    if (beforeSeq !== undefined) {
      requireThat(Number.isInteger(beforeSeq) && beforeSeq >= 0, 'invalid-input', 'before_seq must be a non-negative integer');
    }
    const maxMessages = Math.max(1, Math.min(MAX_HISTORY_MESSAGES, Number(input.max_messages) || 40));
    const controller = getSessionController(ctx);
    const titles = await readSessionTitles([sessionId], ctx).catch(() => new Map());
    let running = false;
    if (controller && typeof controller.state === 'function') {
      try {
        const st = await controller.state({ sessionId });
        running = Boolean(st?.running);
      } catch { running = false; }
    } else {
      const liveAgent = ctx?.agents?.get?.(sessionId);
      running = Boolean(liveAgent?.running || liveAgent?.isRunning);
    }

    if (controller && typeof controller.events === 'function') {
      const page = await controller.events({
        address: { kind: 'session', sessionId },
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        maxMessages,
      }, signal);
      const messages = normalizeHistoryRecords(page?.records ?? []);
      const firstSeq = messages.length > 0 ? messages[0].seq : null;
      return {
        session_id: sessionId,
        title: titles.get(sessionId) ?? '',
        running,
        cursor: Number.isInteger(page?.cursor) ? page.cursor : 0,
        has_more: Boolean(page?.hasMore),
        ...(firstSeq !== null && page?.hasMore ? { next_before_seq: firstSeq } : {}),
        messages,
      };
    }

    // Fallback for test/headless environments without DSH sessionController.events: derive digest from Studio run history.
    const inspected = await inspectSession(principal, { session_id: sessionId, limit: Math.min(10, maxMessages) }, deps);
    const messages = [];
    let seq = 1;
    for (const run of [...(inspected.runs ?? [])].reverse()) {
      if (run.task) messages.push({ seq: seq++, role: 'user', text: run.task, timestamp_ms: Date.parse(run.started_at || '') || 0 });
      if (run.last_text) messages.push({ seq: seq++, role: 'assistant', text: run.last_text, timestamp_ms: Date.parse(run.finished_at || run.started_at || '') || 0 });
    }
    return {
      session_id: sessionId,
      title: inspected.title || titles.get(sessionId) || '',
      running,
      cursor: seq - 1,
      has_more: false,
      messages,
      fallback: true,
    };
  }

  if (method === 'session.chat.send') {
    requireOwner('session.chat.send');
    fields(input ?? {}, ['session_id', 'text', 'images', 'mode', 'client_time_zone', 'request_id'], ['session_id']);
    const sessionId = text(input.session_id, 'session_id', 160);
    const promptText = input.text === undefined || input.text === null ? '' : String(input.text).trim();
    requireThat(promptText.length <= MAX_PROMPT_CHARS, 'invalid-input', `text exceeds ${MAX_PROMPT_CHARS} characters`);
    const imageParts = validatePromptImages(input.images);
    requireThat(promptText.length > 0 || imageParts.length > 0, 'invalid-input', 'text or at least one image is required');
    const mode = input.mode === undefined ? 'queue' : String(input.mode);
    requireThat(mode === 'queue' || mode === 'steer', 'invalid-input', 'mode must be "queue" or "steer"');
    const requestId = input.request_id ? text(input.request_id, 'request_id', 120) : `mob-${randomUUID().replace(/-/g, '')}`;
    const clientTimeZone = input.client_time_zone ? text(input.client_time_zone, 'client_time_zone', 80) : undefined;

    const controller = getSessionController(ctx);
    requireThat(Boolean(controller && typeof controller.prompt === 'function'), 'session-controller-unavailable', 'DSH sessionController.prompt is unavailable');

    const content = [
      ...(promptText ? [{ type: 'text', text: promptText }] : []),
      ...imageParts,
    ];
    await controller.prompt({
      requestId,
      sessionId,
      mode,
      content,
      ...(clientTimeZone ? { clientTimeZone } : {}),
    }, signal);

    return {
      accepted: true,
      session_id: sessionId,
      request_id: requestId,
      mode,
      image_count: imageParts.length,
    };
  }

  if (method === 'session.chat.cancel') {
    requireOwner('session.chat.cancel');
    fields(input ?? {}, ['session_id'], ['session_id']);
    const sessionId = text(input.session_id, 'session_id', 160);
    const controller = getSessionController(ctx);
    requireThat(Boolean(controller && typeof controller.cancel === 'function'), 'session-controller-unavailable', 'DSH sessionController.cancel is unavailable');
    await controller.cancel({ sessionId });
    return { cancelled: true, session_id: sessionId };
  }

  if (method === 'session.chat.image') {
    requireOwner('session.chat.image');
    fields(input ?? {}, ['session_id', 'seq', 'index'], ['session_id', 'seq']);
    const sessionId = text(input.session_id, 'session_id', 160);
    const targetSeq = Number(input.seq);
    requireThat(Number.isInteger(targetSeq) && targetSeq > 0, 'invalid-input', 'seq must be a positive integer');
    const imgIdx = input.index === undefined ? 0 : Number(input.index);
    requireThat(Number.isInteger(imgIdx) && imgIdx >= 0 && imgIdx < 16, 'invalid-input', 'index must be 0..15');
    const controller = getSessionController(ctx);
    requireThat(Boolean(controller && typeof controller.events === 'function'), 'session-controller-unavailable', 'DSH sessionController.events is unavailable');
    const page = await controller.events({
      address: { kind: 'session', sessionId },
      beforeSeq: targetSeq + 1,
      maxMessages: 6,
    }, signal);
    const record = (page?.records ?? []).find(r => Number.isInteger(r?.seq) && r.seq === targetSeq);
    requireThat(Boolean(record), 'not-found', `chat record seq=${targetSeq} not found`);
    const dataObj = record.data && typeof record.data === 'object' ? record.data : {};
    const msgObj = dataObj.message && typeof dataObj.message === 'object' ? dataObj.message : dataObj;
    const rawParts = Array.isArray(msgObj.content) ? msgObj.content : [];
    const imgParts = rawParts.filter(p => p && typeof p === 'object' && p.type === 'image');
    const part = imgParts[imgIdx];
    requireThat(Boolean(part), 'not-found', `image index=${imgIdx} not found at seq=${targetSeq}`);
    const ref = part.attachment && typeof part.attachment === 'object' ? part.attachment : part;
    let bytes = null;
    let mediaType = String(ref.mediaType ?? ref.media_type ?? 'image/png').toLowerCase();
    const name = typeof ref.name === 'string' && ref.name.trim() ? ref.name.trim() : `image-${imgIdx + 1}`;
    if (ref.data instanceof Uint8Array) {
      bytes = Buffer.from(ref.data);
    } else if (typeof ref.data === 'string' && ref.data.trim()) {
      const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(ref.data.trim());
      if (m) { mediaType = m[1].toLowerCase(); bytes = Buffer.from(m[2], 'base64'); }
      else bytes = Buffer.from(ref.data.trim(), 'base64');
    } else {
      const attachments = typeof ctx?.get === 'function' ? ctx.get('attachments') : ctx?.attachments;
      if (attachments && typeof attachments.readImage === 'function' && (ref.attachmentId || ref.attachment_id)) {
        const stored = await attachments.readImage({ ...ref, attachmentId: ref.attachmentId ?? ref.attachment_id }, signal);
        if (stored?.data instanceof Uint8Array) {
          bytes = Buffer.from(stored.data);
          mediaType = String(stored.ref?.mediaType ?? mediaType).toLowerCase();
        }
      }
    }
    requireThat(Boolean(bytes && bytes.length > 0), 'image-unavailable', 'attached image bytes are not available');
    if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
    requireThat(ALLOWED_IMAGE_MIMES.has(mediaType), 'invalid-input', `unsupported image media_type: ${mediaType}`);
    const dataBase64 = bytes.toString('base64');
    requireThat(dataBase64.length <= MAX_IMAGE_B64_CHARS && matchesImageMagic(mediaType, dataBase64), 'invalid-input', 'stored image failed integrity check');
    return { session_id: sessionId, seq: targetSeq, index: imgIdx, name, media_type: mediaType, data_base64: dataBase64 };
  }

  if (method === 'mobile.channels.list') {
    requireOwner('mobile.channels.list');
    fields(input ?? {}, ['current_origin'], []);
    const stateDir = deps.store?.path ? dirname(deps.store.path) : (process.env.AGENT_STUDIO_ROOT || '');
    const loginFile = stateDir ? join(stateDir, 'login.url') : '';
    let loginOrigin = '';
    if (loginFile && existsSync(loginFile)) {
      try { loginOrigin = new URL(readFileSync(loginFile, 'utf8').trim()).origin; } catch (err) {
        console.warn('agent-studio: mobile.channels.list login.url parse skipped:', err?.message ?? err);
      }
    }
    const currentOrigin = input?.current_origin ? normalizeChannelOrigin(input.current_origin) : '';
    return listAccessChannels(principal, { store: deps.store, loginOrigin, currentOrigin });
  }

  if (method === 'mobile.channels.save') {
    requireOwner('mobile.channels.save');
    return saveAccessChannels(principal, input ?? {}, { store: deps.store });
  }

  if (method === 'mobile.pair.info') {
    requireOwner('mobile.pair.info');
    fields(input ?? {}, ['public_origin', 'label', 'include_alt'], []);
    const stateDir = deps.store?.path ? dirname(deps.store.path) : (process.env.AGENT_STUDIO_ROOT || '');
    const loginFile = stateDir ? join(stateDir, 'login.url') : '';
    requireThat(Boolean(loginFile && existsSync(loginFile)), 'pairing-unavailable', 'login.url is not available on this server yet');
    const rawLogin = readFileSync(loginFile, 'utf8').trim();
    let parsedLogin;
    try { parsedLogin = new URL(rawLogin); } catch {
      throw new StudioError('pairing-unavailable', 'stored login.url is malformed');
    }
    const token = parsedLogin.searchParams.get('token') ?? '';
    requireThat(token.length > 0 && token.length <= 512, 'pairing-unavailable', 'stored login.url does not contain a pairing token');

    let targetOrigin = parsedLogin.origin;
    if (input?.public_origin !== undefined && input.public_origin !== null && String(input.public_origin).trim()) {
      targetOrigin = normalizeChannelOrigin(input.public_origin);
    }

    const { channels, custom_channels } = listAccessChannels(principal, {
      store: deps.store,
      loginOrigin: parsedLogin.origin,
      currentOrigin: targetOrigin,
    });
    const rawAlts = input?.include_alt === false ? [] : pickAltOrigins(channels, targetOrigin);
    // Never bundle cleartext http:// alt origins inside an https:// pairing QR (prevents LAN downgrade/token leak).
    const isHttpsPrimary = targetOrigin.toLowerCase().startsWith('https://');
    const candidateAlts = isHttpsPrimary ? rawAlts.filter(u => u.toLowerCase().startsWith('https://')) : rawAlts;
    const hostLabel = new URL(targetOrigin).hostname || 'Agent Studio';
    let label = input?.label ? text(input.label, 'label', 48) : hostLabel;
    const loginUrl = `${targetOrigin}/?token=${encodeURIComponent(token)}`;
    const bareDeepLink = `agentstudio://pair?url=${encodeURIComponent(loginUrl)}`;
    requireThat(Buffer.byteLength(bareDeepLink, 'utf8') <= 270, 'invalid-input', 'pairing URL exceeds QR code capacity; use a shorter public_origin');
    let baseDeepLink = `${bareDeepLink}&name=${encodeURIComponent(label)}`;
    if (Buffer.byteLength(baseDeepLink, 'utf8') > 268) {
      // Trim multibyte/CJK labels cleanly so QR v10 Byte-mode encoding never throws HTTP 500.
      while (label.length > 0 && Buffer.byteLength(`${bareDeepLink}&name=${encodeURIComponent(label)}`, 'utf8') > 268) {
        label = [...label].slice(0, -1).join('');
      }
      baseDeepLink = label ? `${bareDeepLink}&name=${encodeURIComponent(label)}` : bareDeepLink;
    }
    // Keep total QR payload strictly within ISO QR v10 Byte-mode ceiling (271 bytes); remaining channels sync via mobile.channels.list.
    const altOrigins = [];
    for (const alt of candidateAlts) {
      const trialAlts = [...altOrigins, alt];
      const trialLink = `${baseDeepLink}&alt=${encodeURIComponent(trialAlts.join('|'))}`;
      if (Buffer.byteLength(trialLink, 'utf8') <= 268) altOrigins.push(alt);
    }
    const deepLink = altOrigins.length > 0
      ? `${baseDeepLink}&alt=${encodeURIComponent(altOrigins.join('|'))}`
      : baseDeepLink;
    const qr = encodeQrMatrix(deepLink);
    return {
      origin: targetOrigin,
      label,
      redacted_url: `${targetOrigin}/?token=REDACTED`,
      deep_link: deepLink,
      alt_origins: altOrigins,
      channels,
      custom_channels,
      qr,
    };
  }

  if (method === 'pr.review_guide') {
    fields(input ?? {}, ['workspace_id', 'environment_id', 'base', 'semantic'], []);
    return generateWorkspaceReviewGuide(principal, input ?? {}, {
      workspaces: deps.workspaces,
      git: deps.git,
      semanticRunner: deps.semanticRunner ?? null,
      signal,
    });
  }

  if (method === 'session.models.available') {
    fields(input ?? {}, ['session_id'], []);
    return handleAvailableModels(principal, input ?? {}, deps);
  }

  if (method === 'session.fork') {
    requireOwner('session.fork');
    fields(input ?? {}, ['session_id', 'environment_id', 'title', 'note', 'backend', 'model', 'reasoning_effort'], ['session_id']);
    return handleSessionFork(principal, input ?? {}, signal, { ...deps, normalizeHistoryRecords });
  }

  throw new StudioError('unknown-method', `unknown mobile chat method: ${method}`);
}
