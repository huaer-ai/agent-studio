// V-003 environment router: exercised against the REAL dsh workspaceFiles
// service and REAL fs-local providers from the pinned SDK, with two private
// temporary worlds standing in for "central host" and "session environment".
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SessionRouter,routeWorkspaceFiles,routeSubprocess,routeHostSubprocess,routedEnvironment,environmentArgv} from '../../packages/dsh-agent-studio/router/session-router.mjs';

const SDK=process.env.AGENT_STUDIO_SDK??'/home/ubuntu/.npm-global/lib/node_modules/@deepseek-ai/dsh';
const modules=join(SDK,'node_modules/@deepseek-ai');
const sdkSkip=existsSync(join(modules,'dsh-api-workspace-files/lib/index.js'))?false
  :`dsh SDK not found at ${SDK}; run scripts/ci/setup-deps.sh or set AGENT_STUDIO_SDK`;

function world(label,files) {
  const root=mkdtempSync(join(tmpdir(),`agent-studio-router-${label}-`));
  for(const [path,content] of Object.entries(files)) {
    mkdirSync(join(root,path,'..'),{recursive:true});writeFileSync(join(root,path),content);
  }
  return root;
}

async function fixture() {
  const {Context}=await import(join(modules,'cordis/lib/index.js'));
  const {LocalFileSystem}=await import(join(modules,'dsh-fs-local/lib/index.js'));
  const {WorkspaceFiles}=await import(join(modules,'dsh-api-workspace-files/lib/index.js'));
  const host=world('host',{'app/a.txt':'host bytes\n','app/only-host.txt':'h\n'});
  const anchor=world('anchor',{'app/a.txt':'anchor bytes must never be served\n'});
  const remote=world('env',{'app/a.txt':'environment bytes\n','app/only-env.txt':'e\n'});
  // One Cordis context per world, as each provider registers the `fs` service.
  const hostFs=new LocalFileSystem(new Context(),{cwd:host,diffBasisMaxBytes:1<<20});
  const envFs=new LocalFileSystem(new Context(),{cwd:remote,diffBasisMaxBytes:1<<20});
  const spawned={host:[],env:[]};
  const recorder=kind=>({spawn(spec){spawned[kind].push(spec);throw Object.assign(new Error('recorded'),{code:'RECORDED'});},
    spawnTerminal(spec){spawned[kind].push({terminal:true,...spec});return {terminal:kind};},
    resolveExecutable(){return kind;}});
  const hostSubprocess=recorder('host'),envSubprocess=recorder('env');
  // The real service constructor needs the Typert gateway; the method bodies
  // under test only need ctx (fs, get, logger) and the deployment caps.
  const hostCtx={fs:hostFs,logger:{error(){},debug(){},warn(){}},get:name=>name==='subprocess'?hostSubprocess:undefined};
  const service=Object.create(WorkspaceFiles.prototype);
  Object.assign(service,{ctx:hostCtx,config:{maxBytes:2*1024*1024,maxFileBytes:32*1024*1024,maxLines:5000,maxEntries:2000,
    search:{maxResults:512,maxEntries:100000,graceMs:3000,timeoutMs:30000,stderrMaxBytes:65536}}});
  const router=new SessionRouter();
  router.bind('bound',{key:'binding-1@1',root:join(remote,'app'),anchor:join(anchor,'app'),fs:envFs,subprocess:envSubprocess,env:{PROFILE_ONLY:'1'}});
  return {service,router,host,anchor,remote,spawned,hostSubprocess,envSubprocess};
}

const localScope=(sessionId,rootDir)=>({sessionId,roots:[{host:{kind:'local'},rootDir}]});

