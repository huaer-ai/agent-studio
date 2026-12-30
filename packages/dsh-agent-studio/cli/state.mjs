// Backing up and restoring Agent Studio's own state (V-304, CK-03).
//
// What is Agent Studio's: one SQLite database, `bindings.sqlite` in the state directory (hosts, workspaces,
// profiles and their versions, the audit log). What is NOT, and so is not here: dsh's own home (its workspaces,
// sessions and the credential store that holds the VALUES behind profile references), the helper installed on
// each host (it is re-verified by digest and re-uploaded by `host refresh`), and the readiness and login files
// (they belong to one running process and are secrets). Back dsh's home up with it; docs/12 says how.
//
// A backup is a directory: `bindings.sqlite`, a consistent snapshot taken with `VACUUM INTO` (safe while dsh is
// running, WAL notwithstanding), and `manifest.json` with the schema version, a checksum, row counts and the
// plugin version. A restore checks all of that first, refuses while dsh is running, refuses a backup made by a
// newer version than this one understands, and never deletes anything: the state it replaces is moved aside.
import {chmodSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,rmdirSync,writeFileSync} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CURRENT_SCHEMA_VERSION,Store,migrateLegacyOpFingerprintsDb} from '../store.mjs';
import {BACKENDS,canonical,digestOf,normalizeContent} from '../profiles/schema.mjs';
import {validateStoredForgeShape} from '../profiles/forge-schema.mjs';

export class StateError extends Error { constructor(code,message) {super(message);this.code=code;} }
const fail=(code,message)=>{throw new StateError(code,message);};

export const MANIFEST_FORMAT=1;
const DATABASE='bindings.sqlite';
const DAEMON_TOKENS='daemon-tokens.json';
// Tables worth counting in the manifest, so a person can see what a backup holds without opening it.
const COUNTED=['hosts','workspaces','environment_profiles','host_profiles','audit_events','studio_projects','budget_ledger_entries','studio_memory_entries','studio_assistant_tasks','studio_workflow_runs'];

const sha256=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const pluginVersion=()=>JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;

function open(path,{readOnly=false}={}) {
  try {
    const db=new DatabaseSync(path,{readOnly});
    if(!readOnly) {try {db.exec('PRAGMA busy_timeout=5000');} catch {/* ignore */}}
    return db;
  }
  catch(error) {fail('database-unreadable',`cannot open ${path}: ${error.message}`);}
}
function counts(db) {
  const present=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
  return Object.fromEntries(COUNTED.filter(name=>present.has(name)).map(name=>[name,db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n]));
}
/** Whether a process that wrote readiness files in this state directory is still alive. */
function running(state) {
  try {
    const ready=JSON.parse(readFileSync(join(state,'ready.json'),'utf8'));
    if(!Number.isInteger(ready?.pid) || ready.pid<=0) return false;
    process.kill(ready.pid,0);
    return ready.pid;
  } catch(error) {
    if(error.code==='EPERM') return true; // alive, owned by someone else
    return false;
  }
}

const MIN_STUDIO_SCHEMA_VERSION=10;
const TOKEN_HASH_RE=/^[a-f0-9]{64}$/;
const PROFILE_TOP_KEYS=new Set(['backends','git','forge','env','secrets','egress_rules','model_config','skills','mcp_servers','plugins','sandbox_spec','harnesses']);
const VALID_PROFILE_BACKENDS=new Set(BACKENDS);
const PROFILE_MIGRATION_HINT='Update this profile via `profile.apply` or `profile.update` to migrate it to the current runtime schema before activating it on a host.';
const isPlainObj=v=>v!==null && typeof v==='object' && !Array.isArray(v);

