// Git on a workspace's host: the Git service's `run`, over the environment's subprocess.
import {StudioError} from '../store.mjs';
import {GitService} from './git-service.mjs';

export const GIT_TIMEOUT_MS=60000;

/** A `run` for GitService that starts each git command on the host, collected and bounded, with a time limit. */
export function hostRunner(subprocess,{timeoutMs:defaultTimeoutMs=GIT_TIMEOUT_MS,graceMs=2000}={}) {
  return async(argv,{cwd,env,maxBytes,signal,timeoutMs:commandTimeoutMs}) => {
    const timeoutMs=commandTimeoutMs ?? defaultTimeoutMs;
    const limit=AbortSignal.timeout(timeoutMs);
    const combined=signal?AbortSignal.any([signal,limit]):limit;
    combined.throwIfAborted();
    let handle;
    try {
      handle=subprocess.spawn({argv,cwd,stdio:{stdin:'ignore',stdout:{maxBytes},stderr:{maxBytes:16384}},graceMs,env,signal:combined});
    } catch(error) {
      throw new StudioError('git-unavailable',`could not start git on the host: ${error?.message ?? error}`);
    }
    let outcome;
    try {outcome=await handle.done;}
    catch(error) {
      if(limit.aborted) throw new StudioError('git-timeout',`git took longer than ${Math.round(timeoutMs/1000)} seconds`);
      combined.throwIfAborted();
      throw new StudioError('git-unavailable',`git could not run on the host: ${error?.message ?? error}`);
    }
    if(limit.aborted) throw new StudioError('git-timeout',`git took longer than ${Math.round(timeoutMs/1000)} seconds`);
    const out=handle.collected.stdout?.readFrom(0),err=handle.collected.stderr?.readFrom(0);
    return {exitCode:outcome.exitCode ?? -1,stdout:out?.text ?? '',stderr:err?.text ?? '',truncated:out?.lossy===true};
  };
}

/** One GitService per serving workspace environment: its write queue lives as long as the connection does. */
export class WorkspaceGit {
  constructor(router) {this.router=router;this.services=new Map();}
  /** The service for a workspace anchor; throws (fail closed) while the workspace is not serving. */
  for(anchor) {
    const entry=this.router.serving(anchor);
    const known=this.services.get(anchor);
    if(known?.key===entry.key && known.entry===entry) return known.service;
    const sandbox=entry.isolation==='docker-sandbox';
    // Sandbox workspaces strictly restrict network git to http:https (via Egress Gateway);
    // bare-host workspaces keep NETWORK_ENV (ssh:https:file) because scripts/dev/sidebar-bridge.test.mjs tests bare-host sync against a local bare remote.
    const service=new GitService({run:hostRunner(entry.subprocess),root:entry.root,git:entry.executables?.git ?? 'git',sandbox,protocols:sandbox?'http:https':undefined});
    this.services.set(anchor,{key:entry.key,entry,service});
    return service;
  }
  forget(anchor) {this.services.delete(anchor);}
}