test('a bound session reads, stats and lists its environment, never the anchor or host',{skip:sdkSkip},async()=>{
  const f=await fixture(),routing=routeWorkspaceFiles(f.service,f.router);
  try {
    const root=join(f.anchor,'app');
    const bound=localScope('bound',root);
    const read=await f.service.read(bound,{path:join(root,'a.txt')},{});
    assert.equal(read.text,'environment bytes');
    const stat=await f.service.stat(bound,{path:join(root,'only-env.txt')});
    assert.equal(stat.absolutePath,join(f.remote,'app/only-env.txt'),'paths are reported in the environment namespace');
    assert.equal(stat.bytes,2);
    const listing=await f.service.list(bound,{path:root});
    assert.deepEqual(listing.entries.map(entry=>entry.name).sort(),['a.txt','only-env.txt']);
    await assert.rejects(f.service.stat(bound,{path:join(root,'only-host.txt')}),/not-found|no entry/);
  } finally {routing.dispose();}
});

test('an unmanaged session keeps the native host behaviour unchanged',{skip:sdkSkip},async()=>{
  const f=await fixture(),routing=routeWorkspaceFiles(f.service,f.router);
  try {
    const root=join(f.host,'app');
    const native=localScope('native',root);
    assert.equal((await f.service.read(native,{path:join(root,'a.txt')},{})).text,'host bytes');
  } finally {routing.dispose();}
});

test('same relative path, different environments, different bytes (SC-06)',{skip:sdkSkip},async()=>{
  const f=await fixture(),routing=routeWorkspaceFiles(f.service,f.router);
  try {
    const [bound,native]=await Promise.all([
      f.service.read(localScope('bound',join(f.anchor,'app')),{path:join(f.anchor,'app/a.txt')},{}),
      f.service.read(localScope('native',join(f.host,'app')),{path:join(f.host,'app/a.txt')},{}),
    ]);
    assert.notEqual(bound.text,native.text);
    assert.notEqual(bound.version,native.version);
  } finally {routing.dispose();}
});

test('a suspended session fails closed instead of falling back to the host',{skip:sdkSkip},async()=>{
  const f=await fixture(),routing=routeWorkspaceFiles(f.service,f.router);
  try {
    f.router.suspend('bound','channel-disconnected');
    await assert.rejects(f.service.read(localScope('bound',join(f.host,'app')),{path:join(f.host,'app/a.txt')},{}),error=>error.code==='channel-disconnected');
    assert.throws(()=>f.service.changes(localScope('bound',join(f.host,'app')),{path:join(f.host,'app')},AbortSignal.timeout(1000)),error=>error.code==='channel-disconnected');
  } finally {routing.dispose();}
});

test('native search spawns on the session subprocess with the environment-side cwd',{skip:sdkSkip},async()=>{
  const f=await fixture(),routing=routeWorkspaceFiles(f.service,f.router);
  try {
    const root=join(f.anchor,'app');
    const request={query:'a',excludedPaths:[],includeHidden:false,respectGitignore:true};
    const error=await f.service.search(localScope('bound',root),{path:root},request,AbortSignal.timeout(5000)).then(()=>null,e=>e);
    assert.equal(error?.cause?.code,'RECORDED','the recorder, not the host, received the spawn');
    assert.equal(f.spawned.host.length,0);
    assert.equal(f.spawned.env.length,1);
    assert.equal(f.spawned.env[0].cwd,join(f.remote,'app'));
    // Native search resolves the CENTRAL packaged ripgrep as argv[0]; the
    // router remaps it to the environment's own `rg` (looked up on its PATH).
    assert.equal(f.spawned.env[0].argv[0],'rg');
    assert.ok(f.spawned.env[0].argv.includes('--files'));
  } finally {routing.dispose();}
});

test('dispose restores the native methods exactly',{skip:sdkSkip},async()=>{
  const f=await fixture(),before=f.service.read;
  const routing=routeWorkspaceFiles(f.service,f.router);
  assert.notEqual(f.service.read,before);
  routing.dispose();
  assert.equal(f.service.read,before);
  assert.equal(Object.hasOwn(f.service,'read'),false);
});