function validateStoredProfileShape(parsed,descriptor) {
  for(const key of Object.keys(parsed)) {
    if(!PROFILE_TOP_KEYS.has(key)) fail('backup-corrupt',`${descriptor} has unknown field "${key}"`);
  }
  if(parsed.backends!==undefined) {
    if(!isPlainObj(parsed.backends)) fail('backup-corrupt',`${descriptor} backends must be an object`);
    for(const [name,entry] of Object.entries(parsed.backends)) {
      if(!VALID_PROFILE_BACKENDS.has(name)) fail('backup-corrupt',`${descriptor} has unknown backend "${name}"`);
      if(!isPlainObj(entry)) fail('backup-corrupt',`${descriptor} backends.${name} must be an object`);
      if(entry.env!==undefined && !isPlainObj(entry.env)) fail('backup-corrupt',`${descriptor} backends.${name}.env must be an object`);
      if(entry.credentials!==undefined && !isPlainObj(entry.credentials)) fail('backup-corrupt',`${descriptor} backends.${name}.credentials must be an object`);
    }
  }
  if(parsed.git!==undefined) {
    if(!isPlainObj(parsed.git)) fail('backup-corrupt',`${descriptor} git must be an object`);
    if(parsed.git.hosts!==undefined && (!Array.isArray(parsed.git.hosts) || parsed.git.hosts.some(h=>typeof h!=='string'))) fail('backup-corrupt',`${descriptor} git.hosts must be an array of strings`);
    if(parsed.git.credentials!==undefined && !isPlainObj(parsed.git.credentials)) fail('backup-corrupt',`${descriptor} git.credentials must be an object`);
  }
  if(parsed.env!==undefined && !isPlainObj(parsed.env)) fail('backup-corrupt',`${descriptor} env must be an object`);
  if(parsed.secrets!==undefined && (!Array.isArray(parsed.secrets) || parsed.secrets.some(s=>typeof s!=='string'))) fail('backup-corrupt',`${descriptor} secrets must be an array of strings`);
  if(parsed.egress_rules!==undefined && (!Array.isArray(parsed.egress_rules) || parsed.egress_rules.some(r=>!isPlainObj(r)))) fail('backup-corrupt',`${descriptor} egress_rules must be an array of objects`);
  if(parsed.model_config!==undefined) {
    if(!isPlainObj(parsed.model_config)) fail('backup-corrupt',`${descriptor} model_config must be an object`);
    for(const key of Object.keys(parsed.model_config)) {
      if(key!=='providers' && key!=='backend_bindings') fail('backup-corrupt',`${descriptor} model_config has unknown field "${key}"`);
    }
    if(parsed.model_config.providers!==undefined && (!isPlainObj(parsed.model_config.providers) || Object.values(parsed.model_config.providers).some(p=>!isPlainObj(p) || (p.headers!==undefined && !isPlainObj(p.headers))))) {
      fail('backup-corrupt',`${descriptor} model_config.providers must be an object of objects`);
    }
    if(parsed.model_config.backend_bindings!==undefined) {
      if(!isPlainObj(parsed.model_config.backend_bindings)) fail('backup-corrupt',`${descriptor} model_config.backend_bindings must be an object`);
      for(const [bk,binding] of Object.entries(parsed.model_config.backend_bindings)) {
        if(!VALID_PROFILE_BACKENDS.has(bk)) fail('backup-corrupt',`${descriptor} model_config.backend_bindings has unknown backend "${bk}"`);
        if(!isPlainObj(binding)) fail('backup-corrupt',`${descriptor} model_config.backend_bindings.${bk} must be an object`);
      }
    }
  }
  if(parsed.skills!==undefined && (!Array.isArray(parsed.skills) || parsed.skills.some(s=>typeof s!=='string'))) fail('backup-corrupt',`${descriptor} skills must be an array of strings`);
  if(parsed.mcp_servers!==undefined) {
    if(!isPlainObj(parsed.mcp_servers)) fail('backup-corrupt',`${descriptor} mcp_servers must be an object of objects`);
    for(const [name,srv] of Object.entries(parsed.mcp_servers)) {
      if(!isPlainObj(srv)) fail('backup-corrupt',`${descriptor} mcp_servers.${name} must be an object`);
      if(srv.env!==undefined && !isPlainObj(srv.env)) fail('backup-corrupt',`${descriptor} mcp_servers.${name}.env must be an object`);
      if(srv.credentials!==undefined && !isPlainObj(srv.credentials)) fail('backup-corrupt',`${descriptor} mcp_servers.${name}.credentials must be an object`);
    }
  }
  if(parsed.plugins!==undefined && (!Array.isArray(parsed.plugins) || parsed.plugins.some(p=>!isPlainObj(p)))) fail('backup-corrupt',`${descriptor} plugins must be an array of objects`);
  if(parsed.sandbox_spec!==undefined && !isPlainObj(parsed.sandbox_spec)) fail('backup-corrupt',`${descriptor} sandbox_spec must be an object`);
  if(parsed.harnesses!==undefined) {
    if(!isPlainObj(parsed.harnesses)) fail('backup-corrupt',`${descriptor} harnesses must be an object`);
    for(const [hid,spec] of Object.entries(parsed.harnesses)) {
      if(!isPlainObj(spec)) fail('backup-corrupt',`${descriptor} harnesses.${hid} must be an object`);
    }
  }
  validateStoredForgeShape(parsed,descriptor,fail);
}

