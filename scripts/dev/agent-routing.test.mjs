// Agent-level routing semantics with plain fakes (no SDK needed): which world a
// call reaches inside and outside a workspace agent's act, and what fails closed.
// The same patches run against the real dsh in dsh-smoke.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SessionRouter} from '../../packages/dsh-agent-studio/router/session-router.mjs';
import {routeAgentServices,routeWorkingDirectory,routeAgentEntryPoints,routeToolCalls,routeSessionRequests,NON_STRICT_TOOLS,toEnvironmentPath,toAnchorPath} from '../../packages/dsh-agent-studio/router/agent-routing.mjs';
import {createActs} from '../../packages/dsh-agent-studio/router/agent-act.mjs';

const ANCHOR='/central/anchors/ws-1',ROOT='/hosts/a/project';
const agentIn=cwd=>({session:{header:{cwd}},ctx:{}});

function world() {
  const log=[];
  const central={
    fs:{async resolve(path,options){log.push(['central.fs.resolve',path,options?.cwd]);return {world:'central',path};},
      async lstat(path){log.push(['central.fs.lstat',path]);return undefined;},
      processPath(target){return `central:${target.path}`;},
      async stat(){log.push(['central.fs.stat']);return {type:'directory'};},
      async listDir(target){return [{name:'child',target:{world:'central',path:`${target.path}/child`}}];},
      async readText(){log.push(['central.fs.readText']);return 'central';},
      sandboxMode:'workspace-write'},
    sandbox:{async confine(argv){log.push(['central.sandbox.confine']);return {argv:['central-runner',...argv]};}},
    sandboxPolicy:{resolve(request){return Object.freeze({mode:'workspace-write',workspaceRoot:request?.session?.header?.cwd??'/central/default',additionalWritableRoots:['/central/extra']});}},
    subprocess:{spawn(spec){log.push(['central.spawn',spec.cwd]);return {world:'central'};},
      async spawnTerminal(spec){log.push(['central.terminal',spec.cwd]);return {world:'central'};},
      async terminalEnvironment(){return {world:'central'};},
      async resolveExecutable(){return 'central';}},
  };
  const env={
    fs:{async resolve(path,options){log.push(['env.fs.resolve',path,options?.cwd]);return {world:'env',path};},
      async lstat(path){log.push(['env.fs.lstat',path]);return undefined;},
      processPath(target){return target.path;},
      async stat(){return {type:'directory'};},
      async readText(){return 'env';}},
    sandbox:{async confine(argv,policy){log.push(['env.sandbox.confine',policy.workspaceRoot]);return {argv:['env-runner',...argv]};}},
    subprocess:{spawn(spec){log.push(['env.spawn',spec.cwd,spec.env]);return {world:'env'};},
      async spawnTerminal(spec){log.push(['env.terminal',spec.cwd]);return {world:'env'};},
      async terminalEnvironment(){return {world:'env'};},
      async resolveExecutable(){return 'env';}},
  };
  const router=new SessionRouter();
  router.bindWorkspace(ANCHOR,{key:'ws#1',root:ROOT,fs:env.fs,subprocess:env.subprocess,sandbox:env.sandbox,accelerate:false,env:{PROFILE:'1'}});
  const acts=createActs({router});
  return {log,central,env,router,acts};
}

test('path translation maps the anchor to the root and back, and leaves everything else alone',()=>{
  const act={anchor:ANCHOR},entry={root:ROOT};
  assert.equal(toEnvironmentPath(act,entry,ANCHOR),ROOT);
  assert.equal(toEnvironmentPath(act,entry,`${ANCHOR}/src/a.txt`),`${ROOT}/src/a.txt`);
  assert.equal(toEnvironmentPath(act,entry,'src/a.txt'),'src/a.txt','relative paths resolve against the (translated) cwd');
  assert.equal(toEnvironmentPath(act,entry,`${ANCHOR}-other/x`),`${ANCHOR}-other/x`,'a sibling that merely shares the prefix is not inside the anchor');
  assert.equal(toEnvironmentPath(act,entry,'/etc/hosts'),'/etc/hosts');
  assert.equal(toAnchorPath(act,entry,`${ROOT}/src`),`${ANCHOR}/src`);
  assert.equal(toAnchorPath(act,entry,'/tmp'),'/tmp','a host path outside the root stays a host path');
});

