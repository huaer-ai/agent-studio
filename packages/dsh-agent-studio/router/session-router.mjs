// Environment router: per-session dispatch of dsh's fs / subprocess seams.
//
// dsh consumers reach the fs and subprocess seams in three ways (verified on
// dsh 0.2.2-rc.5, see docs/07-design-review.md):
//
//  1. Agent realm services — native tools and the terminal controller read
//     `fs`, `subprocess` and `workingDirectory` from the Agent context. v0.4
//     already installs bound services there (bindings.mjs setupAgent).
//  2. Host services that carry explicit session identity — workspaceFiles
//     (native file tree, preview, search, file resources) resolves
//     `this.ctx.fs` on the HOST context, but every method receives a
//     workspaceFileScope with the wire sessionId. routeWorkspaceFiles() runs
//     the native method bodies against the session's services.
//  3. Host services that only see a cwd — CLI backend plugins (Claude Code,
//     Codex) spawn through their own service context with the session cwd.
//     routeSubprocess() dispatches spawns whose cwd lies in a registered
//     workspace anchor. The anchor is an out-of-band registered identity
//     (one private directory per binding), not a guess from the path shape.
//
// Invariants (docs/03-system-architecture.md section 4):
//  - a session the router knows but cannot serve fails closed; it never falls
//    back to the host world;
//  - routed spawns never inherit the central environment: only an allowlist
//    of terminal variables plus the environment's profile variables pass.
import {posix} from 'node:path';
import {StudioError} from '../store.mjs';
import {accelerateFs} from './fs-accelerator.mjs';
import {withPollingWatch} from './fs-watch.mjs';

export const WORKSPACE_FILE_METHODS=Object.freeze(['read','readBytes','stat','list','search','changes']);
// Terminal facts and the bash tool's model-friendly output settings; never a credential or a central path.
export const ROUTED_ENV_ALLOWLIST=Object.freeze(['LANG','LC_ALL','LC_CTYPE','TERM','COLORTERM','NO_COLOR','PAGER','GIT_PAGER','DSH_SHELL','DSH_SESSION_ID']);
const SUBPROCESS_CWD_METHODS=new Set(['spawn','spawnTerminal']);
// Central executables that native consumers pass by absolute path but that do
// not exist in another execution world. dsh's search resolves the packaged
// ripgrep (@vscode/ripgrep) on the central host and sends it as argv[0].
const PACKAGED_RIPGREP=/\/@vscode\/ripgrep[^/]*\/bin\/rg$/;

// Agent CLIs that session backends launch by a path found on the CENTRAL machine (the plugin's configured
// executable, or the one its SDK bundles). What runs on a host is the host's own, logged in there.
const HOST_CLIS=new Set(['claude','codex','agy','opencode']);
const WATCH_DISPOSERS=new WeakMap();
const disposeEntry=entry=>{const fn=entry && WATCH_DISPOSERS.get(entry);if(fn) {WATCH_DISPOSERS.delete(entry);fn();}};

/**
 * The executables an environment answers for: what the host reported at registration (absolute paths),
 * with its PATH as the fallback.
 */
export function executablesFromTools(tools={}) {
  return {
    rg:tools.rg || 'rg',git:tools.git || 'git',
    claude:tools.claude || 'claude',codex:tools.codex || 'codex',
    agy:tools.agy || 'agy',opencode:tools.opencode || 'opencode',
  };
}

/** Map central-only absolute executables to the environment's own (resolved on its PATH). */
export function environmentArgv(argv,executables={rg:'rg'}) {
  if(!Array.isArray(argv) || typeof argv[0]!=='string') return argv;
  if(PACKAGED_RIPGREP.test(argv[0]) && executables.rg) return [executables.rg,...argv.slice(1)];
  const name=posix.basename(argv[0]);
  if(HOST_CLIS.has(name)) return [executables[name] || name,...argv.slice(1)];
  return argv;
}

/**
 * Wrap an environment's subprocess provider so central-only executables are remapped, and so the processes of the
 * agent CLIs (claude, codex) started with `spawn` get the environment profile's variables for that CLI.
 * `backendEnv(name)` supplies them (and throws to stop the spawn when a credential the profile needs is not
 * set). The model's own tools, the terminal and every other process never receive them: only a program whose
 * executable IS one of those CLIs does, and a variable the caller set itself is never overridden.
 */
