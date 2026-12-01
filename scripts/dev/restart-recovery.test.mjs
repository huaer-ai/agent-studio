// Central restart (SC-10, V-303), the hard way: dsh is killed with SIGKILL while work is in flight, against a REAL dsh
// with the plugin and a real OpenSSH fixture host. What the person owns survives and reads back the same three ways
// (database, interface, by id); nothing in flight is resumed or replayed; nothing is left running or half written on the
// host; and the workspace is served again by itself. Skips with a reason unless the SDK, the SSH packages and the SSH
// fixture are available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';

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
test.after(async()=>{await state.dsh?.stop().catch(()=>{});});

/**
 * Pids of host processes started as `node ...` whose command line contains `marker` (the fixture host is this machine).
 * Only node processes: a shell that was merely handed a command line mentioning the marker is not the program.
 */
function processesWith(marker) {
  const found=[];
  for(const pid of readdirSync('/proc').filter(name=>/^\d+$/.test(name))) {
    try {
      const argv=readFileSync(`/proc/${pid}/cmdline`,'utf8').split('\0');
      if(/(^|\/)node$/.test(argv[0]) && argv.some(item=>item.includes(marker))) found.push(Number(pid));
    } catch { /* gone or not ours */ }
  }
  return found;
}
/** What the given processes are, for a failure message: pid, parent, state and the start of the command line. */
function describe(pids) {
  return pids.map(pid=>{
    try {
      const stat=readFileSync(`/proc/${pid}/stat`,'utf8'),after=stat.slice(stat.lastIndexOf(')')+2).split(' ');
      return `${pid} (parent ${after[1]}, state ${after[0]}) ${readFileSync(`/proc/${pid}/cmdline`,'utf8').replaceAll('\0',' ').slice(0,90)}`;
    } catch {return `${pid} (gone)`;}
  }).join('\n  ');
}
const gone=async(check,seconds=20)=>{for(let attempt=0;attempt<seconds*4;attempt++) {if(check()) return true;await sleep(250);}return check();};
const rows=(path,sql)=>{const db=new DatabaseSync(path,{readOnly:true});try {return db.prepare(sql).all();} finally {db.close();}};

