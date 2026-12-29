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
import {WireError,clientPath,clientRelative,describe,fail,isChannelFailure,pathUnderAnchors,readBody,relativeToWorkspace,replayable,send,sendListing} from './wire.mjs';
import {installRawRoutes} from './raw-routes.mjs';
import {relayWithHostPaths} from './relay.mjs';

export {relativeToWorkspace};
export const SIDEBAR_API='/sidebar/api/';
/** The Sidebar's own limit for one batched listing. */
const FS_TREES_MAX=64;

/** Methods of the Sidebar's API that read the session's workspace; everything else (settings, side chat, …) is not ours. */
export const SESSION_METHODS=Object.freeze([
  'session.cwd','fs.realpath','fs.tree','fs.trees','fs.search','fs.read','fs.readPage','fs.rename','fs.mkdir','fs.createFile','fs.remove',
  'git.worktrees','git.repositories','git.init','git.status','git.diff','git.diff-head','git.stage','git.unstage','git.commit','git.push','git.publish','git.pull','git.branch','git.checkout',
  'git.graph','git.history','git.log','git.commit-diff','git.commit-info','git.discard','git.revert','git.cherry-pick','git.show','git.blame','git.suggest-message',
  'archive.build',
]);
/**
 * Methods the Sidebar answers itself for a host workspace too, because they read dsh's own session log, not the workspace; the
 * bridge only hands the answer on with the session's directory written as the host's (see relay.mjs).
 */
export const RELAYED_METHODS=Object.freeze(['changes.ops','media.list']);

// ---- the Sidebar's `explorerExclude` patterns, in the subset that matters for a file tree (names and `**/name`)