test('host-level spawns in a registered anchor run in the environment with a scrubbed env',()=>{
  const spawned={host:[],env:[]};
  const base={spawn:spec=>(spawned.host.push(spec),'host'),resolveExecutable:()=>'host-exec'};
  const env={spawn:spec=>(spawned.env.push(spec),'env'),spawnTerminal:spec=>(spawned.env.push(spec),'env-terminal')};
  const router=new SessionRouter();
  router.bind('s1',{key:'b@1',root:'/workspace/project',anchor:'/central/anchors/b1',fs:{},subprocess:env,env:{ANTHROPIC_BASE_URL:'https://models.example.invalid'}});
  const subprocess=routeSubprocess(base,router);
  const central={LANG:'C.UTF-8',TERM:'xterm-256color',PATH:'/central/bin',HOME:'/home/central',ANTHROPIC_API_KEY:'central-secret'};
  assert.equal(subprocess.spawn({argv:['claude'],cwd:'/central/anchors/b1/pkg',env:central}),'env');
  assert.deepEqual(spawned.env[0].cwd,'/workspace/project/pkg');
  assert.deepEqual(spawned.env[0].env,{LANG:'C.UTF-8',TERM:'xterm-256color',ANTHROPIC_BASE_URL:'https://models.example.invalid'});
  assert.equal(subprocess.spawn({argv:['git'],cwd:'/central/elsewhere',env:central}),'host');
  assert.equal(spawned.host[0].env.ANTHROPIC_API_KEY,'central-secret','unrouted spawns are untouched');
  assert.equal(subprocess.spawnTerminal({argv:['bash'],cwd:'/central/anchors/b1',env:{}}),'env-terminal');
  assert.equal(spawned.env[1].cwd,'/workspace/project');
  assert.equal(subprocess.resolveExecutable(),'host-exec');
});

test('a suspended anchor refuses spawns rather than running them on the host',()=>{
  const host=[];const base={spawn:spec=>host.push(spec)};
  const router=new SessionRouter();
  router.bind('s1',{key:'b@1',root:'/workspace/p',anchor:'/central/anchors/b1',fs:{},subprocess:{spawn(){}}});
  router.suspend('s1','environment-unavailable');
  assert.throws(()=>routeSubprocess(base,router).spawn({argv:['x'],cwd:'/central/anchors/b1',env:{}}),error=>error.code==='environment-unavailable');
  assert.equal(host.length,0);
});

test('anchors are exclusive and released with their session; prefixes do not alias',()=>{
  const router=new SessionRouter(),services={fs:{},subprocess:{}};
  router.bind('s1',{key:'a',root:'/w/a',anchor:'/anchors/a',...services});
  assert.throws(()=>router.bind('s2',{key:'b',root:'/w/b',anchor:'/anchors/a/',...services}),error=>error.code==='anchor-already-routed');
  assert.equal(router.byCwd('/anchors/ab'),undefined,'sibling with a shared prefix is not inside the anchor');
  assert.equal(router.byCwd('/anchors/a/x/../y').cwd,'/w/a/y');
  router.unbind('s1');
  assert.equal(router.byCwd('/anchors/a'),undefined);
  router.bind('s2',{key:'b',root:'/w/b',anchor:'/anchors/a',...services});
  assert.equal(router.byCwd('/anchors/a').entry.sessionId,'s2');
});

test('routed environments keep only terminal variables plus the profile',()=>{
  assert.deepEqual(routedEnvironment({PATH:'/x',LANG:'C',SECRET:'s',COLORTERM:'truecolor'},{OPENAI_BASE_URL:'u'}),{LANG:'C',COLORTERM:'truecolor',OPENAI_BASE_URL:'u'});
  assert.deepEqual(routedEnvironment(undefined),{});
});

test('only the packaged central ripgrep is remapped; other executables pass unchanged',()=>{
  assert.deepEqual(environmentArgv(['/opt/dsh/node_modules/@vscode/ripgrep-linux-x64/bin/rg','--files']),['rg','--files']);
  assert.deepEqual(environmentArgv(['/usr/bin/rg','--files']),['/usr/bin/rg','--files']);
  assert.deepEqual(environmentArgv(['/x/@vscode/ripgrep/bin/rg'],{rg:'/opt/tools/rg'}),['/opt/tools/rg']);
  assert.deepEqual(environmentArgv(['git','status']),['git','status']);
});

