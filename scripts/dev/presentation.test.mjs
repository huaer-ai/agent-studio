// Presentation of a workspace session to the model, with a fake event context
// (no SDK needed). The real dsh run is in dsh-smoke.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SessionRouter} from '../../packages/dsh-agent-studio/router/session-router.mjs';
import {routePresentation,presentText} from '../../packages/dsh-agent-studio/router/presentation.mjs';

const ANCHOR='/central/anchors/ws-1',ROOT='/hosts/a/project';
const agentIn=cwd=>({session:{header:{cwd}}});

function setup() {
  const router=new SessionRouter();
  router.bindWorkspace(ANCHOR,{key:'ws#1',root:ROOT,fs:{},subprocess:{},accelerate:false});
  const handlers=new Map();
  const ctx={on(event,handler,options) {handlers.set(event,{handler,options});return ()=>handlers.delete(event);}};
  routePresentation(ctx,router);
  const run=(event,...args)=>handlers.get(event).handler(...args);
  return {router,handlers,run};
}

test('text is translated only where the anchor appears',()=>{
  assert.equal(presentText(`cwd "${ANCHOR}/src" and ${ANCHOR}`,ANCHOR,ROOT),`cwd "${ROOT}/src" and ${ROOT}`);
  assert.equal(presentText('nothing here',ANCHOR,ROOT),'nothing here');
  assert.equal(presentText(`${ANCHOR}`,ANCHOR,undefined),ANCHOR,'a workspace that never connected has no root to show');
  assert.equal(presentText(undefined,ANCHOR,ROOT),undefined);
});

test('the assembled prompt of a workspace session names the host project',async()=>{
  const {handlers,run}=setup();
  assert.equal(handlers.get('system-prompt/assemble').options.prepend,true,'registered outermost so the native text is already written');
  const assembly={sections:[{name:'s',text:'plain'}],contexts:[{name:'working-directory:current',text:`Current working directory: "${ANCHOR}/src".`,interpolate:false},{name:'x',text:'other'}],variables:{}};
  const workspace=await run('system-prompt/assemble',assembly,{agent:agentIn(`${ANCHOR}`)},async()=>assembly);
  assert.equal(workspace.contexts[0].text,`Current working directory: "${ROOT}/src".`);
  assert.equal(workspace.contexts[0].interpolate,false,'other fields survive');
  assert.deepEqual(workspace.sections,assembly.sections);
  const central=await run('system-prompt/assemble',assembly,{agent:agentIn('/projects/mine')},async()=>assembly);
  assert.equal(central,assembly,'a central session is untouched');
  assert.equal(await run('system-prompt/assemble',assembly,{},async()=>assembly),assembly,'an agentless assembly is untouched');
});

test('tool results show host paths in text and keep other projections as they are',async()=>{
  const {run}=setup();
  const exec={agent:agentIn(ANCHOR),name:'read'};
  const result={content:[{type:'text',text:`<path>${ANCHOR}/a.txt</path>`},{type:'image',data:'x'}],meta:{path:`${ANCHOR}/a.txt`}};
  const decision=await run('tools/post-execute',exec,result,async()=>({kind:'accept'}));
  assert.equal(decision.kind,'accept');
  assert.equal(decision.content[0].text,`<path>${ROOT}/a.txt</path>`);
  assert.deepEqual(decision.content[1],{type:'image',data:'x'});
  assert.equal(result.meta.path,`${ANCHOR}/a.txt`,'metadata feeds dsh\'s own UI and stays in anchor form');
  // A listener that already replaced the content is translated, not overwritten.
  const replaced=await run('tools/post-execute',exec,result,async()=>({kind:'accept',content:[{type:'text',text:`other ${ANCHOR}`}]}));
  assert.equal(replaced.content[0].text,`other ${ROOT}`);
  // Nothing to translate, a block, a value projection and a central agent are passed through.
  const clean={content:[{type:'text',text:'no paths'}]};
  const accepted={kind:'accept'};
  assert.equal(await run('tools/post-execute',exec,clean,async()=>accepted),accepted);
  const block={kind:'block',feedback:[{type:'text',text:ANCHOR}]};
  assert.equal(await run('tools/post-execute',exec,result,async()=>block),block);
  const value={kind:'accept',value:{path:ANCHOR}};
  assert.equal(await run('tools/post-execute',exec,result,async()=>value),value);
  const central=await run('tools/post-execute',{agent:agentIn('/projects/mine'),name:'read'},result,async()=>accepted);
  assert.equal(central,accepted);
});

test('a host path cannot become the cwd of a new session',async()=>{
  const {run}=setup();
  const allow={kind:'allow'};
  const call=(agent,args,name='subagent')=>run('tools/pre-execute',{agent,name,arguments:args},async()=>allow);
  const remote=agentIn(ANCHOR);
  const denied=await call(remote,{cwd:ROOT});
  assert.equal(denied.kind,'deny');
  assert.match(denied.reason,/relative to the workspace/);
  assert.equal((await call(remote,{cwd:`${ROOT}/../elsewhere`})).kind,'deny');
  assert.equal(await call(remote,{cwd:'src'}),allow,'a relative path is resolved against the anchor by dsh');
  assert.equal(await call(remote,{}),allow,'an omitted cwd inherits the anchor');
  assert.equal(await call(remote,{cwd:`${ANCHOR}/pkg`}),allow,'an anchor path is already an identity');
  assert.equal((await call(remote,{cwd:`${ANCHOR}/../ws-2`})).kind,'deny','a sibling reached through .. is not inside the anchor');
  assert.equal(await call(remote,{cwd:ROOT},'bash'),allow,'other tools are not affected');
  assert.equal(await call(agentIn('/projects/mine'),{cwd:'/anywhere'}),allow,'central sessions choose any directory');
  // An earlier policy refusal is never turned into an allow.
  const refused={kind:'deny',reason:'no'};
  assert.equal(await run('tools/pre-execute',{agent:remote,name:'subagent',arguments:{cwd:'src'}},async()=>refused),refused);
});
