// Backing up and restoring Agent Studio's state, and the data side of an upgrade and rollback (V-304, CK-03):
// real SQLite databases, a real store, real files. The upgrade is the schema migration this code really has
// (12 to 13); the rollback is restoring the backup taken before it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CURRENT_SCHEMA_VERSION,Store} from '../../packages/dsh-agent-studio/store.mjs';
import {StateError,backupState,restoreState,verifyBackup} from '../../packages/dsh-agent-studio/cli/state.mjs';
import {digestOf,normalizeContent} from '../../packages/dsh-agent-studio/profiles/schema.mjs';
import {ClientError} from '../../packages/dsh-agent-studio/cli/client.mjs';
import {UsageError} from '../../packages/dsh-agent-studio/cli/args.mjs';
import {execute} from '../../packages/dsh-agent-studio/cli/commands.mjs';

const code=expected=>error=>error instanceof StateError && error.code===expected;
const mode=path=>statSync(path).mode & 0o777;

/** A state directory with a real store holding a host, a workspace (with its anchor) and a profile. */
function makeState(name='state') {
  const base=mkdtempSync(join(tmpdir(),'agent-studio-state-'));
  const state=join(base,name);
  const store=new Store(state);
  const principal=store.principal;
  const host=(id,hostName)=>store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
    VALUES(?,?,?,'ssh',?,'["gpu"]','ready',1,'{}','t','t')`).run(id,principal,hostName,hostName);
  const workspace=(id,hostId)=>{
    const anchor=join(state,'anchors',id);mkdirSync(anchor,{recursive:true,mode:0o700});
    store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at) VALUES(?,?,?,?,?,?,'ready','t','t')`).run(id,principal,id,hostId,`/srv/${id}`,anchor);
    return anchor;
  };
  host('host-a','alpha');
  const anchor=workspace('ws-1','host-a');
  const p0=normalizeContent({backends:{}});
  store.db.prepare("INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at) VALUES('p1',?,'team',?,?,'ready','t','t')").run(principal,JSON.stringify(p0),digestOf(p0));
  return {base,state,store,principal,host,workspace,anchor,clean:()=>{try {store.close();} catch { /* closed */ }rmSync(base,{recursive:true,force:true});}};
}
const read=(path,sql)=>{const db=new DatabaseSync(path,{readOnly:true});try {return db.prepare(sql).all();} finally {db.close();}};
const hostNames=path=>read(path,'SELECT name FROM hosts ORDER BY name').map(row=>row.name);

test('a backup is a consistent snapshot taken while the store is open, with a manifest that says what it holds',()=>{
  const s=makeState();
  try {
    // Written but not yet checkpointed: it lives in the WAL, and the snapshot must still have it.
    s.host('host-b','beta');
    assert.ok(existsSync(join(s.state,'bindings.sqlite-wal')),'the data is in the write-ahead log');
    const out=join(s.base,'backup');
    const manifest=backupState({state:s.state,out,clock:()=>new Date('2026-11-29T12:00:00Z')});
    assert.equal(manifest.format,1);assert.equal(manifest.schema_version,CURRENT_SCHEMA_VERSION);assert.equal(manifest.created_at,'2026-11-29T12:00:00.000Z');
    assert.deepEqual(manifest.rows,{hosts:2,workspaces:1,environment_profiles:1,host_profiles:0,audit_events:0,studio_projects:0,budget_ledger_entries:0,studio_memory_entries:0,studio_assistant_tasks:0,studio_workflow_runs:0});
    assert.match(manifest.sha256,/^[0-9a-f]{64}$/);assert.ok(manifest.not_included.some(item=>/credential/.test(item)));
    assert.deepEqual(hostNames(join(out,'bindings.sqlite')),['alpha','beta']);
    assert.deepEqual(readdirSync(out).sort(),['bindings.sqlite','manifest.json'],'nothing else: no login or readiness file, no anchors');
    assert.equal(mode(out),0o700);assert.equal(mode(join(out,'bindings.sqlite')),0o600);assert.equal(mode(join(out,'manifest.json')),0o600);
    assert.deepEqual(JSON.parse(readFileSync(join(out,'manifest.json'),'utf8')),manifest);
    // The store carries on, and the backup is a separate file from now on.
    s.host('host-c','gamma');
    assert.deepEqual(hostNames(join(out,'bindings.sqlite')),['alpha','beta']);
    assert.equal(verifyBackup(out).manifest.sha256,manifest.sha256);
  } finally {s.clean();}
});