// ── workspace-anchored bindings (V-003 wiring): no per-session registration ──

test('every session whose cwd lies in a bound workspace is served by its environment',{skip:sdkSkip},async()=>{
  const f=await fixture(),routing=routeWorkspaceFiles(f.service,f.router);
  try {
    const space=join(f.anchor,'ws');mkdirSync(join(space,'sub'),{recursive:true});
    f.router.bindWorkspace(space,{key:'ws-1#1',root:join(f.remote,'app'),fs:f.router.sessions.get('bound').fs,subprocess:f.envSubprocess});
    // Two sessions the router was never told about, one in a subdirectory.
    const first=await f.service.read(localScope('s-new-1',space),{path:join(space,'a.txt')},{});
    assert.equal(first.text,'environment bytes');
    const listing=await f.service.list(localScope('s-new-2',space),{path:space});
    assert.deepEqual(listing.entries.map(entry=>entry.name).sort(),['a.txt','only-env.txt']);
    // A subdirectory cwd maps onto the same relative directory of the environment root.
    mkdirSync(join(f.remote,'app/sub'),{recursive:true});writeFileSync(join(f.remote,'app/sub/b.txt'),'nested\n');
    const nested=await f.service.read(localScope('s-new-3',join(space,'sub')),{path:join(space,'sub/b.txt')},{});
    assert.equal(nested.text,'nested');
    // A cwd outside every workspace keeps the native host behaviour.
    assert.equal((await f.service.read(localScope('native',join(f.host,'app')),{path:join(f.host,'app/a.txt')},{})).text,'host bytes');
  } finally {routing.dispose();}
});

test('a workspace that is not serving fails closed for every session in it, including new ones',{skip:sdkSkip},async()=>{
  const f=await fixture(),routing=routeWorkspaceFiles(f.service,f.router);
  try {
    const space=join(f.anchor,'ws');mkdirSync(space,{recursive:true});
    f.router.suspendWorkspace(space,'environment-connecting');
    // The anchor holds a decoy that must never be served.
    writeFileSync(join(space,'a.txt'),'anchor decoy\n');
    await assert.rejects(f.service.read(localScope('brand-new',space),{path:join(space,'a.txt')},{}),error=>error.code==='environment-connecting');
    await assert.rejects(f.service.list(localScope('brand-new',space),{path:space}),error=>error.code==='environment-connecting');
    assert.throws(()=>f.service.changes(localScope('brand-new',space),{path:space},new AbortController().signal),error=>error.code==='environment-connecting');
    f.router.bindWorkspace(space,{key:'ws-1#1',root:join(f.remote,'app'),fs:f.router.sessions.get('bound').fs,subprocess:f.envSubprocess});
    assert.equal((await f.service.read(localScope('brand-new',space),{path:join(space,'a.txt')},{})).text,'environment bytes');
    f.router.suspendWorkspace(space,'channel-disconnected');
    await assert.rejects(f.service.read(localScope('brand-new',space),{path:join(space,'a.txt')},{}),error=>error.code==='channel-disconnected');
    f.router.unbindWorkspace(space);
    assert.equal((await f.service.read(localScope('brand-new',space),{path:join(space,'a.txt')},{})).text,'anchor decoy','an unbound workspace is an ordinary directory again');
  } finally {routing.dispose();}
});

