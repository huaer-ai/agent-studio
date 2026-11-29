// Agent-level routing: native tools and the terminal of a workspace session run
// in the workspace's host environment.
//
// The services below are dsh's host-level providers (fs, sandbox, sandboxPolicy,
// subprocess). Native tools reach them with no session identity, so each call
// reads the current act (./agent-act.mjs):
//
//  - inside an act, every call goes to the workspace's environment, whatever
//    the path looks like. An absolute host path the model copied from `pwd`
//    therefore reaches the host and can never fall through to the central
//    machine. A workspace that is not serving throws (fail closed);
//  - outside an act, the original provider runs unchanged, so central
//    sessions and every other consumer behave exactly as before.
//
// The anchor stays the session's canonical namespace: `workingDirectory`,
// subagent cwd inheritance and the session log keep anchor paths, and only the
// call into the environment translates anchor -> host root. What the model SEES
// is a presentation concern handled separately (docs/07-design-review.md).
import {posix} from 'node:path';
import {StudioError} from '../store.mjs';
import {actOf,currentAct,runAsAct} from './agent-act.mjs';
import {routedEnvironment} from './session-router.mjs';

// Cordis hands out tracing proxies; methods are patched on the instance behind them.
const CORDIS_ORIGINAL=Symbol.for('cordis.original');
const raw=service=>service[CORDIS_ORIGINAL] ?? service;

// fs contract methods that take an opaque environment target (nothing to translate).
const FS_FORWARDED=['stat','readText','streamText','readBytes','readByteRange','listDir','writeText','editText','patchText','deleteFile','moveFile','watch','contains','fileUrl','processPathFromHostPath'];
const FS_SYNC=new Set(['contains','fileUrl','processPathFromHostPath','processPath']);
const SUBPROCESS_METHODS=['spawn','spawnTerminal','terminalEnvironment','resolveExecutable'];

const under=(base,path)=>path===base || path.startsWith(base.endsWith('/')?base:base+'/');

/** anchor -> environment root for paths inside the anchor; anything else (relative or host-absolute) is unchanged. */
export function toEnvironmentPath(act,entry,path) {
  if(typeof path!=='string' || !path.startsWith('/') || !under(act.anchor,path)) return path;
  const relative=posix.relative(act.anchor,path);
  return relative?posix.join(entry.root,relative):entry.root;
}
/** environment root -> anchor, so state and sessions keep one canonical namespace; outside the root stays a host path. */
export function toAnchorPath(act,entry,path) {
  if(typeof path!=='string' || !path.startsWith('/') || !under(entry.root,path)) return path;
  const relative=posix.relative(entry.root,path);
  return relative?posix.join(act.anchor,relative):act.anchor;
}

/** The environment serving the running act, or undefined outside one. Throws while the workspace is not serving. */
function serving(router) {
  const act=currentAct();
  return act===undefined?undefined:{act,entry:router.serving(act.anchor)};
}

function patchMethods(service,names,wrap) {
  const target=raw(service),saved=new Map();
  for(const name of names) {
    const original=target[name];
    if(typeof original!=='function') continue;
    saved.set(name,Object.getOwnPropertyDescriptor(target,name));
    Object.defineProperty(target,name,{configurable:true,writable:true,value:wrap(name,original)});
  }
  return {dispose() {
    for(const [name,descriptor] of saved) {
      if(descriptor) Object.defineProperty(target,name,descriptor);
      else delete target[name];
    }
  }};
}

/** Run a call that may throw synchronously (fail closed) with the failure shape of its contract. */
const guarded=(sync,call)=>{
  if(sync) return call();
  try {return call();} catch(error) {return Promise.reject(error);}
};

/**
 * Route the host `fs`, `sandbox`, `sandboxPolicy` and `subprocess` services for
 * workspace agents. Apply after routeHostSubprocess so the act layer is outermost.
 */