test('a backup refuses a missing state and a target that already holds files',()=>{
  const s=makeState();
  try {
    assert.throws(()=>backupState({state:join(s.base,'nothing'),out:join(s.base,'b1')}),code('no-state'));
    const out=join(s.base,'b2');mkdirSync(out);writeFileSync(join(out,'keep.txt'),'mine');
    assert.throws(()=>backupState({state:s.state,out}),code('backup-target-not-empty'));
    assert.equal(readFileSync(join(out,'keep.txt'),'utf8'),'mine');
    const empty=join(s.base,'b3');mkdirSync(empty);
    assert.equal(backupState({state:s.state,out:empty}).schema_version,CURRENT_SCHEMA_VERSION,'an empty directory is fine');
  } finally {s.clean();}
});

test('verifying finds a tampered snapshot, a tampered manifest, a missing piece, a corrupt database and a newer schema',()=>{
  const s=makeState();
  try {
    const make=name=>{const out=join(s.base,name);backupState({state:s.state,out});return out;};
    const rewriteManifest=(out,change)=>{const path=join(out,'manifest.json');const m=JSON.parse(readFileSync(path,'utf8'));change(m);writeFileSync(path,JSON.stringify(m));};
    let out=make('t1');writeFileSync(join(out,'bindings.sqlite'),Buffer.concat([readFileSync(join(out,'bindings.sqlite')),Buffer.from('x')]));
    assert.throws(()=>verifyBackup(out),code('backup-tampered'));
    out=make('t2');rewriteManifest(out,m=>{m.sha256='0'.repeat(64);});assert.throws(()=>verifyBackup(out),code('backup-tampered'));
    out=make('t3');rmSync(join(out,'manifest.json'));assert.throws(()=>verifyBackup(out),code('no-manifest'));
    assert.throws(()=>verifyBackup(join(s.base,'not-a-backup')),code('no-manifest'));
    out=make('t4');rmSync(join(out,'bindings.sqlite'));assert.throws(()=>verifyBackup(out),code('no-snapshot'));
    out=make('t5');rewriteManifest(out,m=>{m.format=99;});assert.throws(()=>verifyBackup(out),code('unsupported-backup'));
    out=make('t6');rewriteManifest(out,m=>{m.schema_version=1;});assert.throws(()=>verifyBackup(out),code('backup-tampered'),'the schema in the manifest must match the file');
    // A database that is not one, with a checksum that matches: still refused.
    out=make('t7');writeFileSync(join(out,'bindings.sqlite'),Buffer.alloc(4096,7));
    rewriteManifest(out,m=>{m.sha256=require_sha(join(out,'bindings.sqlite'));});
    assert.throws(()=>verifyBackup(out),error=>error instanceof StateError && ['database-unreadable','backup-corrupt'].includes(error.code));
    // Made by a newer version than this one: refused, with the way out.
    out=make('t8');
    const db=new DatabaseSync(join(out,'bindings.sqlite'));db.exec(`PRAGMA user_version=${CURRENT_SCHEMA_VERSION+1}`);db.close();
    rewriteManifest(out,m=>{m.schema_version=CURRENT_SCHEMA_VERSION+1;m.sha256=require_sha(join(out,'bindings.sqlite'));});
    assert.throws(()=>verifyBackup(out),error=>error.code==='newer-database' && /newer one|version that made it/.test(error.message));
  } finally {s.clean();}
});
import {createHash} from 'node:crypto';
const require_sha=path=>createHash('sha256').update(readFileSync(path)).digest('hex');

test('a restore puts the backup in place, moves the replaced state aside and keeps it, and recreates the anchors',()=>{
  const s=makeState();
  try {
    const out=join(s.base,'backup');backupState({state:s.state,out});
    // The state moves on after the backup, and loses its anchor directory.
    s.host('host-later','later');
    s.store.close();
    rmSync(s.anchor,{recursive:true});
    const result=restoreState({from:out,state:s.state,clock:()=>new Date('2026-11-29T13:00:00Z')});
    assert.equal(result.schema_version,CURRENT_SCHEMA_VERSION);assert.equal(result.anchors_recreated,1);
    assert.deepEqual(hostNames(join(s.state,'bindings.sqlite')),['alpha'],'the restored state is the backup\'s');
    assert.ok(existsSync(s.anchor) && mode(s.anchor)===0o700,'the anchor directory is back, private');
    // What was replaced is still there, whole, including what was in its write-ahead log.
    assert.match(result.previous_state,/previous-2026-11-29T13-00-00-000Z$/);
    assert.deepEqual(hostNames(join(result.previous_state,'bindings.sqlite')),['alpha','later']);
    assert.equal(mode(join(s.state,'bindings.sqlite')),0o600);
    // The restored database is a working state: the store opens it and carries on.
    const reopened=new Store(s.state);
    assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM hosts').get().n,1);
    reopened.close();
    // Restoring again moves the previous restore aside too: nothing is ever overwritten.
    const again=restoreState({from:out,state:s.state,clock:()=>new Date('2026-11-29T14:00:00Z')});
    assert.ok(existsSync(result.previous_state) && existsSync(again.previous_state) && again.previous_state!==result.previous_state);
  } finally {s.clean();}
});

