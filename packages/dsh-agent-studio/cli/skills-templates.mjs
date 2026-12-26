// v2.3 Unified Remote Skills, Rules & Prompt Templates Library + Zero-SSH Workspace Sync (P1-4).
// Stores custom templates/skills/rules in SQLite `deployment` KV (zero secrets) and pushes markdown files
// cleanly into bare hosts AND --network none Docker sandboxes over the workspace serving subprocess.
import { randomUUID } from 'node:crypto';
import { ChannelState, EnvironmentState, StudioError, requireThat, text } from '../store.mjs';

const LIBRARY_KV_KEY = 'studio_library_items';
const SYNC_KV_PREFIX = 'workspace_skills_sync:';
const VALID_KINDS = new Set(['skill', 'rule', 'template']);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_CUSTOM_ITEMS = 100;
const MAX_CONTENT_LEN = 16_000;

export const BUILTIN_LIBRARY_ITEMS = Object.freeze([
  {
    id: 'builtin:pr-security-review',
    slug: 'pr-security-review',
    name: 'PR Security & Regression Audit',
    kind: 'template',
    builtin: true,
    auto_sync: false,
    description: 'Audit current diff for security holes, SSRF/injection risks, race conditions, and missing tests before opening a PR.',
    tags: ['review', 'security'],
    content: [
      'Review the current branch diff carefully against main/master:',
      '1. Check for auth, secret leakage, SSRF, command/path injection, or privilege escalation.',
      '2. Check for race conditions, swallowed exceptions, or stale-state bugs.',
      '3. Verify all touched paths have focused unit tests and run the test suite.',
      '4. Report concrete file:line findings ordered by severity.',
    ].join('\n'),
  },
  {
    id: 'builtin:root-cause-bugfix',
    slug: 'root-cause-bugfix',
    name: 'Root-Cause Bug Triage & Fix',
    kind: 'template',
    builtin: true,
    auto_sync: false,
    description: 'Reproduce with a minimal failing test first, fix the root cause cleanly, and verify no regressions.',
    tags: ['bugfix', 'tdd'],
    content: [
      'Triage and fix this issue methodically:',
      '1. Reproduce the failure with a minimal focused test first.',
      '2. Trace the true root cause instead of patching symptoms.',
      '3. Apply the smallest clean fix and verify both the new test and existing regression tests pass.',
    ].join('\n'),
  },
  {
    id: 'builtin:refactor-and-test',
    slug: 'refactor-and-test',
    name: 'Modular Refactor & Test Hardening',
    kind: 'template',
    builtin: true,
    auto_sync: false,
    description: 'Split overgrown modules while preserving exact public exports, error contracts, and test coverage.',
    tags: ['refactor', 'testing'],
    content: [
      'Refactor the target module cleanly:',
      '1. Preserve all exported symbols, wire shapes, and error codes.',
      '2. Extract cohesive helpers to keep files concise and readable.',
      '3. Add edge-case unit tests and verify the full test suite stays green.',
    ].join('\n'),
  },
  {
    id: 'builtin:safe-remote-ops',
    slug: 'safe-remote-ops',
    name: 'Safe Remote Engineering Rules',
    kind: 'rule',
    builtin: true,
    auto_sync: true,
    description: 'Workspace rule enforcing secret hygiene, scoped edits, and real test verification before finishing.',
    tags: ['guardrails', 'workspace'],
    content: [
      '# Workspace Safety & Verification Rules',
      '- Never log, echo, commit, or persist plaintext credentials, tokens, or API keys.',
      '- Keep changes scoped to the task; never delete tests or swallow exceptions to make checks pass.',
      '- Run targeted unit/integration checks after every code edit and report exact observed results.',
    ].join('\n'),
  },
]);

export function normalizeSkillSlug(raw, fallbackName = '') {
  const src = String(raw || fallbackName || '').trim().toLowerCase();
  const cleaned = src.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  requireThat(SLUG_RE.test(cleaned), 'invalid-input', 'slug must be lowercase alphanumeric/hyphen/underscore (1-64 chars)');
  return cleaned;
}

function libraryKvKey(principal) {
  const scope = typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
  return `${LIBRARY_KV_KEY}:${scope}`;
}

function syncKvKey(principal, workspaceId) {
  const scope = typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
  return `${SYNC_KV_PREFIX}${scope}:${workspaceId}`;
}