test('inside an act every fs call reaches the environment; outside it nothing changes',async()=>{
  const {log,central,router,acts}=world(),routing=routeAgentServices({fs:central.fs},router,acts);
  try {
    const agent=agentIn(`${ANCHOR}/src`);
    assert.equal((await central.fs.resolve('a.txt',{cwd:ANCHOR})).world,'central','no act: the central provider answers');
    const target=await acts.run(acts.of(agent),()=>central.fs.resolve('a.txt',{cwd:`${ANCHOR}/src`}));
    assert.equal(target.world,'env');
    assert.deepEqual(log.at(-1),['env.fs.resolve','a.txt',`${ROOT}/src`],'cwd is translated, the relative path is left to the environment');
    const absolute=await acts.run(acts.of(agent),()=>central.fs.resolve('/hosts/a/project/x.txt'));
    assert.equal(absolute.world,'env','a host-absolute path the model copied from `pwd` never reaches the central machine');
    assert.equal(await acts.run(acts.of(agent),()=>central.fs.readText({})),'env');
    assert.equal(await central.fs.readText({}),'central');
    assert.equal(acts.run(acts.of(agent),()=>central.fs.processPath({path:`${ROOT}/src/b.txt`})),`${ANCHOR}/src/b.txt`,'results come back in the session\'s namespace');
    assert.equal(central.fs.sandboxMode,'workspace-write','capability facts are untouched');
  } finally {routing.dispose();}
  assert.equal((await central.fs.resolve('a.txt')).world,'central','dispose restores the provider');
});

test('an agent of a workspace that is not serving fails closed, with each contract\'s failure shape',async()=>{
  const {log,central,router,acts}=world(),routing=routeAgentServices({fs:central.fs,sandbox:central.sandbox,subprocess:central.subprocess},router,acts);
  try {
    router.suspendWorkspace(ANCHOR,'channel-disconnected');
    const act=acts.of(agentIn(ANCHOR));
    assert.ok(act,'a suspended workspace still identifies its agents');
    await assert.rejects(acts.run(act,()=>central.fs.resolve('a.txt')),{code:'channel-disconnected'});
    await assert.rejects(acts.run(act,()=>central.fs.readText({})),{code:'channel-disconnected'});
    assert.throws(()=>acts.run(act,()=>central.fs.processPath({path:'x'})),{code:'channel-disconnected'});
    await assert.rejects(acts.run(act,()=>central.sandbox.confine(['true'],{})),{code:'channel-disconnected'});
    assert.throws(()=>acts.run(act,()=>central.subprocess.spawn({argv:['true'],cwd:ANCHOR})),{code:'channel-disconnected'});
    assert.deepEqual(log,[],'nothing ran in either world');
  } finally {routing.dispose();}
});

test('the sandbox is the environment\'s own, and a missing one never falls back to the central wrapper',async()=>{
  const {log,central,router,acts}=world(),routing=routeAgentServices({sandbox:central.sandbox},router,acts);
  try {
    const act=acts.of(agentIn(ANCHOR));
    const confined=await acts.run(act,()=>central.sandbox.confine(['bash','-c','true'],{mode:'workspace-write',workspaceRoot:ROOT}));
    assert.equal(confined.argv[0],'env-runner');
    assert.deepEqual(log.at(-1),['env.sandbox.confine',ROOT]);
    assert.equal((await central.sandbox.confine(['true'])).argv[0],'central-runner','central sessions keep the central sandbox');
  } finally {routing.dispose();}
  // The environment of the same workspace after a reconnect, now without a sandbox provider.
  const second=routeAgentServices({sandbox:central.sandbox},router,acts);
  router.unbindWorkspace(ANCHOR);
  router.bindWorkspace(ANCHOR,{key:'ws#3',root:ROOT,fs:{},subprocess:{},accelerate:false});
  try {
    await assert.rejects(acts.run(acts.of(agentIn(ANCHOR)),()=>central.sandbox.confine(['true'],{})),{code:'remote-sandbox-unavailable'});
  } finally {second.dispose();}
});