function validateProfileRowContent(raw,digest,descriptor,profileId) {
  if(typeof raw!=='string' || raw.trim().length===0) fail('backup-corrupt',`${descriptor} has empty content_json`);
  let parsed;
  try {parsed=JSON.parse(raw);}
  catch(error) {fail('backup-corrupt',`${descriptor} has invalid content_json: ${error.message}`);}
  if(!isPlainObj(parsed)) fail('backup-corrupt',`${descriptor} content_json must be a JSON object`);
  // 1) Integrity check against writer's canonicalized stored content (catches any tampering).
  const storedDigest=digestOf(canonical(parsed));
  if(typeof digest!=='string' || digest!==storedDigest) {
    fail('backup-corrupt',`${descriptor} digest does not match stored content (expected ${storedDigest.slice(0,12)}, got ${String(digest ?? '').slice(0,12)})`);
  }
  // 2) Structural shape check (rejects corrupt field types such as egress_rules:{}, backends:[]).
  validateStoredProfileShape(parsed,descriptor);
  // 3) Current runtime compatibility check: never misreport intact legacy profiles as corrupt;
  //    report explicit incompatibility + migration hint so rollback backups remain usable.
  try {normalizeContent(parsed);return null;}
  catch(error) {
    return {profile_id:profileId,code:error?.code ?? 'incompatible-profile',message:error?.message ?? String(error),migration:PROFILE_MIGRATION_HINT};
  }
}

/** Validate profile content_json & digest integrity and collect any current-runtime compatibility warnings. */
function validateProfileContents(db,version,present,label='the snapshot') {
  if(!present.has('environment_profiles')) return [];
  const hasProfileVersions=present.has('environment_profile_versions');
  if(version===13 && !hasProfileVersions) {
    fail('backup-corrupt',`${label} schema-13 database is missing environment_profile_versions`);
  }
  const incompatible=[];
  if(hasProfileVersions) {
    const activeProfiles=db.prepare(`
      SELECT p.profile_id, p.version, v.profile_id AS version_present, v.content_json, v.digest
      FROM environment_profiles p
      LEFT JOIN environment_profile_versions v
        ON v.profile_id = p.profile_id AND v.version = p.version
      WHERE p.state != 'removed'
    `).all();
    for(const row of activeProfiles) {
      if(!row.version_present) {
        fail('backup-corrupt',`${label} profile ${row.profile_id} points to missing version ${row.version}`);
      }
      const warn=validateProfileRowContent(row.content_json,row.digest,`${label} profile ${row.profile_id}@v${row.version}`,row.profile_id);
      if(warn) incompatible.push(warn);
    }
    return incompatible;
  }
  if(version>=14) {
    const cols=new Set(db.prepare('PRAGMA table_info(environment_profiles)').all().map(col=>col.name));
    if(!cols.has('content_json') || !cols.has('digest')) {
      fail('backup-corrupt',`${label} environment_profiles table is missing content_json or digest`);
    }
    const activeProfiles=db.prepare("SELECT profile_id, content_json, digest FROM environment_profiles WHERE state != 'removed'").all();
    for(const row of activeProfiles) {
      const warn=validateProfileRowContent(row.content_json,row.digest,`${label} profile ${row.profile_id}`,row.profile_id);
      if(warn) incompatible.push(warn);
    }
  }
  return incompatible;
}

