// Host-Side Sandbox Image Pre-Warm & Warm-Pool Manager (Wave 3 PR 4/4).
// Eliminates multi-GB cold-start Docker pull latency while strictly preserving --network none,
// zero-secret containers, protected_roots validation, and :ro isolation.
import { HostState, StudioError, fields, now, requireThat, text } from '../store.mjs';

export const SANDBOX_PREWARM_RPC_METHODS = Object.freeze([
  'host.sandbox.prewarm',
  'host.sandbox.warm_status',
  'host.sandbox.prewarm_policy',
]);

const DOCKER_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$/;
const WARM_KV_PREFIX = 'sandbox_warm_images:';
const POLICY_KV_PREFIX = 'sandbox_prewarm_policy:';
const MAX_EXTRA_IMAGES = 8;
const PULL_TIMEOUT_MS = 180_000;

const inFlightPulls = new Map(); // `${hostId}::${image}` -> Promise<result>

function kvScope(principal) {
  return typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
}

function validateImageRef(raw) {
  const s = String(raw ?? '').trim();
  requireThat(s.length > 0 && DOCKER_IMAGE_RE.test(s) && !s.startsWith('-'), 'invalid-sandbox-image', `invalid Docker image reference: ${raw}`);
  return s;
}

function readWarmMap(store, principal) {
  if (!store?.db) return {};
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${WARM_KV_PREFIX}${kvScope(principal)}`);
    const parsed = row?.value ? JSON.parse(row.value) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    console.warn('sandbox-prewarm warm map read skipped:', err?.message ?? err);
    return {};
  }
}

function writeWarmMap(store, principal, mapObj) {
  if (!store?.db) return;
  try {
    store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(`${WARM_KV_PREFIX}${kvScope(principal)}`, JSON.stringify(mapObj));
  } catch (err) {
    console.warn('sandbox-prewarm warm map write skipped:', err?.message ?? err);
  }
}

export function readPrewarmPolicy(store, principal) {
  const fallback = { auto_prewarm_on_online: false, extra_images: [], updated_at: null };
  if (!store?.db) return fallback;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${POLICY_KV_PREFIX}${kvScope(principal)}`);
    if (!row?.value) return fallback;
    const parsed = JSON.parse(row.value);
    const extras = Array.isArray(parsed?.extra_images)
      ? parsed.extra_images.filter(x => typeof x === 'string' && DOCKER_IMAGE_RE.test(x.trim())).map(x => x.trim()).slice(0, MAX_EXTRA_IMAGES)
      : [];
    return {
      auto_prewarm_on_online: parsed?.auto_prewarm_on_online === true,
      extra_images: [...new Set(extras)],
      updated_at: typeof parsed?.updated_at === 'string' ? parsed.updated_at : null,
    };
  } catch (err) {
    console.warn('sandbox-prewarm policy read skipped:', err?.message ?? err);
    return fallback;
  }
}

export function savePrewarmPolicy(principal, input = {}, { store }) {
  fields(input, ['auto_prewarm_on_online', 'extra_images'], []);
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  const prev = readPrewarmPolicy(store, principal);
  const auto = input.auto_prewarm_on_online !== undefined ? Boolean(input.auto_prewarm_on_online) : prev.auto_prewarm_on_online;
  let extraImages = prev.extra_images;
  if (input.extra_images !== undefined) {
    requireThat(Array.isArray(input.extra_images) && input.extra_images.length <= MAX_EXTRA_IMAGES, 'invalid-input', `extra_images must be an array of at most ${MAX_EXTRA_IMAGES} images`);
    extraImages = [...new Set(input.extra_images.map(validateImageRef))];
  }
  const next = { auto_prewarm_on_online: auto, extra_images: extraImages, updated_at: now() };
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(`${POLICY_KV_PREFIX}${kvScope(principal)}`, JSON.stringify(next));
  store?.audit?.(principal, 'host.sandbox.prewarm_policy', 'global', 'updated', { auto_prewarm_on_online: auto, count: extraImages.length });
  return { policy: next };
}

function profileImageForHost(profiles, principal, hostId) {
  try {
    const prof = profiles?.assignedForExecution
      ? profiles.assignedForExecution(principal, hostId)
      : (() => { const pid = profiles?.assigned?.(hostId); return pid ? profiles.get(principal, pid) : null; })();
    const img = typeof prof?.content?.sandbox_spec?.image === 'string' ? prof.content.sandbox_spec.image.trim() : '';
    return img && DOCKER_IMAGE_RE.test(img) ? img : null;
  } catch { return null; }
}

