import { StudioError, requireThat } from '../store.mjs';
import {nativeTerminalAllocation} from './agent-terminal.mjs';

// Explicit reviewed allowlist. Unknown methods fail closed, including future stock methods.
const GLOBAL_READS = new Set([
  'session/list','session/search','session/control','session/modelCatalog','session/canOpenWorkspacePath',
  'workspace/follow','settings/describe','pluginInventory/list','pluginManager/list',
  'commands/list','agentPresets/list','account/status','credentials/describe',
  'remoteAccess/follow','permissionPresets/catalog','llm/listProviders','llm/listConfigurableProviders',
  'dynamicCordisRunner/inventory','dynamicCordisRunner/syncInspectManifest',
]);
const SESSION_READS = new Set(['session/page','session/follow','session/projections','session/cancel']);
const WORKSPACE_METADATA = new Set(['workspace/rename','workspace/insertBefore','workspace/insertSessionBefore',
  'workspace/archiveSession','workspace/unarchiveSession','workspace/pinSession','workspace/unpinSession']);

// Sidebar file-tree and read failures read as sentences in the GUI action
// strip; the wire code stays stable for tooling and the smoke assertions.
// Keys are the codes the read worker (remote-read.py ValueError) and the
// bound/local providers actually produce; OSError type names surface as-is
// and get sentences here too.
const SIDEBAR_GIT_MESSAGES={
 'not-a-repository':'This folder is not inside a Git repository',
 'git-command-failed':'Git could not complete the operation',
 'read-deadline':'The read timed out — try again',
 'read-concurrency-limit':'Too many reads are running for this session — try again in a moment',
 'symlink-unsupported':'Symbolic links are not followed by file and Git reads',
 'not-directory':'The path is not a directory',
 'linked-git-dir-unsupported':'Linked worktrees are not supported here — open the repository root',
 'linked-git-metadata-unsupported':'Linked worktree metadata is not supported here',
 'git-alternates-unsupported':'Repositories with alternates are not supported here',
 'git-config-unsupported':'This Git configuration is not supported here',
 'unborn':'The repository has no commits yet',
 'unborn-head-diff-unavailable':'The repository has no commits yet — nothing to diff',
 'repository-changed':'The repository changed during the read — try again',
 'git-output-limit':'The result exceeds the display limit',
 'git-entry-limit':'The result exceeds the display limit',
 'FileNotFoundError':'The repository or path no longer exists',
 'PermissionError':'Permission denied inside this workspace',
 'UnicodeDecodeError':'The repository contains non-UTF-8 data',
};
const SIDEBAR_FILE_MESSAGES={
 'conflict':'The file changed on disk since it was opened — reload it and reapply your edit',
 'file-exists':'A file with that name already exists',
 'E_EXISTS':'A file or folder with that name already exists',
 'E_NOT_FOUND':'That file or folder no longer exists',
 'invalid-name':'That name contains characters that are not allowed',
 'invalid-path':'That path is not valid inside this workspace',
 'path-outside-binding':'That path is outside this workspace',
 'E_PERMISSION_DENIED':'This workspace is read-only',
 'not-text':'Only UTF-8 text files can be opened in this editor',
 'file-too-large':'The file exceeds the editor size limit',
 'version-baseline-unavailable':'This file changed twice under one timestamp, so its edit baseline is ambiguous — modify it outside the editor once (or reopen it after any external change), then edit again',
 'E_UNSUPPORTED':'The workspace helper does not support this operation',
 'E_METHOD_NOT_FOUND':'This operation is not supported by the workspace helper',
 'directory-limit':'The directory exceeds the 1000-entry display limit — showing the first 1000 entries',
 'reserved-path':'This file is a binding ownership marker and cannot be modified',
 'E_RESERVED':'This file is a binding ownership marker and cannot be modified',
 'invalid-offset':'The requested position is outside the file',
 'file-changed-during-range':'The file changed during the read — reopen it and try again',
 'not-a-repository':'This folder is not inside a Git repository',
 'read-deadline':'The read timed out — try again',
 'read-concurrency-limit':'Too many reads are running for this session — try again in a moment',
 'read-worker-failed':'The read could not be completed — try again',
 'read-cleanup-unconfirmed':'The read finished but its cleanup is unconfirmed',
 'FileNotFoundError':'That file or folder no longer exists',
 'PermissionError':'Permission denied inside this workspace',
 'UnicodeDecodeError':'The file contains data that is not valid UTF-8 text',
};