/** Verify an existing snapshot is a genuine Agent Studio database before Store initialization/migration runs. */
function validateStudioSnapshotSchema(db,version) {
  if(!Number.isInteger(version) || version<MIN_STUDIO_SCHEMA_VERSION) {
    fail('backup-corrupt',`the snapshot is not an Agent Studio database (schema version ${version})`);
  }
  if(version>CURRENT_SCHEMA_VERSION) {
    fail('newer-database',`this database has schema ${version}; this version understands up to ${CURRENT_SCHEMA_VERSION}`);
  }
  const present=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
  const required=['schema_migrations','deployment','audit_events'];
  if(version>=11) required.push('hosts');
  if(version>=12) required.push('workspaces');
  if(version>=13) required.push('environment_profiles','host_profiles');
  if(version>=16) required.push('pr_bindings','pr_reaction_events');
  if(version>=17) required.push('autopilot_rules','autopilot_runs');
  if(version>=18) required.push('push_subscriptions','notification_channels','approval_nonces');
  if(version>=19) required.push('run_history','run_events');
  if(version>=20) required.push('studio_projects','studio_project_workspaces','budget_ledger_entries','studio_memory_entries','studio_triage_items','studio_human_checkpoints','studio_playbooks','studio_workflow_runs','studio_workflow_stages');
  if(version>=21) required.push('studio_assistant_tasks');
  const missing=required.filter(name=>!present.has(name));
  if(missing.length>0) fail('backup-corrupt',`the snapshot is missing required Agent Studio tables: ${missing.join(', ')}`);
  let principal;
  try {principal=db.prepare("SELECT value FROM deployment WHERE key='principal_id'").get()?.value;}
  catch(error) {fail('backup-corrupt',`the snapshot deployment table cannot be read: ${error.message}`);}
  if(typeof principal!=='string' || principal.trim().length===0) {
    fail('backup-corrupt','the snapshot is missing a valid Agent Studio principal_id');
  }
  return validateProfileContents(db,version,present,'the snapshot');
}

/** Verify PRAGMA foreign_key_check finds zero dangling foreign-key references. */
function checkForeignKeys(db,label='the snapshot') {
  let violations;
  try {violations=db.prepare('PRAGMA foreign_key_check').all();}
  catch(error) {fail('backup-corrupt',`${label} failed foreign key check: ${error.message}`);}
  if(violations.length>0) {
    const tables=[...new Set(violations.map(v=>v.table))].join(', ');
    fail('backup-corrupt',`${label} has ${violations.length} foreign key violation(s) in: ${tables}`);
  }
}

/** Validate daemon-tokens.json against DaemonHub's host_id -> 64-hex SHA-256 mapping format and return the map. */
function validateDaemonTokensFile(tokenPath) {
  let parsed;
  try {parsed=JSON.parse(readFileSync(tokenPath,'utf8'));}
  catch(error) {fail('backup-corrupt',`${DAEMON_TOKENS} is not valid JSON: ${error.message}`);}
  if(!parsed || typeof parsed!=='object' || Array.isArray(parsed)) {
    fail('backup-corrupt',`${DAEMON_TOKENS} must be a JSON object mapping host_id to a 64-char SHA-256 hex digest`);
  }
  const map=new Map();
  for(const [hostId,hash] of Object.entries(parsed)) {
    if(typeof hostId!=='string' || hostId.length===0 || typeof hash!=='string' || !TOKEN_HASH_RE.test(hash)) {
      fail('backup-corrupt',`${DAEMON_TOKENS} contains an invalid entry for host "${hostId}"`);
    }
    map.set(hostId,hash);
  }
  return map;
}

/**
 * Verify every non-removed reverse-WS host matches the 4-state token contract (#4817645095, #4817705862):
 * 1) valid 64-hex tools.daemon_token_hash -> valid
 * 2) explicit tools.daemon_token_hash === null (revoked) -> valid (persisted revoked state; restore keeps old token invalid)
 * 3) valid tools object omitting daemon_token_hash (legacy) -> requires valid entry in daemon-tokens.json
 * 4) corrupt/non-object tools_json or invalid non-null daemon_token_hash -> backup-corrupt
 */
function validateReverseHostTokens(db,tokenMap) {
  const hasHosts=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hosts'").get();
  if(!hasHosts) return;
  const missing=[];
  for(const row of db.prepare("SELECT host_id, transport, tools_json FROM hosts WHERE state != 'removed'").all()) {
    let tools;
    try {tools=JSON.parse(row.tools_json ?? '{}');}
    catch(error) {fail('backup-corrupt',`host ${row.host_id} has invalid tools_json: ${error.message}`);}
    if(!tools || typeof tools!=='object' || Array.isArray(tools)) fail('backup-corrupt',`host ${row.host_id} has non-object tools_json`);
    if(row.transport!=='daemon' && tools.reverse_ws!==true) continue;
    if(Object.hasOwn(tools,'daemon_token_hash')) {
      if(tools.daemon_token_hash===null || (typeof tools.daemon_token_hash==='string' && TOKEN_HASH_RE.test(tools.daemon_token_hash))) continue;
      fail('backup-corrupt',`host ${row.host_id} has an invalid daemon_token_hash in tools_json`);
    }
    if(!tokenMap || !tokenMap.has(row.host_id)) missing.push(row.host_id);
  }
  if(missing.length>0) {
    if(!tokenMap) fail('backup-corrupt',`${DAEMON_TOKENS} is missing but reverse-ws host(s) require daemon tokens: ${missing.join(', ')}`);
    fail('backup-corrupt',`${DAEMON_TOKENS} is missing token mapping(s) for reverse-ws host(s): ${missing.join(', ')}`);
  }
}

