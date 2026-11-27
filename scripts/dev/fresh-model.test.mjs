import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,chmod,lstat,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {configurationDigests,configuredState,developmentOllamaConfig,safeError,validateEndpoint,validateModelConfig} from './fresh_model_common.mjs';
import {check,configure,credentials,parseArguments,rootGuard,safeRoot} from './fresh-model.mjs';

// All data, credentials, RPC responses and URLs below are synthetic. No preview,
// Docker, browser, endpoint or coding CLI is started by this regression file.
const config=()=>({version:1,provider:'studio-model-acceptance',model:'fixture-model',route:{
  apiKeyEnv:'STUDIO_MODEL_ACCEPTANCE',api:'openai-completions',baseURL:'https://api.example.invalid/v1',
  models:[{id:'fixture-model',contextWindow:32768,maxTokens:4096}]}});
const model=()=>validateModelConfig(config());
const encode=value=>JSON.stringify(value)+'\n';
async function fixture(t) {
  const repository=await mkdtemp(join(tmpdir(),'fresh-model-test-'));
  const root=join(repository,'.preview/fresh/dsh');
  await mkdir(root,{recursive:true,mode:0o700});
  await writeFile(join(root,'.agent-studio-root'),'agent-studio-preview-v1\n',{mode:0o600});
  t.after(async()=>{
    assert.ok(resolve(repository).startsWith(resolve(tmpdir())+'/fresh-model-test-'));
    await rm(repository,{recursive:true,force:true});
  });
  const put=async(name,value)=>writeFile(join(root,name),encode(value),{mode:0o600});
  return {repository,root,put,options:{repository}};
}
async function prepared(t) {
  const f=await fixture(t), selected=model();
  await f.put('ready.json',{synthetic:true});
  await f.put('model-credentials.json',{version:1,references:{STUDIO_MODEL_ACCEPTANCE:'synthetic-secret'},records:{}});
  await f.put('catalog.json',[{key:'local-managed-d05-v1',policy_version:'d05-model-local-v1',model_execution:true}]);
  return {...f,selected};
}

test('public HTTPS is explicit, text-only, credential-reference-only metadata',()=>{
  const input=config(), result=validateModelConfig(input);
  assert.equal(result.endpointClass,'public-https-endpoint');
  assert.equal(result.endpointAuthorization,null);
  assert.deepEqual(result.route.models[0].input,['text']);
  assert.equal(result.route.models[0].reasoningEfforts,false);
  assert.equal(input.route.models[0].input,undefined,'validation does not mutate its input');
});

for(const [name,url] of [
  ['userinfo','https://USERINFO_SENTINEL:PASS_SENTINEL@api.example.invalid/v1'],
  ['empty-userinfo','https://@api.example.invalid/v1'],
  ['query','https://api.example.invalid/v1?key=QUERY_SENTINEL'],
  ['fragment','https://api.example.invalid/v1#FRAGMENT_SENTINEL'],
  ['empty-host','https:///v1'], ['private-ip','https://10.0.0.1/v1'],
  ['https-loopback','https://127.0.0.1/v1'], ['ipv6-loopback','https://[::1]/v1'],
  ['alternate-loopback','https://127.1/v1'], ['localhost','https://localhost/v1'],
  ['local-domain','https://llm.internal/v1'], ['non-https','http://api.example.invalid/v1'],
  ['invalid-port','https://api.example.invalid:invalid/v1'],
  ['zero-port','https://api.example.invalid:0/v1'],
  ['empty-port','https://api.example.invalid:/v1'],
  ['dot-escape','https://api.example.invalid/v1/%2e%2e/private'],
  ['control','https://api.example.invalid/v1/%00'],
  ['backslash','https://api.example.invalid/v1\\private']
]) test(`endpoint refuses ${name} with fixed secret-safe diagnostics`,()=>{
  assert.throws(()=>validateEndpoint(url),error=>/^FRESH_MODEL_[A-Z0-9_]+$/.test(error.message) && !error.message.includes('SENTINEL'));
});

test('offline Ollama requires explicit selection and an explicit model, never environment fallback',()=>{
  assert.throws(()=>developmentOllamaConfig(),/EXPLICIT_DEVELOPMENT_MODEL_REQUIRED/);
  assert.throws(()=>validateEndpoint('http://127.0.0.1:11434/v1'),/PUBLIC_HTTPS_REQUIRED/);
  const dev=developmentOllamaConfig('synthetic-ollama:latest');
  assert.equal(dev.endpointClass,'loopback-offline-fixture');
  assert.equal(dev.endpointAuthorization.kind,'offline-protocol-fixture');
  assert.equal(dev.model,'synthetic-ollama:latest');
  const raw=config();raw.route.baseURL=dev.route.baseURL;
  assert.throws(()=>validateModelConfig(raw),/PUBLIC_HTTPS_REQUIRED/);
});

