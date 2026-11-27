// Pure configuration policy for launcher-side acceptance. No I/O, subprocess,
// network, environment reads or endpoint defaults at import time.
import {isIP} from 'node:net';
import {createHash} from 'node:crypto';

const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const policyErrors=new WeakSet();
export function requireModel(condition, code) {
  if(!condition) {
    const error=new Error(`FRESH_MODEL_${code}`); policyErrors.add(error); throw error;
  }
}
function fields(value, allowed, required=[]) {
  requireModel(object(value) && Object.keys(value).every(key=>allowed.includes(key)) &&
    required.every(key=>Object.hasOwn(value,key)), 'CONFIG_FIELDS');
}
const label=value=>typeof value==='string' && value.length<=100 && !/[\u0000-\u001f\u007f]/.test(value);
export const validCredentialRef=value=>typeof value==='string' && /^STUDIO_MODEL_[A-Z0-9_]{1,100}$/.test(value);
export const validKeyEnvironment=value=>typeof value==='string' && /^[A-Z][A-Z0-9_]{1,99}$/.test(value);
const validModelId=value=>typeof value==='string' && /^[A-Za-z0-9_.:/-]{1,120}$/.test(value);
const loopback='loopback-offline-fixture', https='public-https-endpoint';

function publicLiteral(host) {
  if(isIP(host)===4) {
    const [a,b,c]=host.split('.').map(Number);
    return !(a===0 || a===10 || a===127 || a>=224 || a===100 && b>=64 && b<=127 ||
      a===169 && b===254 || a===172 && b>=16 && b<=31 || a===192 &&
      (b===168 || b===0 && (c===0 || c===2)) || a===198 &&
      (b===18 || b===19 || b===51 && c===100) || a===203 && b===0 && c===113);
  }
  if(isIP(host)===6) {
    const prefix=parseInt(host.split(':')[0],16);
    return prefix>=0x2000 && prefix<0x4000 && !/^2001:db8:/i.test(host);
  }
  return undefined;
}