async function inspectLocalImage(daemon, image, execDaemonCommand) {
  const res = await execDaemonCommand(daemon, ['docker', 'image', 'inspect', '--format', '{{.Id}}|{{.Size}}', image], { timeoutMs: 8_000 });
  if (res.exitCode !== 0) return null;
  const line = res.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (!line) return null;
  const [imageId, sizeRaw] = line.split('|');
  const sizeBytes = Number(sizeRaw);
  return { image_id: imageId || null, size_bytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : null };
}

async function prewarmOneImage({ principal, host, daemon, image, forcePull, store, execDaemonCommand }) {
  const flightKey = `${host.host_id}::${image}`;
  if (inFlightPulls.has(flightKey)) {
    const shared = await inFlightPulls.get(flightKey);
    return { ...shared, coalesced: true };
  }
  const work = (async () => {
    const started = Date.now();
    try {
      const existing = !forcePull ? await inspectLocalImage(daemon, image, execDaemonCommand) : null;
      if (existing) {
        const entry = {
          host_id: host.host_id, host_name: host.name, image, state: 'warm', already_warm: true,
          image_id: existing.image_id, size_bytes: existing.size_bytes, pull_ms: Date.now() - started, warmed_at: now(),
        };
        const map = readWarmMap(store, principal);
        map[host.host_id] = { ...(map[host.host_id] ?? {}), [image]: entry };
        writeWarmMap(store, principal, map);
        return entry;
      }
      const pulled = await execDaemonCommand(daemon, ['docker', 'pull', image], { timeoutMs: PULL_TIMEOUT_MS });
      if (pulled.timedOut || pulled.exitCode !== 0) {
        const errMsg = (pulled.stderr || pulled.stdout || (pulled.timedOut ? 'docker pull timed out' : `docker pull exited ${pulled.exitCode}`)).trim().slice(0, 240);
        const failEntry = {
          host_id: host.host_id, host_name: host.name, image, state: 'failed', already_warm: false,
          error: errMsg, pull_ms: Date.now() - started, warmed_at: now(),
        };
        const map = readWarmMap(store, principal);
        map[host.host_id] = { ...(map[host.host_id] ?? {}), [image]: failEntry };
        writeWarmMap(store, principal, map);
        return failEntry;
      }
      const after = await inspectLocalImage(daemon, image, execDaemonCommand);
      const okEntry = {
        host_id: host.host_id, host_name: host.name, image, state: 'warm', already_warm: false,
        image_id: after?.image_id ?? null, size_bytes: after?.size_bytes ?? null, pull_ms: Date.now() - started, warmed_at: now(),
      };
      const map = readWarmMap(store, principal);
      map[host.host_id] = { ...(map[host.host_id] ?? {}), [image]: okEntry };
      writeWarmMap(store, principal, map);
      return okEntry;
    } finally {
      inFlightPulls.delete(flightKey);
    }
  })();
  inFlightPulls.set(flightKey, work);
  return work;
}

export async function prewarmHostSandboxImages(principal, input = {}, { hosts, profiles, daemons, store }, execDaemonCommand) {
  fields(input, ['host_id', 'image', 'images', 'force_pull'], []);
  const filterHost = input.host_id ? text(input.host_id, 'host_id') : '';
  const forcePull = input.force_pull === true;
  const explicitImages = [];
  if (input.image !== undefined) explicitImages.push(validateImageRef(input.image));
  if (input.images !== undefined) {
    requireThat(Array.isArray(input.images) && input.images.length <= MAX_EXTRA_IMAGES, 'invalid-input', `images must have at most ${MAX_EXTRA_IMAGES} entries`);
    for (const img of input.images) explicitImages.push(validateImageRef(img));
  }
  const uniqueExplicit = [...new Set(explicitImages)];
  const policy = readPrewarmPolicy(store, principal);

  const targetHosts = filterHost
    ? [hosts.get(principal, filterHost)]
    : hosts.list(principal).filter(h => h.state === HostState.ready && h.docker_ready === true);
  if (filterHost) {
    requireThat(targetHosts[0].state === HostState.ready, 'host-not-ready', `host ${targetHosts[0].name} is not ready`);
    requireThat(targetHosts[0].docker_ready === true, 'docker-unavailable', `docker is unavailable on host ${targetHosts[0].name}`);
  }

  const results = [];
  for (const host of targetHosts) {
    const daemon = daemons?.getClient?.(host.host_id);
    if (!daemon || daemon.closed) {
      if (filterHost) throw new StudioError('daemon-offline', `host ${host.name} daemon is offline`);
      continue;
    }
    const profImg = profileImageForHost(profiles, principal, host.host_id);
    const wanted = uniqueExplicit.length > 0
      ? uniqueExplicit
      : [...new Set([profImg, ...policy.extra_images].filter(Boolean))];
    if (wanted.length === 0) {
      if (filterHost) throw new StudioError('sandbox-image-required', 'no image specified and host profile has no sandbox_spec.image');
      continue;
    }
    // Sequential per host to avoid saturating disk I/O / Docker daemon during pulls.
    for (const image of wanted) {
      const outcome = await prewarmOneImage({ principal, host, daemon, image, forcePull, store, execDaemonCommand });
      results.push(outcome);
    }
  }

  store?.audit?.(principal, 'host.sandbox.prewarm', filterHost || 'fleet', results.every(r => r.state === 'warm') ? 'warm' : 'partial', {
    count: results.length,
    warm: results.filter(r => r.state === 'warm').length,
    failed: results.filter(r => r.state === 'failed').length,
  });
  return { results, warm_count: results.filter(r => r.state === 'warm').length, failed_count: results.filter(r => r.state === 'failed').length };
}

