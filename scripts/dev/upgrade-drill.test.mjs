// CK-03 as far as it can be run without a second release: an upgrade and a rollback of a state that holds real
// data, against a REAL dsh with the plugin and a real OpenSSH fixture host. In order: back up while dsh runs, make
// the state look like the previous release's, start dsh again (the migration is the upgrade), check what survived,
// roll the state back from the pre-upgrade backup, roll a profile back, and break and repair the helper on the host.
// Skips with a reason unless the SDK, the SSH packages and the SSH fixture are available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync,appendFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';
import {CURRENT_SCHEMA_VERSION} from '../../packages/dsh-agent-studio/store.mjs';

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
const CLI=join(REPO,'packages/dsh-agent-studio/cli/agent-studio.mjs');
function reason() {
  if(!existsSync(join(SDK,'node_modules/@deepseek-ai/dsh-web-app/package.json'))) return `dsh SDK not found at ${SDK}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(join(modules,'@deepseek-ai/dsh-ssh/lib/helper.js'))) return `dsh SSH packages not found in ${modules}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(fixturePath)) return `SSH host fixture not found at ${fixturePath}; run scripts/ci/ssh-host-fixture.sh`;
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8'));
  try {execFileSync(join(fixture.bin,'ssh'),[fixture.hosts[0].alias,'true'],{timeout:10000,stdio:'ignore'});}
  catch {return 'SSH host fixture is not reachable; restart scripts/ci/ssh-host-fixture.sh';}
  return false;
}
const skip=reason();
const fixture=skip?undefined:JSON.parse(readFileSync(fixturePath,'utf8'));
if(fixture) process.env.PATH=`${fixture.bin}:${process.env.PATH}`;
const state={};
test.after(async()=>{await state.dsh?.stop();});

const cli=(stateRoot,args,{input}={})=>{
  const result=spawnSync(process.execPath,[CLI,'--state',stateRoot,...args],{input,encoding:'utf8',timeout:120000,env:{PATH:process.env.PATH,HOME:process.env.HOME}});
  return {status:result.status,stdout:result.stdout,stderr:result.stderr,json:()=>JSON.parse(result.stdout)};
};
const connected=async(dsh,workspace_id)=>{
  for(let attempt=0;attempt<120;attempt++) {
    if((await dsh.rpc('workspace.get',{workspace_id})).connection.state==='connected') return true;
    await sleep(250);
  }
  return false;
};

