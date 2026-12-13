// A client of the plugin's authenticated RPC, for the command line and the MCP server.
//
// The running dsh writes `ready.json` and `login.url` (mode 0600) into the Agent Studio
// state directory once it has settled. The login URL is the same credential the browser
// uses: fetching it answers 303 with the session cookie, and every call carries that
// cookie. Whoever can read the file already has the access it gives, so this adds no
// authority: it is how a process of the same user on the central machine proves it.
import {lstatSync,readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import http from 'node:http';
import https from 'node:https';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

/**
 * `fetch` with one connection per request. A pooled keep-alive connection that the server closed while it sat idle
 * is reused and fails ("other side closed") on a request that cannot be retried safely; a long-lived caller (the MCP
 * server, a test that waits on other work) meets this sooner or later. Requests to a local dsh cost nothing extra
 * for a fresh connection. Redirects are not followed, which is what the login needs.
 */
export function plainFetch(url,{method='GET',headers={},body,signal}={}) {
  return new Promise((resolve,reject)=>{
    const target=new URL(url);
    const request=(target.protocol==='https:'?https:http).request(target,{method,headers:{...headers,connection:'close'},agent:false,signal},response=>{
      const chunks=[];
      response.on('data',chunk=>chunks.push(chunk));
      response.on('error',reject);
      response.on('end',()=>{
        const answered=new Headers();
        for(const [name,value] of Object.entries(response.headers)) {
          if(Array.isArray(value)) for(const item of value) answered.append(name,item);
          else if(value!==undefined) answered.append(name,value);
        }
        const status=response.statusCode;
        resolve(new Response([101,204,205,304].includes(status)?null:Buffer.concat(chunks),{status,statusText:response.statusMessage,headers:answered}));
      });
    });
    request.on('error',reject);
    if(body!==undefined) request.write(body);
    request.end();
  });
}

export class ClientError extends Error {
  constructor(code,message) {super(message);this.code=code;}
}

/** Never fall through an explicit selection to another deployment. Only discover
 * an existing, owner-controlled install directory; do not create or follow it. */
export function stateDirectory(root, home=homedir()) {
  if(root!==undefined) return root;
  const path=join(home,'.agent-studio','state');
  const info=lstatSync(path,{throwIfNoEntry:false});
  if(!info?.isDirectory() || (info.mode & 0o022) || (process.getuid && info.uid!==process.getuid())) return undefined;
  return path;
}

/** The readiness record of the running dsh, or a ClientError saying why there is none. */
export function readReady(root) {
  if(typeof root!=='string' || root==='') throw new ClientError('no-root','set --state or AGENT_STUDIO_ROOT to the Agent Studio state directory');
  let ready;
  try {ready=JSON.parse(readFileSync(join(root,'ready.json'),'utf8'));}
  catch(error) {throw new ClientError('not-running',error.code==='ENOENT'?`no ready.json in ${root}: dsh with the Agent Studio plugin is not running there`:`cannot read ready.json in ${root}: ${error.message}`);}
  if(typeof ready?.origin!=='string' || typeof ready.login_file!=='string') throw new ClientError('not-running','ready.json is not a readiness record');
  try {process.kill(ready.pid,0);}
  catch(error) {if(error.code==='ESRCH') throw new ClientError('not-running',`dsh (pid ${ready.pid}) is not running; ready.json is left over from an earlier run`);}
  return ready;
}

/**
 * Log in and return `{call, origin}`. `call(method, payload, {via, signal})` answers the value or throws
 * a ClientError carrying the server's error code (without the `agent-studio/` prefix) and message.
 */
export async function connect({root,via='cli',fetchImpl=plainFetch,timeoutMs=30000}) {
  const ready=readReady(root);
  let loginUrl;
  try {loginUrl=readFileSync(ready.login_file,'utf8').trim();}
  catch(error) {throw new ClientError('login-unreadable',`cannot read the login file: ${error.code ?? error.message}`);}
  let response;
  try {response=await fetchImpl(loginUrl,{redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});}
  catch(error) {throw new ClientError('unreachable',`cannot reach dsh at ${ready.origin}: ${error.message}`);}
  if(response.status!==303) throw new ClientError('login-failed',`dsh refused the login (HTTP ${response.status})`);
  const cookie=response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  if(cookie==='') throw new ClientError('login-failed','dsh did not set a session');
  async function call(method,payload={},{signal,origin=via}={}) {
    const body={...payload,_via:origin};
    let reply;
    try {
      reply=await fetchImpl(`${ready.origin}/agent-studio-rpc/${method}`,{method:'POST',headers:{'content-type':'application/json',cookie,origin:ready.origin},
        body:JSON.stringify({type:'client-request',rpcId:randomUUID(),method,payload:body}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs)});
    } catch(error) {throw new ClientError('unreachable',`cannot reach dsh at ${ready.origin}: ${error.message}`);}
    if(!reply.ok) throw new ClientError(`http-${reply.status}`,`dsh answered HTTP ${reply.status}`);
    const envelope=await reply.json();
    if(!envelope.result?.ok) throw new ClientError(String(envelope.result?.error?.code ?? 'error').replace(/^agent-studio\//,''),envelope.result?.error?.message ?? 'the request failed');
    return envelope.result.value;
  }
  return {call,origin:ready.origin};
}
