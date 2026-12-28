// V-101 host backend against real OpenSSH: two local sshd "hosts" from
// scripts/ci/ssh-host-fixture.sh, the official dsh SSH packages, the session
// router and the REAL native workspaceFiles service. Skips unless the
// fixture is running and the pinned packages are installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../../packages/dsh-agent-studio/store.mjs';
import {HostProvider} from '../../packages/dsh-agent-studio/providers/host-provider.mjs';
import {provisionHelper,localHelperDigest} from '../../packages/dsh-agent-studio/hosts/ssh-host.mjs';
import {SessionRouter,routeWorkspaceFiles,routeSubprocess} from '../../packages/dsh-agent-studio/router/session-router.mjs';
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
async function setup() {
  if(state) return state;
  const store=new Store(mkdtempSync(join(tmpdir(),'agent-studio-hosts-')));
  const provider=new HostProvider({store,modules});
  const [one,two]=fixture.hosts;
  for(const [host,content] of [[one,'bytes on host one\n'],[two,'bytes on host two\n']]) {
    mkdirSync(join(host.workspace,'app'),{recursive:true});
    writeFileSync(join(host.workspace,'app/a.txt'),content);
    writeFileSync(join(host.workspace,'app/notes.md'),`notes for ${host.name}\n`);
  }
  const {WorkspaceFiles}=await import(join(sdkModules,'dsh-api-workspace-files/lib/index.js'));
  const service=Object.create(WorkspaceFiles.prototype);
  Object.assign(service,{ctx:{logger:{error(){},warn(){},debug(){}},get(){return undefined;}},config:{maxBytes:2*1024*1024,
    maxFileBytes:32*1024*1024,maxLines:5000,maxEntries:2000,search:{maxResults:512,maxEntries:100000,graceMs:3000,timeoutMs:30000,stderrMaxBytes:65536}}});
  const router=new SessionRouter(),routing=routeWorkspaceFiles(service,router);
  state={store,provider,one,two,service,router,routing,principal:store.principal,anchors:{s1:mkdtempSync(join(tmpdir(),'anchor-1-')),s2:mkdtempSync(join(tmpdir(),'anchor-2-'))}};
  return state;
}
// Module-level teardown: a hook registered inside a test would run after that test.
test.after(async()=>{
  if(!state) return;
  state.routing.dispose();await state.provider.dispose();state.store.close();
});
const register=(provider,principal,host,tags)=>provider.register(principal,{name:host.name,alias:host.alias,tags,
  node:process.execPath,installRoot:join(host.workspace,'..','helper')});

test('hosts register over SSH with a verified helper, tags and a stable identity (E1)',{skip,timeout:300000},async()=>{
  const s=await setup(),local=await localHelperDigest(modules);
  const one=await register(s.provider,s.principal,s.one,['linux','trusted']);
  assert.equal(one.state,'ready');
  assert.equal(one.helper.sha256,local.sha256);
  assert.equal(one.helper.version,local.version);
  assert.match(one.identity,/^[0-9a-f]{64}$/);
  const two=await register(s.provider,s.principal,s.two,['linux','gpu']);
  assert.deepEqual(s.provider.list(s.principal,{tags:['gpu']}).map(host=>host.name),[s.two.name]);
  assert.deepEqual(s.provider.select(s.principal,{tags:['linux']}).map(host=>host.name).sort(),[s.one.name,s.two.name].sort());
  await assert.rejects(register(s.provider,s.principal,s.one,[]),error=>error.code==='host-name-taken');
  assert.throws(()=>s.provider.setTags(s.principal,two.host_id,['Bad Tag']),error=>error.code==='invalid-host-tag');
  assert.deepEqual(s.provider.setTags(s.principal,two.host_id,['gpu','linux','cuda']).tags,['cuda','gpu','linux']);
  const audit=s.store.db.prepare("SELECT outcome FROM audit_events WHERE action='host.register' ORDER BY created_at").all().map(row=>row.outcome);
  assert.ok(audit.includes('ready'));
});

test('a helper whose digest differs from the local release is refused before use',{skip,timeout:120000},async()=>{
  const s=await setup(),local=await localHelperDigest(modules);
  await assert.rejects(provisionHelper(s.one.alias,{version:local.version,expectedSha256:'0'.repeat(64),node:process.execPath,
    installRoot:join(s.one.workspace,'..','helper')}),error=>error.code==='helper-digest-mismatch');
});

