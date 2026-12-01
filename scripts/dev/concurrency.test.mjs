// Concurrent writes (SC-12, V-303), against a REAL dsh with the plugin and a real OpenSSH fixture host, and the real
// remote file system: when several writers act at once, exactly the right ones win and nothing is left half done.
// Skips with a reason unless the SDK, the SSH packages and the SSH fixture are available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';
import {Store} from '../../packages/dsh-agent-studio/store.mjs';
import {HostProvider} from '../../packages/dsh-agent-studio/providers/host-provider.mjs';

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
const state={};
test.after(async()=>{await state.dsh?.stop();});

const settle=promises=>Promise.allSettled(promises);
const fulfilled=results=>results.filter(result=>result.status==='fulfilled');
const failures=results=>results.filter(result=>result.status==='rejected').map(result=>result.reason);

test('two managed saves of the same version at once: one wins, one is refused as stale, and the file is the winner\'s whole',{skip,timeout:300000},async()=>{
  const host=fixture.hosts[0],root=mkdtempSync(join(tmpdir(),'agent-studio-cas-'));
  const store=new Store(mkdtempSync(join(tmpdir(),'agent-studio-cas-store-')));
  const provider=new HostProvider({store,modules});
  try {
    const registered=await provider.register(store.principal,{name:'cas-host',alias:host.alias,node:process.execPath,installRoot:join(host.workspace,'..','helper')});
    const environment=await provider.openEnvironment(store.principal,{host_id:registered.host_id,root,key:'cas'});
    const {fs}=environment;
    const target=await fs.resolve('doc.txt',{cwd:root});
    await fs.writeText(target,'start\n');
    for(let round=0;round<8;round++) {
      const version=(await fs.stat(target)).version;
      const big=name=>`${name}\n`.repeat(20000); // big enough that a torn write would show
      const results=await settle([fs.writeText(target,big('writer-a'),{kind:'replaceIfVersion',version}),fs.writeText(target,big('writer-b'),{kind:'replaceIfVersion',version})]);
      assert.equal(fulfilled(results).length,1,`round ${round}: exactly one save wins`);
      assert.equal(failures(results)[0].code,'FS_STALE_VERSION',`round ${round}: the other is refused as stale`);
      const final=readFileSync(join(root,'doc.txt'),'utf8');
      assert.ok(final===big('writer-a') || final===big('writer-b'),`round ${round}: the file is one writer's content, whole`);
    }
    // Creating a file that does not exist yet: one creator wins.
    const fresh=await fs.resolve('created.txt',{cwd:root});
    const created=await settle([fs.writeText(fresh,'one\n',{kind:'createIfAbsent'}),fs.writeText(fresh,'two\n',{kind:'createIfAbsent'}),fs.writeText(fresh,'three\n',{kind:'createIfAbsent'})]);
    assert.equal(fulfilled(created).length,1,'exactly one create succeeds');
    assert.ok(['one\n','two\n','three\n'].includes(readFileSync(join(root,'created.txt'),'utf8')));
    assert.deepEqual(readdirSync(root).filter(name=>name.includes('.tmp') || name.includes('.upload') || name.includes('.partial')),[],'no temporary files are left');
    await environment.close();
  } finally {await provider.dispose();store.close();rmSync(root,{recursive:true,force:true});}
});