const globToRegExp=glob=>{
  const collapsed=glob.replace(/\*{3,}/g,'**').replace(/(\*\*\/)+/g,'**/');
  if(collapsed.length>200 || (collapsed.match(/\*/g)?.length ?? 0)>8) return null;
  return new RegExp(`^${collapsed.replace(/[.+^${}()|[\]\\]/g,'\\$&').replace(/\*\*/g,'\u0000').replace(/\*/g,'[^/]*').replace(/\u0000/g,'.*').replace(/\?/g,'[^/]')}$`);
};
function parseExclude(raw) {
  const names=[],paths=[];
  if(!Array.isArray(raw)) return {names,paths};
  for(const item of raw.slice(0,200)) {
    if(typeof item!=='string' || item==='' || item.length>200) continue;
    const body=item.replace(/^\*\*\//,'').replace(/\/+$/,'');
    if(body==='') continue;
    const re=globToRegExp(body);
    if(re) (body.includes('/')?paths:names).push(re);
  }
  return {names,paths};
}
export function compileExclude(raw) {
  const {names,paths}=parseExclude(raw);
  if(names.length===0 && paths.length===0) return ()=>false;
  return (name,relative)=>names.some(regex=>regex.test(name)) || paths.some(regex=>regex.test(relative));
}
/** The same patterns as regular-expression sources, for the program that walks the tree on the host. */
export function excludeSources(raw) {
  const {names,paths}=parseExclude(raw);
  return {names:names.map(regex=>regex.source),paths:paths.map(regex=>regex.source)};
}

// ---- adapters: our services' answers in the shapes the Sidebar's client reads

/** One level, in the client's terms: `requested` is the path it asked for (echoed, so it can match the answer to the question). */
function listing(session,requested,relative,result,excluded) {
  const entries=[];
  for(const entry of result.entries) {
    const path=posix.join(relative,entry.name);
    if(excluded(entry.name,path)) continue;
    entries.push({name:entry.name,path:clientPath(session,path),isDir:entry.type==='directory',hidden:entry.name.startsWith('.'),isSymlink:false,broken:false});
  }
  return {path:requested,entries,truncated:result.truncated===true};
}

export function statusEntry(entry,counts={}) {
  const letter=character=>character==='.'?' ':character;
  const staged=counts.staged && Object.hasOwn(counts.staged,entry.path)?counts.staged[entry.path]:undefined;
  const unstaged=counts.unstaged && Object.hasOwn(counts.unstaged,entry.path)?counts.unstaged[entry.path]:undefined;
  return {path:entry.path,xy:entry.kind==='untracked'?'??':`${letter(entry.index)}${letter(entry.worktree)}`,
    ...(staged?{staged}:{}),...(unstaged?{unstaged}:{})};
}

const optionalPath=(session,payload)=>payload.path===undefined?undefined:clientRelative(session,payload.path);
const requiredPath=(session,payload)=>{
  if(typeof payload.path!=='string' || payload.path==='') throw new WireError('bad-request','"path" is required');
  return clientRelative(session,payload.path);
};
// Git paths reported by `git.status` are workspace-root relative (never relative to a nested session.cwd).
const workspaceRelative=(session,raw)=>clientRelative({...session,cwd:session.anchor},raw);
const optionalGitPath=(session,payload)=>payload.path===undefined?undefined:workspaceRelative(session,payload.path);
const requiredGitPath=(session,payload)=>{
  if(typeof payload.path!=='string' || payload.path==='') throw new WireError('bad-request','"path" is required');
  return workspaceRelative(session,payload.path);
};
const text=(payload,key)=>{
  if(typeof payload[key]!=='string' || payload[key]==='') throw new WireError('bad-request',`"${key}" is required`);
  return payload[key];
};
const done=()=>({ok:true});
/** The Sidebar's own editing limits: a larger file or a line this long is shown read-only. */
const READ_LIMITS=Object.freeze({maxEditable:5*1024*1024,head:4096,lineProbe:64*1024,maxLine:20000});
const PAGE_BYTES=128*1024,SEARCH_MATCHES=200,SEARCH_VISITED=100000;

/** Handlers for a session in a host workspace: `({payload,session,files,git,signal})` → the API's value. */
export const HANDLERS=Object.freeze({
  'session.cwd':({session})=>({sessionId:session.sessionId,cwd:session.workspace.remote_root,root:session.workspace.name,parent:null}),

  'fs.realpath':async({payload,session,files,signal})=>{
    const relative=requiredPath(session,payload);
    const resolved=await files.operate({op:'realpath',path:relative},{signal});
    return {path:clientPath(session,typeof resolved?.path==='string'?resolved.path:relative)};
  },

  'fs.tree':async({payload,session,files,signal})=>{
    const requested=payload.path===undefined?session.cwd:String(payload.path);
    const relative=clientRelative(session,requested);
    return listing(session,requested,relative,await files.list(relative,signal),compileExclude(payload.exclude));
  },

  'fs.trees':async({payload,session,files,signal})=>{
    const paths=Array.isArray(payload.paths)?payload.paths.filter(value=>typeof value==='string' && value!==''):[];
    if(paths.length===0) throw new WireError('bad-request','paths must be a non-empty array');
    if(paths.length>FS_TREES_MAX) throw new WireError('bad-request',`too many paths (max ${FS_TREES_MAX})`);
    const excluded=compileExclude(payload.exclude);
    // One unreadable level is reported in place; channel/environment outages must propagate fail-closed (I3).
    const levels=await Promise.all(paths.map(async raw=>{
      let relative;
      try {
        relative=clientRelative(session,raw);
        return listing(session,raw,relative,await files.list(relative,signal),excluded);
      } catch(failure) {
        if(isChannelFailure(failure)) throw failure;
        return {path:raw,entries:[],truncated:false,error:String(failure.message ?? failure)};
      }
    }));
    return {levels};
  },

  // ---- files: each is one program run on the host (transfer/fsops.host.mjs), confined to the workspace there

  'fs.read':({payload,session,files,signal})=>files.operate({op:'read',path:requiredPath(session,payload),...READ_LIMITS},{signal}),
  'fs.readPage':({payload,session,files,signal})=>files.operate({op:'readPage',path:requiredPath(session,payload),
    offset:Number.isFinite(payload.offset) && payload.offset>=0?Math.floor(payload.offset):0,pageBytes:PAGE_BYTES},{signal}),

  'fs.search':async({payload,session,files,signal})=>{
    let query=text(payload,'query');
    // A query that names a place in this workspace (the client's absolute paths) searches by path below it.
    if(query.startsWith('/')) {
      let inside;
      try {inside=clientRelative(session,query);} catch {return {matches:[],dirs:[],truncated:false};}
      query=inside===''?'/':`${inside}/`;
    }
    const found=await files.operate({op:'search',query,exclude:excludeSources(payload.exclude),maxMatches:SEARCH_MATCHES,maxVisited:SEARCH_VISITED},{signal});
    const absolute=path=>clientPath(session,path);
    return {matches:found.matches.map(absolute),dirs:found.dirs.map(absolute),truncated:found.truncated,...(found.incomplete?{incomplete:true,skippedDirs:found.skippedDirs}:{})};
  },

  'fs.rename':async({payload,session,files,signal})=>({path:clientPath(session,(await files.operate({op:'rename',path:requiredPath(session,payload),name:text(payload,'name')},{signal})).path)}),
  'fs.mkdir':async({payload,session,files,signal})=>({path:clientPath(session,(await files.operate({op:'mkdir',path:optionalPath(session,payload) ?? '',name:text(payload,'name')},{signal})).path)}),
  'fs.createFile':async({payload,session,files,signal})=>({path:clientPath(session,(await files.operate({op:'createFile',path:optionalPath(session,payload) ?? '',name:text(payload,'name')},{signal})).path)}),
  'fs.remove':async({payload,session,files,signal})=>({path:clientPath(session,(await files.operate({op:'remove',path:requiredPath(session,payload)},{signal})).path)}),

  'git.worktrees':async({git,signal})=>(typeof git.worktrees==='function'?await git.worktrees(signal):[]),
  'git.repositories':async({session,git,signal})=>{
    const root=session.workspace.remote_root,cleanRoot=root.replace(/\/+$/,'') || '/';
    const displayName=posix.basename(cleanRoot) || session.workspace.name || cleanRoot;
    if(typeof git.repositories==='function') {
      const list=await git.repositories(signal);
      return Array.isArray(list)?list.map(entry=>({...entry,root,name:displayName})):[];
    }
    const status=await git.status(signal);
    if(!status?.repository) return [];
    const branch=status.branch ?? {};
    const head=branch.head && !branch.detached
      ?{type:'branch',name:branch.head,hash:branch.oid ?? ''}
      :(branch.detached && branch.oid?{type:'commit',name:branch.oid.slice(0,8),hash:branch.oid}:undefined);
    return [{
      root,
      name:displayName,
      kind:'repository',
      ...(head?{head}:{}),
      ...(branch.upstream?{upstream:branch.upstream,ahead:branch.ahead,behind:branch.behind}:{}),
      hasRemotes:Boolean(branch.upstream),
    }];
  },
  'git.init':async({git,signal})=>{await git.init(signal);return done();},

  'git.status':async({session,git,signal})=>{
    const status=await git.status(signal);
    if(!status.repository) return {isRepo:false,entries:[]};
    const branch=status.branch;
    // Line counts of each side come from two more reads, and only when something changed.
    const counts=status.entries.length>0?await Promise.resolve().then(()=>git.numstat(signal)).catch(()=>({})):{};
    return {isRepo:true,
      ...(branch.detached || branch.head===null?{}:{branch:branch.head}),
      ...(branch.detached?{detached:true}:{}),
      ...(branch.upstream?{upstream:branch.upstream,ahead:branch.ahead,behind:branch.behind}:{}),
      entries:status.entries.map(entry=>statusEntry(entry,counts)),
      ...(status.truncated?{truncated:true}:{}),
      root:session.workspace.remote_root,
      repositories:[session.workspace.remote_root]};
  },

  'git.diff':async({payload,session,git,signal})=>{
    const path=optionalGitPath(session,payload),staged=payload.staged===true;
    return {diff:path===undefined?(await git.diffAll({staged},signal)).diff:(await git.diff({path,staged},signal)).text};
  },
  'git.diff-head':async({payload,session,git,signal})=>({diff:(await git.diffHead({path:requiredGitPath(session,payload)},signal)).diff}),
  'git.commit-diff':async({payload,git,signal})=>({diff:(await git.commitDiff({hash:text(payload,'hash')},signal)).diff}),
  'git.show':async({payload,git,signal})=>({content:(await git.show({rev:text(payload,'rev'),path:text(payload,'path')},signal)).content}),
  'git.blame':async({payload,session,git,signal})=>{
    if(typeof git.blame!=='function') return {lines:[]};
    const res=await git.blame({path:requiredGitPath(session,payload),startLine:payload.startLine,endLine:payload.endLine},signal);
    return {lines:Array.isArray(res?.lines)?res.lines:[]};
  },

  'git.stage':async({payload,session,git,signal})=>{
    const path=optionalGitPath(session,payload);
    if(path===undefined) await git.stageAll(signal);else await git.stage([path],signal);
    return done();
  },
  'git.unstage':async({payload,session,git,signal})=>{
    const path=optionalGitPath(session,payload);
    if(path===undefined) await git.unstageAll(signal);else await git.unstage([path],signal);
    return done();
  },
  'git.commit':async({payload,git,signal})=>{await git.commit({message:text(payload,'message')},signal);return done();},
  'git.discard':async({payload,session,git,signal})=>{
    const path=requiredGitPath(session,payload);
    // The Sidebar restores tracked files only; fast pre-check preserves mock-git callers while trackedOnly enforces atomicity inside GitService.#write.
    if(typeof git.status==='function') {
      const status=await git.status(signal);
      if(status.entries.some(entry=>entry.path===path && entry.kind==='untracked')) {
        throw new WireError('git-error',`error: pathspec '${path}' did not match any file(s) known to git`);
      }
    }
    await git.discard({paths:[path],confirm:true,trackedOnly:true},signal);
    return done();
  },
  // Network: the host's own ssh keys for ssh remotes; for https remotes, the token of the host's profile for the hosts it lists.
  'git.push':async({credentials,git,signal})=>{await git.push({credentials:await credentials()},signal);return done();},
  'git.publish':async({credentials,git,signal})=>{
    if(typeof git.publish==='function') await git.publish({credentials:await credentials()},signal);
    else await git.push({credentials:await credentials(),setUpstream:true},signal);
    return done();
  },
  'git.pull':async({credentials,git,signal})=>{await git.pull({credentials:await credentials()},signal);return done();},
  'git.revert':async({payload,git,signal})=>{await git.revert({hash:text(payload,'hash')},signal);return done();},
  'git.cherry-pick':async({payload,git,signal})=>{await git.cherryPick({hash:text(payload,'hash')},signal);return done();},

  'git.branch':async({git,signal})=>{
    const local=(await git.branches(signal)).branches.filter(branch=>!branch.remote);
    const current=local.find(branch=>branch.current)?.name ?? '';
    return {current,names:local.map(branch=>branch.name)};
  },
  'git.checkout':async({payload,git,signal})=>{await git.switchBranch({branch:text(payload,'branch')},signal);return done();},

  'git.log':({payload,git,signal})=>git.logAll({
    count:Number.isInteger(payload.count) && payload.count>0?Math.min(payload.count,200):undefined,
    skip:Number.isInteger(payload.skip) && payload.skip>=0?payload.skip:undefined},signal),
  'git.graph':({payload,git,signal})=>git.graph({branch:payload.branch,author:payload.author,count:payload.count,cursor:payload.cursor},signal),
  'git.history':({payload,git,signal})=>git.history({count:payload.count,cursor:payload.cursor},signal),
});

/**
 * @param options.webServer   dsh's web server (register)
 * @param options.admit       (req) → boolean: the Sidebar's own admission rule (connection.admit)
 * @param options.session     (sessionId) → {sessionId,cwd,anchor,workspace}, or undefined for a session outside any host workspace
 * @param options.files       (anchor) → the workspace's file service (throws while it is not serving)
 * @param options.git         (anchor) → the workspace's Git service
 * @param options.original    () → the Sidebar's own `/sidebar/api` handler, or undefined
 * @returns a function that removes the routes
 */
function touchesAnchorRoot(anchorsRoot,payload) {
  if(typeof anchorsRoot!=='string' || anchorsRoot==='') return false;
  const hits=raw=>pathUnderAnchors(anchorsRoot,raw);
  if(hits(payload.path) || hits(payload.dir) || hits(payload.cwd)) return true;
  if(Array.isArray(payload.paths) && payload.paths.some(hits)) return true;
  return false;
}

export function installSidebarBridge({webServer,admit,session,files,git,original,editorGuard,uploads,anchorsRoot,principal='owner',credentials=()=>[],handlers=HANDLERS,log=()=>{},rawRoutes=true}) {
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
      const current=typeof payload.sessionId==='string'?await session(payload.sessionId):undefined;
      if(current===undefined) {
        if(touchesAnchorRoot(anchorsRoot,payload)) return fail(res,503,'unavailable','The host workspace is not connected (workspace-not-found). Reconnect it in Hosts.');
        const target=original();
        if(target===undefined) return fail(res,404,'not-found',`unknown sidebar API method "${method}"`);
        return await target(replayable(req,body),res);
      }
      if(RELAYED_METHODS.includes(method)) {
        // I3: enforce fail-closed serving check before relaying changes.ops (never leak central anchor_path on removed/suspended workspace).
        files(current.anchor);
        if(current.workspace?.tombstone===true || current.workspace?.state==='removed' || typeof current.workspace?.remote_root!=='string') return fail(res,410,'workspace-removed','The workspace has been removed.');
        const target=original();
        if(target===undefined) return fail(res,404,'not-found',`unknown sidebar API method "${method}"`);
        return await relayWithHostPaths(target,replayable(req,body),res,current);
      }
      const handler=handlers[method];
      if(handler===undefined) return fail(res,503,'unavailable',`${method} is not available for host workspaces yet`);
      const transfer=files(current.anchor);
      if(current.workspace?.tombstone===true || current.workspace?.state==='removed') return fail(res,410,'workspace-removed','The workspace has been removed.');
      if(method==='fs.read' || method==='fs.readPage') editorGuard?.bindRead(current);
      const value=await handler({payload,session:current,files:transfer,git:git(current.anchor),credentials:()=>credentials(current),signal:controller.signal});
      if(method==='fs.read' && typeof payload.path==='string' && value && typeof value==='object') {
        editorGuard?.rememberVersion?.(current,clientRelative(current,payload.path),value.mtimeMs,value.version);
      }
      if(controller.signal.aborted) return;
      if(method==='fs.tree' || method==='fs.trees') sendListing(res,value);
      else send(res,200,{ok:true,value});
    } catch(failure) {
      if(controller.signal.aborted) return;
      const {status,code,message}=describe(failure);
      log(method,code);
      fail(res,status,code,message);
    }
  }
  const disposers=[...SESSION_METHODS,...RELAYED_METHODS].map(method=>webServer.register({kind:'exact',path:SIDEBAR_API+method,handler:(req,res)=>serve(method,req,res)}));
  if(rawRoutes) disposers.push(installRawRoutes({webServer,admit,session,files,editorGuard,uploads,anchorsRoot,principal,log}));
  return ()=>{for(const dispose of disposers) dispose();};
}