test('a central that is killed mid-work comes back with everything it owned, resumes nothing, and leaves nothing on the host',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0];
  const base=mkdtempSync(join(tmpdir(),'agent-studio-restart-')),project=join(base,'project'),helperRoot=join(host.workspace,'..','restart-helper');
  mkdirSync(project,{recursive:true});writeFileSync(join(project,'seed.txt'),'seed\n');
  rmSync(helperRoot,{recursive:true,force:true});
  state.root=join(base,'dsh');
  const stateDir=join(state.root,'state'),database=join(stateDir,'bindings.sqlite');
  const start=async()=>state.dsh=await startDsh({root:state.root,sdk:SDK,modules,env:{AGENT_STUDIO_DIAGNOSTICS:'1'}});
  const connected=async(dsh,workspace_id)=>{for(let attempt=0;attempt<120;attempt++) {if((await dsh.rpc('workspace.get',{workspace_id})).connection.state==='connected') return true;await sleep(250);}return false;};
  try {
    let dsh=await start();
    const hostRow=await dsh.rpc('host.register',{name:'restart-host',alias:host.alias,tags:['restart'],node:process.execPath,install_root:helperRoot});
    const workspace=await dsh.rpc('workspace.create',{host_id:hostRow.host_id,root:project,name:'restart-project'});
    const id=workspace.workspace_id;
    const profile=await dsh.rpc('profile.create',{name:'restart-profile',content:{backends:{claude:{env:{ANTHROPIC_MODEL:'m'},credentials:{ANTHROPIC_AUTH_TOKEN:'AGENT_STUDIO_RESTART_TOKEN'}}}}});
    await dsh.rpc('host.profile',{host_id:hostRow.host_id,profile_id:profile.profile_id});
    await dsh.rpc('credential.set',{ref:'AGENT_STUDIO_RESTART_TOKEN',value:'restart-token-value'});
    // Committed work, and work in flight: an upload begun and half sent.
    const done=Buffer.from('committed before the kill\n');
    const finished=await dsh.rpc('file.upload.begin',{workspace_id:id,path:'',name:'committed.txt',size:done.length});
    await dsh.rpc('file.upload.chunk',{upload_id:finished.upload_id,offset:0,data:done.toString('base64')});
    await dsh.rpc('file.upload.commit',{upload_id:finished.upload_id});
    const pending=await dsh.rpc('file.upload.begin',{workspace_id:id,path:'',name:'inflight.bin',size:1000});
    await dsh.rpc('file.upload.chunk',{upload_id:pending.upload_id,offset:0,data:randomBytes(400).toString('base64')});
    assert.equal(readdirSync(project).filter(name=>name.endsWith('.upload')).length,1,'the in-flight upload has a temporary file on the host');
    assert.ok(processesWith('One file upload, the half of the program that runs ON the host').length>=1,'and a program running there');
    assert.equal(await connected(dsh,id),true);
    await dsh.rpc('diag.search',{});
    const before={
      host:await dsh.rpc('host.get',{host_id:hostRow.host_id}),
      workspace:(({connection,...rest})=>rest)(await dsh.rpc('workspace.get',{workspace_id:id})),
      profiles:await dsh.rpc('profile.list',{}),
      audit:rows(database,'SELECT COUNT(*) AS n FROM audit_events')[0].n,
    };
    assert.ok(before.audit>0);

    // ---- The kill: no clean shutdown, no unload, nothing flushed on purpose.
    const pid=dsh.pid;
    process.kill(pid,'SIGKILL');
    for(let attempt=0;attempt<100;attempt++) {try {process.kill(pid,0);} catch {break;}await sleep(100);}
    const lost=spawnSync(process.execPath,[CLI,'--state',stateDir,'status'],{encoding:'utf8',timeout:30000});
    assert.equal(lost.status,3,'the readiness file left behind is not mistaken for a running dsh');
    assert.match(lost.stderr,/left over|not running/);

    // ---- Nothing is left on the host: the in-flight upload's file and program, the search worker, the helper.
    assert.equal(await gone(()=>readdirSync(project).filter(name=>name.endsWith('.upload')).length===0),true,'the half-written temporary file was removed');
    assert.equal(await gone(()=>processesWith('One file upload, the half of the program that runs ON the host').length===0),true,`the upload program ended; still there:\n  ${describe(processesWith('One file upload, the half of the program that runs ON the host'))}`);
    assert.equal(await gone(()=>processesWith('Resident search worker: the half of the program that runs ON the host').length===0),true,'the search worker ended');
    assert.equal(await gone(()=>processesWith(helperRoot).length===0),true,'the helper ended');
    assert.equal(existsSync(join(project,'inflight.bin')),false,'the unfinished file was never published');

    // ---- The database survived the kill intact.
    assert.equal(rows(database,'PRAGMA integrity_check')[0].integrity_check,'ok');

    // ---- Back: the same state three ways, and the workspace served again by itself.
    dsh=await start();
    assert.equal(await connected(dsh,id),true,'the workspace reconnected by itself');
    const after={
      host:await dsh.rpc('host.get',{host_id:hostRow.host_id}),
      workspace:(({connection,...rest})=>rest)(await dsh.rpc('workspace.get',{workspace_id:id})),
      profiles:await dsh.rpc('profile.list',{}),
    };
    const stable=host=>({host_id:host.host_id,name:host.name,alias:host.alias,tags:host.tags,state:host.state,generation:host.generation,identity:host.identity,hostname:host.hostname,platform:host.platform,
      helper:host.helper,node:host.node,tools:host.tools,created_at:host.created_at,profile_id:host.profile_id});
    assert.deepEqual(stable(after.host),stable(before.host),'the host reads back as it was (same machine identity, same generation)');
    assert.deepEqual(after.workspace,before.workspace,'so does the workspace');
    assert.deepEqual(after.profiles,before.profiles,'and the profiles');
    // Database, interface and lookup by id agree (the evidence SC-10 asks for).
    const direct=rows(database,'SELECT host_id,name,alias,state,generation,identity FROM hosts')[0];
    assert.deepEqual([direct.host_id,direct.name,direct.alias,direct.state,direct.generation,direct.identity],[after.host.host_id,after.host.name,after.host.alias,after.host.state,after.host.generation,after.host.identity]);
    assert.equal(rows(database,'SELECT remote_root FROM workspaces WHERE workspace_id=?'.replace('?',`'${id}'`))[0].remote_root,project);
    assert.equal((await dsh.rpc('host.list',{})).find(entry=>entry.host_id===hostRow.host_id).name,'restart-host');
    assert.ok(rows(database,'SELECT COUNT(*) AS n FROM audit_events')[0].n>=before.audit,'the audit log kept what it had');
    assert.equal((await dsh.rpc('profile.check',{profile_id:profile.profile_id})).ready,true,'the credential is still set');
    assert.equal(readdirSync(before.workspace.anchor_path).length,0,'the anchor directory is intact and empty');
    assert.deepEqual(readdirSync(join(stateDir,'anchors',id)),[before.workspace.anchor_path.split('/').at(-1)],'and it is the only thing in its id folder');

    // ---- Nothing in flight was resumed or replayed.
    await assert.rejects(dsh.rpc('file.upload.chunk',{upload_id:pending.upload_id,offset:400,data:randomBytes(600).toString('base64')}),error=>error.code==='agent-studio/upload-not-found');
    assert.deepEqual((await dsh.rpc('file.list',{workspace_id:id})).entries.map(entry=>entry.name),['committed.txt','seed.txt'],'only what was committed is there');
    assert.equal(readFileSync(join(project,'committed.txt'),'utf8'),'committed before the kill\n');
    // The work can be done again, under the same name.
    const redo=await dsh.rpc('file.upload.begin',{workspace_id:id,path:'',name:'inflight.bin',size:3});
    await dsh.rpc('file.upload.chunk',{upload_id:redo.upload_id,offset:0,data:Buffer.from('abc').toString('base64')});
    assert.deepEqual(await dsh.rpc('file.upload.commit',{upload_id:redo.upload_id}),{size:3});
  } finally {
    await state.dsh?.stop().catch(()=>{});
    rmSync(base,{recursive:true,force:true});rmSync(helperRoot,{recursive:true,force:true});
  }
});
