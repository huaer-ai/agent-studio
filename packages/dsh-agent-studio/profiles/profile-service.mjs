// Single-version environment profiles (Q9=A, Q1=C, I2, I10).
//
// Each profile is updated in place (no multi-version history table). Credential values
// never live in SQLite or host plaintext config: profiles hold AGENT_STUDIO_* refs,
// resolved into memory / external Egress Gateway only.
import { HostState, ProfileState, StudioError, fields, id, now, requireThat, text } from '../store.mjs';
import {
  collectAssignmentCatalogChanges, collectCatalogChanges, collectCredentialRefs, resolveAllProfileSecrets, resolveBoundRegistryAuth,
} from './profile-helpers.mjs';
import {
  BACKENDS, BACKEND_PROTOCOLS, CREDENTIAL_REF, DOCUMENT_FORMAT, GIT_DEFAULT_USERNAME,
  LIMITS, MODEL_PROTOCOLS, PLUGIN_SOURCES, credentialRef, credentialValue, digestOf, normalizeContent,
} from './schema.mjs';

export {
  BACKENDS, BACKEND_PROTOCOLS, CREDENTIAL_REF, DOCUMENT_FORMAT, GIT_DEFAULT_USERNAME,
  LIMITS, MODEL_PROTOCOLS, PLUGIN_SOURCES, credentialRef, credentialValue, normalizeContent,
};

const MIGRATION_HINT = 'Migrate this profile via profile.apply or profile.update before activating it on a host.';
const DIGEST_RE = /^[a-f0-9]{64}$/;
function assertCompatibleProfile(row, content) {
  try { return normalizeContent(content); }
  catch (err) {
    const msg = `${row.name}: ${err?.message ?? String(err)}. ${MIGRATION_HINT}`;
    throw err instanceof StudioError ? new StudioError(err.code, msg) : new StudioError('incompatible-profile', msg);
  }
}

const view = (row, hosts = []) => ({
  profile_id: row.profile_id, name: row.name, digest: row.digest, content: JSON.parse(row.content_json),
  hosts, created_at: row.created_at, updated_at: row.updated_at,
});

export class ProfileService {
  /**
   * @param options.store Agent Studio Store (schema >= 14)
   * @param options.credentials () => dsh's credential provider, or undefined while none is mounted
   * @param options.onChange (host_ids) called after an assignment or a profile changes (Q1=C immediate sync & reconnect)
   * @param options.onCatalogChange (protocols) called once after a committed catalog mutation
   */
  constructor({ store, credentials, onChange = () => {}, onCatalogChange = () => {} }) {
    this.onCatalogChange = onCatalogChange;
    this.store = store;
    this.credentials = credentials;
    this.onChange = onChange;
    this.snapshots = new Map();
    this.refreshSeq = new Map();
    const boundRows = store?.db ? (store.db.prepare('SELECT host_id, profile_id FROM host_profiles').all() ?? []) : [];
    this.boundProfiles = new Map(boundRows.map(r => [r.host_id, r.profile_id]));
  }