export async function guardGateway(ctx, request, descriptor, args, RemoteError) {
  const endpoint = `${descriptor.namespace}/${descriptor.method}`;
  const studio = ctx.get('agentStudio');
  const deny = code => {
    studio?.store.audit(studio.store.principal,'stock.denied',endpoint,'denied',{ code, mode: descriptor.mode });
    throw new RemoteError(`agent-studio/${code}`, `D01 preview: ${endpoint} is not enabled`, {});
  };
  if (!studio) deny('not-ready');
  if (request.peer.principal.kind !== 'owner') deny('unauthorized');
  const principal = studio.principal(request.peer);
  if (GLOBAL_READS.has(endpoint)) return;
  // The chat surface renders error.message verbatim — StudioError carries the
  // raw code as its message. Map the frequent model/tool failures to sentences.
  const MODEL_MESSAGES={
   'model-credential-unconfigured':'Add an API key for this model in credentials settings.',
   'model-turn-active':'A turn is already running in this session — stop it first.',
   'model-revision-changed':'Model configuration changed mid-turn — send the request again.',
   'model-settings-drift':'Model configuration changed mid-turn — send the request again.',
   'model-route-unregistered':'This model is no longer registered — pick another model.',
   'control-not-delivered':'Your approval could not reach the running turn; it was cancelled.',
   'outcome-unknown':'The write may have started before the failure — check the file before retrying.',
  };
  const nativeError=error=>{const code=error.code??'model-operation-failed';const mapped=MODEL_MESSAGES[code];throw new RemoteError(`agent-studio/${code}`,mapped??(error instanceof StudioError?error.message:'Model operation failed'),{});};
  if(endpoint==='settings/mutate' && args.ns==='llm-pi-ai') return async()=>{
    try {return await studio.models.settingsMutation(principal,args);} catch(error) {nativeError(error);}
  };
  if(endpoint==='credentials/set' || endpoint==='credentials/unset') return async function(...nativeArgs) {
    try {
      requireThat(!studio.store.db.prepare("SELECT 1 FROM model_requests WHERE state IN ('admitting','queued','running')").get(),'model-turn-active');
      requireThat(!studio.store.db.prepare("SELECT 1 FROM acp_tasks WHERE state IN ('starting','running','stopping')").get(),'acp-task-active');
      return await this[descriptor.method](...nativeArgs);
    } catch(error) {nativeError(error);}
  };
  if(['session/selectModel','session/prompt','session/cancel'].includes(endpoint)) {
    const input=args.request??args;
    if(endpoint==='session/cancel') {
      try {
        const session=studio.session(principal,input.sessionId),binding=studio.store.binding(principal,session.binding_id,session.version);
        if(!binding.policy_version.startsWith('d05-model-')) return;
      } catch(error) {return;}
    }
    return async function(...nativeArgs) {
      try {
        const native=()=>this[descriptor.method](...nativeArgs);
        if(descriptor.method==='selectModel') return await studio.models.select(principal,input,native);
        if(descriptor.method==='prompt') return await studio.models.prompt(principal,input,request.signal,native);
        return await studio.models.cancel(principal,input,native);
      } catch(error) {nativeError(error);}
    };
  }
  // This single native UI acknowledgement is not a plugin/configuration editor.
  // No other namespace, path, operation, or value is admitted.
  if (endpoint === 'settings/mutate' && args.ns === 'ui-settings-general' &&
      Array.isArray(args.ops) && args.ops.length === 1 && args.ops[0].op === 'set' &&
      JSON.stringify(args.ops[0].path) === '["welcomeNoticeVersion"]' && args.ops[0].value === '2026-09-28.1') return;
  const input = args.request ?? args;
  if((descriptor.namespace==='workspaceFiles' && ['read','readBytes','stat','list'].includes(descriptor.method)) ||
     (descriptor.namespace==='terminal' && ['environment','shells','list','create','attach','retain','rename','close'].includes(descriptor.method))) {
    const sessionId=args.workspaceFileScopeId??args.agentId??args.sessionId;
    let context;
    try {context=await studio.resolve(principal,{session_id:sessionId});} catch(error) {
      // A session that exists but can no longer dispatch deserves a real
      // sentence in the GUI; only sessions Studio never owned stay 'disabled'
      // (the startup sentinel depends on that exact code).
      if(error instanceof StudioError && ['stale-binding','binding-not-ready','session-not-ready'].includes(error.code)) {
        studio?.store.audit(studio.store.principal,'stock.denied',endpoint,'binding-invalid',{ code:error.code, mode: descriptor.mode });
        throw new RemoteError(`agent-studio/binding-invalid`,
          `This session's binding is no longer dispatchable (${error.code}); reopen the environment to renew it`, {});
      }
      if(descriptor.namespace==='terminal') {
        // First-run terminal dead end: a frozen Retry loop with jargon must
        // point the user at the Environments tab instead. The workspaceFiles
        // startup sentinel still relies on the bare 'disabled' code.
        studio?.store.audit(studio.store.principal,'stock.denied',endpoint,'terminal-no-session',{ code:error.code??'session-not-found', mode: descriptor.mode });
        throw new RemoteError('agent-studio/terminal-no-session',
          'This terminal has no bound session yet — open the Environments tab to discover a workspace and connect, then open the terminal again', {});
      }
      deny('disabled');
    }
    if(!(context.environment.provider==='coder-helper' || context.environment.kind==='local' && context.environment.provider==='local-managed')) deny('disabled');
    try {
      if(descriptor.namespace!=='terminal'||['environment','shells','create'].includes(descriptor.method))
        await studio.check(principal,{session_id:sessionId,operation:descriptor.namespace==='terminal'?'pty.open':'fs.read'});
      if(descriptor.namespace==='terminal') {
        await studio.ensureAgent(principal,sessionId);
        if(descriptor.method==='create') return async function(...nativeArgs) {
          try {return await nativeTerminalAllocation(sessionId,args.request.id,()=>this.create(...nativeArgs));}
          catch(error) {if(error instanceof StudioError) throw new RemoteError(`agent-studio/${error.code}`,error.message,{});throw error;}
        };
        return;
      }
      // Replace the Host service call: never let its ctx.fs touch the anchor.
      return async()=>{
        try {return await studio.files.workspace(principal,descriptor.method,args);}
        catch(error) {throw new RemoteError(`agent-studio/${error.code??'internal'}`,error.message,{});}
      };
    } catch(error) {throw new RemoteError(`agent-studio/${error.code??'internal'}`,error.message,{});}
  }
  if (endpoint === 'session/create') {
    // The original UI reopens even an existing blank through create(). Do not let
    // that path reach stock's cwd/default-directory creator: use our durable binding
    // service for both selection and creation, returning the real native identity.
    if (input.cwd !== undefined || typeof input.workspaceId !== 'string') deny('disabled');
    return async () => {
      try { return await studio.openUiSession(principal,input); }
      catch (error) { throw new RemoteError(`agent-studio/${error.code ?? 'internal'}`,error.message,{}); }
    };
  }
  if (SESSION_READS.has(endpoint)) {
    try {
      if (input.address) requireThat(input.address.kind === 'session','unbound-subagent');
      const session=studio.session(principal,input.sessionId ?? input.address?.sessionId);
      const binding=studio.store.binding(principal,session.binding_id,session.version);
      const environment=studio.store.get('environments','environment_id',binding.environment_id,principal);
      // Native history.follow promotes cold sessions in the background. Publish
      // our bound Agent first so stock preset activation cannot win that race.
      if(environment.provider==='coder-helper' || environment.kind==='local' && environment.provider==='local-managed') await studio.ensureAgent(principal,session.session_id);
    } catch (error) { deny('session-not-owned'); }
    return;
  }
  if (WORKSPACE_METADATA.has(endpoint)) {
    if (input.sessionId !== undefined) {
      try { studio.session(principal,input.sessionId); }
      catch (error) { deny('session-not-owned'); }
    }
    const workspaceId = input.workspaceId ?? input.id;
    if (workspaceId !== undefined && !studio.store.list('project_bindings',principal).some(row => row.workspace_id === workspaceId)) deny('workspace-not-owned');
    return;
  }
  deny('disabled');
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function body(req,raw=false) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length; requireThat(size <= (raw?196608:16384),'body-too-large'); chunks.push(chunk);
  }
  const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
  return raw?text:JSON.parse(text);
}