test('spawns whose cwd lies in a bound workspace run in the environment with a scrubbed env',()=>{
  const router=new SessionRouter(),spawned=[],env={spawn(spec){spawned.push(spec);return {id:'env'};},spawnTerminal(spec){spawned.push({terminal:true,...spec});return {id:'terminal'};}};
  const host={spawn(spec){spawned.push({host:true,...spec});return {id:'host'};}};
  router.bindWorkspace('/central/anchors/ws-1',{key:'ws-1#1',root:'/srv/project',fs:{},subprocess:env,env:{PROFILE:'p'}});
  const routed=routeSubprocess(host,router);
  routed.spawn({argv:['claude'],cwd:'/central/anchors/ws-1/packages/app',env:{LANG:'C.UTF-8',SECRET_TOKEN:'central-secret',HOME:'/root'}});
  assert.equal(spawned[0].cwd,'/srv/project/packages/app');
  assert.deepEqual(spawned[0].env,{LANG:'C.UTF-8',PROFILE:'p'},'central credentials never reach the environment');
  routed.spawn({argv:['ls'],cwd:'/elsewhere'});
  assert.equal(spawned[1].host,true);
  router.suspendWorkspace('/central/anchors/ws-1','channel-disconnected');
  assert.throws(()=>routed.spawn({argv:['claude'],cwd:'/central/anchors/ws-1'}),error=>error.code==='channel-disconnected');
});

test('workspace anchors never nest or overlap with each other or with session anchors',()=>{
  const router=new SessionRouter(),entry={key:'k',root:'/srv/p',fs:{},subprocess:{}};
  router.bindWorkspace('/a/ws-1',entry);
  assert.throws(()=>router.bindWorkspace('/a/ws-1/inner',entry),error=>error.code==='anchor-already-routed');
  assert.throws(()=>router.bindWorkspace('/a',entry),error=>error.code==='anchor-already-routed');
  assert.throws(()=>router.suspendWorkspace('/a/ws-1/inner'),error=>error.code==='anchor-already-routed');
  assert.throws(()=>router.bind('s',{...entry,anchor:'/a/ws-1/deeper'}),error=>error.code==='anchor-already-routed');
  router.bindWorkspace('/a/ws-10',entry); // a sibling with a shared prefix is fine
  router.bindWorkspace('/a/ws-1',entry);  // rebinding the same workspace replaces it
  router.unbindWorkspace('/a/ws-1');
  router.bind('s',{...entry,anchor:'/a/ws-1/deeper'});
  assert.throws(()=>router.bindWorkspace('/a/ws-1',entry),error=>error.code==='anchor-already-routed');
});

test('the live host subprocess service is patched in place and restored on dispose',()=>{
  const calls=[],original=function spawn(spec){calls.push({host:true,spec});return {id:'host'};};
  const service={spawn:original,spawnTerminal(spec){calls.push({host:true,terminal:true,spec});return {id:'host-terminal'};}};
  const router=new SessionRouter(),env={spawn(spec){calls.push({env:true,spec});return {id:'env'};},spawnTerminal(spec){calls.push({env:true,terminal:true,spec});return {id:'env-terminal'};}};
  router.bindWorkspace('/central/anchors/ws-1',{key:'ws-1#1',root:'/srv/project',fs:{},subprocess:env,env:{PROFILE:'p'}});
  const routing=routeHostSubprocess(service,router);
  service.spawn({argv:['claude'],cwd:'/central/anchors/ws-1/pkg',env:{LANG:'C.UTF-8',SECRET:'x'}});
  service.spawnTerminal({argv:['bash'],cwd:'/central/anchors/ws-1',env:{TERM:'xterm'}});
  assert.deepEqual(calls.map(call=>[call.env?'env':'host',call.spec.cwd]),[['env','/srv/project/pkg'],['env','/srv/project']]);
  assert.deepEqual(calls[0].spec.env,{LANG:'C.UTF-8',PROFILE:'p'});
  service.spawn({argv:['ls'],cwd:'/elsewhere'});
  assert.equal(calls[2].host,true,'other directories keep running on the host');
  router.suspendWorkspace('/central/anchors/ws-1','channel-disconnected');
  assert.throws(()=>service.spawn({argv:['claude'],cwd:'/central/anchors/ws-1'}),error=>error.code==='channel-disconnected');
  assert.equal(calls.length,3,'nothing ran on the host after the workspace stopped serving');
  routing.dispose();
  assert.equal(service.spawn,original,'dispose restores the native method');
});
