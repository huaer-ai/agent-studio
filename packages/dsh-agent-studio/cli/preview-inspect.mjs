// v2.2 Interactive Preview Diagnostics Probe (`preview.inspect`):
// Probes the live preview target stream (works across bare hosts & --network none sandboxes while
// preserving 100% of Mode 5B CSP Sandbox I14 isolation) and correlates recent dev-server stderr errors.
import { requireThat, text } from '../store.mjs';
import { sharedScriptRunner } from './workspace-scripts.mjs';

const MAX_PROBE_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 6000;
const ERROR_LINE_RE = /(?:^|\b)(?:error|err!|uncaught|unhandled|exception|traceback|syntaxerror|referenceerror|typeerror|rangeerror|failed to compile|module not found|cannot find module|internal server error|vite-error-overlay|__next_error__|eaddrinuse|enoent|panic:)/i;

export function sanitizePreviewPath(raw) {
  const s = String(raw ?? '/').trim();
  if (!s) return '/';
  const cleaned = s.replace(/[\r\n\0]/g, '').slice(0, 512);
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

function decodeHtmlEntities(s) {
  return String(s ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Parse a raw HTTP/1.1 wire response buffer into status, headers, and body text. */
export function parseRawHttpResponse(rawBuf) {
  const raw = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf ?? ''), 'utf8');
  const sep = raw.indexOf('\r\n\r\n');
  const headText = (sep >= 0 ? raw.subarray(0, sep) : raw).toString('latin1');
  const bodyBuf = sep >= 0 ? raw.subarray(sep + 4) : Buffer.alloc(0);
  const headLines = headText.split('\r\n');
  const statusLine = headLines[0] ?? '';
  const sm = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine);
  const status = sm ? Number(sm[1]) : 0;
  const statusText = sm ? String(sm[2] ?? '').trim() : '';
  const headers = {};
  for (let i = 1; i < headLines.length; i++) {
    const colon = headLines[i].indexOf(':');
    if (colon <= 0) continue;
    const k = headLines[i].slice(0, colon).trim().toLowerCase();
    const v = headLines[i].slice(colon + 1).trim();
    if (k && !headers[k]) headers[k] = v;
  }
  let body = bodyBuf.toString('utf8');
  if (String(headers['transfer-encoding'] ?? '').toLowerCase().includes('chunked')) {
    body = decodeChunkedBody(body);
  }
  return { status, statusText, headers, body };
}

function decodeChunkedBody(raw) {
  let out = '';
  let idx = 0;
  while (idx < raw.length) {
    const rn = raw.indexOf('\r\n', idx);
    if (rn < 0) break;
    const size = parseInt(raw.slice(idx, rn).split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = rn + 2;
    out += raw.slice(start, start + size);
    idx = start + size + 2;
  }
  return out || raw;
}

/** Analyze an HTTP preview response for title, visible text excerpt, and build/runtime error overlays. */
export function analyzePreviewBody({ status = 0, statusText = '', contentType = '', body = '' } = {}) {
  const ct = String(contentType ?? '').toLowerCase();
  const textBody = String(body ?? '');
  const detectedErrors = [];
  if (status >= 400) {
    detectedErrors.push(`HTTP ${status}${statusText ? ` ${statusText}` : ''}`);
  }

  let title = '';
  let visible = '';
  if (ct.includes('html') || /^\s*<!doctype|^\s*<html/i.test(textBody)) {
    const tm = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(textBody);
    if (tm) title = decodeHtmlEntities(tm[1].replace(/\s+/g, ' ').trim()).slice(0, 160);

    // Check bundler overlays before stripping script/style tags
    if (/vite-error-overlay/i.test(textBody)) detectedErrors.push('Vite error overlay detected in response');
    if (/__next_error__|next-error-h1/i.test(textBody)) detectedErrors.push('Next.js error page detected in response');

    const stripped = textBody
      .replace(/<head[\s\S]*?<\/head>/gi, '\n')
      .replace(/<script[\s\S]*?<\/script>/gi, '\n')
      .replace(/<style[\s\S]*?<\/style>/gi, '\n')
      .replace(/<[^>]+>/g, '\n');
    const lines = decodeHtmlEntities(stripped).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    visible = lines.join(' ').slice(0, 600);
    for (const line of lines) {
      if (ERROR_LINE_RE.test(line) && !detectedErrors.includes(line.slice(0, 260))) {
        detectedErrors.push(line.slice(0, 260));
        if (detectedErrors.length >= 8) break;
      }
    }
  } else {
    const lines = textBody.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    visible = lines.join(' ').slice(0, 600);
    for (const line of lines) {
      if (ERROR_LINE_RE.test(line) && !detectedErrors.includes(line.slice(0, 260))) {
        detectedErrors.push(line.slice(0, 260));
        if (detectedErrors.length >= 8) break;
      }
    }
  }

  return { title, body_excerpt: visible, detected_errors: detectedErrors.slice(0, 8) };
}

/** Extract recent error lines from workspace scripts associated with the preview's target port. */
export function collectPreviewServerErrors(workspaceId, targetPort, scriptRunner = sharedScriptRunner) {
  if (!workspaceId || typeof scriptRunner?.list !== 'function') return [];
  let runs = [];
  try { runs = scriptRunner.list(workspaceId) ?? []; }
  catch (err) { console.warn('agent-studio: preview script error lookup skipped:', err?.message ?? err); return []; }
  const ranked = [...runs].sort((a, b) => {
    const aPort = a?.preview_port === targetPort ? 0 : 1;
    const bPort = b?.preview_port === targetPort ? 0 : 1;
    if (aPort !== bPort) return aPort - bPort;
    return (a?.state === 'running' ? 0 : 1) - (b?.state === 'running' ? 0 : 1);
  });
  const errors = [];
  const seen = new Set();
  for (const r of ranked.slice(0, 3)) {
    const tail = String(r?.output_tail ?? r?.output ?? '');
    if (!tail) continue;
    const lines = tail.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0 && errors.length < 8; i--) {
      const line = lines[i];
      if (!ERROR_LINE_RE.test(line)) continue;
      const entry = `[${r.name || 'script'}] ${line.slice(0, 240)}`;
      if (!seen.has(entry)) {
        seen.add(entry);
        errors.unshift(entry);
      }
    }
  }
  return errors;
}