test('a restore into a state directory with nothing in it needs no moving aside',()=>{
  const s=makeState();
  try {
    const out=join(s.base,'backup');backupState({state:s.state,out});
    s.store.close();
    rmSync(s.state,{recursive:true});
    const result=restoreState({from:out,state:s.state});
    assert.equal(result.previous_state,null);assert.equal(result.anchors_recreated,1);
    assert.deepEqual(hostNames(join(s.state,'bindings.sqlite')),['alpha']);
    assert.equal(mode(s.state),0o700);
  } finally {s.clean();}
});

test('a restore refuses while dsh runs there, but not for a readiness file left by a dead process',()=>{
  const s=makeState();
  try {
    const out=join(s.base,'backup');backupState({state:s.state,out});
    s.store.close();
    writeFileSync(join(s.state,'ready.json'),JSON.stringify({pid:process.pid,origin:'http://127.0.0.1:1',login_file:'x'}));
    assert.throws(()=>restoreState({from:out,state:s.state}),code('dsh-running'));
    assert.deepEqual(hostNames(join(s.state,'bindings.sqlite')),['alpha'],'nothing was touched');
    assert.equal(readdirSync(s.state).some(name=>name.startsWith('previous-')),false);
    writeFileSync(join(s.state,'ready.json'),JSON.stringify({pid:2147483646,origin:'http://127.0.0.1:1',login_file:'x'}));
    assert.equal(restoreState({from:out,state:s.state}).schema_version,CURRENT_SCHEMA_VERSION);
  } finally {s.clean();}
});

test('a restore refuses a backup made elsewhere, whose anchors dsh would not find',()=>{
  const first=makeState('one'),second=makeState('two');
  try {
    const out=join(first.base,'backup');backupState({state:first.state,out});
    assert.throws(()=>restoreState({from:out,state:second.state}),code('state-moved'));
    assert.deepEqual(hostNames(join(second.state,'bindings.sqlite')),['alpha'],'the other state is untouched');
    assert.equal(readdirSync(second.state).some(name=>name.startsWith('previous-')),false);
  } finally {first.clean();second.clean();}
});