// Called by the projected original package's host wrapper, never by a root monkey-patch.
export function mountSidebar(ctx, upstream, config) {
  const server = ctx.webServer;
  const scope = ctx.isolate('webServer');
  scope.provide('webServer', {
    register(route) {
      return server.register({ ...route, handler: async (req,res) => {
        const admission = ctx.connection.admit(req);
        if ('rejection' in admission) return json(res,admission.rejection,{ ok: false, error: { code: 'unauthorized' } });
        if (admission.peer.principal.kind !== 'owner') return json(res,403,{ ok: false, error: { code: 'unauthorized' } });
        const path = new URL(req.url,'http://preview.invalid').pathname;
        if (route.path === '/sidebar/bundle') return route.handler(req,res);
        if (path === '/sidebar/api/settings.get' && req.method === 'POST') return route.handler(req,res);
        const studio = ctx.get('agentStudio');
        if(studio && req.method==='POST' && ['git.status','git.diff','git.worktrees','git.diff-head','fs.search','reference.create'].some(method=>path==='/sidebar/api/'+method)) {
          const controller=new AbortController();
          const cancel=()=>{if(!res.writableEnded) controller.abort();};res.on('close',cancel);
          try {
            const value=await studio.reads.sidebar(studio.principal(admission.peer),path.slice('/sidebar/api/'.length),await body(req),controller.signal);
            if(!controller.signal.aborted) return json(res,200,{ok:true,value});
          } catch(error) {
            const raw=error.code??'read-failed';
            const msg=SIDEBAR_GIT_MESSAGES[raw]??SIDEBAR_FILE_MESSAGES[raw]??raw;
            if(!controller.signal.aborted) return json(res,409,{ok:false,error:{code:raw,message:msg}});
          } finally {res.off('close',cancel);}
          return;
        }
        if(studio && req.method==='POST' && ['/sidebar/api/fs.tree','/sidebar/api/fs.trees','/sidebar/api/fs.read','/sidebar/api/fs.createFile','/sidebar/api/fs.mkdir','/sidebar/api/fs.readPage','/sidebar/api/fs.rename','/sidebar/api/fs.remove','/sidebar/write'].includes(path)) {
          // Client-gone aborts propagate like the git/search group: a closed
          // panel must not keep driving sequential fs.trees listings.
          const controller=new AbortController();
          const cancel=()=>{if(!res.writableEnded) controller.abort();};res.on('close',cancel);
          try {
            const principal=studio.principal(admission.peer),write=path==='/sidebar/write';
            const input=write?Object.fromEntries(new URL(req.url,'http://preview.invalid').searchParams):await body(req);
            if(write && input.expectedMtimeMs!==undefined) input.expectedMtimeMs=Number(input.expectedMtimeMs);
            if(write && input.version!==undefined) input.version=Number(input.version);
            if(input.offset!==undefined) input.offset=Number(input.offset);
            const value=await studio.files.sidebar(principal,write?'fs.write':path.slice('/sidebar/api/'.length),input,write?await body(req,true):undefined,controller.signal);
            if(!controller.signal.aborted) return json(res,200,{ok:true,value});
          } catch(error) {
            const code=error.code==='E_STALE_VERSION'?'conflict':error.code??'invalid-input';
            if(!controller.signal.aborted) return json(res,409,{ok:false,error:{code,message:SIDEBAR_FILE_MESSAGES[code]??code}});
          } finally {res.off('close',cancel);}
          return;
        }
        if (studio && req.method === 'POST' && ['/sidebar/api/session.phase','/sidebar/api/session.cwd'].includes(path)) {
          try {
            const input = await body(req);
            const principal = studio.principal(admission.peer);
            const session = studio.session(principal,input.sessionId);
            const binding = studio.store.binding(principal,session.binding_id,session.version);
            if (path.endsWith('session.cwd')) return json(res,200,{ ok: true, value: { sessionId: session.session_id, cwd: binding.target_root, root: binding.target_root, parent: null } });
            const native = (await studio.readSession(principal,session.session_id)).native;
            requireThat(native,'native-session-missing');
            return json(res,200,{ ok: true, value: { blank: !native.inspection.events.some(e => ['user/message','assistant/message'].includes(e.type)) } });
          } catch (error) { return json(res,400,{ ok: false, error: { code: error.code ?? 'invalid-input', message: 'Session metadata unavailable' } }); }
        }
        studio?.store.audit(studio.store.principal,'sidebar.denied',path,'denied');
        return json(res,409,{ ok: false, error: { code: 'agent-studio/provider-unavailable', message: 'Bound preview: this operation is disabled (Git writes/history, session-change history, uploads, generation and local openers are not enabled)' } });
      } });
    },
    registerUpgrade(route) {
      return server.registerUpgrade({ ...route, handler(req,socket,head) {
        const admission = ctx.connection.admit(req);
        const studio = ctx.get('agentStudio');
        if (!('rejection' in admission) && admission.peer.principal.kind==='owner' && route.path==='/sidebar/ws/fs-watch') {
          void studio.watch.upgrade(studio.principal(admission.peer),req,socket,head).catch(error=>{
            studio.store.audit(studio.store.principal,'watch.denied',route.path,'denied',{code:error.code??'watch-error'});
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          });
          return;
        }
        if (!('rejection' in admission) && admission.peer.principal.kind === 'owner' && route.path === '/sidebar/ws/agent-opens') {
          try {
            studio.session(studio.principal(admission.peer),new URL(req.url,'http://preview.invalid').searchParams.get('sessionId'));
            return route.handler(req,socket,head); // UI notification registry only; no project filesystem or generation.
          } catch (error) { studio?.store.audit(studio.store.principal,'sidebar.metadata-denied',route.path,'denied'); }
        }
        const status = 'rejection' in admission ? admission.rejection : 403;
        studio?.store.audit(studio.store.principal,'sidebar.upgrade-denied',route.path,'denied');
        socket.end(`HTTP/1.1 ${status} Forbidden\r\nConnection: close\r\n\r\n`);
      } });
    },
  });
  upstream.apply(scope,config);
}