test('native workspaceFiles read, stat and list each session\'s own host over SSH',{skip,timeout:120000},async()=>{
  const s=await setup();
  const [one,two]=s.provider.list(s.principal).sort((a,b)=>a.name.localeCompare(b.name));
  const envOne=await s.provider.openEnvironment(s.principal,{host_id:one.host_id,root:join(s.one.workspace,'app')});
  const envTwo=await s.provider.openEnvironment(s.principal,{host_id:two.host_id,root:join(s.two.workspace,'app')});
  s.provider.attach(s.router,'s1',envOne,{anchor:s.anchors.s1,env:{PROFILE_MARK:'one'}});
  s.provider.attach(s.router,'s2',envTwo,{anchor:s.anchors.s2});
  s.envs={envOne,envTwo};
  const scope=id=>({sessionId:id,roots:[{host:{kind:'local'},rootDir:s.anchors[id]}]});
  const [a,b]=await Promise.all([s.service.read(scope('s1'),{path:join(s.anchors.s1,'a.txt')},{}),s.service.read(scope('s2'),{path:join(s.anchors.s2,'a.txt')},{})]);
  assert.equal(a.text,'bytes on host one');
  assert.equal(b.text,'bytes on host two');
  assert.equal((await s.service.stat(scope('s1'),{path:join(s.anchors.s1,'notes.md')})).absolutePath,join(s.one.workspace,'app/notes.md'));
  assert.deepEqual((await s.service.list(scope('s2'),{path:s.anchors.s2})).entries.map(entry=>entry.name).sort(),['a.txt','notes.md']);
  assert.deepEqual(s.provider.list(s.principal).map(host=>host.open_environments),[1,1]);
});

test('native search runs the host\'s ripgrep in the session root',{skip,timeout:120000},async()=>{
  const s=await setup();
  const result=await s.service.search({sessionId:'s1',roots:[{host:{kind:'local'},rootDir:s.anchors.s1}]},
    {path:s.anchors.s1},{query:'notes',excludedPaths:[],includeHidden:false,respectGitignore:true},AbortSignal.timeout(30000));
  assert.match(JSON.stringify(result),/notes\.md/);
});

test('guarded writes over SSH reject a stale version (NF-08)',{skip,timeout:120000},async()=>{
  const s=await setup(),fs=s.envs.envOne.fs;
  const target=await fs.resolve('a.txt',{cwd:s.envs.envOne.root});
  const before=await fs.stat(target);
  await fs.writeText(target,'first write\n',{kind:'replaceIfVersion',version:before.version});
  await assert.rejects(fs.writeText(target,'stale write\n',{kind:'replaceIfVersion',version:before.version}),error=>error.code==='FS_STALE_VERSION');
  assert.equal(readFileSync(join(s.one.workspace,'app/a.txt'),'utf8'),'first write\n');
});

test('host-level spawns in a session anchor run on its host with a scrubbed environment',{skip,timeout:120000},async()=>{
  const s=await setup(),subprocess=routeSubprocess({spawn(){throw new Error('must not run on the central host');}},s.router);
  const handle=subprocess.spawn({argv:['/bin/sh','-c','pwd; env'],cwd:s.anchors.s1,graceMs:1000,
    stdio:{stdin:'ignore',stdout:'pipe',stderr:'pipe'},env:{LANG:'C.UTF-8',ANTHROPIC_API_KEY:'central-secret',PATH:'/central/bin'}});
  let output='';for await (const chunk of handle.stdout) output+=chunk;
  assert.equal((await handle.done).exitCode,0);
  assert.equal(output.split('\n')[0],join(s.one.workspace,'app'));
  assert.doesNotMatch(output,/central-secret/);
  assert.match(output,/PROFILE_MARK=one/);
});

test('losing the SSH connection suspends the session instead of falling back',{skip,timeout:120000},async()=>{
  const s=await setup(),connection=s.envs.envTwo.connection;
  execFileSync('ssh',['-S',connection.controlPath(),'-O','exit',s.two.alias],{stdio:'ignore',timeout:10000});
  const lost=await s.envs.envTwo.lost;
  assert.equal(lost.code,'channel-disconnected');
  const s2Scope={sessionId:'s2',roots:[{host:{kind:'local'},rootDir:s.anchors.s2}]};
  await assert.rejects(s.service.read(s2Scope,{path:join(s.anchors.s2,'a.txt')},{}),error=>error.code==='channel-disconnected');
  const reopened=await s.provider.openEnvironment(s.principal,{host_id:s.envs.envTwo.host_id,root:s.envs.envTwo.root});
  s.provider.attach(s.router,'s2',reopened,{anchor:s.anchors.s2});
  assert.equal((await s.service.read(s2Scope,{path:join(s.anchors.s2,'a.txt')},{})).text,'bytes on host two');
});
