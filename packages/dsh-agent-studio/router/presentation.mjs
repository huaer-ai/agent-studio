// What the model sees of a workspace session: host paths, not the central anchor.
//
// The anchor is the session's canonical namespace (header cwd, working-directory
// state, subagent cwd inheritance, the UI's file links), so it stays inside dsh.
// Only model-bound text is translated, in one direction: anchor -> host root.
// That is purely presentation, never a security boundary: inside an act every
// path, host-absolute ones included, already reaches the host environment.
//
//  - the assembled system prompt (working directory, sandbox policy, ...);
//  - the text blocks of tool results (`<path>` lines, `cd` replies, errors).
//
// Result `meta`/`value` stay in anchor form: they feed dsh's own UI, whose file
// links resolve through the routed workspaceFiles service by anchor.
//
// One tool argument needs the opposite care. `subagent.cwd` becomes the child
// session's immutable cwd, the only identity a workspace is known by, so a host
// path there would create a session that no anchor identifies and that would run
// on the central machine. It is refused with a pointer to a workspace-relative path.
import {posix} from 'node:path';
import {actOf} from './agent-act.mjs';

/** Tools whose argument becomes a new session's immutable cwd. */
export const SESSION_CWD_ARGUMENTS=Object.freeze({subagent:'cwd'});

/** Replace every spelling of the anchor with the host root, in a string only. */
export function presentText(text,anchor,root) {
  if(typeof text!=='string' || root===undefined || !text.includes(anchor)) return text;
  return text.split(anchor).join(root);
}

function rootOf(router,agent) {
  const act=actOf(router,agent);
  if(act===undefined) return undefined;
  const root=router.locate(agent.session.header.cwd)?.root;
  return root===undefined?undefined:{anchor:act.anchor,root};
}

const mapEntries=(entries,anchor,root)=>Array.isArray(entries)
  ?entries.map(entry=>typeof entry?.text==='string'?{...entry,text:presentText(entry.text,anchor,root)}:entry)
  :entries;

/** Register the presentation listeners; they dispose with the calling plugin. */
export function routePresentation(ctx,router) {
  // Outermost, so the native working-directory listener has already written its text.
  ctx.on('system-prompt/assemble',async(assembly,context,next)=>{
    const result=await next();
    const hit=context?.agent===undefined?undefined:rootOf(router,context.agent);
    if(hit===undefined) return result;
    return {...result,sections:mapEntries(result.sections,hit.anchor,hit.root),contexts:mapEntries(result.contexts,hit.anchor,hit.root)};
  },{prepend:true});

  ctx.on('tools/post-execute',async(exec,result,next)=>{
    const decision=await next();
    const hit=exec.agent===undefined?undefined:rootOf(router,exec.agent);
    // A replaced `value` projection or a block carries its own rendering; only text content is presented here.
    if(hit===undefined || decision.kind!=='accept' || decision.value!==undefined) return decision;
    const content=decision.content ?? result.content;
    if(!Array.isArray(content) || !content.some(block=>block?.type==='text' && block.text.includes(hit.anchor))) return decision;
    return {...decision,content:content.map(block=>block?.type==='text'?{...block,text:presentText(block.text,hit.anchor,hit.root)}:block)};
  });

  ctx.on('tools/pre-execute',async(exec,next)=>{
    const decision=await next();
    const argument=SESSION_CWD_ARGUMENTS[exec.name];
    if(argument===undefined || decision.kind!=='allow' || exec.agent===undefined) return decision;
    const act=actOf(router,exec.agent);
    const value=exec.arguments?.[argument];
    if(act===undefined || typeof value!=='string' || !value.startsWith('/')) return decision;
    const normalized=posix.normalize(value);
    if(normalized===act.anchor || normalized.startsWith(`${act.anchor}/`)) return decision;
    return {kind:'deny',reason:`${exec.name}: ${argument} must be a path relative to the workspace (or omitted); an absolute host path cannot identify a workspace session`};
  });
}
