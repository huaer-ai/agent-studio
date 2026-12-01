// Makes the Sidebar (dsh-better-sidebar) work on host workspaces, without changing the Sidebar.
//
// The Sidebar's server half reads the machine dsh runs on: its file tree, Git panel and editor use node:fs and a
// local `git`. A host workspace is, on that machine, an empty private "anchor" directory, so the Sidebar shows an
// empty folder and "not a git repository". Its whole JSON API lives under one prefix route (`/sidebar/api/<method>`),
// and dsh's web server matches an exact route before a prefix route. So, for each method that reads a session's
// workspace, this plugin registers an exact route that
//
//   - answers from the host (our file and Git services, shaped as the Sidebar's client expects) when the session's
//     working directory lies in a host workspace;
//   - for a method not bridged yet, answers a clear "not available for host workspaces yet" instead of showing the
//     anchor as if it were the project;
//   - and for every other session replays the request into the Sidebar's own handler, so local sessions behave
//     exactly as before. That handler is looked up when a request arrives, so load order does not matter and a
//     Sidebar that is absent leaves local sessions with the 404 they would have had anyway.
//
// Paths the client sees are in the namespace of the session's own working directory (the anchor), the same one it
// sends back; the host's real path never reaches the page through this route.
import {posix} from 'node:path';

export const SIDEBAR_API='/sidebar/api/';
/** The Sidebar's own limit for one batched listing. */
const FS_TREES_MAX=64;
const MAX_BODY=1<<20;

/** Methods of the Sidebar's API that read the session's workspace; everything else (settings, side chat, …) is not ours. */
export const SESSION_METHODS=Object.freeze([
  'session.cwd','fs.tree','fs.trees','fs.search','fs.read','fs.readPage','fs.rename','fs.mkdir','fs.createFile','fs.remove',
  'git.worktrees','git.status','git.diff','git.diff-head','git.stage','git.unstage','git.commit','git.push','git.pull','git.branch','git.checkout',
  'git.graph','git.history','git.log','git.commit-diff','git.discard','git.revert','git.cherry-pick','git.show','git.blame','git.suggest-message',
]);

class WireError extends Error {
  constructor(code,message,status=400) {super(message);this.code=code;this.status=status;}
}

const send=(res,status,body)=>{
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
  res.end(JSON.stringify(body));
};
const fail=(res,status,code,message)=>send(res,status,{ok:false,error:{code,message}});