function readCustomItems(store, principal) {
  if (!store?.db) return [];
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(libraryKvKey(principal))
      ?? store.db.prepare('SELECT value FROM deployment WHERE key=?').get(LIBRARY_KV_KEY);
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed.filter(it => it && typeof it.id === 'string' && SLUG_RE.test(String(it.slug ?? ''))) : [];
  } catch (err) {
    console.warn('agent-studio: skills library read fallback:', err?.message ?? err);
    return [];
  }
}

function writeCustomItems(store, principal, items) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(libraryKvKey(principal), JSON.stringify(items));
  store.db.prepare('DELETE FROM deployment WHERE key=?').run(LIBRARY_KV_KEY);
}

function readSyncReceipt(store, principal, workspaceId) {
  if (!store?.db || !workspaceId) return null;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(syncKvKey(principal, workspaceId))
      ?? store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${SYNC_KV_PREFIX}${workspaceId}`);
    return row?.value ? JSON.parse(row.value) : null;
  } catch (err) {
    console.warn('agent-studio: skills sync receipt read skipped:', err?.message ?? err);
    return null;
  }
}

function writeSyncReceipt(store, principal, workspaceId, receipt) {
  if (!store?.db || !workspaceId) return;
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(syncKvKey(principal, workspaceId), JSON.stringify(receipt));
  store.db.prepare('DELETE FROM deployment WHERE key=?').run(`${SYNC_KV_PREFIX}${workspaceId}`);
}

export function listLibraryItems(principal, input, { store, workspaces } = {}) {
  const kind = input?.kind ? text(input.kind, 'kind', 16) : '';
  if (kind) requireThat(VALID_KINDS.has(kind), 'invalid-input', 'kind must be skill, rule, or template');
  const wsId = input?.workspace_id ? text(input.workspace_id, 'workspace_id') : '';
  if (wsId && workspaces?.get) workspaces.get(principal, wsId);

  const custom = readCustomItems(store, principal).map(it => ({ ...it, builtin: false }));
  const customSlugs = new Set(custom.map(it => `${it.kind}:${it.slug}`));
  const merged = [
    ...custom,
    ...BUILTIN_LIBRARY_ITEMS.filter(b => !customSlugs.has(`${b.kind}:${b.slug}`)),
  ];
  const filtered = kind ? merged.filter(it => it.kind === kind) : merged;
  return {
    items: filtered,
    counts: {
      total: merged.length,
      template: merged.filter(i => i.kind === 'template').length,
      skill: merged.filter(i => i.kind === 'skill').length,
      rule: merged.filter(i => i.kind === 'rule').length,
    },
    ...(wsId ? { last_sync: readSyncReceipt(store, principal, wsId) } : {}),
  };
}

export function saveLibraryItem(principal, input, { store }) {
  const name = text(input.name, 'name', 120).trim();
  const kind = text(input.kind ?? 'template', 'kind', 16);
  requireThat(VALID_KINDS.has(kind), 'invalid-input', 'kind must be skill, rule, or template');
  const content = String(input.content ?? '').trim();
  requireThat(content.length > 0 && content.length <= MAX_CONTENT_LEN, 'invalid-input', `content must be 1..${MAX_CONTENT_LEN} characters`);
  const slug = normalizeSkillSlug(input.slug, name);
  const description = input.description !== undefined ? String(input.description).trim().slice(0, 260) : '';
  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags.map(t => String(t).trim().toLowerCase().slice(0, 32)).filter(Boolean))].slice(0, 8)
    : [];
  const autoSync = input.auto_sync === true || (input.auto_sync === undefined && kind !== 'template');

  const items = readCustomItems(store, principal);
  const existingIdx = input.id
    ? items.findIndex(it => it.id === String(input.id))
    : items.findIndex(it => it.kind === kind && it.slug === slug);
  requireThat(existingIdx >= 0 || items.length < MAX_CUSTOM_ITEMS, 'library-limit-reached', `maximum ${MAX_CUSTOM_ITEMS} custom library items`);

  const nowIso = new Date().toISOString();
  const entry = {
    id: existingIdx >= 0 ? items[existingIdx].id : `lib-${randomUUID().slice(0, 8)}`,
    slug,
    name,
    kind,
    description,
    tags,
    auto_sync: autoSync,
    content,
    builtin: false,
    created_at: existingIdx >= 0 ? (items[existingIdx].created_at ?? nowIso) : nowIso,
    updated_at: nowIso,
  };
  if (existingIdx >= 0) items[existingIdx] = entry;
  else items.unshift(entry);
  writeCustomItems(store, principal, items);
  store?.audit?.(principal, 'skills.save', entry.id, 'done', { kind, slug });
  return { item: entry };
}

export function removeLibraryItem(principal, input, { store }) {
  const id = text(input.id, 'id', 80);
  requireThat(!id.startsWith('builtin:'), 'invalid-input', 'built-in starter items cannot be deleted');
  const items = readCustomItems(store, principal);
  const next = items.filter(it => it.id !== id);
  requireThat(next.length < items.length, 'not-found', `library item ${id} not found`);
  writeCustomItems(store, principal, next);
  store?.audit?.(principal, 'skills.remove', id, 'done', {});
  return { removed: true, id };
}

async function writeRemoteFile(subprocess, cwd, relPath, content, signal) {
  requireThat(!relPath.startsWith('/') && !relPath.includes('..'), 'invalid-input', `unsafe relative sync path: ${relPath}`);
  const limit = AbortSignal.timeout(10_000);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  const handle = subprocess.spawn({
    argv: ['/bin/sh', '-c', 'mkdir -p "$(dirname "$1")" && base64 -d > "$1"', '--', relPath],
    cwd,
    stdio: { stdin: 'pipe', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 8192 } },
    graceMs: 1500,
    signal: combined,
  });
  if (handle.stdin) {
    handle.stdin.on?.('error', err => console.warn('agent-studio: skills sync stdin closed:', err?.code ?? err?.message));
    handle.stdin.write(Buffer.from(content, 'utf8').toString('base64'));
    handle.stdin.end();
  }
  const outcome = await handle.done;
  if ((outcome?.exitCode ?? -1) !== 0) {
    const stderr = handle.collected?.stderr?.readFrom?.(0)?.text ?? '';
    throw new StudioError('skills-sync-failed', (stderr || `failed syncing ${relPath}`).trim().slice(0, 300));
  }
}

/** Sync selected (or all auto_sync) Skills, Rules & optional slash-command Templates into a remote host or sandbox workspace. */
export async function syncLibraryToWorkspace(principal, input, { store, workspaces, router, signal }) {
  const wsId = text(input.workspace_id, 'workspace_id');
  const ws = workspaces.get(principal, wsId);
  requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected to sync skills');
  const entry = router?.serving?.(ws.anchor_path);
  requireThat(Boolean(entry?.subprocess && entry?.root), 'environment-unavailable', 'workspace serving subprocess is unavailable');

  const all = listLibraryItems(principal, {}, { store }).items;
  const wantedIds = Array.isArray(input.ids) && input.ids.length > 0 ? new Set(input.ids.map(String)) : null;
  const targets = wantedIds
    ? all.filter(it => wantedIds.has(it.id) || wantedIds.has(it.slug))
    : all.filter(it => it.auto_sync === true || it.kind === 'skill' || it.kind === 'rule');

  const syncedFiles = [];
  for (const item of targets) {
    const slug = normalizeSkillSlug(item.slug, item.name);
    const header = `<!-- synced by agent-studio (${item.kind}:${slug}) -->\n# ${item.name}\n\n`;
    const body = `${header}${item.content.trim()}\n`;
    const relPath = item.kind === 'rule'
      ? `.agent-studio/rules/${slug}.md`
      : item.kind === 'skill'
        ? `.agent-studio/skills/${slug}.md`
        : `.claude/commands/${slug}.md`;
    await writeRemoteFile(entry.subprocess, entry.root, relPath, body, signal);
    syncedFiles.push({ id: item.id, slug, kind: item.kind, path: relPath });
    if (input.include_claude_commands === true && item.kind === 'skill') {
      const cmdPath = `.claude/commands/${slug}.md`;
      await writeRemoteFile(entry.subprocess, entry.root, cmdPath, body, signal);
      syncedFiles.push({ id: item.id, slug, kind: 'command', path: cmdPath });
    }
  }

  const receipt = {
    workspace_id: ws.workspace_id,
    synced_count: syncedFiles.length,
    files: syncedFiles,
    synced_at: new Date().toISOString(),
  };
  writeSyncReceipt(store, principal, ws.workspace_id, receipt);
  store?.audit?.(principal, 'skills.sync_workspace', ws.workspace_id, 'done', { count: syncedFiles.length });
  return receipt;
}
