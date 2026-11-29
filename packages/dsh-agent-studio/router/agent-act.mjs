// Which workspace agent is acting right now.
//
// dsh mounts model tools once per preset, so a tool's `ctx` identifies the
// preset, never the agent: `ctx.fs`, `ctx.shell` and `ctx.subprocess` calls
// carry no session identity (verified in a real dsh, docs/07-design-review.md).
// The tool pipeline does know the agent, so the entry points that act for an
// agent (tool dispatch, terminal controller calls, working-directory
// operations) enter an act here and the routed services read it.
//
// An act is `{agent, anchor}`: the workspace anchor comes from the session's
// immutable header cwd, an out-of-band registered identity, never from a
// guess about a path's shape. Entering with `undefined` clears the act, so a
// central agent started inside a workspace agent's tool call (a subagent with
// a central cwd) never inherits its parent's world.
import {AsyncLocalStorage} from 'node:async_hooks';

const storage=new AsyncLocalStorage();

/** The act of the running async chain, or undefined outside any workspace agent. */
export const currentAct=()=>storage.getStore();

/** Run `action` as `act` (or with no act at all when `act` is undefined). */
export const runAsAct=(act,action)=>storage.run(act,action);

/** Act of an agent whose session lives in a registered workspace (served or not); undefined for central agents. */
export function actOf(router,agent) {
  const hit=router.locate(agent?.session?.header?.cwd);
  return hit===undefined?undefined:{agent,anchor:hit.anchor};
}