test('a real dsh under concurrent clients: same-name uploads, workspaces, hosts, profiles and Git writes',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0];
  const base=mkdtempSync(join(tmpdir(),'agent-studio-concurrency-')),project=join(base,'project');
  mkdirSync(project,{recursive:true});writeFileSync(join(project,'seed.txt'),'seed\n');
  state.root=join(base,'dsh');
  try {
    const dsh=state.dsh=await startDsh({root:state.root,sdk:SDK,modules,env:{AGENT_STUDIO_DIAGNOSTICS:'1'}});
    const helper=join(host.workspace,'..','helper');
    const code=expected=>reason=>reason?.code===`agent-studio/${expected}`;

    // ---- Hosts: two registrations of one name at once.
    const registrations=await settle([1,2].map(()=>dsh.rpc('host.register',{name:'race-host',alias:host.alias,node:process.execPath,install_root:helper})));
    assert.equal(fulfilled(registrations).length,1,'one registration wins');
    assert.ok(failures(registrations).every(code('host-name-taken')),failures(registrations).map(error=>error.code).join());
    const hosts=await dsh.rpc('host.list',{});
    assert.equal(hosts.length,1);assert.equal(hosts[0].state,'ready');
    const host_id=hosts[0].host_id;

    // ---- Workspaces: five creations of one directory at once.
    const creations=await settle([1,2,3,4,5].map(index=>dsh.rpc('workspace.create',{host_id,root:project,name:`race-${index}`})));
    assert.equal(fulfilled(creations).length,1,'one workspace is created');
    assert.ok(failures(creations).every(code('workspace-already-exists')),failures(creations).map(error=>error.code).join());
    const workspaces=await dsh.rpc('workspace.list',{});
    assert.equal(workspaces.length,1);
    const workspace=workspaces[0],id=workspace.workspace_id;
    const anchors=readdirSync(join(state.root,'state/anchors'));
    assert.deepEqual(anchors,[workspace.anchor_path.split('/').at(-2)],'the losers left no anchor directory behind (the id folder above the anchor is the one that identifies it)');
    for(let attempt=0;attempt<60 && (await dsh.rpc('workspace.get',{workspace_id:id})).connection.state!=='connected';attempt++) await new Promise(resolve=>setTimeout(resolve,250));

    // ---- Uploads: the same name, no overwrite, six at once.
    const upload=async(name,payload,overwrite)=>{
      const begun=await dsh.rpc('file.upload.begin',{workspace_id:id,path:'',name,size:payload.length,overwrite});
      for(let offset=0;offset<payload.length;offset+=begun.chunk_bytes) await dsh.rpc('file.upload.chunk',{upload_id:begun.upload_id,offset,data:payload.subarray(offset,offset+begun.chunk_bytes).toString('base64')});
      return dsh.rpc('file.upload.commit',{upload_id:begun.upload_id});
    };
    const payloads=Array.from({length:6},()=>randomBytes(300*1000));
    const plain=await settle(payloads.map(payload=>upload('same.bin',payload,false)));
    assert.equal(fulfilled(plain).length,1,'exactly one upload creates the file');
    assert.ok(failures(plain).every(code('file-exists')),failures(plain).map(error=>error.code).join());
    const written=readFileSync(join(project,'same.bin'));
    assert.ok(payloads.some(payload=>payload.equals(written)),'and the file is that upload\'s bytes, whole');
    // With overwrite they may all succeed (each replace is atomic); the result is still exactly one of them.
    const replaced=await settle(payloads.map(payload=>upload('same.bin',payload,true)));
    assert.equal(failures(replaced).length,0,failures(replaced).map(error=>error.code).join());
    assert.ok(payloads.some(payload=>payload.equals(readFileSync(join(project,'same.bin')))),'never a mixture');
    assert.deepEqual(readdirSync(project).filter(name=>name.endsWith('.upload')),[],'no temporary file is left');

    // ---- Profiles: creations and updates at once.
    const content=model=>({backends:{claude:{env:{ANTHROPIC_MODEL:model}}}});
    const creates=await settle([1,2,3,4].map(index=>dsh.rpc('profile.create',{name:'raced',content:content(`m${index}`)})));
    assert.equal(fulfilled(creates).length,1,'one profile of that name');
    assert.ok(failures(creates).every(code('profile-exists')));
    const profile=fulfilled(creates)[0].value;
    const updates=await settle(Array.from({length:10},(_,index)=>dsh.rpc('profile.update',{profile_id:profile.profile_id,content:content(`update-${index}`)})));
    assert.equal(failures(updates).length,0);
    assert.deepEqual((await dsh.rpc('profile.versions',{profile_id:profile.profile_id})).map(row=>row.version),[11,10,9,8,7,6,5,4,3,2,1],'ten updates, ten distinct new versions, no gaps or duplicates');
    assert.equal((await dsh.rpc('profile.get',{profile_id:profile.profile_id})).current_version,11);
    const imports=await settle([1,2,3].map(()=>dsh.rpc('profile.import',{document:{format:'agent-studio-profiles/1',profiles:[{name:'imported',content:content('same')}]}})));
    assert.equal(failures(imports).length,0);
    assert.equal((await dsh.rpc('profile.list',{})).filter(entry=>entry.name==='imported').length,1,'three imports of one document make one profile');

    // ---- Git writes: staging many paths from many clients at once goes through one queue.
    await dsh.rpc('git.init',{workspace_id:id});
    for(let index=0;index<8;index++) writeFileSync(join(project,`g${index}.txt`),`file ${index}\n`);
    const staged=await settle(Array.from({length:8},(_,index)=>dsh.rpc('git.stage',{workspace_id:id,paths:[`g${index}.txt`]})));
    assert.equal(failures(staged).length,0,failures(staged).map(error=>error.message).join(' | '));
    const status=await dsh.rpc('git.status',{workspace_id:id});
    assert.equal(status.entries.filter(entry=>/^g\d\.txt$/.test(entry.path) && entry.staged).length,8,'all eight are staged');
    assert.equal(existsSync(join(project,'.git/index.lock')),false,'no index lock is left');
  } finally {
    await state.dsh?.stop().catch(()=>{});
    rmSync(base,{recursive:true,force:true});
  }
});
