// End-to-end against a REAL dsh process (the pinned SDK's web profile) with the
// Agent Studio plugin and a real OpenSSH fixture host: register a host, create a
// workspace on it, create a session in that workspace, and read the host's
// files through dsh's own native Gateway — no browser, no model.
// Skips unless the SDK, the SSH packages and the SSH fixture are available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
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

const native=(dsh,session_id,method,args)=>dsh.rpc('diag.native',{namespace:'workspaceFiles',method,args:{workspaceFileScopeId:session_id,...args}});
const state={};
test.after(async()=>{await state.dsh?.stop();});

test('a real dsh serves a host workspace to a new session through its native file API',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0];
  mkdirSync(join(host.workspace,'e2e/src'),{recursive:true});
  writeFileSync(join(host.workspace,'e2e/a.txt'),'bytes on the host\n');
  writeFileSync(join(host.workspace,'e2e/src/b.txt'),'nested on the host\n');
  state.root=mkdtempSync(join(tmpdir(),'agent-studio-dsh-'));
  state.dsh=await startDsh({root:state.root,sdk:SDK,modules,env:{AGENT_STUDIO_DIAGNOSTICS:'1'}});
  const {dsh}=state;
  // The RPC is dsh-authenticated: no cookie, no service.
  const anonymous=await fetch(`${dsh.origin}/agent-studio-rpc/status`,{method:'POST',headers:{'content-type':'application/json',origin:dsh.origin},body:'{}'});
  assert.ok(!anonymous.ok,`unauthenticated RPC must be refused, got ${anonymous.status}`);
  assert.equal((await dsh.rpc('status')).hosts,0);

  const registered=await dsh.rpc('host.register',{name:'e2e-host',alias:host.alias,tags:['linux','e2e'],node:process.execPath,install_root:join(host.workspace,'..','helper')});
  assert.equal(registered.state,'ready');
  assert.deepEqual((await dsh.rpc('host.list',{tags:['e2e']})).map(item=>item.name),['e2e-host']);
  state.host_id=registered.host_id;
  const workspace=await dsh.rpc('workspace.create',{host_id:registered.host_id,root:join(host.workspace,'e2e'),name:'e2e project'});
  assert.deepEqual(workspace.connection,{state:'connected'});
  state.workspace=workspace;

  const {session_id}=await dsh.rpc('diag.session.create',{workspace_id:workspace.workspace_id});
  const listing=await native(dsh,session_id,'list',{path:'.'});
  assert.deepEqual(listing.entries.map(entry=>entry.name).sort(),['a.txt','src']);
  const read=await native(dsh,session_id,'read',{path:'a.txt',range:{}});
  assert.equal(read.text,'bytes on the host');
  assert.equal(read.absolutePath,join(host.workspace,'e2e/a.txt'),'paths are in the host namespace');
  const nested=await native(dsh,session_id,'read',{path:'src/b.txt',range:{}});
  assert.equal(nested.text,'nested on the host');
  const found=await native(dsh,session_id,'search',{request:{query:'b.txt',excludedPaths:[],includeHidden:false,respectGitignore:true}});
  assert.ok(JSON.stringify(found).includes('b.txt'),'search ran on the host');
  assert.deepEqual(readdirSync(workspace.anchor_path),[],'the central anchor never holds project files');

  // What a CLI backend plugin (Claude Code, Codex) does: spawn on the HOST service with the session's cwd.
  const spawned=await dsh.rpc('diag.spawn',{cwd:workspace.anchor_path,argv:['/bin/sh','-c','pwd; printf "secret=[%s] lang=[%s]\\n" "$ANTHROPIC_API_KEY" "$LANG"'],
    env:{LANG:'C.UTF-8',ANTHROPIC_API_KEY:'central-secret'}});
  const [cwd,line]=spawned.stdout.trim().split('\n');
  assert.equal(spawned.exit_code,0);
  assert.equal(cwd,join(host.workspace,'e2e'),'the process ran in the host directory, not the anchor');
  assert.equal(line,'secret=[] lang=[C.UTF-8]','central credentials never reach the host');
  assert.doesNotMatch(spawned.stdout,/central-secret/);
});

test('dsh restarts cleanly and reopens its workspaces on its own',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0];
  const first=await state.dsh.stop();
  assert.equal(first.code,0,'SIGTERM unloads the plugin and exits cleanly');
  state.dsh=await startDsh({root:state.root,sdk:SDK,modules,env:{AGENT_STUDIO_DIAGNOSTICS:'1'}});
  const {dsh}=state;
  // The inventory survived; the connection reopens in the background.
  assert.equal((await dsh.rpc('host.get',{host_id:state.host_id})).name,'e2e-host');
  let current;
  for(let attempt=0;attempt<120;attempt++) {
    current=await dsh.rpc('workspace.get',{workspace_id:state.workspace.workspace_id});
    if(current.connection.state==='connected') break;
    await sleep(250);
  }
  assert.equal(current.connection.state,'connected');
  const {session_id}=await dsh.rpc('diag.session.create',{workspace_id:state.workspace.workspace_id});
  assert.equal((await native(dsh,session_id,'read',{path:'a.txt',range:{}})).text,'bytes on the host');
  // Removal follows dsh's own rule (a workspace may be deleted while it lists sessions), but
  // those sessions then fail closed instead of reading the deleted anchor.
  await assert.rejects(dsh.rpc('host.remove',{host_id:state.host_id}),error=>error.code==='agent-studio/host-has-workspaces');
  await dsh.rpc('workspace.remove',{workspace_id:state.workspace.workspace_id});
  assert.equal(existsSync(state.workspace.anchor_path),false);
  await assert.rejects(native(dsh,session_id,'read',{path:'a.txt',range:{}}),error=>/workspace-removed/.test(error.message));
  assert.deepEqual(await dsh.rpc('workspace.list',{}),[]);
  await dsh.rpc('diag.session.close',{session_id});
  await dsh.rpc('host.remove',{host_id:state.host_id});
  assert.deepEqual(await dsh.rpc('host.list',{}),[]);
});