export function validateEndpoint(baseURL, development=false) {
  requireModel(typeof baseURL==='string' && baseURL.length>0 && baseURL.length<=2048 &&
    !/[\s\\\u0000-\u001f\u007f?#]/.test(baseURL), 'ENDPOINT_INVALID');
  let endpoint, decodedPath;
  try {
    endpoint=new URL(baseURL);
    const rawPath=baseURL.match(/^[A-Za-z]+:\/\/[^/?#]+(.*)$/)?.[1];
    requireModel(rawPath!==undefined, 'ENDPOINT_INVALID');
    decodedPath=decodeURIComponent(rawPath);
  } catch { requireModel(false, 'ENDPOINT_INVALID'); }
  requireModel(!/^[A-Za-z]+:\/\/[^/?#]*@/.test(baseURL) &&
    !endpoint.username && !endpoint.password && endpoint.hostname &&
    (endpoint.port==='' || Number(endpoint.port)>0) && !/[\u0000-\u001f\u007f]/.test(decodedPath) &&
    !endpoint.host.endsWith(':') && !decodedPath.replaceAll('\\','/').split('/').includes('..') &&
    !/^[A-Za-z]+:\/\/[^/]*:\//.test(baseURL) && !/^[A-Za-z]+:\/\/[^/]*:$/.test(baseURL),
    'ENDPOINT_INVALID');
  const host=endpoint.hostname.replace(/^\[|\]$/g,'').toLowerCase();
  if(endpoint.protocol==='http:') {
    requireModel(development && ['127.0.0.1','::1'].includes(host), 'PUBLIC_HTTPS_REQUIRED');
    // No alternative spelling, numeric host coercion or URL normalization seam.
    requireModel(/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[1-9][0-9]{0,4})?(?:\/|$)/.test(baseURL),
      'ENDPOINT_INVALID');
    return loopback;
  }
  requireModel(endpoint.protocol==='https:', 'PUBLIC_HTTPS_REQUIRED');
  const literal=publicLiteral(host);
  if(literal!==undefined) requireModel(literal, 'ENDPOINT_NOT_PUBLIC');
  else {
    const labels=host.split('.');
    requireModel(labels.length>=2 && host.length<=253 && !/\.(localhost|local|internal|localdomain)$/.test(host) &&
      !/^[0-9]+$/.test(labels.at(-1)) &&
      labels.every(part=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)), 'ENDPOINT_NOT_PUBLIC');
  }
  return https;
}

export function validateModelConfig(input, {development=false}={}) {
  fields(input,['version','provider','model','route'],['version','provider','model','route']);
  requireModel(input.version===1 && typeof input.provider==='string' &&
    /^studio-model-[a-z0-9][a-z0-9-]{0,70}$/.test(input.provider), 'PROVIDER_INVALID');
  requireModel(validModelId(input.model), 'MODEL_ID_INVALID');
  const route=structuredClone(input.route);
  fields(route,['apiKeyEnv','displayName','api','baseURL','models','timeoutMs','streamIdleTimeoutMs'],
    ['apiKeyEnv','api','baseURL','models']);
  requireModel(validCredentialRef(route.apiKeyEnv), 'CREDENTIAL_REFERENCE_REQUIRED');
  requireModel(route.api==='openai-completions', 'PROTOCOL_NOT_SUPPORTED');
  const endpointClass=validateEndpoint(route.baseURL,development);
  if(route.displayName!==undefined) requireModel(label(route.displayName), 'LABEL_INVALID');
  for(const key of ['timeoutMs','streamIdleTimeoutMs']) if(route[key]!==undefined)
    requireModel(Number.isInteger(route[key]) && route[key]>=100 && route[key]<=300000, 'TIMEOUT_INVALID');
  requireModel(Array.isArray(route.models) && route.models.length>=1 && route.models.length<=32, 'MODELS_INVALID');
  const ids=new Set();
  for(const model of route.models) {
    fields(model,['id','name','contextWindow','maxTokens','input','reasoningEfforts'],['id']);
    requireModel(validModelId(model.id) && !ids.has(model.id), 'MODEL_ID_INVALID'); ids.add(model.id);
    if(model.name!==undefined) requireModel(label(model.name), 'LABEL_INVALID');
    for(const key of ['contextWindow','maxTokens']) if(model[key]!==undefined)
      requireModel(Number.isInteger(model[key]) && model[key]>0 && model[key]<=200000, 'MODEL_LIMIT_INVALID');
    if(model.input===undefined) model.input=['text'];
    if(model.reasoningEfforts===undefined) model.reasoningEfforts=false;
    requireModel(JSON.stringify(model.input)==='["text"]' && model.reasoningEfforts===false, 'MODEL_CAPABILITY_INVALID');
  }
  requireModel(ids.has(input.model), 'SELECTED_MODEL_NOT_REGISTERED');
  return {version:1,provider:input.provider,model:input.model,route,endpointClass,
    endpointAuthorization:endpointClass===loopback ? {kind:'offline-protocol-fixture',enabled:true,baseURL:route.baseURL} : null};
}

export function developmentOllamaConfig(model) {
  requireModel(validModelId(model), 'EXPLICIT_DEVELOPMENT_MODEL_REQUIRED');
  return validateModelConfig({version:1,provider:'studio-model-fresh',model,route:{
    apiKeyEnv:'STUDIO_MODEL_OLLAMA_LOCAL',displayName:'Explicit development Ollama',api:'openai-completions',
    baseURL:'http://127.0.0.1:11434/v1',models:[{id:model,contextWindow:32768,maxTokens:8192}]
  }},{development:true});
}

function canonical(value) {
  if(Array.isArray(value)) return value.map(canonical);
  if(object(value)) return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
  return value;
}
export function configurationDigests(providers, provider) {
  requireModel(object(providers) && object(providers[provider]), 'AUTHORITATIVE_PROVIDERS_REQUIRED');
  const digest=value=>createHash('sha256').update(JSON.stringify(canonical(value)),'utf8').digest('hex');
  return {configured_route_sha256:digest(providers[provider]),
    configured_config_sha256:digest({providers})};
}
export function configuredState(model, revision, extra={}, authoritative) {
  requireModel(Number.isInteger(revision) && revision>0, 'CONFIGURED_REVISION_REQUIRED');
  requireModel(object(authoritative) && Number.isInteger(authoritative.settings_revision) &&
    authoritative.settings_revision>0, 'CONFIGURED_SETTINGS_REVISION_REQUIRED');
  const digests=configurationDigests(authoritative.providers,model.provider);
  return {...extra,plan_id:'d05-model-fresh-v2',provider:model.provider,model:model.model,
    base_url:model.route.baseURL,credential_ref:model.route.apiKeyEnv,
    endpoint_class:model.endpointClass,configured_revision:revision,
    configured_settings_revision:authoritative.settings_revision,...digests};
}

export function safeError(error) {
  // Never echo URL parsing errors, subprocess output, config fragments or keys.
  return policyErrors.has(error) ? error.message : 'FRESH_MODEL_OPERATION_FAILED_DIAGNOSTICS_WITHHELD';
}
