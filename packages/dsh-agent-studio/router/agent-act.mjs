// Which workspace agent is acting right now, and how strictly.
//
// dsh mounts model tools once per preset, so a tool's `ctx` identifies the
// preset, never the agent: `ctx.fs`, `ctx.shell` and `ctx.subprocess` calls
// carry no session identity (verified in a real dsh, docs/07-design-review.md).
// Two identities are available instead, and an act uses both:
//
//  - an explicit act, entered where dsh names the agent: tool dispatch, the
//    terminal controller, working-directory operations;
//  - dsh's own initiator, `ctx.agents.currentInitiator()`: the agent whose loop
//    the running async chain belongs to. It covers everything the loop does on
//    its own behalf (project instructions, skill discovery, prompt assembly,
//    file references) without a hook per feature.
//
// An act is `{agent, anchor, strict}`. The anchor comes from the session's
// immutable header cwd, an out-of-band registered identity, never from a guess
// about a path's shape. `strict` marks a model-driven call: everything it
// touches is the host's, including paths the model typed. A non-strict act (the
// loop working for itself) additionally keeps the central user's own roots
// (dsh home, agents home) on the central machine, because global instructions
// and user skills live there.
//
// Entering with no act clears it explicitly, so a central agent started inside
// a workspace agent's tool call never inherits its parent's world.
import {AsyncLocalStorage} from 'node:async_hooks';

const NONE=Symbol('agent-studio.no-act');

/** Act of an agent whose session lives in a registered workspace (served or not); undefined for central agents. */
export function actOf(router,agent,{strict=false}={}) {
  const hit=router.locate(agent?.session?.header?.cwd);
  return hit===undefined?undefined:{agent,anchor:hit.anchor,strict};
}

/** Act of a session known only by its cwd (a cold session a request names); there is no live agent in it. */
export function actOfCwd(router,cwd,{strict=false}={}) {
  const hit=router.locate(cwd);
  return hit===undefined?undefined:{agent:undefined,anchor:hit.anchor,strict};
}

/**
 * @param router the SessionRouter that knows the registered workspaces
 * @param initiator () => the agent whose loop the running chain belongs to (ctx.agents.currentInitiator)
 */
export function createActs({router,initiator=()=>undefined}) {
  const storage=new AsyncLocalStorage();
  const loopAgent=()=>{
    try {return initiator();} catch {return undefined;} // the agents service may be unloading
  };
  return {
    of:(agent,options)=>actOf(router,agent,options),
    ofCwd:(cwd,options)=>actOfCwd(router,cwd,options),
    /** The explicit act of this chain, else the act of the agent whose loop it belongs to. */
    current() {
      const explicit=storage.getStore();
      if(explicit===NONE) return undefined;
      return explicit ?? actOf(router,loopAgent());
    },
    /** Run `action` as `act`, or with no act at all when `act` is undefined. */
    run:(act,action)=>storage.run(act ?? NONE,action),
  };
}