async function probeTargetStream(session, previews, { path, signal }) {
  const stream = await previews.openTargetStream(session, { signal });
  const chunks = [];
  let total = 0;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      try { stream.destroy?.(); } catch (e) { console.warn('agent-studio: preview probe stream cleanup:', e?.message ?? e); }
      if (err) reject(err);
      else resolve(val);
    };
    const onAbort = () => done(new Error('preview probe aborted'));
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      if (total > 0) done(null, Buffer.concat(chunks));
      else done(new Error(`preview probe timed out after ${PROBE_TIMEOUT_MS}ms`));
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();

    stream.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total < MAX_PROBE_BYTES) {
        const take = buf.subarray(0, MAX_PROBE_BYTES - total);
        chunks.push(take);
        total += take.length;
      }
      if (total >= MAX_PROBE_BYTES) done(null, Buffer.concat(chunks));
    });
    stream.on('end', () => done(null, Buffer.concat(chunks)));
    stream.on('close', () => done(null, Buffer.concat(chunks)));
    stream.on('error', err => done(err));

    const reqHead = `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${session.target_port}\r\nUser-Agent: agent-studio-preview-probe\r\nAccept: text/html,application/json,*/*\r\nConnection: close\r\n\r\n`;
    stream.write(reqHead);
  });
}

/** Inspect an active preview session's live HTTP page state, detected overlays/errors, and dev-server error tail. */
export async function inspectPreview(principal, input, { previews, scriptRunner = sharedScriptRunner, signal }) {
  requireThat(Boolean(previews), 'preview-unavailable', 'preview service is not mounted');
  const previewId = text(input.preview_id, 'preview_id');
  const path = sanitizePreviewPath(input.path ?? '/');
  const resolved = previews.resolveForProxy(previewId);
  requireThat(resolved?.status === 200 && resolved.session, 'preview-not-found', resolved?.code ?? 'preview not active');
  const session = resolved.session;
  requireThat(session.principal_id === principal, 'preview-not-found', 'preview not found');

  const serverLogErrors = collectPreviewServerErrors(session.environment_id, session.target_port, scriptRunner);
  const t0 = Date.now();
  try {
    const rawBuf = await probeTargetStream(session, previews, { path, signal });
    const latency_ms = Date.now() - t0;
    const parsed = parseRawHttpResponse(rawBuf);
    const contentType = String(parsed.headers['content-type'] ?? '').split(';')[0].trim();
    const analysis = analyzePreviewBody({
      status: parsed.status,
      statusText: parsed.statusText,
      contentType,
      body: parsed.body,
    });
    const ok = parsed.status >= 200 && parsed.status < 400 && analysis.detected_errors.length === 0;
    return {
      preview_id: previewId,
      workspace_id: session.environment_id,
      target_port: session.target_port,
      path,
      ok,
      http_status: parsed.status,
      latency_ms,
      content_type: contentType,
      title: analysis.title,
      body_excerpt: analysis.body_excerpt,
      detected_errors: analysis.detected_errors,
      server_log_errors: serverLogErrors,
      probe_error: null,
      inspected_at: new Date().toISOString(),
    };
  } catch (err) {
    return {
      preview_id: previewId,
      workspace_id: session.environment_id,
      target_port: session.target_port,
      path,
      ok: false,
      http_status: 0,
      latency_ms: Date.now() - t0,
      content_type: '',
      title: '',
      body_excerpt: '',
      detected_errors: [],
      server_log_errors: serverLogErrors,
      probe_error: String(err?.message ?? err).slice(0, 260),
      inspected_at: new Date().toISOString(),
    };
  }
}