export function environmentSubprocess(subprocess,executables,backendEnv) {
  return new Proxy(subprocess,{
    get(target,prop) {
      const value=Reflect.get(target,prop,target);
      if(typeof value!=='function') return value;
      if(!SUBPROCESS_CWD_METHODS.has(prop)) return value.bind(target);
      return spec=>{
        const argv=environmentArgv(spec?.argv,executables);
        const cli=prop==='spawn' && backendEnv!==undefined && Array.isArray(spec?.argv) && typeof spec.argv[0]==='string'?posix.basename(spec.argv[0]):undefined;
        const env=cli!==undefined && HOST_CLIS.has(cli)?{...backendEnv(cli),...spec.env}:spec?.env;
        return value.call(target,{...spec,argv,...(env===spec?.env?{}:{env})});
      };
    },
  });
}

function normalizedAbsolute(path,code) {
  if(typeof path!=='string' || !path.startsWith('/') || path.includes('\0')) throw new StudioError(code);
  const normalized=posix.normalize(path);
  return normalized.length>1 && normalized.endsWith('/')?normalized.slice(0,-1):normalized;
}

/** Live session → environment services. Synchronous by design: lookups sit on hot paths. */
export class SessionRouter {
  constructor() {this.sessions=new Map();this.anchors=new Map();this.workspaces=new Map();this.roots=new Map();}
  /** Wrap an environment's services the way every non-local binding needs them. */
  prepared(entry,extra) {
    const root=normalizedAbsolute(entry.root,'invalid-route-root');
    // Non-local environments get central-only executables remapped (entry.local opts out).
    // Ripgrep runs go through the environment's resident worker when it is up (entry.search); the executables remap
    // sits outside it, so the worker sees the host's own `rg`.
    const subprocess=entry.local?entry.subprocess:environmentSubprocess(entry.search?entry.search.wrap(entry.subprocess):entry.subprocess,entry.executables,entry.backendEnv);
    // Remote environments get round-trip reduction unless explicitly disabled.
    // They also get change observation, which the official SSH file system lacks (./fs-watch.mjs);
    // checks read the raw environment fs so the metadata cache can never make one stale.
    const wrapped=!(entry.local || entry.accelerate===false);
    const fs=wrapped?withPollingWatch(accelerateFs(entry.fs,entry.acceleration),{statFs:entry.fs,...entry.watch}):entry.fs;
    const prepared=Object.freeze({...entry,fs,subprocess,root,env:Object.freeze({...(entry.env??{})}),...extra});
    if(wrapped && typeof fs.dispose==='function') WATCH_DISPOSERS.set(prepared,()=>fs.dispose());
    return prepared;
  }
  /** Reject an anchor that equals, contains or lies inside another registered anchor. */
  assertAnchorFree(anchor,{workspace=false,sessionAnchor}={}) {
    const related=other=>other===anchor || other.startsWith(anchor+'/') || anchor.startsWith(other+'/');
    for(const other of this.anchors.keys()) if(!(other===anchor && other===sessionAnchor) && related(other)) throw new StudioError('anchor-already-routed');
    for(const other of this.workspaces.keys()) if(!(other===anchor && workspace) && related(other)) throw new StudioError('anchor-already-routed');
  }
  /**
   * Bind a whole workspace: every session whose cwd lies inside `anchor` is
   * served by this environment, with no per-session registration. A workspace
   * the router knows but cannot serve stays registered as unavailable so a
   * session in it fails closed instead of reading the central anchor directory.
   */
  bindWorkspace(anchor,entry) {
    const normalized=normalizedAbsolute(anchor,'invalid-route-anchor');
    if(!entry || typeof entry.key!=='string' || !entry.fs || !entry.subprocess) throw new StudioError('invalid-route');
    this.assertAnchorFree(normalized,{workspace:true});
    disposeEntry(this.workspaces.get(normalized));
    const value=this.prepared(entry,{anchor:normalized});
    this.workspaces.set(normalized,value);
    // The environment-side root outlives a lost connection: prompt text and policy still name it.
    this.roots.set(normalized,value.root);
    return value;
  }
  suspendWorkspace(anchor,code='environment-unavailable') {
    const normalized=normalizedAbsolute(anchor,'invalid-route-anchor');
    this.assertAnchorFree(normalized,{workspace:true});
    disposeEntry(this.workspaces.get(normalized));
    this.workspaces.set(normalized,Object.freeze({unavailable:code,anchor:normalized}));
  }
  unbindWorkspace(anchor) {
    const normalized=normalizedAbsolute(anchor,'invalid-route-anchor');
    disposeEntry(this.workspaces.get(normalized));
    this.workspaces.delete(normalized);this.roots.delete(normalized);
  }
  /**
   * The registered workspace a session cwd lies in, whether or not it is serving:
   * `{anchor, root}` (root is undefined until the first connection), or undefined
   * for a cwd outside every workspace. Never throws: callers decide what an
   * unavailable workspace means.
   */
  locate(cwd) {
    if(typeof cwd!=='string' || !cwd.startsWith('/') || cwd.includes('\0')) return undefined;
    let path=normalizedAbsolute(cwd,'invalid-cwd');
    for(;;) {
      if(this.workspaces.has(path)) return {anchor:path,root:this.roots.get(path)};
      if(path==='/') return undefined;
      path=posix.dirname(path);
    }
  }
  /** The live environment of a workspace; throws (fail closed) while it is not serving. */
  serving(anchor) {
    const entry=this.workspaces.get(anchor);
    if(entry===undefined) throw new StudioError('workspace-not-found');
    if(entry.unavailable) throw new StudioError(entry.unavailable);
    return entry;
  }
  /** Environment serving a session cwd through a workspace binding: undefined outside any workspace; throws when unavailable. */
  forCwd(cwd) {
    if(typeof cwd!=='string' || !cwd.startsWith('/')) return undefined;
    const target=normalizedAbsolute(cwd,'invalid-cwd');
    let path=target;
    for(;;) {
      const entry=this.workspaces.get(path);
      if(entry!==undefined) {
        if(entry.unavailable) throw new StudioError(entry.unavailable);
        const relative=posix.relative(path,target);
        return {entry,cwd:relative?posix.join(entry.root,relative):entry.root};
      }
      if(path==='/') return undefined;
      path=posix.dirname(path);
    }
  }
  /**
   * @param sessionId native dsh session id
   * @param entry {key, root, fs, subprocess, anchor?, env?} — root is the
   *   environment-side workspace root; anchor is the registered central
   *   workspace directory for this binding (optional); env is the profile's
   *   environment variables for routed spawns.
   */
  bind(sessionId,entry) {
    if(typeof sessionId!=='string' || !sessionId) throw new StudioError('invalid-session');
    if(!entry || typeof entry.key!=='string' || !entry.fs || !entry.subprocess) throw new StudioError('invalid-route');
    const root=normalizedAbsolute(entry.root,'invalid-route-root');
    const anchor=entry.anchor===undefined?undefined:normalizedAbsolute(entry.anchor,'invalid-route-anchor');
    if(anchor!==undefined && this.anchors.has(anchor) && this.anchors.get(anchor)!==sessionId) throw new StudioError('anchor-already-routed');
    if(anchor!==undefined) this.assertAnchorFree(anchor,{sessionAnchor:this.sessions.get(sessionId)?.anchor});
    this.unbind(sessionId);
    const value=this.prepared(entry,{root,anchor,sessionId});
    this.sessions.set(sessionId,value);
    if(anchor!==undefined) this.anchors.set(anchor,sessionId);
    return value;
  }
  /** Mark a known session as currently unserviceable: calls fail with `code`, never fall back. */
  suspend(sessionId,code='environment-unavailable') {
    const current=this.sessions.get(sessionId);
    disposeEntry(current);
    this.sessions.set(sessionId,Object.freeze({unavailable:code,anchor:current?.anchor,sessionId}));
  }
  unbind(sessionId) {
    const current=this.sessions.get(sessionId);
    disposeEntry(current);
    if(current?.anchor!==undefined && this.anchors.get(current.anchor)===sessionId) this.anchors.delete(current.anchor);
    this.sessions.delete(sessionId);
  }
  /** undefined for sessions this router does not manage; throws for managed but unavailable ones. */
  services(sessionId) {
    const entry=this.sessions.get(sessionId);
    if(entry?.unavailable) throw new StudioError(entry.unavailable);
    return entry;
  }
  /** Map a host cwd inside a registered anchor to its session entry and environment-side cwd. */
  byCwd(cwd) {
    if(typeof cwd!=='string' || !cwd.startsWith('/')) return undefined;
    let path=normalizedAbsolute(cwd,'invalid-cwd');
    for(;;) {
      const sessionId=this.anchors.get(path);
      if(sessionId!==undefined) {
        const entry=this.services(sessionId);
        const relative=posix.relative(path,normalizedAbsolute(cwd,'invalid-cwd'));
        return {entry,cwd:relative?posix.join(entry.root,relative):entry.root};
      }
      if(path==='/') return this.forCwd(cwd);
      path=posix.dirname(path);
    }
  }
}

