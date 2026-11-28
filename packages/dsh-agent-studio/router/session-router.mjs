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

export const WORKSPACE_FILE_METHODS=Object.freeze(['read','readBytes','stat','list','search','changes']);
export const ROUTED_ENV_ALLOWLIST=Object.freeze(['LANG','LC_ALL','LC_CTYPE','TERM','COLORTERM']);
const SUBPROCESS_CWD_METHODS=new Set(['spawn','spawnTerminal']);
// Central executables that native consumers pass by absolute path but that do
// not exist in another execution world. dsh's search resolves the packaged
// ripgrep (@vscode/ripgrep) on the central host and sends it as argv[0].
const PACKAGED_RIPGREP=/\/@vscode\/ripgrep[^/]*\/bin\/rg$/;

/** Map central-only absolute executables to the environment's own (resolved on its PATH). */
export function environmentArgv(argv,executables={rg:'rg'}) {
  if(!Array.isArray(argv) || typeof argv[0]!=='string') return argv;
  if(PACKAGED_RIPGREP.test(argv[0]) && executables.rg) return [executables.rg,...argv.slice(1)];
  return argv;
}

/** Wrap an environment's subprocess provider so central-only executables are remapped. */
export function environmentSubprocess(subprocess,executables) {
  return new Proxy(subprocess,{
    get(target,prop) {
      const value=Reflect.get(target,prop,target);
      if(typeof value!=='function') return value;
      if(!SUBPROCESS_CWD_METHODS.has(prop)) return value.bind(target);
      return spec=>value.call(target,{...spec,argv:environmentArgv(spec?.argv,executables)});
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
  constructor() {this.sessions=new Map();this.anchors=new Map();}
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
    this.unbind(sessionId);
    // Non-local environments get central-only executables remapped (entry.local opts out).
    const subprocess=entry.local?entry.subprocess:environmentSubprocess(entry.subprocess,entry.executables);
    // Remote environments get round-trip reduction unless explicitly disabled.
    const fs=entry.local || entry.accelerate===false?entry.fs:accelerateFs(entry.fs,entry.acceleration);
    const value=Object.freeze({...entry,fs,subprocess,root,anchor,env:Object.freeze({...(entry.env??{})}),sessionId});
    this.sessions.set(sessionId,value);
    if(anchor!==undefined) this.anchors.set(anchor,sessionId);
    return value;
  }
  /** Mark a known session as currently unserviceable: calls fail with `code`, never fall back. */
  suspend(sessionId,code='environment-unavailable') {
    const current=this.sessions.get(sessionId);
    this.sessions.set(sessionId,Object.freeze({unavailable:code,anchor:current?.anchor,sessionId}));
  }
  unbind(sessionId) {
    const current=this.sessions.get(sessionId);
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
      if(path==='/') return undefined;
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
 * are reused unchanged: only `ctx.fs`, `ctx.get('subprocess')` and the scope's
 * workspaceRoot are swapped for the session's environment.
 */
export function routeWorkspaceFiles(service,router) {
  const views=new WeakMap(),saved=new Map();
  const viewFor=entry=>{
    let view=views.get(entry);
    if(!view) {
      const ctx=sessionContext(service.ctx,entry);
      view=Object.create(service,{ctx:{value:ctx}});
      // The change feed caches watchers per path: each environment needs its own.
      if(service.feed) Object.defineProperty(view,'feed',{value:new service.feed.constructor(ctx)});
      views.set(entry,view);
    }
    return view;
  };
  for(const name of WORKSPACE_FILE_METHODS) {
    const original=service[name];
    if(typeof original!=='function') throw new StudioError('workspace-files-method-missing',name);
    saved.set(name,Object.getOwnPropertyDescriptor(service,name));
    Object.defineProperty(service,name,{configurable:true,writable:true,value:function routed(scope,...rest) {
      let entry;
      // Native methods are async except the `changes` stream: keep each failure shape.
      try {entry=router.services(scope?.sessionId);}
      catch(error) {if(name==='changes') throw error;return Promise.reject(error);}
      if(entry===undefined) return original.call(service,scope,...rest);
      return original.call(viewFor(entry),{...scope,workspaceRoot:entry.root},...rest);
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
