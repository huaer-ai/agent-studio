import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,CURRENT_SCHEMA_VERSION} from '../../packages/dsh-agent-studio/store.mjs';
import {EnvironmentState,validateEnvironmentPolicy,canonical,digest} from '../../packages/dsh-agent-studio/environment-state.mjs';
import {EnvironmentManager} from '../../packages/dsh-agent-studio/environment-manager.mjs';
import {StudioError} from '../../packages/dsh-agent-studio/store.mjs';

// Explicit in-process protocol/state fixtures. Never contacts Coder or a model.
export const ids={workspace:'11111111-1111-4111-8111-111111111111',owner:'22222222-2222-4222-8222-222222222222',org:'33333333-3333-4333-8333-333333333333',template:'44444444-4444-4444-8444-444444444444',version:'55555555-5555-4555-8555-555555555555',agent:'66666666-6666-4666-8666-666666666666'};
export const policy=()=>validateEnvironmentPolicy({version:1,transport:'coder-lab-v1',read_only:false,owner_id:ids.owner,owner_name:'lab-owner',organization_id:ids.org,workspace_ids:[ids.workspace],actions:['create','start','stop'],templates:[{template_id:ids.template,version_id:ids.version,name:'OFFLINE ENVIRONMENT FIXTURE',template_version:'fixture-v1',roots:['/workspace'],image_id:'sha256:'+'a'.repeat(64),parameters:[],create_names:['fixture-owned']}],observation_ttl_ms:30000,action_timeout_ms:180000});
// The fresh transport-manifest deployment (adapters/coder_environment.py) writes
// the real Coder operator username; the broker re-proves it against the live
// control plane on every call. The validator must admit this contract too.
test('D07 fresh transport policy accepted; lab contract stays pinned; bogus transport rejected',()=>{
 const base={version:1,read_only:true,owner_id:ids.owner,owner_name:'fresh-8aa591f7',organization_id:ids.org,workspace_ids:[ids.workspace],actions:[],templates:[{template_id:ids.template,version_id:ids.version,name:'agent-studio-fresh',template_version:'fresh-v1',roots:['/workspace'],image_id:'sha256:'+'b'.repeat(64),parameters:[],create_names:[]}],observation_ttl_ms:30000,action_timeout_ms:180000};
 assert.equal(validateEnvironmentPolicy({...base,transport:'coder-fresh-v1'}).transport,'coder-fresh-v1');
 assert.throws(()=>validateEnvironmentPolicy({...base,transport:'coder-fresh-v1',owner_name:''}),{code:'environment-policy-invalid'});
 assert.throws(()=>validateEnvironmentPolicy({...base,transport:'coder-lab-v1'}),{code:'environment-policy-invalid'});
 assert.throws(()=>validateEnvironmentPolicy({...base,transport:'coder-historic-v9'}),{code:'environment-policy-invalid'});
});
export const observation=(changes={})=>({workspace_id:ids.workspace,name:'fixture-owned',owner_id:ids.owner,organization_id:ids.org,template_id:ids.template,template_version_id:ids.version,lifecycle:'running',build:{id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',transition:'start'},job:{status:'succeeded'},agent:{id:ids.agent,status:'connected'},identity:{verified:true,generation:'fixture-generation-a'},...changes});
async function fixture(fn) {const root=await mkdtemp(join(tmpdir(),'agent-studio-test-d07-unit-')),store=new Store(root);let clock=10000;const state=new EnvironmentState(store,'fixture-run',()=>clock);try {await fn({root,store,state,principal:store.principal,advance:ms=>{clock+=ms;}});}finally{store.close();}}

test('D07 schema7 immutable observations write -> independent SQL -> full read/history -> restart',()=>fixture(({root,store,state,principal})=>{
 assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,CURRENT_SCHEMA_VERSION);
 const first=state.observe(principal,observation(),'OFFLINE-in-process');
 assert.deepEqual({...store.db.prepare('SELECT * FROM environment_observations WHERE observation_id=?').get(first.observation_id)},first);
 assert.deepEqual(state.observation(principal,first.observation_id),first);assert.deepEqual(state.observations(principal,ids.workspace),[first]);
 assert.throws(()=>store.db.prepare('UPDATE environment_observations SET error_code=?').run('changed'));
 const second=state.observe(principal,observation({lifecycle:'stopped'}),'OFFLINE-in-process');assert.deepEqual(state.latest(principal,ids.workspace),second);assert.deepEqual(state.observations(principal,ids.workspace),[first,second]);
 const other=new Store(root);try {assert.deepEqual(new EnvironmentState(other,'new-run').observations(principal,ids.workspace),[first,second]);}finally{other.close();}
}));

test('D07 read-only/owner/template/target/extra fields rejected without any lifecycle record',()=>fixture(({store,state,principal})=>{
 state.observe(principal,observation(),'OFFLINE-in-process');const p=policy(),input={request_id:'fixture-request-01',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version};
 assert.throws(()=>state.prepare('wrong-owner',input,p),{code:'environment-owner-denied'});
 assert.throws(()=>state.prepare(principal,input,{...p,read_only:true,actions:[]}),{code:'environment-read-only'});
 assert.throws(()=>state.prepare(principal,{...input,approved:true},p),{code:'unknown-field'});
 assert.throws(()=>state.prepare(principal,{...input,template_version_id:ids.agent},p),{code:'environment-template-denied'});
 assert.throws(()=>state.prepare(principal,{...input,workspace_id:ids.agent},p),{code:'environment-target-denied'});
 assert.throws(()=>state.prepare(principal,{...input,action:'delete'},p),{code:'environment-action-unsupported'});
 assert.equal(store.db.prepare('SELECT count(*) n FROM environment_requests').get().n,0);
}));

test('D07 confirmation identity/deadline/one consumption, same/different id and target concurrency',()=>fixture(({state,principal,advance})=>{
 state.observe(principal,observation(),'OFFLINE-in-process');const p=policy(),input={request_id:'fixture-request-02',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version};
 const row=state.prepare(principal,input,p);assert.deepEqual(state.prepare(principal,input,p),row);
 assert.throws(()=>state.prepare(principal,{...input,action:'start'},p),{code:'environment-request-conflict'});
 assert.throws(()=>state.prepare(principal,{...input,request_id:'fixture-request-other'},p),{code:'environment-target-busy'});
 const confirm={request_id:row.request_id,parameters_sha256:row.parameters_sha256,phrase:JSON.parse(row.confirmation_json).phrase};
 assert.throws(()=>state.confirm(principal,{...confirm,phrase:'approved'},p),{code:'environment-confirmation-mismatch'});
 assert.throws(()=>state.confirm(principal,confirm,{...p,read_only:true,actions:[]}),{code:'environment-read-only-or-policy-changed'});
 assert.equal(state.confirm(principal,confirm,p).state,'submitting');assert.throws(()=>state.confirm(principal,confirm,p),{code:'environment-confirmation-expired-or-consumed'});
 state.update(principal,row.request_id,{state:'unknown',error_code:'submission-response-lost'});advance(360000);
 assert.throws(()=>state.prepare(principal,{...input,request_id:'fixture-request-late'},p));assert.equal(state.request(principal,row.request_id).state,'unknown');
}));

test('D07 restart does not resubmit accepted/unknown jobs and invalidates pending confirmations',()=>fixture(({store,state,principal})=>{
 const p=policy(),first=state.prepare(principal,{request_id:'fixture-create-01',action:'create',name:'fixture-owned',template_version_id:ids.version},p);
 state.confirm(principal,{request_id:first.request_id,parameters_sha256:first.parameters_sha256,phrase:'CREATE fixture-owned'},p);
 state.update(principal,first.request_id,{state:'accepted',submitted_workspace_id:ids.agent,build_id:ids.workspace});
 const second=new EnvironmentState(store,'restart');second.restart();const saved=second.request(principal,first.request_id);
 assert.equal(saved.state,'unknown');assert.equal(saved.build_id,ids.workspace);assert.equal(saved.error_code,'preview-restarted-no-replay');
 assert.deepEqual(second.prepare(principal,JSON.parse(first.parameters_json),p),saved);
 assert.throws(()=>state.update(principal,first.request_id,{build_id:ids.owner}));
}));

test('D07 temporary stop/same generation preserves dispatch identity; new generation or stale source rejects',()=>fixture(({store,state,principal,advance})=>{
 const spec={key:'fixture-coder',kind:'coder',name:'OFFLINE fixture',provider:'coder-helper',roots:['/workspace'],workspace_id:ids.workspace,agent_id:ids.agent,generation:'fixture-generation-a',policy_version:'fixture-policy',template_version:'fixture-v1'};
 const environment=store.environment(principal,spec),project=store.project(principal,{name:'OFFLINE fixture'}),binding=store.newBinding(principal,{project_id:project.project_id,environment_id:environment.environment_id},'/unused-fixture-anchors');
 state.observe(principal,observation(),'OFFLINE-in-process');assert.equal(state.assertDispatch(binding).identity.generation,binding.instance_generation);
 state.observe(principal,observation({lifecycle:'stopped'}),'OFFLINE-in-process');assert.throws(()=>state.assertDispatch(binding),{code:'environment-suspended'});
 state.observe(principal,observation({build:{id:ids.owner,transition:'start'}}),'OFFLINE-in-process');assert.equal(state.assertDispatch(binding).identity.generation,binding.instance_generation);
 state.observe(principal,observation({identity:{verified:true,generation:'fixture-generation-b'}}),'OFFLINE-in-process');assert.throws(()=>state.assertDispatch(binding),{code:'environment-generation-changed'});
 state.observe(principal,observation(),'OFFLINE-in-process');advance(30001);assert.throws(()=>state.assertDispatch(binding),{code:'environment-observation-stale'});
 assert.equal(store.db.prepare('SELECT count(*) n FROM instance_records').get().n,1);
}));

test('D07 durable submit attempt is consumed once, survives restart, and cannot pass deadline',()=>fixture(({store,state,principal,advance})=>{
 const p=policy(),row=state.prepare(principal,{request_id:'fixture-attempt-01',action:'create',name:'fixture-owned',template_version_id:ids.version},p);
 assert.throws(()=>state.claimAttempt(principal,row.request_id),{code:'environment-request-not-submitting'});
 state.confirm(principal,{request_id:row.request_id,parameters_sha256:row.parameters_sha256,phrase:'CREATE fixture-owned'},p);
 const claimed=state.claimAttempt(principal,row.request_id);assert.ok(claimed.attempted_at);
 assert.throws(()=>state.claimAttempt(principal,row.request_id),{code:'environment-already-attempted'});
 assert.throws(()=>store.db.prepare('UPDATE environment_requests SET attempted_at=NULL WHERE request_id=?').run(row.request_id));
 state.restart();assert.equal(state.request(principal,row.request_id).attempted_at,claimed.attempted_at);assert.equal(state.request(principal,row.request_id).state,'unknown');
 state.observe(principal,observation(),'OFFLINE-in-process');const stop=state.prepare(principal,{request_id:'fixture-attempt-02',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version},p);
 state.confirm(principal,{request_id:stop.request_id,parameters_sha256:stop.parameters_sha256,phrase:'STOP fixture-owned'},p);advance(180001);
 assert.throws(()=>state.claimAttempt(principal,stop.request_id),{code:'environment-request-not-submitting'});assert.equal(state.request(principal,stop.request_id).attempted_at,null);
 assert.deepEqual({...store.db.prepare('SELECT * FROM environment_requests WHERE request_id=?').get(row.request_id)},state.request(principal,row.request_id));
 assert.ok(state.requests(principal).some(item=>item.request_id===row.request_id && item.attempted_at===claimed.attempted_at));
}));

test('D07 start prepare accepts a fresh stopped observation whose agent identity is unavailable',()=>fixture(({state,principal})=>{
 const p=policy();
 const stopped={...observation(),lifecycle:'stopped',identity:{verified:false,generation:'fixture-generation-a'},agent:{id:ids.agent,status:'not-observed'}};
 state.observe(principal,stopped,'OFFLINE-in-process','environment-identity-unavailable');
 const start=state.prepare(principal,{request_id:'fixture-start-stopped-01',action:'start',workspace_id:ids.workspace,template_version_id:ids.version},p);
 assert.equal(start.state,'prepared');assert.equal(start.action,'start');
 assert.throws(()=>state.prepare(principal,{request_id:'fixture-stop-stopped-01',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version},p),{code:'environment-observation-stale'});
}));

test('D07 renew open binds the current generation instead of a stale selection',()=>fixture(context=>managerFixture(context,async({manager,studio,principal,store,setCurrent})=>{
 const marker={root:'/workspace',imageId:'sha256:'+'a'.repeat(64),uid:1000,policyVersion:'fixture-policy'};
 const live=observation({identity:{verified:true,generation:'fixture-generation-b',record:{marker}}});setCurrent(live);
 const spec={key:'fixture-renew',kind:'coder',name:'OFFLINE renew fixture',provider:'coder-helper',roots:['/workspace'],workspace_id:ids.workspace,agent_id:ids.agent,generation:'fixture-generation-b',policy_version:'fixture-policy',template_version:'fixture-v1',expected:{templateVersionId:ids.version,marker}};
 studio.catalog.push(spec);const env=store.environment(principal,spec),project=store.project(principal,{name:'Renew fixture project'});
 const old=store.newBinding(principal,{project_id:project.project_id,environment_id:env.environment_id},'/fixture-renew-anchor');store.db.prepare("UPDATE project_bindings SET state='invalid',error_code='environment-generation-changed' WHERE binding_id=?").run(old.binding_id);
 studio.createBinding=async()=>({binding_id:old.binding_id,version:2,project_id:project.project_id,environment_id:env.environment_id});
 studio.createSession=async()=>({session_id:'session-renew-fixture',binding_id:old.binding_id,version:2,state:'ready'});studio.provider.connect=async()=>{};
 await manager.refresh(principal,{});
 const link=await manager.open(principal,{request_id:'renew-open-fixture-01',workspace_id:ids.workspace,observation_id:'observation-00000000-0000-4000-8000-000000000000',environment_id:env.environment_id,binding_id:old.binding_id,expected_version:1,renew:true});
 assert.equal(link.state,'ready');assert.equal(link.version,2);assert.equal(link.session_id,'session-renew-fixture');
})));

test('D07 open ignores volatile identity fields when pinning a fresh selected observation',()=>fixture(context=>managerFixture(context,async({manager,studio,principal,store,setCurrent})=>{
 const marker={root:'/workspace',imageId:'sha256:'+'a'.repeat(64),uid:1000,policyVersion:'fixture-policy'};
 const live=observation({identity:{verified:true,generation:'fixture-generation-b',record:{marker},connected_at:'t1'}});setCurrent(live);
 const spec={key:'fixture-open',kind:'coder',name:'OFFLINE open fixture',provider:'coder-helper',roots:['/workspace'],workspace_id:ids.workspace,agent_id:ids.agent,generation:'fixture-generation-b',policy_version:'fixture-policy',template_version:'fixture-v1',expected:{templateVersionId:ids.version,marker}};
 studio.catalog.push(spec);const env=store.environment(principal,spec),project=store.project(principal,{name:'Open fixture project'});
 const binding=store.newBinding(principal,{project_id:project.project_id,environment_id:env.environment_id},'/fixture-open-anchor');store.db.prepare("UPDATE project_bindings SET state='ready' WHERE binding_id=?").run(binding.binding_id);
 studio.createSession=async()=>({session_id:'session-open-fixture',binding_id:binding.binding_id,version:1,state:'ready'});studio.provider.connect=async()=>{};
 await manager.refresh(principal,{});const described=(await manager.describe(principal,{}));const selected=described.workspaces.find(row=>row.workspace_id===ids.workspace).observation_id;
 setCurrent({...live,identity:{...live.identity,connected_at:'t2'}});
 const link=await manager.open(principal,{request_id:'open-fixture-01',workspace_id:ids.workspace,observation_id:selected,environment_id:env.environment_id,binding_id:binding.binding_id,expected_version:1});
 assert.equal(link.state,'ready');assert.equal(link.session_id,'session-open-fixture');
})));

test('D07 verified stop/start unknown requests can be explicitly resolved, mismatches refused',()=>fixture(context=>managerFixture(context,async({manager,principal,setCurrent})=>{
 const build='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 setCurrent(observation({lifecycle:'running',build:{id:build},job:{status:'succeeded'}}));await manager.refresh(principal,{});
 const stop=await manager.prepare(principal,{request_id:'fixture-resolve-stop',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version});
 manager.state.update(principal,stop.request_id,{state:'unknown',error_code:'environment-broker-failed',build_id:build,submitted_workspace_id:ids.workspace});
 setCurrent(observation({lifecycle:'stopped',build:{id:build,transition:'stop'},job:{status:'succeeded'},agent:{id:ids.agent,status:'not-observed'}}));await manager.refresh(principal,{});
 const resolved=await manager.resolve(principal,{request_id:'fixture-resolve-stop'});assert.equal(resolved.state,'succeeded');assert.equal(resolved.error_code,null);assert.match(resolved.result_json,/verified_build_id/);assert.ok(manager.state.db.prepare("SELECT 1 FROM audit_events WHERE action='environment.resolve' AND outcome='resolved'").get());
 await assert.rejects(()=>manager.resolve(principal,{request_id:'fixture-resolve-stop'}),{code:'environment-resolve-state'});
 const start=await manager.prepare(principal,{request_id:'fixture-resolve-start-bad',action:'start',workspace_id:ids.workspace,template_version_id:ids.version});
 manager.state.update(principal,start.request_id,{state:'unknown',error_code:'environment-broker-failed',build_id:build,submitted_workspace_id:ids.workspace});
 setCurrent(observation({lifecycle:'running',build:{id:build,transition:'start'},job:{status:'succeeded'},agent:{id:ids.agent,status:'disconnected'}}));await manager.refresh(principal,{});
 await assert.rejects(()=>manager.resolve(principal,{request_id:'fixture-resolve-start-bad'}),{code:'environment-resolve-outcome'});
})));

test('D07 resolve STOP accepts only fresh identity-unavailable stopped evidence and preserves malformed prior payloads',()=>fixture(context=>managerFixture(context,async({manager,principal,setCurrent,advance})=>{
 await manager.refresh(principal,{});
 const stop=await confirmed(manager,principal,{request_id:'fixture-resolve-real-stop',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version});
 manager.state.update(principal,stop.request_id,{state:'unknown',error_code:'offline-response-lost',result_json:'{malformed'});
 const stopped=observation({lifecycle:'stopped',build:{id:stop.build_id,transition:'stop'},job:{status:'succeeded'},agent:{id:null,status:'not-observed'},identity:{verified:false,generation:null},error_code:'environment-identity-unavailable'});
 setCurrent(stopped);await manager.refresh(principal,{});advance(30001);
 await assert.rejects(()=>manager.resolve(principal,{request_id:stop.request_id}),{code:'environment-observation-stale'});
 assert.equal(manager.state.request(principal,stop.request_id).state,'unknown');
 await manager.refresh(principal,{});
 const resolved=await manager.resolve(principal,{request_id:stop.request_id});
 assert.equal(resolved.state,'succeeded');assert.equal(resolved.error_code,null);
 assert.deepEqual(Object.keys(JSON.parse(resolved.result_json)),['resolution']);
 assert.equal(JSON.parse(resolved.result_json).resolution.verified_build_id,stop.build_id);
 assert.ok(manager.db.prepare("SELECT 1 FROM audit_events WHERE action='environment.resolve' AND outcome='resolved'").get());
 assert.equal((await manager.prepare(principal,{request_id:'fixture-resolve-start-unlocked',action:'start',workspace_id:ids.workspace,template_version_id:ids.version})).state,'prepared');
})));

for(const [name,changes,code] of [
 ['owner',{owner_id:ids.agent},'environment-resolve-target'],
 ['organization',{organization_id:ids.agent},'environment-resolve-target'],
 ['template',{template_version_id:ids.agent},'environment-resolve-target'],
 ['transition',{build:{id:ids.org,transition:'start'}},'environment-resolve-build'],
 ['build',{build:{id:ids.owner,transition:'stop'}},'environment-resolve-build'],
 ['policy-error',{error_code:'environment-template-denied'},'environment-observation-stale'],
]) test('D07 resolve STOP refuses mismatched '+name+' without releasing its lock',()=>fixture(context=>managerFixture(context,async({manager,principal})=>{
 await manager.refresh(principal,{});
 const stop=await confirmed(manager,principal,{request_id:'fixture-resolve-stop-deny',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version});
 manager.state.update(principal,stop.request_id,{state:'unknown',error_code:'offline-response-lost'});
 const status=observation({lifecycle:'stopped',build:{id:stop.build_id,transition:'stop'},job:{status:'succeeded'},...changes});
 manager.state.observe(principal,status,'OFFLINE-in-process',status.error_code??null);
 await assert.rejects(()=>manager.resolve(principal,{request_id:stop.request_id}),{code});
 assert.equal(manager.state.request(principal,stop.request_id).state,'unknown');
 assert.throws(()=>manager.state.prepare(principal,{request_id:'fixture-still-locked',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version},policy()));
})));

test('D07 resolve START refuses unverified identity even when lifecycle and agent look ready',()=>fixture(context=>managerFixture(context,async({manager,principal,setCurrent})=>{
 setCurrent(observation({lifecycle:'stopped'}));await manager.refresh(principal,{});
 const start=await confirmed(manager,principal,{request_id:'fixture-resolve-start-identity',action:'start',workspace_id:ids.workspace,template_version_id:ids.version});
 manager.state.update(principal,start.request_id,{state:'timed-out',error_code:'environment-action-deadline'});
 manager.state.observe(principal,observation({build:{id:start.build_id,transition:'start'},identity:{verified:false,generation:null}}),'OFFLINE-in-process');
 await assert.rejects(()=>manager.resolve(principal,{request_id:start.request_id}),{code:'environment-resolve-outcome'});
 assert.equal(manager.state.request(principal,start.request_id).state,'timed-out');
})));

test('D07 poll stops retries when the durable deadline passes and sends the remaining broker budget',()=>fixture(context=>managerFixture(context,async({manager,principal,advance})=>{
 await manager.refresh(principal,{});
 const stop=await confirmed(manager,principal,{request_id:'fixture-poll-budget',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version});
 advance(179990);let calls=0,budget;
 manager.transport.poll=async(requestId,options)=>{calls++;budget=options?.timeoutMs;advance(11);throw new StudioError('offline-transient-poll');};
 const result=await manager.poll(principal,{request_id:stop.request_id});
 assert.equal(result.state,'timed-out');assert.equal(result.error_code,'environment-action-deadline');assert.equal(calls,1);assert.equal(budget,10);
})));

test('D07 a successful poll arriving after its deadline cannot release the target lock',()=>fixture(context=>managerFixture(context,async({manager,principal,advance})=>{
 await manager.refresh(principal,{});
 const stop=await confirmed(manager,principal,{request_id:'fixture-poll-late-success',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version});
 const before=manager.state.latest(principal,ids.workspace).observation_id,original=manager.transport.poll;
 manager.transport.poll=async requestId=>{const response=await original(requestId);advance(180001);return response;};
 const result=await manager.poll(principal,{request_id:stop.request_id});
 assert.equal(result.state,'timed-out');assert.equal(result.error_code,'environment-action-deadline');
 assert.equal(manager.state.latest(principal,ids.workspace).observation_id,before,'late responses are not ingested as fresh observations');
 assert.throws(()=>manager.state.prepare(principal,{request_id:'fixture-poll-lock-retained',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version},policy()));
})));

test('D07 concurrent polls share one transport GET and do not downgrade an accepted result',()=>fixture(context=>managerFixture(context,async({manager,principal,setBehavior})=>{
 await manager.refresh(principal,{});
 const stop=await confirmed(manager,principal,{request_id:'fixture-poll-single-flight',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version});
 setBehavior('pending');const gate=Promise.withResolvers(),original=manager.transport.poll;let calls=0;
 manager.transport.poll=async requestId=>{calls++;await gate.promise;return original(requestId);};
 const first=manager.poll(principal,{request_id:stop.request_id}),second=manager.poll(principal,{request_id:stop.request_id});gate.resolve();
 const results=await Promise.all([first,second]);
 assert.equal(calls,1);assert.equal(results[0].state,'accepted');assert.deepEqual(results[0],results[1]);
})));

test('D07 concurrent discovery preserves its newer head without stranding an accepted poll',()=>fixture(context=>managerFixture(context,async({manager,principal,setCurrent})=>{
 await manager.refresh(principal,{});
 const stop=await confirmed(manager,principal,{request_id:'fixture-poll-discovery-race',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version});
 const gate=Promise.withResolvers(),entered=Promise.withResolvers(),original=manager.transport.poll;
 manager.transport.poll=async requestId=>{entered.resolve();await gate.promise;return original(requestId);};
 const pending=manager.poll(principal,{request_id:stop.request_id});await entered.promise;
 setCurrent(observation({lifecycle:'stopped',build:{id:stop.build_id,transition:'stop'}}));await manager.refresh(principal,{});
 const newer=manager.state.latest(principal,ids.workspace).observation_id;gate.resolve();
 assert.equal((await pending).state,'accepted');assert.equal(manager.state.latest(principal,ids.workspace).observation_id,newer);
 assert.equal((await manager.poll(principal,{request_id:stop.request_id})).state,'succeeded');
})));

test('D07 concurrent opens recheck idempotency and opening ownership after refresh',()=>fixture(context=>managerFixture(context,async({manager,studio,principal,store,setCurrent})=>{
 const marker={root:'/workspace',imageId:'sha256:'+'a'.repeat(64),uid:1000,policyVersion:'fixture-policy'};
 setCurrent(observation({identity:{verified:true,generation:'fixture-generation-a',record:{marker}}}));
 const spec={key:'fixture-open-race',kind:'coder',name:'OFFLINE open race',provider:'coder-helper',roots:['/workspace'],workspace_id:ids.workspace,agent_id:ids.agent,generation:'fixture-generation-a',policy_version:'fixture-policy',template_version:'fixture-v1',expected:{templateVersionId:ids.version,marker}};
 studio.catalog.push(spec);const env=store.environment(principal,spec),project=store.project(principal,{name:'Open race fixture'});
 const binding=store.newBinding(principal,{project_id:project.project_id,environment_id:env.environment_id},'/fixture-race-anchor');store.db.prepare("UPDATE project_bindings SET state='ready' WHERE binding_id=?").run(binding.binding_id);
 const gate=Promise.withResolvers();let sessions=0;
 studio.createSession=async()=>{sessions++;await gate.promise;return {session_id:'session-open-race',binding_id:binding.binding_id,version:1,state:'ready'};};studio.provider.connect=async()=>{};
 await manager.refresh(principal,{});
 const input={request_id:'fixture-open-concurrent',workspace_id:ids.workspace,observation_id:manager.state.latest(principal,ids.workspace).observation_id,environment_id:env.environment_id,binding_id:binding.binding_id,expected_version:1};
 const results=await Promise.allSettled([manager.open(principal,input),manager.open(principal,input),manager.open(principal,{...input,request_id:'fixture-open-competing'})].map(async work=>{
  // Unblock materialization after every concurrent call has crossed refresh.
  queueMicrotask(()=>gate.resolve());return work;
 }));
 assert.equal(results[0].status,'fulfilled');assert.equal(results[1].status,'fulfilled');
 assert.equal(results[2].status,'rejected');assert.equal(results[2].reason.code,'environment-link-busy');
 assert.equal(sessions,1);assert.equal(store.db.prepare('SELECT count(*) n FROM environment_links').get().n,1);
})));

test('D07 poll retries a transient transport failure before recording unknown',()=>fixture(context=>managerFixture(context,async({manager,principal,setCurrent})=>{
 setCurrent(observation({lifecycle:'running'}));await manager.refresh(principal,{});
 const stop=await manager.prepare(principal,{request_id:'fixture-poll-retry-01',action:'stop',workspace_id:ids.workspace,template_version_id:ids.version});
 await manager.confirm(principal,{request_id:stop.request_id,parameters_sha256:stop.parameters_sha256,phrase:'STOP fixture-owned'});
 await manager.pending.get(stop.request_id);
 const original=manager.transport.poll.bind(manager.transport);let calls=0;
 manager.transport.poll=async requestId=>{calls++;if(calls===1)throw new StudioError('offline-transient-poll');return original(requestId);};
 let row=null;for(let attempt=0;attempt<10;attempt++){row=await manager.poll(principal,{request_id:stop.request_id});if(row.state!=='accepted')break;await new Promise(resolve=>setTimeout(resolve,50));}
 assert.equal(calls>=2,true);assert.equal(row.state,'succeeded');assert.equal(row.error_code,null);
})));

test('D07 open reports not-ready instead of selection-changed when the agent is disconnected',()=>fixture(context=>managerFixture(context,async({manager,studio,principal,store,setCurrent})=>{
 const marker={root:'/workspace',imageId:'sha256:'+'a'.repeat(64),uid:1000,policyVersion:'fixture-policy'};
 const live=observation({identity:{verified:true,generation:'fixture-generation-b',record:{marker}}});setCurrent(live);
 const spec={key:'fixture-notready',kind:'coder',name:'OFFLINE notready fixture',provider:'coder-helper',roots:['/workspace'],workspace_id:ids.workspace,agent_id:ids.agent,generation:'fixture-generation-b',policy_version:'fixture-policy',template_version:'fixture-v1',expected:{templateVersionId:ids.version,marker}};
 studio.catalog.push(spec);const env=store.environment(principal,spec),project=store.project(principal,{name:'Notready fixture project'});
 const binding=store.newBinding(principal,{project_id:project.project_id,environment_id:env.environment_id},'/fixture-notready-anchor');store.db.prepare("UPDATE project_bindings SET state='ready' WHERE binding_id=?").run(binding.binding_id);
 studio.createSession=async()=>({session_id:'session-notready',binding_id:binding.binding_id,version:1,state:'ready'});studio.provider.connect=async()=>{};
 await manager.refresh(principal,{});const described=await manager.describe(principal,{});const selected=described.workspaces.find(row=>row.workspace_id===ids.workspace).observation_id;
 setCurrent(observation({identity:{verified:true,generation:'fixture-generation-b',record:{marker}},agent:{id:ids.agent,status:'disconnected'}}));
 await assert.rejects(()=>manager.open(principal,{request_id:'open-notready-01',workspace_id:ids.workspace,observation_id:selected,environment_id:env.environment_id,binding_id:binding.binding_id,expected_version:1}),{code:'environment-not-ready'});
 await assert.rejects(()=>manager.open(principal,{request_id:'renew-notready-01',workspace_id:ids.workspace,observation_id:selected,environment_id:env.environment_id,binding_id:binding.binding_id,expected_version:1,renew:true}),{code:'environment-not-ready'});
 assert.equal(manager.db.prepare('SELECT count(*) n FROM project_bindings WHERE binding_id=?').get(binding.binding_id).n,1);
 assert.equal(manager.db.prepare("SELECT count(*) n FROM environment_links WHERE request_id='renew-notready-01'").get().n,0);
})));

test('D07 policies have bounded fixed templates/parameters, no browser-configurable privilege escalation',()=>{
 const p=policy();assert.equal(digest(p),digest(JSON.parse(canonical(p))));
 assert.throws(()=>validateEnvironmentPolicy({...p,transport:'http://untrusted'}));
 assert.throws(()=>validateEnvironmentPolicy({...p,read_only:true}));
 assert.throws(()=>validateEnvironmentPolicy({...p,templates:[{...p.templates[0],parameters:[{name:'api_token',value:'not-allowed'}]}]}));
 assert.throws(()=>validateEnvironmentPolicy({...p,templates:[{...p.templates[0],roots:['/']}]}));
});

async function managerFixture(context,fn) {
 const {store,root,principal}=context,p=policy(),calls=[];let clock=Date.now(),current=observation(),behavior='success',buildId=ids.org;
 const studio={store,root,catalog:[],provider:{channels:new Map(),suspend:(...args)=>calls.push(['suspend',...args]),status:()=>({connected:false})},models:{bindingUnavailable:(...args)=>calls.push(['model',...args])},acp:{channelLost:(...args)=>calls.push(['acp',...args])}};
 let manager;const transport={
  discover:async()=>{if(behavior==='directory-loss') throw new StudioError('offline-directory-loss');return {complete:true,source:'OFFLINE-in-process',server:{version:'FIXTURE'},templates:p.templates,policy_sha256:digest(p),workspaces:[current]};},
  submit:async requestId=>{const row=manager.state.claimAttempt(principal,requestId);calls.push(['POST',row.action,requestId]);if(behavior==='lost-response') throw new StudioError('offline-response-lost');return {outcome:'accepted',workspace_id:ids.workspace,build_id:buildId,ready:false};},
  poll:async requestId=>{const row=manager.state.request(principal,requestId);calls.push(['GET',row.build_id]);current={...current,lifecycle:row.action==='stop'?'stopped':'running',build:{id:row.build_id,transition:row.action==='stop'?'stop':'start'},job:{status:behavior==='build-failed'?'failed':behavior==='pending'?'running':'succeeded'},agent:{id:ids.agent,status:behavior==='agent-wait'?'connecting':'connected'}};return {build:{id:row.build_id,job:current.job},current_build:behavior!=='superseded',workspace:current};},
 };
 manager=new EnvironmentManager(studio,{transport,policy:p,clock:()=>clock});studio.environments=manager;await manager.initialize({schedule:false});
 try {await fn({...context,manager,studio,p,calls,setBehavior:value=>{behavior=value;},setCurrent:value=>{current=value;},advance:ms=>{clock+=ms;},setBuild:value=>{buildId=value;}});} finally {await manager.dispose();}
}
async function confirmed(manager,principal,input) {const row=await manager.prepare(principal,input);const submitting=await manager.confirm(principal,{request_id:row.request_id,parameters_sha256:row.parameters_sha256,phrase:JSON.parse(row.confirmation_json).phrase});assert.equal(submitting.state,'submitting');await manager.pending.get(row.request_id);return manager.state.request(principal,row.request_id);}

test('D07 OFFLINE idle authenticated channels refresh before TTL, but overdue observations still expire during a stalled refresh',()=>fixture(context=>managerFixture(context,async({manager,studio,principal,store,advance})=>{
 await manager.refresh(principal,{});const first=manager.state.latest(principal,ids.workspace);
 const channel={connected:true};studio.provider.channels.set('fixture-idle-channel',channel);
 advance(15001);await manager.tick();const next=manager.state.latest(principal,ids.workspace);assert.notEqual(next.observation_id,first.observation_id);assert.equal(store.db.prepare('SELECT count(*) n FROM operation_records').get().n,0);assert.equal(store.db.prepare('SELECT count(*) n FROM environment_observations').get().n,2);
 manager.ticking=true;advance(30001);await manager.tick();assert.ok(manager.expiredHeads.has(next.observation_id));assert.equal(manager.describe(principal,{}).workspaces[0].stale,true);manager.ticking=false;channel.connected=false;
 await manager.tick();assert.equal(store.db.prepare('SELECT count(*) n FROM environment_observations').get().n,2);
})));

test('D07 OFFLINE dispose stops scheduled refresh and discards an in-flight late response',()=>fixture(context=>managerFixture(context,async({manager,studio,principal,store,advance})=>{
 await manager.refresh(principal,{});const before=manager.state.latest(principal,ids.workspace),result=await manager.transport.discover(),started=Promise.withResolvers(),gate=Promise.withResolvers();let queries=0;
 manager.transport.discover=async()=>{queries++;started.resolve();await gate.promise;return result;};studio.provider.channels.set('fixture-dispose-channel',{connected:true});await manager.initialize({schedule:true});
 const refreshing=manager.refresh(principal,{});await started.promise;const disposed=manager.dispose();gate.resolve();await Promise.all([refreshing,disposed]);advance(60000);await manager.tick();await new Promise(resolve=>setTimeout(resolve,1100));
 assert.equal(queries,1);assert.equal(manager.state.latest(principal,ids.workspace).observation_id,before.observation_id);assert.equal(store.db.prepare('SELECT count(*) n FROM environment_observations').get().n,1);await assert.rejects(manager.refresh(principal,{}),{code:'environment-manager-closed'});
})));

test('D07 OFFLINE manager create/start/stop uses durable attempt -> accepted -> build/agent ready, direct SQL/read/list',()=>fixture(context=>managerFixture(context,async({manager,principal,store,calls,setBehavior})=>{
 await manager.refresh(principal,{});
 let row=await confirmed(manager,principal,{request_id:'manager-create-01',action:'create',name:'fixture-owned',template_version_id:ids.version});assert.equal(row.state,'accepted');assert.ok(row.attempted_at);
 setBehavior('agent-wait');assert.equal((await manager.poll(principal,{request_id:row.request_id})).state,'accepted');setBehavior('success');assert.equal((await manager.poll(principal,{request_id:row.request_id})).state,'succeeded');
 for(const action of ['stop','start']) {row=await confirmed(manager,principal,{request_id:'manager-'+action+'-01',action,workspace_id:ids.workspace,template_version_id:ids.version});assert.equal(row.state,'accepted');row=await manager.poll(principal,{request_id:row.request_id});assert.equal(row.state,'succeeded');}
 assert.deepEqual(calls.filter(call=>call[0]==='POST').map(call=>call[1]),['create','stop','start']);
 assert.deepEqual({...store.db.prepare('SELECT * FROM environment_requests WHERE request_id=?').get(row.request_id)},manager.request(principal,{request_id:row.request_id}));assert.equal(manager.describe(principal,{}).requests.length,3);
 const restart=new EnvironmentState(store,'fixture-restart');restart.restart();assert.equal(restart.requests(principal).length,3);assert.equal(restart.request(principal,row.request_id).state,'succeeded');
})));

test('D07 OFFLINE response loss never resubmits, same target locks persist after restart and unknown is not ready',()=>fixture(context=>managerFixture(context,async({manager,principal,store,setBehavior,calls})=>{
 setBehavior('lost-response');const input={request_id:'manager-lost-01',action:'create',name:'fixture-owned',template_version_id:ids.version};const row=await confirmed(manager,principal,input);assert.equal(row.state,'unknown');assert.ok(row.attempted_at);
 assert.deepEqual(await manager.prepare(principal,input),row);await assert.rejects(()=>manager.prepare(principal,{...input,request_id:'manager-lost-02'}),{code:'environment-target-busy'});
 await assert.rejects(()=>manager.confirm(principal,{request_id:row.request_id,parameters_sha256:row.parameters_sha256,phrase:'CREATE fixture-owned'}));manager.state.restart();await manager.tick();assert.equal(calls.filter(call=>call[0]==='POST').length,1);assert.equal(store.db.prepare('SELECT state FROM environment_requests').get().state,'unknown');
})));

test('D07 OFFLINE build failure, deadline, and state race are distinct; accepted is never reported ready',()=>fixture(context=>managerFixture(context,async({manager,principal,setBehavior,advance})=>{
 let row=await confirmed(manager,principal,{request_id:'manager-failure-01',action:'create',name:'fixture-owned',template_version_id:ids.version});setBehavior('build-failed');row=await manager.poll(principal,{request_id:row.request_id});assert.equal(row.state,'failed');assert.equal(row.error_code,'environment-build-failed');
 setBehavior('pending');row=await confirmed(manager,principal,{request_id:'manager-timeout-01',action:'create',name:'fixture-owned',template_version_id:ids.version});assert.equal((await manager.poll(principal,{request_id:row.request_id})).state,'accepted');advance(180001);assert.equal((await manager.poll(principal,{request_id:row.request_id})).state,'timed-out');
 await assert.rejects(()=>manager.prepare(principal,{request_id:'manager-timeout-02',action:'create',name:'fixture-owned',template_version_id:ids.version}),{code:'environment-target-busy'});
})));

test('D07 OFFLINE directory loss and same/new generation cascade across model, ACP and tasks without erasing identity',()=>fixture(context=>managerFixture(context,async({manager,studio,principal,store,calls,setCurrent,setBehavior,advance})=>{
 const marker={root:'/workspace',imageId:'sha256:'+'a'.repeat(64),uid:1000,policyVersion:'fixture-policy'};
 const live=observation({identity:{verified:true,generation:'fixture-generation-a',record:{marker}}});setCurrent(live);
 const spec={key:'fixture-coder',kind:'coder',name:'OFFLINE fixture',provider:'coder-helper',roots:['/workspace'],workspace_id:ids.workspace,agent_id:ids.agent,generation:'fixture-generation-a',policy_version:'fixture-policy',template_version:'fixture-v1',expected:{templateVersionId:ids.version,marker}};studio.catalog.push(spec);
 const env=store.environment(principal,spec),project=store.project(principal,{name:'Fixture project'}),binding=store.newBinding(principal,{project_id:project.project_id,environment_id:env.environment_id},'/fixture-only');store.db.prepare("UPDATE project_bindings SET state='ready' WHERE binding_id=?").run(binding.binding_id);binding.state='ready';
 const session=store.newSession(principal,binding,'Fixture session');store.db.prepare("UPDATE session_bindings SET state='ready' WHERE session_id=?").run(session.session_id);
 await manager.refresh(principal,{});const operation=store.beginOperation(principal,session,'command.exec',{operation_id:'fixture-task-original-01'});store.updateOperation(principal,operation.operation_id,{state:'running',channel_id:'original-channel',helper_session_id:'original-helper-session',remote_process_id:'original-process',remote_pid:777});
 setCurrent({...live,lifecycle:'stopped'});await manager.refresh(principal,{});assert.throws(()=>manager.assertCached(binding),{code:'environment-suspended'});assert.equal(store.binding(principal,binding.binding_id,1).state,'ready');
 assert.equal(store.operation(principal,operation.operation_id).state,'unknown');assert.equal(store.operation(principal,operation.operation_id).remote_process_id,'original-process');assert.ok(calls.some(call=>call[0]==='model'));assert.ok(calls.some(call=>call[0]==='acp'));
 setCurrent({...live,build:{id:ids.owner,transition:'start'}});await manager.refresh(principal,{});manager.assertCached(binding);
 advance(30001);await manager.tick();assert.equal(store.binding(principal,binding.binding_id,1).state,'ready');assert.throws(()=>manager.assertCached(binding),{code:'environment-observation-stale'});await manager.refresh(principal,{});manager.assertCached(binding);
 advance(15001);setBehavior('directory-loss');await assert.rejects(manager.admit(binding));assert.equal(manager.describe(principal,{}).workspaces[0].error_code,'offline-directory-loss');assert.throws(()=>manager.assertCached(binding));assert.equal(store.db.prepare('SELECT count(*) n FROM operation_records').get().n,1);
 setBehavior('success');await manager.refresh(principal,{});
 const otherProject=store.project(principal,{name:'Second same-workspace binding'}),other=store.newBinding(principal,{project_id:otherProject.project_id,environment_id:env.environment_id},'/fixture-only-b');store.db.prepare("UPDATE project_bindings SET state='ready' WHERE binding_id=?").run(other.binding_id);other.state='ready';
 const originalDiscover=manager.transport.discover,captured=await originalDiscover(),started=Promise.withResolvers(),gate=Promise.withResolvers();let queries=0;
 manager.transport.discover=async()=>{queries++;started.resolve();await gate.promise;return captured;};advance(15001);
 const pending=Promise.allSettled([manager.admit(binding),manager.admit(other)]);await started.promise;assert.equal(queries,1);
 const newer=manager.ingest({...live,identity:{...live.identity,generation:'fixture-generation-b'}},'OFFLINE newer generation');const invalidations=calls.length;gate.resolve();const outcomes=await pending;manager.transport.discover=originalDiscover;
 assert.ok(outcomes.every(outcome=>outcome.status==='rejected'));assert.equal(manager.state.latest(principal,ids.workspace).observation_id,newer.observation_id);assert.equal(calls.length,invalidations);assert.equal(store.db.prepare("SELECT count(*) n FROM audit_events WHERE action='environment.observation-discarded'").get().n,1);
 assert.equal(store.binding(principal,binding.binding_id,1).state,'invalid');assert.equal(store.binding(principal,other.binding_id,1).state,'invalid');assert.equal(store.operation(principal,operation.operation_id).remote_process_id,'original-process');
 assert.equal(store.db.prepare('SELECT count(*) n FROM instance_records').get().n,1);
 assert.throws(()=>manager.assertCached(binding),{code:'environment-binding-revoked'});
 const selected=manager.state.latest(principal,ids.workspace);manager.registerObservation(principal,selected,env.environment_id);
 const next=store.newBinding(principal,{project_id:project.project_id,environment_id:env.environment_id,binding_id:binding.binding_id,expected_version:binding.version},'/fixture-only');
 assert.equal(next.version,2);assert.equal(next.instance_generation,'fixture-generation-b');assert.notEqual(next.record_id,binding.record_id);assert.notEqual(next.anchor_path,binding.anchor_path);assert.equal(store.db.prepare('SELECT count(*) n FROM instance_records').get().n,2);assert.equal(store.binding(principal,binding.binding_id,1).instance_generation,'fixture-generation-a');
 assert.equal(manager.effectiveSpec(next,spec).generation,'fixture-generation-b');assert.equal(store.operation(principal,operation.operation_id).remote_process_id,'original-process');
})));