/** Only terminal variables survive from the caller; the profile supplies everything else. */
export function routedEnvironment(env,profileEnv={}) {
  const result={};
  for(const name of ROUTED_ENV_ALLOWLIST) if(typeof env?.[name]==='string') result[name]=env[name];
  return {...result,...profileEnv};
}

function sessionContext(hostCtx,entry) {
  return new Proxy(hostCtx,{
    get(target,prop) {
      if(prop==='fs') return entry.fs;
      if(prop==='subprocess') return entry.subprocess;
      if(prop==='get') return (name,...rest)=>name==='fs'?entry.fs:name==='subprocess'?entry.subprocess:target.get(name,...rest);
      const value=Reflect.get(target,prop,target);
      return typeof value==='function'?value.bind(target):value;
    },
  });
}

/**
 * Route the live native workspaceFiles service per session. The Gateway
 * resolves methods on the live instance at call time, so instance-method
 * wrappers are the supported seam. Native method bodies, caps and error codes
 * are reused unchanged: only `ctx.fs`, `ctx.get('subprocess')`, the scope's
 * authorized roots (DSH 0.4 `roots: [{ host, rootDir }]` + legacy `workspaceRoot`),
 * and anchor-namespaced `location.path` / `readBytes` `options.baseFile` are
 * translated to the session's environment.
 */