export function routeAgentServices({fs,sandbox,sandboxPolicy,subprocess},router) {
  const parts=[];
  if(fs) {
    parts.push(patchMethods(fs,['resolve','lstat'],(name,original)=>function routed(path,options,...rest) {
      return guarded(false,()=>{
        const hit=serving(router);
        if(hit===undefined) return original.call(this,path,options,...rest);
        const {act,entry}=hit;
        const mapped=options?.cwd===undefined?options:{...options,cwd:toEnvironmentPath(act,entry,options.cwd)};
        return entry.fs[name](toEnvironmentPath(act,entry,path),mapped,...rest);
      });
    }));
    parts.push(patchMethods(fs,['processPath'],(name,original)=>function routed(target,...rest) {
      const hit=serving(router);
      if(hit===undefined) return original.call(this,target,...rest);
      return toAnchorPath(hit.act,hit.entry,hit.entry.fs.processPath(target,...rest));
    }));
    parts.push(patchMethods(fs,FS_FORWARDED,(name,original)=>function routed(...args) {
      return guarded(FS_SYNC.has(name),()=>{
        const hit=serving(router);
        if(hit===undefined) return original.apply(this,args);
        if(typeof hit.entry.fs[name]!=='function') throw new StudioError('agent-fs-operation-unavailable',name);
        return hit.entry.fs[name](...args);
      });
    }));
  }
  if(sandbox) {
    parts.push(patchMethods(sandbox,['confine'],(name,original)=>function routed(argv,policy,signal) {
      return guarded(false,()=>{
        const hit=serving(router);
        if(hit===undefined) return original.call(this,argv,policy,signal);
        // The central sandbox never wraps a command that runs on another machine.
        if(typeof hit.entry.sandbox?.confine!=='function') throw new StudioError('remote-sandbox-unavailable');
        return hit.entry.sandbox.confine(argv,policy,signal);
      });
    }));
  }
  if(sandboxPolicy) {
    parts.push(patchMethods(sandboxPolicy,['resolve'],(name,original)=>function routed(request,...rest) {
      const policy=original.call(this,request,...rest);
      const hit=router.locate(request?.session?.header?.cwd);
      if(hit===undefined) return policy;
      // The workspace-write boundary is the project on the host, never the central anchor
      // or the central deployment's extra writable roots.
      if(hit.root===undefined) throw new StudioError('environment-connecting');
      return Object.freeze({...policy,workspaceRoot:hit.root,additionalWritableRoots:undefined});
    }));
  }
  if(subprocess) {
    parts.push(patchMethods(subprocess,SUBPROCESS_METHODS,(name,original)=>function routed(spec,...rest) {
      const hit=serving(router);
      if(hit===undefined) return original.call(this,spec,...rest);
      const {act,entry}=hit;
      const target=entry.subprocess;
      if(name==='terminalEnvironment' || name==='resolveExecutable') return guarded(false,()=>target[name](spec,...rest));
      return target[name]({...spec,cwd:toEnvironmentPath(act,entry,spec?.cwd),env:routedEnvironment(spec?.env,entry.env)},...rest);
    }));
  }
  return {dispose() {for(const part of parts.reverse()) part.dispose();}};
}

/**
 * Working-directory operations name their agent, so they enter that agent's own
 * act (or none): the native bodies then resolve its directory in the right world
 * even when called outside a tool call (prompt assembly) or from another agent's
 * tool call (a subagent being given its directory). A `cd` leaving the workspace
 * root is refused: the session would then carry a path no anchor identifies.
 */
export function routeWorkingDirectory(service,router) {
  return patchMethods(service,['ensure','set'],(name,original)=>function routed(agent,...rest) {
    const act=actOf(router,agent);
    if(act===undefined) return runAsAct(undefined,()=>original.call(this,agent,...rest));
    if(name==='ensure') return runAsAct(act,()=>original.call(this,agent,...rest));
    const [path,signal]=rest;
    return runAsAct(act,async()=>{
      const hit=serving(router);
      const target=await hit.entry.fs.resolve(toEnvironmentPath(hit.act,hit.entry,path),{cwd:toEnvironmentPath(hit.act,hit.entry,this.get(agent.session)),signal});
      // Compare normalized paths: containment must not depend on how the provider spells `..`.
      if(!under(hit.entry.root,posix.normalize(hit.entry.fs.processPath(target)))) throw new StudioError('working-directory-outside-workspace');
      return original.call(this,agent,...rest);
    });
  });
}

/** Methods of a host controller that take the acting agent as their first argument run as that agent. */
export function routeAgentEntryPoints(controller,router) {
  const target=raw(controller),names=new Set();
  for(let object=target;object!==null && object!==Object.prototype;object=Object.getPrototypeOf(object)) {
    for(const name of Object.getOwnPropertyNames(object)) {
      if(name==='constructor' || name.startsWith('_')) continue;
      const descriptor=Object.getOwnPropertyDescriptor(object,name);
      if(typeof descriptor?.value==='function') names.add(name);
    }
  }
  return patchMethods(controller,[...names],(name,original)=>function routed(first,...rest) {
    if(first?.session?.header===undefined || typeof first?.ctx!=='object') return original.call(this,first,...rest);
    return runAsAct(actOf(router,first),()=>original.call(this,first,...rest));
  });
}

/** Every tool call of a workspace agent runs as that agent; every other agent's call clears any inherited act. */
export function routeToolCalls(ctx,router) {
  return ctx.on('tools/execute',(exec,next)=>runAsAct(actOf(router,exec.agent),next));
}