export async function getSandboxWarmStatus(principal, input = {}, { hosts, profiles, daemons, store }, execDaemonCommand) {
  fields(input, ['host_id', 'refresh'], []);
  const filterHost = input.host_id ? text(input.host_id, 'host_id') : '';
  const refresh = input.refresh === true;
  const targetHosts = filterHost ? [hosts.get(principal, filterHost)] : hosts.list(principal);
  const warmMap = readWarmMap(store, principal);
  const policy = readPrewarmPolicy(store, principal);

  const hostViews = await Promise.all(targetHosts.map(async host => {
    const daemon = daemons?.getClient?.(host.host_id);
    const online = Boolean(daemon && !daemon.closed && host.state === HostState.ready);
    const profImg = profileImageForHost(profiles, principal, host.host_id);
    const cached = { ...(warmMap[host.host_id] ?? {}) };
    if (refresh && online && host.docker_ready === true && profImg) {
      const insp = await inspectLocalImage(daemon, profImg, execDaemonCommand);
      if (insp) {
        cached[profImg] = {
          host_id: host.host_id, host_name: host.name, image: profImg, state: 'warm',
          already_warm: true, image_id: insp.image_id, size_bytes: insp.size_bytes, warmed_at: now(),
        };
      } else if (cached[profImg]?.state === 'warm') {
        delete cached[profImg];
      }
    }
    const warming = [];
    for (const key of inFlightPulls.keys()) {
      if (key.startsWith(`${host.host_id}::`)) warming.push(key.slice(host.host_id.length + 2));
    }
    const images = Object.values(cached);
    const profileImageWarm = Boolean(profImg && cached[profImg]?.state === 'warm');
    return {
      host_id: host.host_id, host_name: host.name, online, docker_ready: Boolean(host.docker_ready),
      profile_image: profImg, profile_image_warm: profileImageWarm,
      warming, images,
    };
  }));

  if (refresh) {
    const nextMap = { ...warmMap };
    for (const hv of hostViews) {
      nextMap[hv.host_id] = Object.fromEntries(hv.images.map(img => [img.image, img]));
    }
    writeWarmMap(store, principal, nextMap);
  }
  return { hosts: hostViews, policy, sampled_at: now() };
}

/** Non-blocking background auto-prewarm hook for hosts coming online when opt-in policy is enabled. */
export async function triggerAutoPrewarmForHost(principal, hostId, deps, execDaemonCommand) {
  const policy = readPrewarmPolicy(deps?.store, principal);
  if (!policy.auto_prewarm_on_online) return null;
  try {
    return await prewarmHostSandboxImages(principal, { host_id: hostId, force_pull: false }, deps, execDaemonCommand);
  } catch (err) {
    console.warn('sandbox-prewarm auto trigger skipped for %s:', hostId, err?.message ?? err);
    return null;
  }
}

export async function dispatchSandboxPrewarmRpc(method, input, principal, deps, execDaemonCommand) {
  if (method === 'host.sandbox.prewarm') return prewarmHostSandboxImages(principal, input, deps, execDaemonCommand);
  if (method === 'host.sandbox.warm_status') return getSandboxWarmStatus(principal, input, deps, execDaemonCommand);
  if (method === 'host.sandbox.prewarm_policy') return savePrewarmPolicy(principal, input, deps);
  throw new StudioError('unknown-method');
}