/**
 * Snapshot the state into a new directory. Safe while dsh runs. The directory must not exist or be empty.
 * @returns the manifest
 */
export function backupState({state,out,clock=()=>new Date()}) {
  state=resolve(state);out=resolve(out);
  const database=join(state,DATABASE);
  if(!existsSync(database)) fail('no-state',`no ${DATABASE} in ${state}`);
  const existed=existsSync(out);
  if(existed && readdirSync(out).length>0) fail('backup-target-not-empty',`${out} already holds files: choose a new directory`);
  const created=[];
  const cleanup=()=>{
    if(!existed) {rmSync(out,{recursive:true,force:true});return;}
    for(const file of created) rmSync(file,{recursive:true,force:true});
  };
  mkdirSync(out,{recursive:true,mode:0o700});chmodSync(out,0o700);
  const target=join(out,DATABASE);
  created.push(target,`${target}-wal`,`${target}-shm`,`${target}-journal`);
  const source=open(database);
  let manifest;
  try {
    source.prepare('VACUUM INTO ?').run(target);
  } catch(error) {
    cleanup();
    fail('backup-failed',`could not snapshot the database: ${error.message}`);
  } finally {source.close();}
  chmodSync(target,0o600);
  // I9 (#56): reject databases from a newer schema version BEFORE running any write/migration on the snapshot.
  const preCheck=open(target,{readOnly:true});
  let preVersion;
  try { preVersion=preCheck.prepare('PRAGMA user_version').get().user_version; }
  catch(error) { preCheck.close(); cleanup(); fail('backup-corrupt',`the snapshot cannot be read as a database: ${error.message}`); }
  preCheck.close();
  if(Number.isInteger(preVersion) && preVersion>CURRENT_SCHEMA_VERSION) {
    cleanup();
    fail('newer-database',`this database has schema ${preVersion}; this version understands up to ${CURRENT_SCHEMA_VERSION}`);
  }
  const snapRw=open(target);
  let migrateErr=null;
  try {
    if(migrateLegacyOpFingerprintsDb(snapRw)>0) snapRw.exec('VACUUM');
  } catch(error) { migrateErr=error; }
  finally { snapRw.close(); }
  if(migrateErr) {
    cleanup();
    fail('backup-failed',`could not migrate snapshot fingerprints: ${migrateErr.message}`);
  }
  const snapshot=open(target,{readOnly:true});
  try {
    let integrity,version;
    try {integrity=snapshot.prepare('PRAGMA integrity_check').get().integrity_check;version=snapshot.prepare('PRAGMA user_version').get().user_version;}
    catch(error) {fail('backup-corrupt',`the snapshot cannot be read as a database: ${error.message}`);}
    if(integrity!=='ok') fail('backup-corrupt',`the snapshot failed its integrity check: ${integrity}`);
    const incompatible=validateStudioSnapshotSchema(snapshot,version);
    checkForeignKeys(snapshot);
    let daemonTokensSha;
    let tokenMap=null;
    const srcTokens=join(state,DAEMON_TOKENS);
    if(existsSync(srcTokens)) {
      const dstTokens=join(out,DAEMON_TOKENS);
      created.push(dstTokens);
      copyFileSync(srcTokens,dstTokens);
      chmodSync(dstTokens,0o600);
      tokenMap=validateDaemonTokensFile(dstTokens);
      daemonTokensSha=sha256(dstTokens);
    }
    validateReverseHostTokens(snapshot,tokenMap);
    manifest={format:MANIFEST_FORMAT,created_at:clock().toISOString(),plugin_version:pluginVersion(),schema_version:version,
      database:DATABASE,sha256:sha256(target),...(daemonTokensSha?{daemon_tokens:DAEMON_TOKENS,daemon_tokens_sha256:daemonTokensSha}:{}),rows:counts(snapshot),
      ...(incompatible.length>0?{incompatible_profiles:incompatible}:{}),
      not_included:['dsh home (sessions, workspaces, credential values)','hosts\' helper installs','readiness and login files']};
  } catch(error) {cleanup();throw error;}
  finally {snapshot.close();}
  const manifestPath=join(out,'manifest.json');
  created.push(manifestPath);
  try {writeFileSync(manifestPath,`${JSON.stringify(manifest,null,2)}\n`,{mode:0o600});}
  catch(error) {cleanup();throw error;}
  return manifest;
}