// Cordis hands out traceable proxies: through one, `this.ctx` inside a method
// always resolves to the CALLER's context, which would defeat a per-session ctx.
// The instance behind the proxy is a plain object, so views derive from that.
const CORDIS_ORIGINAL=Symbol.for('cordis.original');

function scopeLocalRoots(scope) {
  if(Array.isArray(scope?.roots)) {
    const dirs=[];
    for(const binding of scope.roots) {
      if(binding?.host?.kind==='local' && typeof binding.rootDir==='string') dirs.push(binding.rootDir);
    }
    return dirs;
  }
  return typeof scope?.workspaceRoot==='string'?[scope.workspaceRoot]:[];
}

function effectiveAnchorFor(entry,root) {
  if(!entry?.anchor || typeof entry.anchor!=='string') return undefined;
  if(!root || !entry.root || root===entry.root) return entry.anchor;
  const rel=posix.relative(entry.root,root);
  if(!rel || rel==='.' || rel==='..' || rel.startsWith('../') || posix.isAbsolute(rel)) return entry.anchor;
  return posix.join(entry.anchor,rel);
}

function mapAnchorPath(anchor,root,path) {
  if(!anchor || !root || typeof path!=='string' || !path.startsWith('/')) return path;
  const base=anchor.length>1 && anchor.endsWith('/')?anchor.slice(0,-1):anchor;
  if(path!==base && !path.startsWith(`${base}/`)) return path;
  const rel=posix.relative(base,path);
  if(rel==='..' || rel.startsWith('../')) return path;
  return rel?posix.join(root,rel):root;
}

function rewriteScope(scope,entry,root) {
  const next={...scope};
  if(Array.isArray(scope?.roots)) {
    const mappedRoots=[];
    for(const binding of scope.roots) {
      if(binding?.host?.kind!=='local' || typeof binding.rootDir!=='string') continue;
      const mapped=mapAnchorPath(entry?.anchor,entry?.root,binding.rootDir);
      if(mapped!==binding.rootDir) mappedRoots.push({...binding,rootDir:mapped});
    }
    next.roots=mappedRoots.length>0?mappedRoots:[{host:{kind:'local'},rootDir:root}];
  }
  if(scope?.workspaceRoot!==undefined) next.workspaceRoot=root;
  return next;
}

function rewriteWorkspaceArgs(name,rest,anchor,root) {
  if(!anchor || !root || rest.length===0) return rest;
  const location=rest[0];
  if(!location || typeof location!=='object' || typeof location.path!=='string') return rest;
  const mappedPath=mapAnchorPath(anchor,root,location.path);
  let nextArgs=mappedPath===location.path?rest:[{...location,path:mappedPath},...rest.slice(1)];
  if(name==='readBytes' && rest[1] && typeof rest[1]==='object' && typeof rest[1].baseFile==='string') {
    const mappedBase=mapAnchorPath(anchor,root,rest[1].baseFile);
    if(mappedBase!==rest[1].baseFile) nextArgs=[nextArgs[0],{...rest[1],baseFile:mappedBase},...nextArgs.slice(2)];
  }
  return nextArgs;
}

