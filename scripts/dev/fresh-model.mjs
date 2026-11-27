#!/usr/bin/env node
// Explicit launcher-side model preparation; not a live acceptance result.
// Public HTTPS is the default policy. Ollama exists only behind --dev-ollama
// plus an explicit --model. Importing this module performs no file/network I/O.
import {readFile,writeFile,chmod,lstat,rename} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {dirname,join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {configuredState,developmentOllamaConfig,requireModel,safeError,validateModelConfig,
  validCredentialRef,validKeyEnvironment} from './fresh_model_common.mjs';

export const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const FRESH_ROOT=join(repo,'.preview/agent-studio-fresh/dsh');
const PREVIEW_CLI=fileURLToPath(new URL('./preview.mjs',import.meta.url));
const VAULT='model-credentials.json', AUTHORIZATION='offline-model-fixture.json', STATE='fresh-model-state.json';
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const has=(value,key)=>Object.hasOwn(value,key);

export function rootGuard(root, repository=repo) {
  const absolute=resolve(root), preview=join(repository,'.preview'), protectedRoot=join(preview,'agent-studio');
  requireModel(absolute.startsWith(preview+sep) && absolute!==protectedRoot &&
    !absolute.startsWith(protectedRoot+sep), 'PROTECTED_OR_OUTSIDE_ROOT');
  return absolute;
}
export async function safeRoot(root, repository=repo) {
  root=rootGuard(root,repository);
  const components=root.slice(resolve(repository).length+1).split(sep);
  let current=resolve(repository);
  for(const component of components) {
    current=join(current,component);
    try { const info=await lstat(current); requireModel(info.isDirectory() && !info.isSymbolicLink(),'ROOT_SYMLINK_OR_NOT_DIRECTORY'); }
    catch(error) { if(error.code==='ENOENT') break; throw error; }
  }
  return root;
}
async function absent(file) {
  try { await lstat(file); return false; } catch(error) { if(error.code==='ENOENT') return true; throw error; }
}
async function regularFile(file, privateOnly=false) {
  const info=await lstat(file);
  requireModel(info.isFile() && !info.isSymbolicLink() && info.size<=1048576 &&
    (!privateOnly || (info.mode & 0o077)===0),'FILE_TYPE_OR_PERMISSIONS');
}
async function readJson(file, privateOnly=false) {
  await regularFile(file,privateOnly);
  try { return JSON.parse(await readFile(file,'utf8')); }
  catch(error) { if(error instanceof SyntaxError) requireModel(false,'JSON_INVALID'); throw error; }
}
async function privateWrite(file,value) {
  requireModel([VAULT,AUTHORIZATION,STATE].includes(file.slice(file.lastIndexOf(sep)+1)), 'WRITE_TARGET_INVALID');
  if(!await absent(file)) await regularFile(file,true);
  const temp=join(dirname(file),`.${randomUUID()}.tmp`);
  await writeFile(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
  await chmod(temp,0o600);
  await rename(temp,file);
  await chmod(file,0o600);
}
async function markedRoot(root) {
  const marker=join(root,'.agent-studio-root');
  if(await absent(marker)) return false;
  await regularFile(marker);
  return (await readFile(marker,'utf8')).trim()==='agent-studio-preview-v1';
}
async function requireMarkedRoot(root) { requireModel(await markedRoot(root),'PREPARED_ROOT_REQUIRED'); }
function validateVault(vault) {
  requireModel(object(vault) && vault.version===1 && object(vault.references) && object(vault.records) &&
    Object.keys(vault).every(key=>['version','references','records'].includes(key)) &&
    Object.entries(vault.references).every(([name,value])=>validCredentialRef(name) &&
      typeof value==='string' && value.length>0 && value.length<=16384 && !/[\u0000-\u001f\u007f]/.test(value)), 'VAULT_INVALID');
  return vault;
}
async function endpointAuthorization(root,model) {
  const file=join(root,AUTHORIZATION);
  if(model.endpointAuthorization===null) {
    requireModel(await absent(file),'REMOVE_STALE_LOOPBACK_AUTHORIZATION');
  } else {
    requireModel(!await absent(file),'LOOPBACK_AUTHORIZATION_REQUIRED');
    const value=await readJson(file,true);
    requireModel(object(value) && Object.keys(value).every(key=>['kind','enabled','baseURL'].includes(key)) &&
      value.kind==='offline-protocol-fixture' && value.enabled===true && value.baseURL===model.route.baseURL,
      'LOOPBACK_AUTHORIZATION_MISMATCH');
  }
}
function plan(root,model,options) {
  return {plan_id:'d05-model-fresh-v2',mode:options.apply?'apply':'dry-run',root,
    provider:model.provider,model:model.model,endpoint_class:model.endpointClass,
    credential_ref:model.route.apiKeyEnv,live_model_exercised:false,acceptance:'not-performed'};
}

export async function credentials(root,model,options) {
  root=rootGuard(root,options.repository ?? repo);
  const summary=plan(root,model,options);
  requireModel(model.endpointAuthorization!==null || validKeyEnvironment(options.keyEnv),'EXPLICIT_KEY_ENV_REQUIRED');
  if(!options.apply) return {...summary,credential_source:model.endpointAuthorization?'development-placeholder':'explicit-environment'};
  await safeRoot(root,options.repository ?? repo);
  await requireMarkedRoot(root);
  const env=options.environment ?? process.env;
  const secret=model.endpointAuthorization ? 'ollama-local-noauth' : env[options.keyEnv];
  requireModel(typeof secret==='string' && secret.length>0 && secret.length<=16384 &&
    !/[\u0000-\u001f\u007f]/.test(secret),'KEY_ENV_EMPTY_OR_INVALID');
  const file=join(root,VAULT), authorizationFile=join(root,AUTHORIZATION);
  const vault=await absent(file)?{version:1,references:{},records:{}}:validateVault(await readJson(file,true));
  const reference=model.route.apiKeyEnv;
  requireModel(!has(vault.references,reference) || vault.references[reference]===secret || options.force,'CREDENTIAL_REPLACE_REQUIRES_FORCE');
  let authorizationChanged=false;
  // Validate both targets before any write. HTTPS never silently deletes an old fixture.
  if(model.endpointAuthorization===null) await endpointAuthorization(root,model);
  else if(!await absent(authorizationFile)) {
    const value=await readJson(authorizationFile,true);
    authorizationChanged=JSON.stringify(value)!==JSON.stringify(model.endpointAuthorization);
    requireModel(!authorizationChanged || options.force,'LOOPBACK_AUTHORIZATION_REPLACE_REQUIRES_FORCE');
  } else authorizationChanged=true;
  const changed=vault.references[reference]!==secret;
  if(changed) { vault.references[reference]=secret; await privateWrite(file,vault); }
  if(authorizationChanged) await privateWrite(authorizationFile,model.endpointAuthorization);
  return {...summary,credential_changed:changed,endpoint_authorization_changed:authorizationChanged};
}

async function previewRuntime() { return import('./preview.mjs'); }
function subsetEqual(expected,actual) {
  if(Array.isArray(expected)) return Array.isArray(actual) && expected.length===actual.length && expected.every((value,index)=>subsetEqual(value,actual[index]));
  if(object(expected)) return object(actual) && Object.entries(expected).every(([key,value])=>has(actual,key) && subsetEqual(value,actual[key]));
  return expected===actual;
}
export async function configure(root,model,options,runtimeFactory=previewRuntime) {
  const summary={...plan(root,model,options),rpc:['model.describe','model.configure'],providers:{[model.provider]:model.route}};
  if(!options.apply) return summary;
  await safeRoot(root,options.repository ?? repo);
  await requireMarkedRoot(root);
  requireModel(!await absent(join(root,'ready.json')),'RUNNING_FRESH_ROOT_REQUIRED');
  const vault=validateVault(await readJson(join(root,VAULT),true));
  requireModel(has(vault.references,model.route.apiKeyEnv),'CREDENTIAL_REFERENCE_MISSING');
  await endpointAuthorization(root,model);
  const runtime=await runtimeFactory(), auth=await runtime.authenticate(root);
  const described=await runtime.requestRpc(auth,'model.describe');
  requireModel(object(described) && object(described.providers),'MODEL_DESCRIBE_INVALID');
  const reused=subsetEqual(model.route,described.providers[model.provider]);
  const configured=reused ? described : await runtime.requestRpc(auth,'model.configure',{
    providers:{...described.providers,[model.provider]:model.route},
    expected_revision:described.revision,expected_settings_revision:described.settings_revision});
  requireModel(object(configured) && object(configured.providers) &&
    subsetEqual(model.route,configured.providers[model.provider]),'CONFIGURED_ROUTE_MISMATCH');
  // Always write authoritative state, including equal-route and missing-state cases.
  const state=configuredState(model,configured.revision,
    {updated_at:new Date().toISOString(),catalog_key:'local-managed-d05-v1'},configured);
  await privateWrite(join(root,STATE),state);
  return {...summary,already_configured:reused,revision:configured.revision,settings_revision:configured.settings_revision};
}

export async function check(root,model,options={}) {
  root=await safeRoot(root,options.repository ?? repo);
  const summary={...plan(root,model,options),mode:'read-only-preflight',network_requests:0,blockers:[]};
  if(!await markedRoot(root)) summary.blockers.push('prepared-root-required');
  else {
    try { const vault=validateVault(await readJson(join(root,VAULT),true));
      if(!has(vault.references,model.route.apiKeyEnv)) summary.blockers.push('credential-reference-missing');
    } catch { summary.blockers.push('credential-vault-missing-or-invalid'); }
    try { await endpointAuthorization(root,model); } catch { summary.blockers.push('endpoint-authorization-missing-or-conflicting'); }
    try { const catalog=await readJson(join(root,'catalog.json'));
      if(!Array.isArray(catalog) || !catalog.some(row=>row.key==='local-managed-d05-v1' && row.policy_version==='d05-model-local-v1' && row.model_execution===true))
        summary.blockers.push('model-local-catalog-not-registered');
    } catch { summary.blockers.push('model-local-catalog-missing-or-invalid'); }
    try { const state=await readJson(join(root,STATE),true);
      if(state.provider!==model.provider || state.model!==model.model || state.base_url!==model.route.baseURL ||
        state.credential_ref!==model.route.apiKeyEnv || !Number.isInteger(state.configured_revision) || state.configured_revision<1 ||
        !Number.isInteger(state.configured_settings_revision) || state.configured_settings_revision<1 ||
        !['configured_route_sha256','configured_config_sha256'].every(key=>typeof state[key]==='string' && /^[a-f0-9]{64}$/.test(state[key])))
        summary.blockers.push('configured-model-state-missing-or-stale');
    } catch { summary.blockers.push('configured-model-state-missing-or-stale'); }
  }
  return {...summary,ready:summary.blockers.length===0,note:'Local metadata only; no endpoint, TLS, real model, independent coding test or external CLI evidence.'};
}

async function register(root,model,options) {
  const summary={...plan(root,model,options),commands:[[process.execPath,PREVIEW_CLI,'register-model-local','--root',root]]};
  if(!options.apply) return summary;
  // preview.mjs owns preparation/lifecycle. No implicit start, probe or real CLI.
  const child=spawn(process.execPath,summary.commands[0].slice(1),{stdio:['ignore','ignore','ignore']});
  const status=await new Promise((done,failed)=>{child.once('error',failed);child.once('close',done);});
  requireModel(status===0,'REGISTER_FAILED_DIAGNOSTICS_WITHHELD');
  await safeRoot(root,options.repository ?? repo);
  await requireMarkedRoot(root);
  // Register alone cannot imply a configured model revision; invalidate old proof.
  await privateWrite(join(root,STATE),{plan_id:'d05-model-fresh-v2',provider:model.provider,model:model.model,
    base_url:model.route.baseURL,credential_ref:model.route.apiKeyEnv,catalog_key:'local-managed-d05-v1'});
  return {...summary,registered:true};
}

export function parseArguments(argv) {
  const [command,...rest]=argv, options={root:FRESH_ROOT};
  requireModel(['check','credentials','register','configure','status','help'].includes(command),'COMMAND_REQUIRED');
  const values={'--root':'root','--config':'config','--model':'model','--key-env':'keyEnv'};
  const flags={'--apply':'apply','--force':'force','--dev-ollama':'devOllama'};
  const seen=new Set();
  for(let index=0;index<rest.length;index++) {
    const arg=rest[index];
    requireModel(!seen.has(arg),'DUPLICATE_OPTION'); seen.add(arg);
    if(has(values,arg)) {
      requireModel(typeof rest[index+1]==='string' && rest[index+1].length>0 && !rest[index+1].startsWith('--'),'OPTION_VALUE_REQUIRED');
      options[values[arg]]=rest[++index];
    } else { requireModel(has(flags,arg),'UNKNOWN_OPTION'); options[flags[arg]]=true; }
  }
  if(command==='help') { requireModel(rest.length===0,'HELP_TAKES_NO_OPTIONS'); return {command,options}; }
  requireModel(Boolean(options.config)!==Boolean(options.devOllama),'EXPLICIT_CONFIG_OR_DEVELOPMENT_SELECTION_REQUIRED');
  requireModel(options.devOllama ? Boolean(options.model) : options.model===undefined,'EXPLICIT_DEVELOPMENT_MODEL_REQUIRED');
  requireModel(!options.apply || ['credentials','register','configure'].includes(command),'APPLY_NOT_SUPPORTED');
  requireModel(!options.force || command==='credentials' && options.apply,'FORCE_REQUIRES_CREDENTIAL_APPLY');
  requireModel(options.keyEnv===undefined || command==='credentials' && !options.devOllama && validKeyEnvironment(options.keyEnv),'KEY_ENV_OPTION_INVALID');
  return {command,options};
}
export async function main(argv=process.argv.slice(2)) {
  const {command,options}=parseArguments(argv);
  if(command==='help') { console.log('fresh-model.mjs <check|status|credentials|register|configure> --config <non-secret.json> [--root <fresh-root>] [--apply]\ncredentials additionally requires --key-env <ENV_NAME>; --force is only for intentional replacement.\nDevelopment-only alternative: --dev-ollama --model <explicit-id>. No implicit endpoint or model is selected.'); return 0; }
  const model=options.devOllama ? developmentOllamaConfig(options.model) : validateModelConfig(await readJson(resolve(options.config)));
  const root=await safeRoot(options.root);
  const output=await ({check,status:check,credentials,configure,register}[command])(root,model,options);
  console.log(JSON.stringify(output,null,2));
  return ['check','status'].includes(command) && !output.ready ? 1 : 0;
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))
  main().then(code=>{process.exitCode=code;}).catch(error=>{console.error(`fresh-model: ${safeError(error)}`);process.exitCode=1;});