/** Validate that the current Store can open and migrate a backup snapshot on a private temp copy without mutating the backup. */
function probeStoreOpenable(snapshot) {
  const probeDir=mkdtempSync(join(tmpdir(),'agent-studio-verify-'));
  let probe;
  try {
    chmodSync(probeDir,0o700);
    const probeDb=join(probeDir,DATABASE);
    copyFileSync(snapshot,probeDb);
    chmodSync(probeDb,0o600);
    probe=new Store(probeDir);
    checkForeignKeys(probe.db,'the migrated snapshot');
    const migratedTables=new Set(probe.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
    const incompatible_profiles=validateProfileContents(probe.db,CURRENT_SCHEMA_VERSION,migratedTables,'the migrated snapshot');
    const rows=counts(probe.db);
    const workspaces=probe.db.prepare("SELECT anchor_path FROM workspaces WHERE state='ready'").all().map(row=>row.anchor_path);
    const allWorkspaces=probe.db.prepare('SELECT anchor_path FROM workspaces').all().map(row=>row.anchor_path);
    return {rows,workspaces,allWorkspaces,incompatible_profiles};
  } catch(error) {
    if(error instanceof StateError) throw error;
    const err=new StateError('backup-corrupt',`the snapshot cannot be opened or migrated: ${error.message}`);
    err.cause=error;
    throw err;
  } finally {
    try { probe?.close(); } catch (closeErr) { void closeErr; }
    rmSync(probeDir,{recursive:true,force:true});
  }
}

/** Everything a restore would check, without changing anything. */
export function verifyBackup(from) {
  from=resolve(from);
  let manifest;
  try {manifest=JSON.parse(readFileSync(join(from,'manifest.json'),'utf8'));}
  catch(error) {fail('no-manifest',error.code==='ENOENT'?`${from} is not a backup: no manifest.json`:`the manifest cannot be read: ${error.message}`);}
  if(manifest?.format!==MANIFEST_FORMAT) fail('unsupported-backup',`the backup format is ${manifest?.format}, this version reads ${MANIFEST_FORMAT}`);
  if(manifest.database!==DATABASE) fail('unsupported-backup','the manifest names an unexpected database file');
  const snapshot=join(from,DATABASE);
  if(!existsSync(snapshot)) fail('no-snapshot',`${DATABASE} is missing from the backup`);
  if(sha256(snapshot)!==manifest.sha256) fail('backup-tampered',`${DATABASE} does not match the checksum in the manifest`);
  if(manifest.daemon_tokens && !manifest.daemon_tokens_sha256) fail('backup-tampered',`${DAEMON_TOKENS} is missing its checksum in the manifest`);
  let tokenMap=null;
  if(manifest.daemon_tokens_sha256) {
    const tokenSnap=join(from,DAEMON_TOKENS);
    if(!existsSync(tokenSnap)) fail('no-snapshot',`${DAEMON_TOKENS} is missing from the backup`);
    if(sha256(tokenSnap)!==manifest.daemon_tokens_sha256) fail('backup-tampered',`${DAEMON_TOKENS} does not match the checksum in the manifest`);
    tokenMap=validateDaemonTokensFile(tokenSnap);
  }
  const db=open(snapshot,{readOnly:true});
  try {
    let integrity,version;
    // The file opens lazily: a file that is not a database only says so at the first statement.
    try {integrity=db.prepare('PRAGMA integrity_check').get().integrity_check;version=db.prepare('PRAGMA user_version').get().user_version;}
    catch(error) {fail('backup-corrupt',`the snapshot cannot be read as a database: ${error.message}`);}
    if(integrity!=='ok') fail('backup-corrupt',`the snapshot failed its integrity check: ${integrity}`);
    if(version!==manifest.schema_version) fail('backup-tampered','the schema version in the manifest does not match the snapshot');
    if(version>CURRENT_SCHEMA_VERSION) fail('newer-database',`this backup has schema ${version}; this version understands up to ${CURRENT_SCHEMA_VERSION}: restore it with the version that made it, or a newer one`);
    validateStudioSnapshotSchema(db,version);
    checkForeignKeys(db);
    validateReverseHostTokens(db,tokenMap);
  } finally {db.close();}
  const {rows,workspaces,allWorkspaces,incompatible_profiles}=probeStoreOpenable(snapshot);
  return {manifest,rows,workspaces,allWorkspaces,incompatible_profiles};
}

const canonicalPath=p=>{const abs=resolve(p);try {return realpathSync(abs);} catch {return abs;}};
function makePreviousDir(dir,stamp) {
  for(let n=0;;n++) {
    const candidate=join(dir,n===0?`previous-${stamp}`:`previous-${stamp}-${n}`);
    try {mkdirSync(candidate,{mode:0o700});return candidate;}
    catch(err) {if(err?.code!=='EEXIST') throw err;}
  }
}

/**
 * Put a backup in place as the state. Refuses while dsh runs there. The state it replaces is moved to
 * `previous-<time>/` inside the state directory, never deleted. The anchor directories of the restored ready
 * workspaces are recreated (empty, private), because dsh needs each to exist.
 */
export function restoreState({from,state,clock=()=>new Date(),copyFile=copyFileSync,rename=renameSync}) {
  from=resolve(from);state=resolve(state);
  if(canonicalPath(from)===canonicalPath(state)) fail('invalid-state-path','backup directory and state directory must be different');
  const pid=running(state);
  if(pid) fail('dsh-running',`dsh (pid ${pid===true?'of another user':pid}) is running with this state directory: stop it before restoring`);
  const {manifest,workspaces,allWorkspaces,incompatible_profiles}=verifyBackup(from);
  // Check ALL workspace rows (including failed/unknown/removed) with normalized paths so cleanup can NEVER rm outside state/anchors (#56).
  const anchors_root=`${join(state,'anchors')}/`;
  const moved=(allWorkspaces ?? workspaces).filter(anchor=>typeof anchor!=='string' || !anchor.startsWith('/') || !resolve(anchor).startsWith(anchors_root));
  if(moved.length>0) fail('state-moved',`the backup was made in another place (its workspaces' anchors are not under ${anchors_root}): restore into the same state directory, or move dsh's whole home together with it`);
  mkdirSync(state,{recursive:true,mode:0o700});chmodSync(state,0o700);
  const stamp=clock().toISOString().replace(/[:.]/g,'-'),tag=randomBytes(6).toString('hex');
  const staged=[[join(from,DATABASE),join(state,`.restore-${tag}-${DATABASE}`),join(state,DATABASE)]];
  if(manifest.daemon_tokens_sha256) staged.push([join(from,DAEMON_TOKENS),join(state,`.restore-${tag}-${DAEMON_TOKENS}`),join(state,DAEMON_TOKENS)]);
  const movedAside=[],installed=[];
  let previous;
  try {
    for(const [src,tmp] of staged) {copyFile(src,tmp);chmodSync(tmp,0o600);}
    const existing=[...['','-wal','-shm','-journal'].map(s=>join(state,`${DATABASE}${s}`)),join(state,DAEMON_TOKENS)].filter(existsSync);
    if(existing.length>0) {
      previous=makePreviousDir(state,stamp);
      for(const live of existing) {const dst=join(previous,live.slice(state.length+1));rename(live,dst);movedAside.push([dst,live]);}
    }
    for(const [,tmp,dst] of staged) {rename(tmp,dst);installed.push(dst);}
  } catch(err) {
    for(const dst of installed) {try {rmSync(dst,{force:true});} catch(e) {void e;}}
    for(const [bak,live] of movedAside.reverse()) {try {renameSync(bak,live);} catch(e) {void e;}}
    if(previous) {try {rmdirSync(previous);} catch(e) {void e;}}
    for(const [,tmp] of staged) {try {rmSync(tmp,{force:true});} catch(e) {void e;}}
    throw err;
  }
  const anchors=[];
  for(const anchor of workspaces) {
    if(!existsSync(anchor)) {mkdirSync(anchor,{recursive:true,mode:0o700});chmodSync(anchor,0o700);anchors.push(anchor);}
  }
  return {restored_from:from,schema_version:manifest.schema_version,created_at:manifest.created_at,rows:manifest.rows,previous_state:previous ?? null,anchors_recreated:anchors.length,...(incompatible_profiles.length>0?{incompatible_profiles}:{})};
}