test('upgrade and rollback, data side: a backup of the previous release survives the migration and can be put back',()=>{
  const s=makeState();
  try {
    // The previous release's state: v13 schema with multi-version environment_profile_versions.
    const v1=normalizeContent({backends:{claude:{env:{ANTHROPIC_MODEL:'old'}}}});
    const v2=normalizeContent({backends:{claude:{env:{ANTHROPIC_MODEL:'latest'}}}});
    const d1=digestOf(v1),d2=digestOf(v2);
    s.store.db.exec(`
      DROP TABLE host_profiles;
      DROP TABLE environment_profiles;
      CREATE TABLE environment_profiles(
        profile_id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        name TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT 'ready',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE environment_profile_versions(
        profile_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(profile_id, version)
      );
      CREATE TABLE host_profiles(
        host_id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        assigned_at TEXT NOT NULL
      );
      INSERT INTO environment_profiles VALUES('p1','${s.principal}','team',2,'ready','t','t');
      INSERT INTO environment_profile_versions VALUES('p1',1,'${JSON.stringify(v1)}','${d1}','t');
      INSERT INTO environment_profile_versions VALUES('p1',2,'${JSON.stringify(v2)}','${d2}','t');
      INSERT INTO host_profiles VALUES('host-a','p1','t');
      DELETE FROM schema_migrations WHERE version>=14;
      PRAGMA user_version=13;
    `);
    s.store.close();
    const before=join(s.base,'before-upgrade');
    const manifest=backupState({state:s.state,out:before});
    assert.equal(manifest.schema_version,13);assert.deepEqual(manifest.rows,{hosts:1,workspaces:1,environment_profiles:1,host_profiles:1,audit_events:0,studio_projects:0,budget_ledger_entries:0,studio_memory_entries:0,studio_assistant_tasks:0,studio_workflow_runs:0});
    // Upgrade: v13 -> v14 collapses profile versions to latest in-place and drops environment_profile_versions.
    const upgraded=new Store(s.state);
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version,CURRENT_SCHEMA_VERSION);
    assert.equal(upgraded.db.prepare('SELECT name FROM hosts').get().name,'alpha');
    assert.equal(upgraded.db.prepare('SELECT remote_root FROM workspaces').get().remote_root,'/srv/ws-1');
    const migratedProfile=upgraded.db.prepare('SELECT content_json,digest FROM environment_profiles WHERE profile_id=?').get('p1');
    assert.equal(JSON.parse(migratedProfile.content_json).backends.claude.env.ANTHROPIC_MODEL,'latest');
    assert.equal(migratedProfile.digest,d2);
    assert.equal(upgraded.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='environment_profile_versions'").get(),undefined,'legacy versions table dropped');
    const p9=normalizeContent({backends:{}});
    upgraded.db.prepare("INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at) VALUES('p9',?,'after',?,?,'ready','t','t')").run(upgraded.principal,JSON.stringify(p9),digestOf(p9));
    upgraded.close();
    // Rollback of the data: put the pre-upgrade backup back. It is the previous schema again, and nothing is lost for good.
    const result=restoreState({from:before,state:s.state});
    assert.equal(result.schema_version,13);
    assert.equal(read(join(s.state,'bindings.sqlite'),'PRAGMA user_version')[0].user_version,13);
    assert.deepEqual(read(result.previous_state+'/bindings.sqlite','SELECT name FROM environment_profiles ORDER BY name').map(row=>row.name),['after','team'],'the upgraded state, with the work done after, is kept aside');
    // And the upgrade can simply be done again.
    const again=new Store(s.state);
    assert.equal(again.db.prepare('PRAGMA user_version').get().user_version,CURRENT_SCHEMA_VERSION);
    again.close();
  } finally {s.clean();}
});

test('an older version that meets a newer database refuses it instead of damaging it',()=>{
  const s=makeState();
  try {
    s.store.db.exec(`PRAGMA user_version=${CURRENT_SCHEMA_VERSION+1}`);
    s.store.close();
    assert.throws(()=>new Store(s.state),error=>error.code==='newer-database');
    assert.equal(read(join(s.state,'bindings.sqlite'),'PRAGMA user_version')[0].user_version,CURRENT_SCHEMA_VERSION+1,'the file was not touched');
  } finally {s.clean();}
});

test('the state commands: errors come out as codes and messages, a restore needs --yes, and no dsh is needed',async()=>{
  const s=makeState();
  try {
    const out=join(s.base,'cli-backup');
    const io={state:s.state,call:async()=>{throw new Error('no dsh was asked');}};
    const manifest=await execute(['state','backup','--out',out],io);
    assert.equal(manifest.schema_version,CURRENT_SCHEMA_VERSION);
    const checked=await execute(['state','verify',out],io);
    assert.deepEqual([checked.ok,checked.schema_version],[true,CURRENT_SCHEMA_VERSION]);assert.equal(checked.rows.hosts,1);
    await assert.rejects(execute(['state','restore','--from',out],io),error=>error instanceof UsageError && /--yes/.test(error.message));
    await assert.rejects(execute(['state','backup','--out',out],io),error=>error instanceof ClientError && error.code==='backup-target-not-empty');
    await assert.rejects(execute(['state','verify',join(s.base,'nope')],io),error=>error instanceof ClientError && error.code==='no-manifest');
    await assert.rejects(execute(['state','backup','--out',join(s.base,'x')],{call:io.call}),error=>error instanceof UsageError && /state directory/.test(error.message));
    await assert.rejects(execute(['state','backup'],io),error=>error instanceof UsageError);
    s.store.close();
    const restored=await execute(['state','restore','--from',out,'--yes'],io);
    assert.equal(restored.schema_version,CURRENT_SCHEMA_VERSION);assert.notEqual(restored.previous_state,null);
  } finally {s.clean();}
});

test('retired profile rollback command is refused under Q9=A single-version profiles',async()=>{
  const io={call:async()=>{throw new Error('should not call RPC');}};
  await assert.rejects(execute(['profile','rollback','p1','--version','1'],io),error=>error instanceof UsageError);
});