test('the sandbox policy of a workspace session confines the host project, not the anchor or central extras',()=>{
  const {central,router,acts}=world(),routing=routeAgentServices({sandboxPolicy:central.sandboxPolicy},router,acts);
  try {
    const policy=central.sandboxPolicy.resolve({session:{header:{cwd:ANCHOR}}});
    assert.equal(policy.mode,'workspace-write');
    assert.equal(policy.workspaceRoot,ROOT);
    assert.equal(policy.additionalWritableRoots,undefined,'central writable roots are meaningless on the host');
    const central_session=central.sandboxPolicy.resolve({session:{header:{cwd:'/projects/mine'}}});
    assert.equal(central_session.workspaceRoot,'/projects/mine');
    assert.deepEqual(central_session.additionalWritableRoots,['/central/extra']);
    // A workspace that never connected has no root to name: refuse rather than invent one.
    const other=new SessionRouter();
    other.suspendWorkspace('/central/anchors/ws-2','environment-connecting');
    routing.dispose();
    const second=routeAgentServices({sandboxPolicy:central.sandboxPolicy},other,acts);
    try {assert.throws(()=>central.sandboxPolicy.resolve({session:{header:{cwd:'/central/anchors/ws-2'}}}),{code:'environment-connecting'});}
    finally {second.dispose();}
  } finally {routing.dispose();}
});

test('processes start in the environment with a scrubbed environment and a translated cwd (E17)',()=>{
  const {log,central,router,acts}=world(),routing=routeAgentServices({subprocess:central.subprocess},router,acts);
  try {
    const act=acts.of(agentIn(`${ANCHOR}/pkg`));
    acts.run(act,()=>central.subprocess.spawn({argv:['true'],cwd:`${ANCHOR}/pkg`,env:{LANG:'C.UTF-8',NO_COLOR:'1',ANTHROPIC_API_KEY:'central-secret',DSH_HOME:'/central/dsh',PATH:'/central/bin'}}));
    const [,cwd,env]=log.at(-1);
    assert.equal(cwd,`${ROOT}/pkg`);
    assert.deepEqual(env,{LANG:'C.UTF-8',NO_COLOR:'1',PROFILE:'1'},'only terminal facts and the profile survive');
    assert.equal(central.subprocess.spawn({argv:['true'],cwd:'/projects/mine'}).world,'central');
    assert.equal(acts.run(act,()=>central.subprocess.terminalEnvironment()) instanceof Promise,true);
  } finally {routing.dispose();}
});

test('a central agent started inside a workspace agent\'s tool call does not inherit its world',async()=>{
  const {central,router,acts}=world(),routing=routeAgentServices({fs:central.fs},router,acts);
  try {
    const parent=acts.of(agentIn(ANCHOR));
    const seen=await acts.run(parent,async()=>{
      const inherited=(await central.fs.resolve('x')).world;
      // What the tool pipeline does when a subagent with a central cwd runs its own call.
      const cleared=await acts.run(acts.of(agentIn('/projects/mine')),async()=>({act:acts.current(),world:(await central.fs.resolve('x')).world}));
      return {inherited,cleared,after:(await central.fs.resolve('x')).world};
    });
    assert.deepEqual(seen,{inherited:'env',cleared:{act:undefined,world:'central'},after:'env'});
  } finally {routing.dispose();}
});

test('cd stays inside the workspace root and each directory operation runs as its own agent',async()=>{
  const {central,env,router,acts}=world();
  const states=new Map();
  const calls=[];
  // The native service resolves through the SAME patched fs a tool would use.
  const routing=routeAgentServices({fs:central.fs},router,acts);
  const wd={get(session){return states.get(session)??session.header.cwd;},
    async ensure(agent){calls.push(['ensure',acts.current()?.anchor]);return (await central.fs.resolve(this.get(agent.session))).world;},
    async set(agent,path){calls.push(['set',path]);states.set(agent.session,path);return path;}};
  env.fs.resolve=async path=>({world:'env',path:path.startsWith('/')?path:`${ROOT}/${path}`});
  const patch=routeWorkingDirectory(wd,router,acts);
  try {
    const remote=agentIn(ANCHOR),local=agentIn('/projects/mine');
    assert.equal(await wd.ensure(remote),'env','outside any tool call, a workspace agent\'s directory is still checked on the host');
    assert.equal(await wd.ensure(local),'central');
    assert.deepEqual(calls.slice(0,2),[['ensure',ANCHOR],['ensure',undefined]]);
    // Another agent's call context never decides which world an agent's own directory lives in.
    assert.equal(await acts.run(acts.of(remote),()=>wd.ensure(local)),'central');
    await wd.set(remote,'src');
    assert.equal(states.get(remote.session),'src');
    await assert.rejects(wd.set(remote,'/etc'),{code:'working-directory-outside-workspace'});
    await assert.rejects(wd.set(remote,'../..'),{code:'working-directory-outside-workspace'});
    assert.equal(states.get(remote.session),'src','a refused cd changes nothing');
  } finally {patch.dispose();routing.dispose();}
});