async function readBody(req) {
  const chunks=[];let total=0;
  for await (const chunk of req) {
    const bytes=typeof chunk==='string'?Buffer.from(chunk):chunk;
    total+=bytes.length;
    if(total>MAX_BODY) throw new WireError('too-large','request body too large',413);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/** The same request, readable again, for the Sidebar's own handler: everything but the body is the original's. */
function replayable(req,body) {
  return Object.create(req,{[Symbol.asyncIterator]:{value:async function*(){yield body;}}});
}

// ---- namespace: the client's absolute paths are under the session's working directory (the anchor or a folder in it)

/** A path the client sent, as a workspace-relative path ('' for the workspace root). */
export function relativeToWorkspace(anchor,cwd,raw) {
  const value=String(raw);
  if(value==='~' || value.startsWith('~/') || value.includes('\0')) throw new WireError('bad-request','that path is not inside the workspace');
  const absolute=value.startsWith('/')?posix.normalize(value):posix.normalize(posix.join(cwd,value));
  const relative=posix.relative(anchor,absolute);
  if(relative==='..' || relative.startsWith('../') || posix.isAbsolute(relative)) throw new WireError('bad-request','that path is outside the workspace');
  return relative;
}

// ---- the Sidebar's `explorerExclude` patterns, in the subset that matters for a file tree (names and `**/name`)

const globToRegExp=glob=>new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g,'\\$&').replace(/\*\*/g,'\u0000').replace(/\*/g,'[^/]*').replace(/\u0000/g,'.*').replace(/\?/g,'[^/]')}$`);
export function compileExclude(raw) {
  if(!Array.isArray(raw)) return ()=>false;
  const names=[],paths=[];
  for(const item of raw.slice(0,200)) {
    if(typeof item!=='string' || item==='') continue;
    const body=item.replace(/^\*\*\//,'').replace(/\/+$/,'');
    if(body==='') continue;
    (body.includes('/')?paths:names).push(globToRegExp(body));
  }
  if(names.length===0 && paths.length===0) return ()=>false;
  return (name,relative)=>names.some(regex=>regex.test(name)) || paths.some(regex=>regex.test(relative));
}

// ---- adapters: our services' answers in the shapes the Sidebar's client reads

function listing(anchor,relative,result,excluded) {
  const entries=[];
  for(const entry of result.entries) {
    const path=posix.join(relative,entry.name);
    if(excluded(entry.name,path)) continue;
    entries.push({name:entry.name,path:posix.join(anchor,path),isDir:entry.type==='directory',hidden:entry.name.startsWith('.'),isSymlink:false,broken:false});
  }
  return {path:posix.join(anchor,relative),entries,truncated:result.truncated===true};
}

export function statusEntry(entry) {
  const letter=character=>character==='.'?' ':character;
  return {path:entry.path,xy:entry.kind==='untracked'?'??':`${letter(entry.index)}${letter(entry.worktree)}`};
}

/** Handlers for a session in a host workspace: `({payload,session,files,git,signal})` → the API's value. */
export const HANDLERS=Object.freeze({
  'session.cwd':({session})=>({sessionId:session.sessionId,cwd:session.cwd,root:session.workspace.name,parent:null}),

  'fs.tree':async({payload,session,files,signal})=>{
    const relative=payload.path===undefined?relativeToWorkspace(session.anchor,session.cwd,session.cwd):relativeToWorkspace(session.anchor,session.cwd,payload.path);
    return listing(session.anchor,relative,await files.list(relative,signal),compileExclude(payload.exclude));
  },

  'fs.trees':async({payload,session,files,signal})=>{
    const paths=Array.isArray(payload.paths)?payload.paths.filter(value=>typeof value==='string' && value!==''):[];
    if(paths.length===0) throw new WireError('bad-request','paths must be a non-empty array');
    if(paths.length>FS_TREES_MAX) throw new WireError('bad-request',`too many paths (max ${FS_TREES_MAX})`);
    const excluded=compileExclude(payload.exclude);
    // One unreadable level is reported in place; the others still render.
    const levels=await Promise.all(paths.map(async raw=>{
      let relative;
      try {
        relative=relativeToWorkspace(session.anchor,session.cwd,raw);
        return listing(session.anchor,relative,await files.list(relative,signal),excluded);
      } catch(failure) {
        return {path:raw,entries:[],truncated:false,error:String(failure.message ?? failure)};
      }
    }));
    return {levels};
  },

  'git.worktrees':()=>[],

  'git.status':async({session,git,signal})=>{
    const status=await git.status(signal);
    if(!status.repository) return {isRepo:false,entries:[]};
    const branch=status.branch;
    return {isRepo:true,
      ...(branch.detached || branch.head===null?{}:{branch:branch.head}),
      ...(branch.detached?{detached:true}:{}),
      ...(branch.upstream?{upstream:branch.upstream,ahead:branch.ahead,behind:branch.behind}:{}),
      entries:status.entries.map(statusEntry),
      ...(status.truncated?{truncated:true}:{}),
      root:session.cwd};
  },
});

/** Why a request on a host workspace failed, in the Sidebar's error envelope. */
function describe(failure) {
  if(failure instanceof WireError) return {status:failure.status,code:failure.code,message:failure.message};
  const code=String(failure?.code ?? 'error');
  const unavailable=code.startsWith('environment-') || code==='workspace-not-found' || code==='channel-disconnected' || code.startsWith('ssh-');
  return {status:unavailable?503:400,code:unavailable?'unavailable':code.startsWith('git')?'git-error':'fs-error',
    message:unavailable?`The host workspace is not connected (${code}). Reconnect it in Hosts.`:String(failure?.message ?? code)};
}

/**
 * @param options.webServer   dsh's web server (register)
 * @param options.admit       (req) → boolean: the Sidebar's own admission rule (connection.admit)
 * @param options.session     (sessionId) → {sessionId,cwd,anchor,workspace}, or undefined for a session outside any host workspace
 * @param options.files       (anchor) → the workspace's file service (throws while it is not serving)
 * @param options.git         (anchor) → the workspace's Git service
 * @param options.original    () → the Sidebar's own `/sidebar/api` handler, or undefined
 * @returns a function that removes the routes
 */
export function installSidebarBridge({webServer,admit,session,files,git,original,handlers=HANDLERS,log=()=>{}}) {
  async function serve(method,req,res) {
    const controller=new AbortController();
    res.once?.('close',()=>controller.abort());
    try {
      if(!admit(req)) return fail(res,403,'forbidden','forbidden');
      if(req.method!=='POST') return fail(res,405,'method-error','method not allowed');
      const body=await readBody(req);
      let payload;
      try {payload=JSON.parse(body.length===0?'{}':body.toString('utf8'));} catch {throw new WireError('bad-request','invalid JSON body');}
      if(payload===null || typeof payload!=='object' || Array.isArray(payload)) throw new WireError('bad-request','the request body must be an object');
      const current=typeof payload.sessionId==='string'?session(payload.sessionId):undefined;
      if(current===undefined) {
        const target=original();
        if(target===undefined) return fail(res,404,'not-found',`unknown sidebar API method "${method}"`);
        return await target(replayable(req,body),res);
      }
      const handler=handlers[method];
      if(handler===undefined) return fail(res,503,'unavailable',`${method} is not available for host workspaces yet`);
      const value=await handler({payload,session:current,files:files(current.anchor),git:git(current.anchor),signal:controller.signal});
      if(!controller.signal.aborted) send(res,200,{ok:true,value});
    } catch(failure) {
      if(controller.signal.aborted) return;
      const {status,code,message}=describe(failure);
      log(method,code);
      fail(res,status,code,message);
    }
  }
  const disposers=SESSION_METHODS.map(method=>webServer.register({kind:'exact',path:SIDEBAR_API+method,handler:(req,res)=>serve(method,req,res)}));
  return ()=>{for(const dispose of disposers) dispose();};
}