test('unknown/inline secret configuration and unregistered selected model fail closed',()=>{
  for(const mutate of [input=>{input.apiKey='INLINE_SENTINEL';},
    input=>{input.route.apiKey='INLINE_SENTINEL';},
    input=>{input.route.headers={Authorization:'INLINE_SENTINEL'};},
    input=>{input.route.apiKeyEnv='secret-not-reference';},
    input=>{input.model='another-model';}, input=>{input.route.models.push({...input.route.models[0]});},
    input=>{input.route.models[0].input=['image'];},input=>{input.route.models[0].reasoningEfforts=true;},
    input=>{input.route.models[0].contextWindow=200001;},input=>{input.route.retryPolicy={retries:4};}]) {
    const input=config(); mutate(input);
    assert.throws(()=>validateModelConfig(input),error=>/^FRESH_MODEL_[A-Z0-9_]+$/.test(error.message));
  }
});

test('CLI rejects absent/ambiguous/incomplete inputs instead of choosing Ollama',()=>{
  for(const argv of [[],['check'],['check','--config'],['check','--config','--apply'],
    ['check','--dev-ollama'],['check','--config','x','--dev-ollama','--model','x'],
    ['check','--config','x','--model','x'],['check','--config','x','--unknown','RAW_SENTINEL'],
    ['check','--config','x','--apply'],['configure','--config','x','--force'],
    ['configure','--config','x','--config','y'],['credentials','--config','x','--key-env','lowercase']])
    assert.throws(()=>parseArguments(argv),error=>/^FRESH_MODEL_[A-Z0-9_]+$/.test(error.message));
  assert.equal(parseArguments(['configure','--config','synthetic.json']).options.apply,undefined);
  assert.equal(parseArguments(['check','--dev-ollama','--model','synthetic']).options.devOllama,true);
});

test('root guard rejects protected root descendants and paths outside preview',()=>{
  const repository='/synthetic/repository';
  for(const path of ['/synthetic/repository/.preview/agent-studio','/synthetic/repository/.preview/agent-studio/child',
    '/synthetic/repository/.preview-escape/x','/tmp/unowned','/synthetic/repository/.preview'])
    assert.throws(()=>rootGuard(path,repository),/PROTECTED_OR_OUTSIDE_ROOT/);
  assert.equal(rootGuard('/synthetic/repository/.preview/fresh/dsh',repository),'/synthetic/repository/.preview/fresh/dsh');
});

test('symlink ancestors are refused without following them',async t=>{
  const f=await fixture(t), link=join(f.repository,'.preview/escape');
  await symlink(f.root,link);
  await assert.rejects(safeRoot(join(link,'child'),f.repository),/ROOT_SYMLINK_OR_NOT_DIRECTORY/);
});

test('dry-run credentials never reads an API key or writes a vault',async t=>{
  const f=await fixture(t);
  const output=await credentials(f.root,model(),{...f.options,keyEnv:'SYNTHETIC_KEY',environment:new Proxy({},{get(){throw Error('must not read secret');}})});
  assert.equal(output.mode,'dry-run');assert.equal(output.acceptance,'not-performed');
  await assert.rejects(lstat(join(f.root,'model-credentials.json')),{code:'ENOENT'});
});

test('public credentials require an explicit environment name and a nonempty value',async t=>{
  const f=await fixture(t);
  await assert.rejects(credentials(f.root,model(),{...f.options,apply:true}),/EXPLICIT_KEY_ENV_REQUIRED/);
  await assert.rejects(credentials(f.root,model(),{...f.options,apply:true,keyEnv:'SYNTHETIC_KEY',environment:{}}),/KEY_ENV_EMPTY_OR_INVALID/);
  await assert.rejects(lstat(join(f.root,'model-credentials.json')),{code:'ENOENT'});
});

test('synthetic credentials are 0600, idempotent, not emitted, and replacement is explicit',async t=>{
  const f=await fixture(t), secret='SYNTHETIC_VAULT_VALUE';
  const options={...f.options,apply:true,keyEnv:'SYNTHETIC_KEY',environment:{SYNTHETIC_KEY:secret}};
  const output=await credentials(f.root,model(),options);
  assert.equal(output.credential_changed,true);assert.ok(!JSON.stringify(output).includes(secret));
  const path=join(f.root,'model-credentials.json');
  assert.equal((await lstat(path)).mode & 0o077,0);
  assert.equal(JSON.parse(await readFile(path,'utf8')).references.STUDIO_MODEL_ACCEPTANCE,secret);
  assert.equal((await credentials(f.root,model(),options)).credential_changed,false);
  await assert.rejects(credentials(f.root,model(),{...options,environment:{SYNTHETIC_KEY:'OTHER_SYNTHETIC'}}),/CREDENTIAL_REPLACE_REQUIRES_FORCE/);
  assert.equal((await credentials(f.root,model(),{...options,force:true,environment:{SYNTHETIC_KEY:'OTHER_SYNTHETIC'}})).credential_changed,true);
  await assert.rejects(lstat(join(f.root,'offline-model-fixture.json')),{code:'ENOENT'});
});