  #notifyCatalog(protocols) {
    if (protocols.size) this.onCatalogChange(protocols);
  }

  #invalidateSnapshot(host_id) {
    this.refreshSeq.set(host_id, (this.refreshSeq.get(host_id) ?? 0) + 1);
    this.snapshots.delete(host_id);
  }

  #contentOf(profile_id) {
    if (!profile_id) return null;
    const row = this.store.db.prepare('SELECT content_json FROM environment_profiles WHERE profile_id=?').get(profile_id);
    if (!row?.content_json) return null;
    try { return JSON.parse(row.content_json); }
    catch (err) { console.warn('profile content parse warning:', err?.message ?? err); return null; }
  }

  notifyAssignmentChange(prevProfileId, nextProfileId) {
    const prev = prevProfileId ?? null;
    const next = nextProfileId ?? null;
    if (prev === next) return;
    this.#notifyCatalog(collectAssignmentCatalogChanges(this.#contentOf(prev), this.#contentOf(next)));
  }

  #row(principal, profile_id) {
    const row = this.store.db.prepare('SELECT * FROM environment_profiles WHERE profile_id=? AND principal_id=?').get(profile_id, principal);
    requireThat(row && row.state === ProfileState.ready, 'profile-not-found');
    return row;
  }

  #hostsOf(profile_id) {
    return this.store.db.prepare('SELECT host_id FROM host_profiles WHERE profile_id=? ORDER BY host_id').all(profile_id).map(row => row.host_id);
  }

  list(principal) {
    return this.store.db.prepare('SELECT * FROM environment_profiles WHERE principal_id=? AND state=? ORDER BY name')
      .all(principal, ProfileState.ready)
      .map(row => view(row, this.#hostsOf(row.profile_id)));
  }

  get(principal, profile_id) {
    const row = this.#row(principal, profile_id);
    return view(row, this.#hostsOf(profile_id));
  }

  /** Read a profile strictly for runtime execution/activation (rejects legacy-incompatible profiles; use get/export to inspect & migrate). */
  getForExecution(principal, profile_id) {
    const row = this.#row(principal, profile_id);
    const content = assertCompatibleProfile(row, JSON.parse(row.content_json));
    return { ...view(row, this.#hostsOf(profile_id)), content };
  }

  assignedForExecution(principal, host_id) {
    const pid = this.assigned(host_id);
    return pid ? this.getForExecution(principal, pid) : null;
  }

  hostProfileForExecution(host_id) {
    const assignment = this.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(host_id);
    if (!assignment) return null;
    const row = this.store.db.prepare('SELECT * FROM environment_profiles WHERE profile_id=? AND state=?').get(assignment.profile_id, ProfileState.ready);
    if (!row) return null;
    return { profile_id: row.profile_id, name: row.name, digest: row.digest, content: assertCompatibleProfile(row, JSON.parse(row.content_json)) };
  }

  assigned(host_id) {
    return this.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(host_id)?.profile_id ?? null;
  }

  #insertProfile(principal, clean, normal) {
    const profile_id = id('profile');
    const at = now();
    const digest = digestOf(normal);
    requireThat(
      this.store.db.prepare('SELECT COUNT(*) AS n FROM environment_profiles WHERE principal_id=? AND state=?').get(principal, ProfileState.ready).n < LIMITS.profiles,
      'too-many-profiles',
    );
    requireThat(
      !this.store.db.prepare('SELECT 1 FROM environment_profiles WHERE principal_id=? AND name=? AND state=?').get(principal, clean, ProfileState.ready),
      'profile-exists',
    );
    this.store.db.prepare('INSERT INTO environment_profiles VALUES(?,?,?,?,?,?,?,?)')
      .run(profile_id, principal, clean, JSON.stringify(normal), digest, ProfileState.ready, at, at);
    this.store.audit(principal, 'profile.create', profile_id, ProfileState.ready, { name: clean, digest: digest.slice(0, 12) });
    return profile_id;
  }

  #overwriteProfile(principal, row, normal, { name } = {}) {
    const digest = digestOf(normal);
    const clean = name ?? row.name;
    if (clean !== row.name) {
      requireThat(
        !this.store.db.prepare('SELECT 1 FROM environment_profiles WHERE principal_id=? AND name=? AND state=? AND profile_id!=?').get(principal, clean, ProfileState.ready, row.profile_id),
        'profile-exists',
      );
    }
    const changed = row.digest !== digest;
    if (changed || clean !== row.name) {
      this.store.db.prepare('UPDATE environment_profiles SET name=?,content_json=?,digest=?,updated_at=? WHERE profile_id=?')
        .run(clean, JSON.stringify(normal), digest, now(), row.profile_id);
      this.store.audit(principal, 'profile.update', row.profile_id, ProfileState.ready, { name: clean, digest: digest.slice(0, 12) });
    }
    return changed;
  }

  create(principal, { name, content }) {
    const clean = text(name, 'name', LIMITS.name);
    const normal = normalizeContent(content);
    let profile_id;
    this.store.transaction(() => { profile_id = this.#insertProfile(principal, clean, normal); });
    this.#notifyCatalog(collectCatalogChanges(new Set(), null, normal));
    return this.get(principal, profile_id);
  }

  /** Update a profile in place (single-version, Q9=A); verifies optional expectedDigest inside the transaction (#34) and triggers immediate sync to bound hosts when content changes (Q1=C). */
  update(principal, profile_id, { content, name, expectedDigest }) {
    requireThat(expectedDigest === undefined || (typeof expectedDigest === 'string' && DIGEST_RE.test(expectedDigest)), 'invalid-input', 'expected_digest must be a 64-character sha256 hex digest');
    this.#row(principal, profile_id);
    const normal = normalizeContent(content);
    let prevContent = null;
    let changed = false;
    this.store.transaction(() => {
      const current = this.#row(principal, profile_id);
      if (expectedDigest !== undefined && current.digest !== expectedDigest) {
        throw new StudioError('profile-conflict', 'this profile was modified in another tab or session; reload the latest version before saving');
      }
      prevContent = JSON.parse(current.content_json);
      const clean = name === undefined ? current.name : text(name, 'name', LIMITS.name);
      changed = this.#overwriteProfile(principal, current, normal, { name: clean });
    });
    if (changed) {
      const boundHosts = this.#hostsOf(profile_id);
      for (const hid of boundHosts) this.#invalidateSnapshot(hid);
      this.#notifyCatalog(collectCatalogChanges(new Set(), prevContent, normal));
      this.onChange(boundHosts);
    }
    return this.get(principal, profile_id);
  }

  exportDocument(principal, { profile_ids } = {}) {
    const wanted = profile_ids === undefined ? undefined : new Set(profile_ids);
    const rows = this.store.db.prepare('SELECT * FROM environment_profiles WHERE principal_id=? AND state=? ORDER BY name').all(principal, ProfileState.ready);
    if (wanted) for (const pid of wanted) requireThat(rows.some(row => row.profile_id === pid), 'profile-not-found');
    return {
      format: DOCUMENT_FORMAT,
      profiles: rows.filter(row => !wanted || wanted.has(row.profile_id)).map(row => ({ name: row.name, content: JSON.parse(row.content_json) })),
    };
  }

  #planImport(principal, document) {
    fields(document, ['format', 'profiles'], ['format', 'profiles']);
    requireThat(document.format === DOCUMENT_FORMAT, 'unsupported-document', `the format is ${String(document.format).slice(0, 60)}, this version reads ${DOCUMENT_FORMAT}`);
    requireThat(Array.isArray(document.profiles) && document.profiles.length >= 1 && document.profiles.length <= LIMITS.profiles, 'invalid-document', `between 1 and ${LIMITS.profiles} profiles`);
    const seen = new Set();
    const plan = [];
    for (const [at, entry] of document.profiles.entries()) {
      fields(entry, ['name', 'content'], ['name', 'content']);
      const name = text(entry.name, `profiles[${at}].name`, LIMITS.name);
      requireThat(!seen.has(name), 'duplicate-profile-name', name);
      seen.add(name);
      let normal;
      try { normal = normalizeContent(entry.content); }
      catch (error) { throw error instanceof StudioError ? new StudioError(error.code, `${name}: ${error.message}`) : error; }
      const row = this.store.db.prepare('SELECT * FROM environment_profiles WHERE principal_id=? AND name=? AND state=?').get(principal, name, ProfileState.ready);
      const action = !row ? 'create' : row.digest === digestOf(normal) ? 'unchanged' : 'update';
      plan.push({ name, normal, row, action });
    }
    const existing = this.store.db.prepare('SELECT COUNT(*) AS n FROM environment_profiles WHERE principal_id=? AND state=?').get(principal, ProfileState.ready).n;
    requireThat(existing + plan.filter(item => item.action === 'create').length <= LIMITS.profiles, 'too-many-profiles');
    return plan;
  }

  import(principal, document, { dryRun = false } = {}) {
    if (dryRun) {
      return {
        dry_run: true,
        results: this.#planImport(principal, document).map(item => ({
          name: item.name,
          action: item.action,
          ...(item.row ? { profile_id: item.row.profile_id } : {}),
        })),
      };
    }
    const results = [];
    const touched = [];
    const protocols = new Set();
    this.store.transaction(() => {
      for (const item of this.#planImport(principal, document)) {
        if (item.action !== 'unchanged') collectCatalogChanges(protocols, item.row && JSON.parse(item.row.content_json), item.normal);
        if (item.action === 'create') {
          const profile_id = this.#insertProfile(principal, item.name, item.normal);
          results.push({ name: item.name, action: 'created', profile_id });
        } else if (item.action === 'update') {
          this.#overwriteProfile(principal, item.row, item.normal);
          touched.push(item.row.profile_id);
          results.push({ name: item.name, action: 'updated', profile_id: item.row.profile_id });
        } else {
          results.push({ name: item.name, action: 'unchanged', profile_id: item.row.profile_id });
        }
      }
      this.store.audit(principal, 'profile.import', 'document', 'done', {
        created: results.filter(r => r.action === 'created').length,
        updated: touched.length,
        unchanged: results.filter(r => r.action === 'unchanged').length,
      });
    });
    const hostsByProfile = touched.map(profile_id => this.#hostsOf(profile_id));
    for (const hosts of hostsByProfile) for (const hid of hosts) this.#invalidateSnapshot(hid);
    this.#notifyCatalog(protocols);
    for (const hosts of hostsByProfile) this.onChange(hosts);
    return { dry_run: false, results };
  }

  apply(principal, { name, content }) {
    const clean = text(name, 'name', LIMITS.name);
    const existing = this.store.db.prepare('SELECT profile_id FROM environment_profiles WHERE principal_id=? AND name=? AND state=?').get(principal, clean, ProfileState.ready);
    return existing ? this.update(principal, existing.profile_id, { content }) : this.create(principal, { name: clean, content });
  }

  remove(principal, profile_id) {
    const row = this.#row(principal, profile_id);
    requireThat(this.#hostsOf(profile_id).length === 0, 'profile-in-use', 'assign the hosts using it another profile first');
    this.store.transaction(() => {
      this.store.db.prepare('UPDATE environment_profiles SET state=?,updated_at=? WHERE profile_id=?').run(ProfileState.removed, now(), profile_id);
      this.store.audit(principal, 'profile.remove', profile_id, ProfileState.removed, { name: row.name });
    });
    this.#notifyCatalog(collectCatalogChanges(new Set(), JSON.parse(row.content_json), null));
    return { profile_id, removed: true };
  }

  async assign(principal, host_id, profile_id) {
    requireThat(this.store.db.prepare('SELECT 1 FROM hosts WHERE host_id=? AND principal_id=? AND state!=?').get(host_id, principal, HostState.removed), 'host-not-found');
    const prevProfileId = this.assigned(host_id);
    if (profile_id === null) {
      this.store.db.prepare('DELETE FROM host_profiles WHERE host_id=?').run(host_id);
      this.boundProfiles.delete(host_id);
    } else {
      const row = this.#row(principal, profile_id);
      assertCompatibleProfile(row, JSON.parse(row.content_json));
      this.store.db.prepare('INSERT INTO host_profiles VALUES(?,?,?) ON CONFLICT(host_id) DO UPDATE SET profile_id=excluded.profile_id,assigned_at=excluded.assigned_at').run(host_id, profile_id, now());
      this.boundProfiles.set(host_id, profile_id);
    }
    if (profile_id !== prevProfileId) this.#invalidateSnapshot(host_id);
    this.store.audit(principal, 'host.profile', host_id, profile_id === null ? 'cleared' : 'assigned', { profile_id });
    this.notifyAssignmentChange(prevProfileId, profile_id);
    await this.refresh(host_id);
    await this.onChange([host_id]);
    return { host_id, profile_id };
  }

  async check(principal, profile_id) {
    const row = this.#row(principal, profile_id);
    const content = JSON.parse(row.content_json);
    let compatibility_error = null;
    try { normalizeContent(content); }
    catch (err) {
      compatibility_error = { code: err?.code ?? 'incompatible-profile', message: err?.message ?? String(err), migration: MIGRATION_HINT };
    }
    const provider = this.credentials();
    const credentials = [];
    for (const item of collectCredentialRefs(content)) {
      let configured = false;
      if (provider) {
        try { configured = (await provider.describe(item.ref)).configured === true; } catch { configured = false; }
      }
      credentials.push({ ...item, configured });
    }
    return {
      profile_id, provider_available: provider !== undefined, credentials,
      ...(compatibility_error ? { compatible: false, compatibility_error } : {}),
      ready: !compatibility_error && credentials.every(entry => entry.configured),
    };
  }

  async #buildSnapshot(row, content) {
    const provider = this.credentials();
    const topEnv = Object.freeze({ ...(content.env ?? {}) });
    const snapshot = { digest: row.digest, topEnv, backends: {}, backendsPlain: {}, backendCredRefs: {}, secrets: {}, missing: [] };
    for (const [backend, entry] of Object.entries(content.backends ?? {})) {
      const plain = { ...topEnv, ...(entry.env ?? {}) };
      const env = { ...plain };
      const credRefs = Object.values(entry.credentials ?? {});
      if (credRefs.length > 0) snapshot.backendCredRefs[backend] = Object.freeze(credRefs);
      for (const [variable, ref] of Object.entries(entry.credentials ?? {})) {
        let resolved;
        if (provider) { try { resolved = await provider.resolve(ref); } catch { resolved = undefined; } }
        if (resolved?.value) env[variable] = resolved.value; else snapshot.missing.push({ backend, ref });
      }
      snapshot.backendsPlain[backend] = Object.freeze(plain);
      snapshot.backends[backend] = Object.freeze(env);
    }
    if (content.git) {
      let resolved;
      if (provider) { try { resolved = await provider.resolve(content.git.credentials.token); } catch { resolved = undefined; } }
      if (resolved?.value) snapshot.git = Object.freeze({ hosts: content.git.hosts, username: content.git.username, token: resolved.value });
      else snapshot.missing.push({ backend: 'git', ref: content.git.credentials.token });
    }
    for (const ref of content.secrets ?? []) {
      let resolved;
      if (provider) { try { resolved = await provider.resolve(ref); } catch { resolved = undefined; } }
      if (resolved?.value) snapshot.secrets[ref] = resolved.value; else snapshot.missing.push({ backend: 'secret', ref });
    }
    return snapshot;
  }

  /** Validate profile & resolve credentials off-DB before an atomic bootstrap commit (#4817540788). */
  async prepareAssignment(principal, profile_id) {
    const row = this.#row(principal, profile_id);
    const content = assertCompatibleProfile(row, JSON.parse(row.content_json));
    return { profile_id, digest: row.digest, snapshot: await this.#buildSnapshot(row, content) };
  }

  /** Synchronously validate & write host_profiles inside the caller's SQLite transaction. */
  writeAssignmentInTx(principal, host_id, profile_id) {
    const row = this.#row(principal, profile_id);
    assertCompatibleProfile(row, JSON.parse(row.content_json));
    this.store.db.prepare('INSERT INTO host_profiles VALUES(?,?,?) ON CONFLICT(host_id) DO UPDATE SET profile_id=excluded.profile_id,assigned_at=excluded.assigned_at').run(host_id, profile_id, now());
    this.store.audit(principal, 'host.profile', host_id, 'assigned', { profile_id });
    return row.digest;
  }

  async refresh(host_id) {
    const seq = (this.refreshSeq.get(host_id) ?? 0) + 1;
    this.refreshSeq.set(host_id, seq);
    const assignment = this.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(host_id);
    if (!assignment) {
      const prev = this.boundProfiles.get(host_id) ?? null;
      this.boundProfiles.delete(host_id);
      this.snapshots.delete(host_id);
      if (prev !== null) this.notifyAssignmentChange(prev, null);
      return;
    }
    this.boundProfiles.set(host_id, assignment.profile_id);
    const row = this.store.db.prepare('SELECT * FROM environment_profiles WHERE profile_id=? AND state=?').get(assignment.profile_id, ProfileState.ready);
    if (!row) { this.snapshots.delete(host_id); return; }
    if (this.snapshots.get(host_id)?.digest !== row.digest) this.snapshots.delete(host_id);
    let content;
    try { content = assertCompatibleProfile(row, JSON.parse(row.content_json)); }
    catch (err) {
      if (this.refreshSeq.get(host_id) !== seq) return;
      this.snapshots.set(host_id, { digest: row.digest, backends: {}, secrets: {}, missing: [], incompatible: { code: err.code, message: err.message } });
      return;
    }
    const snapshot = await this.#buildSnapshot(row, content);
    // Fence: drop stale async resolution if a newer refresh/dropHost ran while we awaited credentials.
    if (this.refreshSeq.get(host_id) !== seq) return;
    this.snapshots.set(host_id, snapshot);
  }

  async refreshAll() {
    const hosts = this.store.db.prepare('SELECT host_id FROM host_profiles').all();
    await Promise.all(hosts.map(row => this.refresh(row.host_id)));
  }

  dropHost(host_id) {
    const prevProfileId = this.assigned(host_id) ?? this.boundProfiles.get(host_id) ?? null;
    this.refreshSeq.set(host_id, (this.refreshSeq.get(host_id) ?? 0) + 1);
    this.store.db.prepare('DELETE FROM host_profiles WHERE host_id=?').run(host_id);
    this.boundProfiles.delete(host_id);
    this.snapshots.delete(host_id);
    this.notifyAssignmentChange(prevProfileId, null);
  }

  #requireSnapshot(host_id) {
    const snapshot = this.snapshots.get(host_id);
    if (snapshot === undefined) {
      requireThat(this.assigned(host_id) === null, 'profile-not-ready', 'the host\'s profile has not been loaded yet; try again');
      return null;
    }
    if (snapshot.incompatible) throw new StudioError(snapshot.incompatible.code, snapshot.incompatible.message);
    return snapshot;
  }

  gitCredentials(host_id) {
    const snapshot = this.#requireSnapshot(host_id);
    if (!snapshot) return [];
    const missing = snapshot.missing.filter(entry => entry.backend === 'git');
    if (missing.length > 0) throw new StudioError('credential-not-configured', `the host's profile needs ${missing[0].ref} for git, which is not set`);
    return snapshot.git ? snapshot.git.hosts.map(host => ({ host, username: snapshot.git.username, token: snapshot.git.token })) : [];
  }

  /** Return configured Git hosts for sandbox Egress Gateway routing (I10: fail-closed, never leaks plaintext tokens). */
  gitHosts(host_id) {
    const snapshot = this.#requireSnapshot(host_id);
    if (!snapshot) return [];
    const missing = snapshot.missing.filter(entry => entry.backend === 'git');
    if (missing.length > 0) throw new StudioError('credential-not-configured', `the host's profile needs ${missing[0].ref} for git, which is not set`);
    return snapshot.git ? [...snapshot.git.hosts] : [];
  }

  /** Resolve every declared AGENT_STUDIO_* ref in a Profile into memory only (shared by DaemonDeployer & sandbox registry login). */
  resolveAllSecrets(content) { return resolveAllProfileSecrets(this.credentials?.(), content); }

  /** Resolve optional private registry credentials strictly for the Profile's bound registry host (never sent to an overridden registry). */
  resolveRegistryAuth(principal, host_id, image) { return resolveBoundRegistryAuth(this.assignedForExecution(principal, host_id), this.credentials?.(), image); }

  backendEnv(host_id, backend) {
    const snapshot = this.#requireSnapshot(host_id);
    if (!snapshot) return {};
    const aliases = backend === 'claude' ? ['claude', 'claude-code'] : backend === 'claude-code' ? ['claude-code', 'claude'] : [backend];
    const missing = snapshot.missing.filter(entry => aliases.includes(entry.backend));
    if (missing.length > 0) throw new StudioError('credential-not-configured', `the host's profile needs ${[...new Set(missing.map(entry => entry.ref))].join(', ')}, which is not set`);
    let merged = snapshot.topEnv ?? {};
    for (const key of [...aliases].reverse()) {
      if (snapshot.backends[key]) merged = { ...merged, ...snapshot.backends[key] };
    }
    return Object.freeze(merged);
  }

  /** Sandbox-safe env projection (I10 / #36): never injects resolved backends.<name>.credentials into Docker containers. */
  sandboxBackendEnv(host_id, backend) {
    const snapshot = this.#requireSnapshot(host_id);
    if (!snapshot) return {};
    const aliases = backend === 'claude' ? ['claude', 'claude-code'] : backend === 'claude-code' ? ['claude-code', 'claude'] : [backend];
    const forbidden = aliases.find(key => snapshot.backendCredRefs?.[key]?.length > 0);
    if (forbidden) throw new StudioError('sandbox-backend-credentials-forbidden', `sandbox cannot inject backends.${forbidden}.credentials into container; use model_config + Egress Gateway (I10)`);
    let merged = snapshot.topEnv ?? {};
    for (const key of [...aliases].reverse()) {
      if (snapshot.backendsPlain?.[key]) merged = { ...merged, ...snapshot.backendsPlain[key] };
    }
    return Object.freeze(merged);
  }
}