test('terminal controller calls enter the act of the agent they name',async()=>{
  const {router,acts}=world();
  const seen=[];
  const controller={
    async create(agent,request){seen.push(acts.current()?.anchor);return request;},
    list(sessionId){seen.push(acts.current()?.anchor);return [];},
    _internal(agent){seen.push('internal');},
  };
  const patch=routeAgentEntryPoints(controller,acts);
  try {
    await controller.create(agentIn(`${ANCHOR}/x`),{id:'t'});
    await controller.create(agentIn('/projects/mine'),{id:'t'});
    controller.list('session-1');
    assert.deepEqual(seen,[ANCHOR,undefined,undefined]);
    // A terminal opened from inside another workspace agent's call is not run in that agent's world.
    await acts.run(acts.of(agentIn(ANCHOR)),()=>controller.create(agentIn('/projects/mine'),{id:'t'}));
    assert.equal(seen.at(-1),undefined);
  } finally {patch.dispose();}
  await controller.create(agentIn(ANCHOR),{id:'t'});
  assert.equal(seen.at(-1),undefined,'dispose restores the controller');
});

test('locate identifies a workspace whether or not it is serving, and never guesses from path shape',()=>{
  const {router,acts}=world();
  assert.deepEqual(router.locate(`${ANCHOR}/deep/dir`),{anchor:ANCHOR,root:ROOT});
  assert.equal(router.locate(`${ANCHOR}-sibling`),undefined);
  assert.equal(router.locate(ROOT),undefined,'a host path is not an identity: only the registered anchor is');
  assert.equal(router.locate(undefined),undefined);
  router.suspendWorkspace(ANCHOR,'host-identity-changed');
  assert.deepEqual(router.locate(ANCHOR),{anchor:ANCHOR,root:ROOT},'the root survives a lost connection');
  assert.throws(()=>router.serving(ANCHOR),{code:'host-identity-changed'});
  router.unbindWorkspace(ANCHOR);
  assert.equal(router.locate(ANCHOR),undefined);
  assert.throws(()=>router.serving(ANCHOR),{code:'workspace-not-found'});
});

test('the agent whose loop is running is acting, unless an explicit act says otherwise',()=>{
  const {router}=world();
  const workspaceAgent=agentIn(`${ANCHOR}/src`),centralAgent=agentIn('/projects/mine');
  let initiator=workspaceAgent;
  const acts=createActs({router,initiator:()=>initiator});
  assert.deepEqual(acts.current(),{agent:workspaceAgent,anchor:ANCHOR,strict:false},'the loop working for itself is a non-strict act');
  assert.equal(acts.run(acts.of(workspaceAgent,{strict:true}),()=>acts.current().strict),true,'a tool dispatch is strict');
  assert.equal(acts.run(undefined,()=>acts.current()),undefined,'an explicit clear beats the loop\'s initiator');
  initiator=centralAgent;
  assert.equal(acts.current(),undefined,'a central agent\'s loop is no act');
  initiator=undefined;
  assert.equal(acts.current(),undefined,'outside every loop there is no act');
  const unloading=createActs({router,initiator:()=>{throw new Error('agents service disposed');}});
  assert.equal(unloading.current(),undefined,'an unloading agents service never breaks a call');
});

