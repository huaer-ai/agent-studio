// Workspaces on registered hosts (V-003 wiring): a real OpenSSH fixture host,
// the official dsh SSH packages, the router and the REAL native
// workspaceFiles service. Sessions are never registered: the central anchor
// directory is the only thing dsh knows about, and the router maps it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {Store} from '../../packages/dsh-agent-studio/store.mjs';
import {HostProvider} from '../../packages/dsh-agent-studio/providers/host-provider.mjs';
import {WorkspaceProvider} from '../../packages/dsh-agent-studio/providers/workspace-provider.mjs';
import {provisionHelper,readHostIdentity} from '../../packages/dsh-agent-studio/hosts/ssh-host.mjs';
import {SessionRouter,routeWorkspaceFiles} from '../../packages/dsh-agent-studio/router/session-router.mjs';
import {REPO} from './test-env.mjs';

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
const sdkModules=join(SDK,'node_modules/@deepseek-ai');
function reason() {
  if(!existsSync(fixturePath)) return `SSH host fixture not found at ${fixturePath}; run scripts/ci/ssh-host-fixture.sh`;
  if(!existsSync(join(modules,'@deepseek-ai/dsh-ssh/lib/helper.js'))) return `dsh SSH packages not found in ${modules}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(join(sdkModules,'dsh-api-workspace-files/lib/index.js'))) return `dsh SDK not found at ${SDK}`;
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8'));
  try {execFileSync(join(fixture.bin,'ssh'),[fixture.hosts[0].alias,'true'],{timeout:10000,stdio:'ignore'});}
  catch {return 'SSH host fixture is not reachable; restart scripts/ci/ssh-host-fixture.sh';}
  return false;
}
const skip=reason();
const fixture=skip?undefined:JSON.parse(readFileSync(fixturePath,'utf8'));
if(fixture) process.env.PATH=`${fixture.bin}:${process.env.PATH}`;

let state;
const identityFlags={changed:false,foreign:false};
// What the host reports about itself right now: the real machine, unless a test swaps it.
const identity=alias=>readHostIdentity(alias).then(real=>identityFlags.foreign?'e'.repeat(64):identityFlags.changed?'f'.repeat(64):real);
async function setup() {
  if(state) return state;
  const root=mkdtempSync(join(tmpdir(),'agent-studio-workspaces-'));
  const store=new Store(root),host=fixture.hosts[0];
  mkdirSync(join(host.workspace,'proj/src'),{recursive:true});
  writeFileSync(join(host.workspace,'proj/a.txt'),'bytes on the host\n');
  writeFileSync(join(host.workspace,'proj/src/b.txt'),'nested on the host\n');
  writeFileSync(join(host.workspace,'proj/not-a-dir.txt'),'file\n');
  const provision=(alias,options)=>provisionHelper(alias,options).then(facts=>identityFlags.changed?{...facts,identity:'f'.repeat(64)}:facts);
  const hosts=new HostProvider({store,modules,provision,identity});
  const {WorkspaceFiles}=await import(join(sdkModules,'dsh-api-workspace-files/lib/index.js'));
  const service=Object.create(WorkspaceFiles.prototype);
  Object.assign(service,{ctx:{logger:{error(){},warn(){},debug(){}},get(){return undefined;}},config:{maxBytes:2*1024*1024,
    maxFileBytes:32*1024*1024,maxLines:5000,maxEntries:2000,search:{maxResults:512,maxEntries:100000,graceMs:3000,timeoutMs:30000,stderrMaxBytes:65536}}});
  const router=new SessionRouter(),routing=routeWorkspaceFiles(service,router);
  const registry={created:[],deleted:[],create(path,title){const record={id:`dsh-ws-${this.created.length+1}`,path,title};this.created.push(record);return record;},delete(id){this.deleted.push(id);}};
  const anchorsRoot=join(root,'anchors');mkdirSync(anchorsRoot);
  const workspaces=new WorkspaceProvider({store,hosts,router,registry,anchorsRoot,retry:{minMs:100,maxMs:400}});
  state={root,store,host,hosts,service,router,routing,registry,anchorsRoot,workspaces,principal:store.principal,provision};
  return state;
}
test.after(async()=>{
  if(!state) return;
  state.routing.dispose();await state.workspaces.dispose();await state.hosts.dispose();state.store.close();
});
const localScope=(session,anchor)=>({sessionId:session,roots:[{host:{kind:'local'},rootDir:anchor}]});
const read=(s,session,anchor,path='a.txt')=>s.service.read(localScope(session,anchor),{path:join(anchor,path)},{});

test('a workspace on a registered host is served to sessions dsh knows only by its anchor (E5)',{skip,timeout:300000},async()=>{
  const s=await setup();
  const host=await s.hosts.register(s.principal,{name:'host-one',alias:s.host.alias,tags:['linux'],node:process.execPath,installRoot:join(s.host.workspace,'..','helper')});
  s.hostId=host.host_id;
  const workspace=await s.workspaces.create(s.principal,{host_id:host.host_id,root:join(s.host.workspace,'proj'),name:'project on host one'});
  assert.equal(workspace.state,'ready');
  assert.deepEqual(workspace.connection,{state:'connected'});
  assert.equal(s.registry.created.length,1);
  assert.equal(s.registry.created[0].path,workspace.anchor_path,'dsh is given the private anchor, never the remote path');
  s.workspace=workspace;
  // Sessions the router was never told about: new ids, cwd = anchor or inside it.
  assert.equal((await read(s,'brand-new-1',workspace.anchor_path)).text,'bytes on the host');
  assert.equal((await read(s,'brand-new-2',workspace.anchor_path,'src/b.txt')).text,'nested on the host');
  const listing=await s.service.list(localScope('brand-new-3',workspace.anchor_path),{path:workspace.anchor_path});
  assert.deepEqual(listing.entries.map(entry=>entry.name).sort(),['a.txt','not-a-dir.txt','src']);
  const search=await s.service.search(localScope('brand-new-1',workspace.anchor_path),{path:workspace.anchor_path},{query:'b.txt',excludedPaths:[],includeHidden:false,respectGitignore:true},AbortSignal.timeout(30000));
  assert.ok(JSON.stringify(search).includes('b.txt'),'search runs on the host with its own ripgrep');
  assert.deepEqual(readdirSync(workspace.anchor_path),[],'nothing is ever materialized in the central anchor');
});

test('a second create for the same directory, a missing directory and a file are refused cleanly',{skip,timeout:300000},async()=>{
  const s=await setup();
  await assert.rejects(s.workspaces.create(s.principal,{host_id:s.hostId,root:join(s.host.workspace,'proj'),name:'again'}),error=>error.code==='workspace-already-exists');
  const before=readdirSync(s.anchorsRoot).length;
  await assert.rejects(s.workspaces.create(s.principal,{host_id:s.hostId,root:join(s.host.workspace,'proj/not-a-dir.txt'),name:'a file'}),error=>error.code==='environment-root-not-directory');
  await assert.rejects(s.workspaces.create(s.principal,{host_id:s.hostId,root:join(s.host.workspace,'proj/missing'),name:'missing'}));
  assert.equal(readdirSync(s.anchorsRoot).length,before,'failed creations leave no anchor behind');
  assert.equal(s.registry.created.length,1,'dsh never learns about a workspace that failed to open');
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM workspaces WHERE state='failed'").get().n,2);
  await assert.rejects(s.workspaces.create(s.principal,{host_id:s.hostId,root:'relative',name:'x'}),error=>error.code==='invalid-environment-root');
});

test('losing the connection fails every session closed, then reconnects on its own (E7)',{skip,timeout:300000},async()=>{
  const s=await setup(),anchor=s.workspace.anchor_path;
  const environment=s.hosts.environments.get(`ws:${s.workspace.workspace_id}`);
  execFileSync('ssh',['-S',environment.connection.controlPath(),'-O','exit',s.host.alias],{stdio:'ignore',timeout:10000});
  await environment.lost;
  await assert.rejects(read(s,'brand-new-1',anchor),error=>error.code==='channel-disconnected');
  await assert.rejects(read(s,'a-session-created-after-the-loss',anchor),error=>error.code==='channel-disconnected');
  assert.equal(s.workspaces.get(s.principal,s.workspace.workspace_id).connection.state,'suspended');
  // Automatic retry rebinds without any session being told.
  let text;
  for(let attempt=0;attempt<80 && text===undefined;attempt++) {
    try {text=(await read(s,'brand-new-1',anchor)).text;} catch(error) {assert.match(error.code,/channel-disconnected|environment-connecting/);await sleep(250);}
  }
  assert.equal(text,'bytes on the host');
  assert.equal(s.workspaces.get(s.principal,s.workspace.workspace_id).connection.state,'connected');
});

test('after a central restart every workspace starts closed and opens in the background',{skip,timeout:300000},async()=>{
  const s=await setup(),anchor=s.workspace.anchor_path;
  // A new process: new provider objects over the same store, no live environments.
  await s.workspaces.dispose();await s.hosts.dispose();
  s.routing.dispose();
  const hosts=new HostProvider({store:s.store,modules,provision:s.provision,identity});
  const router=new SessionRouter();s.routing=routeWorkspaceFiles(s.service,router);
  const workspaces=new WorkspaceProvider({store:s.store,hosts,router,registry:s.registry,anchorsRoot:s.anchorsRoot,retry:{minMs:100,maxMs:400}});
  Object.assign(s,{hosts,router,workspaces});
  // Not awaiting the connection: the instant after boot a session must already fail closed.
  const started=await workspaces.reconcile();
  assert.equal(started.workspaces,1);
  await assert.rejects(read(s,'after-restart',anchor),error=>error.code==='environment-connecting');
  await started.settled;
  assert.equal((await read(s,'after-restart',anchor)).text,'bytes on the host');
  assert.equal(workspaces.list(s.principal)[0].connection.state,'connected');
});

test('a host whose identity changed suspends its workspaces until someone accepts it (E2)',{skip,timeout:300000},async()=>{
  const s=await setup(),anchor=s.workspace.anchor_path;
  identityFlags.changed=true;
  try {
    const refreshed=await s.hosts.refresh(s.principal,s.hostId,{node:process.execPath,installRoot:join(s.host.workspace,'..','helper')});
    assert.equal(refreshed.generation,2);
    await assert.rejects(read(s,'after-swap',anchor),error=>error.code==='host-identity-changed');
    await sleep(600); // no automatic retry may reopen it
    await assert.rejects(read(s,'after-swap',anchor),error=>error.code==='host-identity-changed');
    // Accepting is an explicit reconnect; the host now answers as the machine that was recorded.
    const accepted=await s.workspaces.reconnect(s.principal,s.workspace.workspace_id);
    assert.equal(accepted.connection.state,'connected');
    assert.equal((await read(s,'after-swap',anchor)).text,'bytes on the host');
  } finally {identityFlags.changed=false;}
});

test('a different machine behind the alias is caught when the connection is reopened, with no refresh involved (E6)',{skip,timeout:300000},async()=>{
  const s=await setup(),anchor=s.workspace.anchor_path;
  // Back to the real machine as the recorded identity, then accept it.
  await s.hosts.refresh(s.principal,s.hostId,{node:process.execPath,installRoot:join(s.host.workspace,'..','helper')});
  await s.workspaces.reconnect(s.principal,s.workspace.workspace_id);
  assert.equal(s.workspaces.get(s.principal,s.workspace.workspace_id).connection.state,'connected');
  identityFlags.foreign=true;
  try {
    // A lost link, then the alias answers as another machine: the reconnect must not land on it.
    await assert.rejects(s.workspaces.reconnect(s.principal,s.workspace.workspace_id),error=>error.code==='host-identity-changed');
    assert.deepEqual(s.workspaces.get(s.principal,s.workspace.workspace_id).connection,{state:'suspended',code:'host-identity-changed'});
    assert.equal(s.hosts.environments.has(`ws:${s.workspace.workspace_id}`),false,'no connection to the other machine was kept');
    await assert.rejects(read(s,'on-another-machine',anchor),error=>error.code==='host-identity-changed');
    await sleep(600);
    assert.equal(s.hosts.environments.has(`ws:${s.workspace.workspace_id}`),false,'and nothing retried by itself');
    assert.ok(s.store.db.prepare("SELECT 1 FROM audit_events WHERE action='host.identity' AND outcome='mismatch'").get(),'the mismatch is audited');
  } finally {identityFlags.foreign=false;}
  // The real machine answers again: reconnecting works.
  assert.equal((await s.workspaces.reconnect(s.principal,s.workspace.workspace_id)).connection.state,'connected');
  assert.equal((await read(s,'back-on-the-real-machine',anchor)).text,'bytes on the host');
});

test('removing a workspace unbinds it, closes its connection and deletes the anchor',{skip,timeout:300000},async()=>{
  const s=await setup(),anchor=s.workspace.anchor_path;
  await s.workspaces.remove(s.principal,s.workspace.workspace_id);
  assert.deepEqual(s.registry.deleted,[s.workspace.dsh_workspace_id]);
  assert.equal(s.hosts.environments.has(`ws:${s.workspace.workspace_id}`),false);
  assert.equal(existsSync(anchor),false);
  await assert.rejects(read(s,'a-session-dsh-still-lists',anchor),error=>error.code==='workspace-removed','lingering sessions fail closed');
  assert.throws(()=>s.workspaces.get(s.principal,s.workspace.workspace_id),error=>error.code==='workspace-not-found');
  assert.deepEqual(s.workspaces.list(s.principal),[]);
  assert.ok(s.store.db.prepare("SELECT 1 FROM audit_events WHERE action='workspace.remove'").get());
});