test('upgrade and rollback of a state with real data: online backup, migration, restore, profile rollback, helper repair',{skip,timeout:900000},async()=>{
  const host=fixture.hosts[0];
  const base=mkdtempSync(join(tmpdir(),'agent-studio-drill-'));
  const project=join(base,'project'),helperRoot=join(host.workspace,'..','drill-helper');
  mkdirSync(project,{recursive:true});writeFileSync(join(project,'keep.txt'),'survives the upgrade\n');
  rmSync(helperRoot,{recursive:true,force:true});
  state.root=join(base,'dsh');
  const stateDir=join(state.root,'state');
  const start=async()=>state.dsh=await startDsh({root:state.root,sdk:SDK,modules,env:{AGENT_STUDIO_DIAGNOSTICS:'1'}});
  try {
    let dsh=await start();
    const hostRow=await dsh.rpc('host.register',{name:'drill-host',alias:host.alias,tags:['drill'],node:process.execPath,install_root:helperRoot});
    const workspace=await dsh.rpc('workspace.create',{host_id:hostRow.host_id,root:project,name:'drill-project'});
    const content=model=>({backends:{claude:{env:{ANTHROPIC_MODEL:model}}}});
    const profile=await dsh.rpc('profile.create',{name:'drill',content:content('model-one')});
    await dsh.rpc('profile.update',{profile_id:profile.profile_id,content:content('model-two')});
    await dsh.rpc('host.profile',{host_id:hostRow.host_id,profile_id:profile.profile_id});
    assert.deepEqual((await dsh.rpc('file.list',{workspace_id:workspace.workspace_id})).entries.map(entry=>entry.name),['keep.txt']);

    // ---- Backup while dsh runs; a restore is refused while it does.
    const online=join(base,'backup-online');
    const backup=cli(stateDir,['state','backup','--out',online]);
    assert.equal(backup.status,0,backup.stderr);
    assert.equal(backup.json().schema_version,CURRENT_SCHEMA_VERSION);
    assert.deepEqual([backup.json().rows.hosts,backup.json().rows.workspaces,backup.json().rows.environment_profiles,backup.json().rows.environment_profile_versions],[1,1,1,2]);
    assert.equal(cli(stateDir,['state','verify',online]).status,0);
    const refused=cli(stateDir,['state','restore','--from',online,'--yes']);
    assert.equal(refused.status,1);assert.match(refused.stderr,/dsh-running/);

    // ---- The state of the previous release: this schema without profiles. (What a downgrade of the code leaves behind.)
    const stopped=await dsh.stop();assert.equal(stopped.code,0);
    const db=new DatabaseSync(join(stateDir,'bindings.sqlite'));
    db.exec('DROP TABLE host_profiles; DROP TABLE environment_profile_versions; DROP TABLE environment_profiles; DELETE FROM schema_migrations WHERE version>=13; PRAGMA user_version=12;');
    db.close();
    const preUpgrade=join(base,'backup-pre-upgrade');
    assert.equal(cli(stateDir,['state','backup','--out',preUpgrade]).json().schema_version,12);

    // ---- Upgrade: the new code starts on that state. The migration runs; what was there is there.
    dsh=await start();
    assert.equal((await dsh.rpc('host.get',{host_id:hostRow.host_id})).name,'drill-host');
    assert.deepEqual((await dsh.rpc('host.get',{host_id:hostRow.host_id})).tags,['drill']);
    assert.equal(await connected(dsh,workspace.workspace_id),true,'the workspace reconnected by itself');
    assert.deepEqual((await dsh.rpc('file.list',{workspace_id:workspace.workspace_id})).entries.map(entry=>entry.name),['keep.txt'],'and serves the same files');
    assert.deepEqual(await dsh.rpc('profile.list',{}),[],'what the new version added starts empty');
    assert.equal(cli(stateDir,['state','backup','--out',join(base,'backup-upgraded')]).json().schema_version,CURRENT_SCHEMA_VERSION,'the state is now the new schema');
    const afterUpgrade=await dsh.rpc('profile.create',{name:'made-after-upgrade',content:content('x')});

    // ---- Rollback: stop, put the pre-upgrade state back, start again.
    assert.equal((await dsh.stop()).code,0);
    const restored=cli(stateDir,['state','restore','--from',preUpgrade,'--yes']);
    assert.equal(restored.status,0,restored.stderr);
    assert.equal(restored.json().schema_version,12);
    const aside=restored.json().previous_state;
    assert.ok(aside && existsSync(join(aside,'bindings.sqlite')),'the upgraded state is kept, not deleted');
    const kept=new DatabaseSync(join(aside,'bindings.sqlite'),{readOnly:true});
    assert.deepEqual(kept.prepare('SELECT name FROM environment_profiles ORDER BY name').all().map(row=>row.name),['made-after-upgrade'],'including the work done after the upgrade');
    kept.close();
    dsh=await start();
    assert.equal(await connected(dsh,workspace.workspace_id),true,'after the rollback the workspace is served again');
    assert.deepEqual(await dsh.rpc('profile.list',{}),[],'the rolled-back state is the previous one');

    // ---- A profile rolls back by adding a version holding the old content.
    const made=await dsh.rpc('profile.create',{name:'drill',content:content('model-one')});
    await dsh.rpc('profile.update',{profile_id:made.profile_id,content:content('model-two')});
    const rolled=cli(stateDir,['profile','rollback',made.profile_id,'--version','1']);
    assert.equal(rolled.status,0,rolled.stderr);
    assert.equal(rolled.json().current_version,3);
    assert.equal(rolled.json().content.backends.claude.env.ANTHROPIC_MODEL,'model-one');
    assert.deepEqual((await dsh.rpc('profile.versions',{profile_id:made.profile_id})).map(row=>row.version),[3,2,1],'no version was changed or removed');
    assert.equal((await dsh.rpc('profile.get',{profile_id:made.profile_id,version:2})).content.backends.claude.env.ANTHROPIC_MODEL,'model-two');

    // ---- The helper on the host: a release that no longer matches its digest is refused, and a fresh one repairs it.
    const release=readdirSync(helperRoot)[0];
    const entry=join(helperRoot,release,'node_modules/@deepseek-ai/dsh-ssh/lib/helper.js');
    appendFileSync(entry,'\n// tampered\n');
    const mismatch=await dsh.rpc('host.refresh',{host_id:hostRow.host_id,node:process.execPath,install_root:helperRoot}).then(()=>undefined,error=>error);
    assert.equal(mismatch?.code,'agent-studio/helper-digest-mismatch','a changed helper is not accepted');
    const reconnect=await dsh.rpc('workspace.reconnect',{workspace_id:workspace.workspace_id}).then(()=>undefined,error=>error);
    assert.ok(reconnect,'and a workspace does not reconnect through it');
    assert.notEqual((await dsh.rpc('workspace.get',{workspace_id:workspace.workspace_id})).connection.state,'connected','it stays closed instead of running the changed helper');
    rmSync(join(helperRoot,release),{recursive:true,force:true});
    const repaired=await dsh.rpc('host.refresh',{host_id:hostRow.host_id,node:process.execPath,install_root:helperRoot});
    assert.equal(repaired.state,'ready');
    await dsh.rpc('workspace.reconnect',{workspace_id:workspace.workspace_id});
    assert.equal(await connected(dsh,workspace.workspace_id),true,'after the repair the workspace is served again');
    assert.deepEqual((await dsh.rpc('file.list',{workspace_id:workspace.workspace_id})).entries.map(entry=>entry.name),['keep.txt']);
  } finally {
    await state.dsh?.stop().catch(()=>{});
    rmSync(base,{recursive:true,force:true});rmSync(helperRoot,{recursive:true,force:true});
  }
});