test('the loop reads the central user\'s own roots centrally and the project on the host; a model-driven call reads everything on the host',async()=>{
  const {log,central,router}=world();
  const agent=agentIn(`${ANCHOR}/src`);
  const acts=createActs({router,initiator:()=>agent});
  const routing=routeAgentServices({fs:central.fs},router,acts,{centralRoots:['/central/dsh','/central/agents','relative-is-ignored']});
  try {
    // The loop (non-strict): global instructions and user skills stay central, and so do the calls that follow them.
    const global=await central.fs.resolve('/central/dsh/AGENTS.md');
    assert.equal(global.world,'central');
    assert.equal(await central.fs.readText(global),'central');
    const skills=await central.fs.resolve('skills',{cwd:'/central/agents'});
    const [child]=await central.fs.listDir(skills);
    assert.equal(child.target.world,'central');
    assert.equal(await central.fs.readText(child.target),'central','a child of a central directory is read centrally');
    // The project, and anything that merely looks like a neighbour of a central root, is the host's.
    assert.equal((await central.fs.resolve(`${ANCHOR}/AGENTS.md`)).world,'env');
    assert.equal((await central.fs.resolve('/central/dsh-lookalike/AGENTS.md')).world,'env');
    assert.equal((await central.fs.resolve('/central/anchors/.git')).world,'env','ancestors of the anchor are looked up on the host, never in the central tree');
    assert.equal(await central.fs.readText({world:'env',path:'x'}),'env','a target nobody marked central is the host\'s');
    // A model-driven call has no such exemption: it can never reach central configuration.
    const strict=acts.of(agent,{strict:true});
    assert.equal((await acts.run(strict,()=>central.fs.resolve('/central/dsh/AGENTS.md'))).world,'env');
    assert.equal(await acts.run(strict,()=>central.fs.readText(global)),'central','a target obtained earlier is not retroactively unsafe, only new typed paths are');
    assert.equal(log.filter(entry=>entry[0]==='central.fs.resolve').length,2,'only the two central resolves above touched the central provider');
  } finally {routing.dispose();}
});

test('the skill tool is the one model-driven call allowed to read the user\'s own skill files',async()=>{
  const {central,router}=world();
  const agent=agentIn(ANCHOR);
  const acts=createActs({router});
  const handlers=new Map();
  const ctx={on(event,handler) {handlers.set(event,handler);return ()=>handlers.delete(event);}};
  routeToolCalls(ctx,acts);
  const dispatch=(name,agent)=>handlers.get('tools/execute')({name,agent},async()=>acts.current());
  assert.equal((await dispatch('read',agent)).strict,true);
  assert.equal((await dispatch('bash',agent)).strict,true);
  assert.equal((await dispatch('skill',agent)).strict,false);
  assert.deepEqual(NON_STRICT_TOOLS,['skill']);
  assert.equal(await dispatch('read',agentIn('/projects/mine')),undefined,'a central agent\'s call is no act');
  void central;
});

test('requests that name a session by id run as that session, live or cold, and never as another',async()=>{
  const {router,acts}=world();
  const live=agentIn(`${ANCHOR}/src`);
  const agents={get:id=>id==='live'?live:undefined};
  const persisted={cold:{header:{cwd:ANCHOR}},central:{header:{cwd:'/projects/mine'}}};
  const persistence={async stat(id) {if(id==='broken') throw new Error('store unavailable');return persisted[id];}};
  const seen=[];
  const service={async list(request) {seen.push([request.sessionId,acts.current()?.anchor,acts.current()?.strict]);return [];}};
  const patch=routeSessionRequests(service,{agents,persistence},acts,['list']);
  try {
    await service.list({sessionId:'live'});
    await service.list({sessionId:'cold'});
    await service.list({sessionId:'central'});
    await service.list({sessionId:'broken'});
    await service.list({sessionId:'unknown'});
    await service.list({});
    assert.deepEqual(seen,[['live',ANCHOR,false],['cold',ANCHOR,false],['central',undefined,undefined],['broken',undefined,undefined],['unknown',undefined,undefined],[undefined,undefined,undefined]],
      'a workspace session acts non-strictly; a central, unknown or unreadable one is no act');
    // Called from inside a workspace agent's chain, a request for a central session does not inherit the world.
    await acts.run(acts.of(live,{strict:true}),()=>service.list({sessionId:'central'}));
    assert.deepEqual(seen.at(-1),['central',undefined,undefined]);
  } finally {patch.dispose();}
  await service.list({sessionId:'cold'});
  assert.deepEqual(seen.at(-1),['cold',undefined,undefined],'dispose restores the service');
});