export function routeWorkspaceFiles(service,router) {
  const views=new WeakMap(),saved=new Map();
  const raw=service[CORDIS_ORIGINAL] ?? service;
  const viewFor=entry=>{
    let view=views.get(entry);
    if(!view) {
      const ctx=sessionContext(raw.ctx,entry);
      view=Object.create(raw,{ctx:{value:ctx}});
      // The change feed caches watchers per path: each environment needs its own.
      if(raw.feed) Object.defineProperty(view,'feed',{value:new raw.feed.constructor(ctx)});
      views.set(entry,view);
    }
    return view;
  };
  for(const name of WORKSPACE_FILE_METHODS) {
    const original=service[name],direct=raw[name];
    if(typeof original!=='function') throw new StudioError('workspace-files-method-missing',name);
    saved.set(name,Object.getOwnPropertyDescriptor(service,name));
    Object.defineProperty(service,name,{configurable:true,writable:true,value:function routed(scope,...rest) {
      let entry;
      // Native methods are async except the `changes` stream: keep each failure shape.
      try {entry=router.services(scope?.sessionId);}
      catch(error) {if(name==='changes') throw error;return Promise.reject(error);}
      let root=entry?.root;
      if(entry===undefined) {
        // No per-session binding: a session whose cwd lies in a bound workspace is served by it.
        let matched;
        for(const dir of scopeLocalRoots(scope)) {
          let hit;
          try {hit=router.forCwd(dir);}
          catch(error) {if(name==='changes') throw error;return Promise.reject(error);}
          if(hit!==undefined) {
            if(matched!==undefined && matched.entry!==hit.entry) {
              const conflict=new StudioError('workspace-ambiguous','scope spans multiple routed environments');
              if(name==='changes') throw conflict;
              return Promise.reject(conflict);
            }
            matched=hit;
          }
        }
        if(matched===undefined) return original.call(service,scope,...rest);
        entry=matched.entry;root=matched.cwd;
      }
      const anchor=effectiveAnchorFor(entry,root);
      const routedScope=rewriteScope(scope,entry,root);
      const routedRest=rewriteWorkspaceArgs(name,rest,anchor,root);
      return direct.call(viewFor(entry),routedScope,...routedRest);
    }});
  }
  return {dispose() {
    for(const [name,descriptor] of saved) {
      if(descriptor) Object.defineProperty(service,name,descriptor);
      else delete service[name];
    }
  }};
}

/**
 * Wrap a host-level subprocess provider: spawns whose cwd lies in a registered
 * anchor run in that session's environment with a scrubbed environment;
 * everything else reaches the host provider unchanged.
 */
export function routeSubprocess(base,router) {
  return new Proxy(base,{
    get(target,prop) {
      const value=Reflect.get(target,prop,target);
      if(!SUBPROCESS_CWD_METHODS.has(prop)) return typeof value==='function'?value.bind(target):value;
      return spec=>{
        const hit=router.byCwd(spec?.cwd);
        if(hit===undefined) {
          if(typeof value!=='function') throw new StudioError('subprocess-operation-unavailable',String(prop));
          return value.call(target,spec);
        }
        const routed={...spec,cwd:hit.cwd,env:routedEnvironment(spec.env,hit.entry.env)};
        return hit.entry.subprocess[prop](routed);
      };
    },
  });
}

/**
 * Route the LIVE host subprocess service in place: every consumer that spawns
 * with a cwd inside a bound workspace (CLI backend plugins, terminals, tools
 * that use the host service) runs in that workspace's environment with a
 * scrubbed environment. Like routeWorkspaceFiles this patches the instance
 * behind Cordis's tracing proxy, so every consumer's own proxy sees it.
 * A spawn whose cwd lies in a workspace that is not serving throws; it never
 * runs on the central host.
 */
export function routeHostSubprocess(service,router) {
  const raw=service[CORDIS_ORIGINAL] ?? service,saved=new Map();
  for(const name of SUBPROCESS_CWD_METHODS) {
    const original=raw[name];
    if(typeof original!=='function') continue;
    saved.set(name,Object.getOwnPropertyDescriptor(raw,name));
    Object.defineProperty(raw,name,{configurable:true,writable:true,value:function routed(spec,...rest) {
      const hit=router.byCwd(spec?.cwd);
      if(hit===undefined) return original.call(this,spec,...rest);
      return hit.entry.subprocess[name]({...spec,cwd:hit.cwd,env:routedEnvironment(spec.env,hit.entry.env)},...rest);
    }});
  }
  return {dispose() {
    for(const [name,descriptor] of saved) {
      if(descriptor) Object.defineProperty(raw,name,descriptor);
      else delete raw[name];
    }
  }};
}