test('vault symlinks and loose private permissions fail without repair or overwrite',async t=>{
  const f=await fixture(t), path=join(f.root,'model-credentials.json');
  const options={...f.options,apply:true,keyEnv:'SYNTHETIC_KEY',environment:{SYNTHETIC_KEY:'synthetic'}};
  await symlink(join(f.root,'.agent-studio-root'),path);
  await assert.rejects(credentials(f.root,model(),options),/FILE_TYPE_OR_PERMISSIONS/);
  assert.equal(await readFile(join(f.root,'.agent-studio-root'),'utf8'),'agent-studio-preview-v1\n');
  const g=await fixture(t);
  await g.put('model-credentials.json',{version:1,references:{},records:{}});
  await chmod(join(g.root,'model-credentials.json'),0o644);
  await assert.rejects(credentials(g.root,model(),{...options,repository:g.repository}),/FILE_TYPE_OR_PERMISSIONS/);
});

test('stale fixture authorization cannot silently authorize or contaminate HTTPS',async t=>{
  const f=await fixture(t);
  await f.put('offline-model-fixture.json',{baseURL:'https://LEAK_SENTINEL:SECRET@invalid/?key=QUERY_SENTINEL'});
  const options={...f.options,apply:true,keyEnv:'SYNTHETIC_KEY',environment:{SYNTHETIC_KEY:'synthetic'}};
  await assert.rejects(credentials(f.root,model(),options),error=>safeError(error)==='FRESH_MODEL_REMOVE_STALE_LOOPBACK_AUTHORIZATION');
  await assert.rejects(lstat(join(f.root,'model-credentials.json')),{code:'ENOENT'});
});

test('local check is offline preflight only, missing preparation returns not-ready',async t=>{
  const f=await fixture(t), result=await check(f.root,model(),f.options);
  assert.equal(result.ready,false);assert.equal(result.network_requests,0);
  assert.equal(result.live_model_exercised,false);assert.equal(result.acceptance,'not-performed');
  assert.ok(result.blockers.includes('configured-model-state-missing-or-stale'));
});

test('configure dry-run cannot load runtime, authenticate or request a model endpoint',async t=>{
  const f=await fixture(t);
  const result=await configure(f.root,model(),f.options,()=>{throw new Error('runtime must not load');});
  assert.equal(result.mode,'dry-run');assert.equal(result.live_model_exercised,false);
  await assert.rejects(lstat(join(f.root,'fresh-model-state.json')),{code:'ENOENT'});
});

test('equal-route configure always writes missing authoritative state without mutation RPC',async t=>{
  const f=await prepared(t), calls=[];
  const providers={[f.selected.provider]:{...f.selected.route,displayName:'权威 🧪'},
    'studio-model-other':{...f.selected.route,baseURL:'https://other.example.invalid/v1'}};
  const runtime={authenticate:async()=>({synthetic:true}),requestRpc:async(_auth,name)=>{
    calls.push(name);assert.equal(name,'model.describe');
    return {providers,revision:7,settings_revision:3};
  }};
  const result=await configure(f.root,f.selected,{...f.options,apply:true},async()=>runtime);
  assert.equal(result.already_configured,true);assert.deepEqual(calls,['model.describe']);
  const state=JSON.parse(await readFile(join(f.root,'fresh-model-state.json'),'utf8'));
  assert.equal(state.configured_revision,7);assert.equal(state.base_url,f.selected.route.baseURL);
  assert.equal(state.configured_settings_revision,3);
  const digests=configurationDigests(providers,f.selected.provider);
  for(const [key,value] of Object.entries(digests)) assert.equal(state[key],value);
  assert.notEqual(state.configured_route_sha256,
    configurationDigests({[f.selected.provider]:f.selected.route},f.selected.provider).configured_route_sha256);
  const checked=await check(f.root,f.selected,f.options);
  assert.equal(checked.ready,true);assert.equal(checked.acceptance,'not-performed');
});

test('changed configure uses CAS and replaces stale model state with live revision',async t=>{
  const f=await prepared(t), calls=[];
  await f.put('fresh-model-state.json',{provider:'stale',model:'stale',configured_revision:99});
  const runtime={authenticate:async()=>({synthetic:true}),requestRpc:async(_auth,name,input)=>{
    calls.push(name);
    if(name==='model.describe') return {providers:{},revision:7,settings_revision:3};
    assert.equal(input.expected_revision,7);assert.equal(input.expected_settings_revision,3);
    return {providers:input.providers,revision:8,settings_revision:4};
  }};
  const result=await configure(f.root,f.selected,{...f.options,apply:true},async()=>runtime);
  assert.equal(result.already_configured,false);assert.deepEqual(calls,['model.describe','model.configure']);
  const state=JSON.parse(await readFile(join(f.root,'fresh-model-state.json'),'utf8'));
  assert.equal(state.model,f.selected.model);assert.equal(state.configured_revision,8);
});

test('configure rejects missing credentials before loading a runtime',async t=>{
  const f=await fixture(t);await f.put('ready.json',{synthetic:true});
  await f.put('model-credentials.json',{version:1,references:{},records:{}});
  await assert.rejects(configure(f.root,model(),{...f.options,apply:true},()=>{throw Error('must not load');}),/CREDENTIAL_REFERENCE_MISSING/);
});

test('configured state refuses absent/nonpositive/bool revisions',()=>{
  for(const revision of [undefined,null,0,-1,true,'7']) assert.throws(()=>configuredState(model(),revision),/CONFIGURED_REVISION_REQUIRED/);
});

test('CLI failure is nonzero and never echoes URL userinfo, query, or unknown option secrets',async t=>{
  const f=await fixture(t), path=join(f.repository,'non-secret-config.json');
  for(const url of ['https://USERINFO_SENTINEL:PASS_SENTINEL@api.example.invalid/v1',
    'https://api.example.invalid/v1?key=QUERY_SENTINEL']) {
    const input=config();input.route.baseURL=url;
    await writeFile(path,encode(input),{mode:0o600});
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('./fresh-model.mjs',import.meta.url)),'check','--config',path],
      {encoding:'utf8',env:{PATH:process.env.PATH},timeout:5000});
    assert.equal(result.status,1);assert.match(result.stderr,/fresh-model: FRESH_MODEL_ENDPOINT_INVALID/);
    assert.doesNotMatch(result.stdout+result.stderr,/USERINFO_SENTINEL|PASS_SENTINEL|QUERY_SENTINEL/);
  }
  assert.equal(safeError(new Error('RAW_URL_OR_SECRET_SENTINEL')),'FRESH_MODEL_OPERATION_FAILED_DIAGNOSTICS_WITHHELD');
  assert.equal(safeError(new Error('FRESH_MODEL_UPSTREAM_SECRET_SENTINEL')),'FRESH_MODEL_OPERATION_FAILED_DIAGNOSTICS_WITHHELD');
});

test('canonical configuration hashes match the Python Unicode fixture',()=>{
  const providers={'studio-model-fresh':{apiKeyEnv:'STUDIO_MODEL_ACCEPTANCE',api:'openai-completions',
    baseURL:'https://api.example.invalid/v1',displayName:'验收 🧪',models:[{id:'fixture-model',name:'文本 🚀',
      input:['text'],reasoningEfforts:false,contextWindow:32768,maxTokens:4096}]}};
  const expected={configured_route_sha256:'0e59791ffb22533d4352e61f72377992aa604b6526a51c3d581926c0a63aafaf',
    configured_config_sha256:'1e2ccb2d077ffead5a8c411665e7e9c8ce3aea1b0d53f547ebdd05fbae843a69'};
  assert.deepEqual(configurationDigests(providers,'studio-model-fresh'),expected);
  const reordered=structuredClone(providers);
  reordered['studio-model-fresh']=Object.fromEntries(Object.entries(reordered['studio-model-fresh']).reverse());
  assert.deepEqual(configurationDigests(reordered,'studio-model-fresh'),expected);
});

test('configured state requires a positive authoritative settings revision',()=>{
  const selected=model();
  for(const revision of [undefined,null,0,-1,true,'3'])
    assert.throws(()=>configuredState(selected,7,{},
      {providers:{[selected.provider]:selected.route},settings_revision:revision}),/CONFIGURED_SETTINGS_REVISION_REQUIRED/);
});

test('local check refuses old state missing any pinned configuration field',async t=>{
  const f=await prepared(t), authoritative={providers:{[f.selected.provider]:f.selected.route},settings_revision:3};
  const state=configuredState(f.selected,7,{},authoritative);
  for(const key of ['configured_settings_revision','configured_route_sha256','configured_config_sha256']) {
    const legacy={...state};delete legacy[key];await f.put('fresh-model-state.json',legacy);
    const result=await check(f.root,f.selected,f.options);
    assert.equal(result.ready,false);assert.ok(result.blockers.includes('configured-model-state-missing-or-stale'));
  }
});
