// Agent Studio v0.5 plugin: a central dsh that reaches registered machines.
//
//  - host inventory (SSH, verified helper, tags)         → providers/host-provider.mjs
//  - workspaces on hosts (private anchor + router)       → providers/workspace-provider.mjs
//  - native workspaceFiles routed per session            → router/session-router.mjs
//
// It carries no Coder, binding or preview-fence machinery of v0.4 (index.mjs,
// kept for reference until its remaining pieces move). Authentication is
// dsh's own Connection: only the owner peer may call the RPC.
import {mkdirSync,chmodSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store,StudioError,fields,requireThat,text} from './store.mjs';
import {HostProvider} from './providers/host-provider.mjs';
import {WorkspaceProvider} from './providers/workspace-provider.mjs';
import {SessionRouter,routeWorkspaceFiles,routeHostSubprocess} from './router/session-router.mjs';
import {routeAgentServices,routeWorkingDirectory,routeAgentEntryPoints,routeSessionRequests,routeToolCalls} from './router/agent-routing.mjs';
import {routePresentation} from './router/presentation.mjs';
import {createActs} from './router/agent-act.mjs';
import {installShims} from './shims.mjs';
import {WorkspaceGit} from './git/host-git.mjs';
import {WorkspaceTransfers} from './transfer/file-transfer.mjs';
import {installSidebarBridge,SIDEBAR_API} from './sidebar/bridge.mjs';
import {ProfileService,credentialRef,credentialValue} from './profiles/profile-service.mjs';
import {resolveDshHome,resolveAgentsHome} from '@deepseek-ai/dsh-home-paths';

export const name='agent-studio';
// The native services below are the host-level providers every workspace agent's tools reach.
export const inject=['connection','webServer','typertGateway','workspaceFiles','subprocess','workspaceRegistry','sessions','agents',
  'fs','sandbox','sandboxPolicy','workingDirectory'];

/** Absolute host paths of the agent CLIs a person pins for a host; anything else is refused. */
function cliPaths(value) {
  if(value===undefined) return undefined;
  requireThat(value!==null && typeof value==='object' && !Array.isArray(value) && Object.keys(value).every(key=>['claude','codex'].includes(key)),'invalid-executables','executables may only name claude and codex');
  return value;
}
const HOST_REGISTER=['name','alias','tags','node','install_root','source','executables'];

function privateDirectory(path) {mkdirSync(path,{recursive:true,mode:0o700});chmodSync(path,0o700);}

export async function apply(ctx,config={}) {
  const root=config.root ?? process.env.AGENT_STUDIO_ROOT;
  const modules=config.modules ?? process.env.AGENT_STUDIO_SSH_MODULES;
  requireThat(typeof root==='string' && root.startsWith('/'),'studio-root-required','set config.root or AGENT_STUDIO_ROOT to an absolute directory');
  requireThat(typeof modules==='string' && modules.startsWith('/'),'ssh-modules-required','set config.modules or AGENT_STUDIO_SSH_MODULES to the node_modules holding the dsh SSH packages');
  privateDirectory(root);
  const anchorsRoot=join(root,'anchors');privateDirectory(anchorsRoot);
  // Placeholders the Claude Code and Codex plugins can be pointed at (docs/07): the host's own CLI is what runs.
  const shims=installShims(root);
  // Readiness files belong to one run: a stale pair would point launchers at a dead process.
  for(const stale of ['ready.json','login.url']) rmSync(join(root,stale),{force:true});

  const store=new Store(root);
  const hosts=new HostProvider({store,modules,residentSearch:config.residentSearch!==false});
  const router=new SessionRouter();
  // Environment profiles read credential values from dsh's own credential store, which may load after this plugin.
  let credentialProvider;
  const profiles=new ProfileService({store,credentials:()=>credentialProvider});
  ctx.inject(['credentials'],scope=>{
    credentialProvider=scope.credentials;
    // A value changed in dsh's own settings reaches the next backend process without a restart.
    scope.on('credentials/reference-updated',()=>{void profiles.refreshAll().catch(()=>{});});
    scope.effect(()=>()=>{credentialProvider=undefined;});
  });
  const workspaces=new WorkspaceProvider({store,hosts,router,registry:ctx.workspaceRegistry,anchorsRoot,profiles,
    retry:config.retry ?? {minMs:1000,maxMs:30000},watch:config.watch});
  const routing=routeWorkspaceFiles(ctx.workspaceFiles,router),spawning=routeHostSubprocess(ctx.subprocess,router);
  // Native tools and the terminal: agent-level routing sits outermost over the cwd-keyed layers.
  // dsh's own initiator names the agent whose loop is running, so the loop's reads (project
  // instructions, skills, references) are covered without a hook per feature.
  const acts=createActs({router,initiator:()=>ctx.agents.currentInitiator()});
  // The central user's own roots stay central for the loop's reads: global instructions and user skills.
  const centralRoots=[resolveDshHome(config.dshHome),resolveAgentsHome(config.agentsHome),process.env.DSH_BUNDLED_SKILL_DIR,...(config.centralRoots ?? [])].filter(Boolean);
  const agentServices=routeAgentServices({fs:ctx.fs,sandbox:ctx.sandbox,sandboxPolicy:ctx.sandboxPolicy,subprocess:ctx.subprocess},router,acts,{centralRoots});
  const workingDirectory=routeWorkingDirectory(ctx.workingDirectory,router,acts);
  routeToolCalls(ctx,acts);
  routePresentation(ctx,router);
  // The browser terminal is optional (a profile without it has no controller) and may load after this plugin.
  let terminal={dispose() {}};
  ctx.inject(['terminalController'],scope=>{
    terminal=routeAgentEntryPoints(scope.terminalController,acts);
    scope.effect(()=>()=>{terminal.dispose();terminal={dispose() {}};});
  });
  // The skill picker lists a session's skills outside any agent loop (and may name a cold session).
  let skillPicker={dispose() {}};
  ctx.inject(['sessionSkillCatalog','sessionPersistence'],scope=>{
    skillPicker=routeSessionRequests(scope.sessionSkillCatalog,{agents:ctx.agents,persistence:scope.sessionPersistence},acts,['list']);
    scope.effect(()=>()=>{skillPicker.dispose();skillPicker={dispose() {}};});
  });
  // Unload order: routing first (native methods restored), then connections, then the database.
  ctx.effect(()=>async()=>{
    terminal.dispose();workingDirectory.dispose();agentServices.dispose();
    spawning.dispose();routing.dispose();
    await workspaces.dispose();await hosts.dispose();store.close();
  },'agent-studio: routing, connections and database');
  // Every workspace starts closed; environments open in the background.
  const started=await workspaces.reconcile();
  ctx.logger.info('agent-studio: %d workspace(s) reconnecting',started.workspaces);

  const diagnosticSessions=new Map(),diagnosticWatches=new Map();
  const git=new WorkspaceGit(router);
  const transfers=new WorkspaceTransfers(router);
  ctx.effect(()=>()=>transfers.dispose(),'agent-studio: running uploads');
  const workspaceOf=(principal,input)=>workspaces.get(principal,text(input.workspace_id,'workspace_id'));
  // The Git panel's operations: one service per serving workspace, all on the host, all fail closed.
  const gitOf=(principal,input)=>git.for(workspaces.get(principal,text(input.workspace_id,'workspace_id')).anchor_path);
  const withProfile=host=>({...host,profile_id:profiles.assigned(host.host_id)});
  const principalOf=peer=>{requireThat(peer?.principal?.kind==='owner','unauthorized');return store.principal;};

  // The Sidebar (dsh-better-sidebar), when it is installed, shows host workspaces through the routes below instead of the
  // empty anchor directory it would read itself (sidebar/bridge.mjs). Sessions outside host workspaces are untouched.
  ctx.effect(()=>installSidebarBridge({
    webServer:ctx.webServer,
    // The Sidebar's own admission rule, so these routes are exactly as closed as its own.
    admit:req=>{
      const connection=ctx.connection;
      if(typeof connection.requestRejection==='function') return connection.requestRejection(req)===undefined;
      const verdict=connection.admit(req);
      return !(verdict!==null && typeof verdict==='object' && 'rejection' in verdict);
    },
    session:sessionId=>{
      const live=ctx.sessions.get(sessionId);
      const cwd=live===undefined?undefined:(ctx.workingDirectory?.get(live) ?? live.header?.cwd);
      const hit=cwd?router.locate(cwd):undefined;
      const workspace=hit?workspaces.list(store.principal).find(entry=>entry.anchor_path===hit.anchor):undefined;
      return workspace===undefined?undefined:{sessionId,cwd,anchor:hit.anchor,workspace};
    },
    files:anchor=>transfers.for(anchor),
    git:anchor=>git.for(anchor),
    // For push and pull: the token of the host's profile, for the hosts it is meant for.
    credentials:current=>profiles.gitCredentials(current.workspace.host_id),
    // Looked up per request: the Sidebar may load before or after this plugin, or not at all.
    original:()=>ctx.webServer.prefixes?.get(SIDEBAR_API.replace(/\/$/,''))?.handler,
  }),'agent-studio: Sidebar bridge for host workspaces');

  async function dispatch(method,input,signal,principal) {
    switch(method) {
      case 'status': fields(input,[]);return {version:'0.5',principal_id:principal,hosts:hosts.list(principal).length,workspaces:workspaces.list(principal).length};
      case 'host.register': {
        fields(input,HOST_REGISTER,['name','alias']);
        return hosts.register(principal,{name:input.name,alias:input.alias,tags:input.tags,node:input.node,installRoot:input.install_root,source:input.source,executables:cliPaths(input.executables)});
      }
      case 'host.list': fields(input,['tags']);return hosts.list(principal,{tags:input.tags}).map(withProfile);
      case 'host.get': fields(input,['host_id'],['host_id']);return withProfile(hosts.get(principal,text(input.host_id,'host_id')));
      case 'host.select': {
        fields(input,['tags']);
        const selection=await hosts.rank(principal,{tags:input.tags});
        // The record SC-17 asks for: what was chosen, from whom, and the numbers it was chosen by.
        store.audit(principal,'host.select',selection.chosen ?? 'none',selection.chosen?'chosen':selection.reason,
          {tags:selection.tags,candidates:selection.candidates.map(entry=>({host_id:entry.host_id,score:entry.score,workspaces:entry.workspaces})),excluded:selection.excluded.map(entry=>({host_id:entry.host_id,reason:entry.reason}))});
        return selection;
      }
      case 'host.profile': fields(input,['host_id','profile_id'],['host_id','profile_id']);
        return profiles.assign(principal,text(input.host_id,'host_id'),input.profile_id===null?null:text(input.profile_id,'profile_id'));
      // Environment profiles: what the Claude Code and Codex processes on a host get (profiles/profile-service.mjs).
      case 'profile.list': fields(input,[]);return profiles.list(principal);
      case 'profile.get': fields(input,['profile_id','version'],['profile_id']);return profiles.get(principal,text(input.profile_id,'profile_id'),{version:input.version});
      case 'profile.versions': fields(input,['profile_id'],['profile_id']);return profiles.versions(principal,text(input.profile_id,'profile_id'));
      case 'profile.check': fields(input,['profile_id'],['profile_id']);return profiles.check(principal,text(input.profile_id,'profile_id'));
      case 'profile.create': fields(input,['name','content'],['name','content']);return profiles.create(principal,{name:input.name,content:input.content});
      case 'profile.update': case 'profile.apply': {
        fields(input,['profile_id','name','content'],method==='profile.apply'?['name','content']:['profile_id','content']);
        const result=method==='profile.apply'?profiles.apply(principal,{name:input.name,content:input.content})
          :profiles.update(principal,text(input.profile_id,'profile_id'),{name:input.name,content:input.content});
        await profiles.refreshAll();
        return result;
      }
      case 'profile.export': fields(input,['profile_ids']);
        requireThat(input.profile_ids===undefined || (Array.isArray(input.profile_ids) && input.profile_ids.length<=100),'invalid-input','profile_ids');
        return profiles.exportDocument(principal,{profile_ids:input.profile_ids?.map(id=>text(id,'profile_id'))});
      case 'profile.import': {
        fields(input,['document','dry_run'],['document']);
        const result=profiles.import(principal,input.document,{dryRun:input.dry_run===true});
        if(!result.dry_run) await profiles.refreshAll();
        return result;
      }
      case 'profile.remove': fields(input,['profile_id'],['profile_id']);return profiles.remove(principal,text(input.profile_id,'profile_id'));
      // Credential values go in, never out: only whether a reference is configured can be read back.
      case 'credential.describe': {
        fields(input,['refs'],['refs']);
        requireThat(Array.isArray(input.refs) && input.refs.length<=50,'invalid-input','refs');
        const provider=credentialProvider;requireThat(provider!==undefined,'credentials-unavailable','no credential store is mounted');
        const result={};
        for(const ref of input.refs) {const info=await provider.describe(credentialRef(ref));result[ref]={configured:info.configured===true,writable:info.writable===true};}
        return result;
      }
      case 'credential.set': case 'credential.unset': {
        fields(input,['ref','value'],method==='credential.set'?['ref','value']:['ref']);
        const provider=credentialProvider;requireThat(provider!==undefined,'credentials-unavailable','no credential store is mounted');
        const ref=credentialRef(input.ref);
        if(method==='credential.set') await provider.set(ref,credentialValue(input.value));else await provider.unset(ref);
        store.audit(principal,method,ref,'done',{});
        await profiles.refreshAll();
        return {ref,configured:method==='credential.set'};
      }
      case 'host.refresh': fields(input,['host_id','node','install_root','source','executables'],['host_id']);
        return hosts.refresh(principal,text(input.host_id,'host_id'),{node:input.node,installRoot:input.install_root,source:input.source,executables:cliPaths(input.executables)});
      case 'host.browse': fields(input,['host_id','path','hidden'],['host_id']);
        return hosts.browse(principal,text(input.host_id,'host_id'),{path:input.path===undefined?undefined:text(input.path,'path',4096),hidden:input.hidden===true});
      case 'host.tags': fields(input,['host_id','tags'],['host_id','tags']);return hosts.setTags(principal,text(input.host_id,'host_id'),input.tags);
      case 'host.remove': {
        fields(input,['host_id'],['host_id']);
        const host_id=text(input.host_id,'host_id');
        requireThat(workspaces.list(principal,{host_id}).length===0,'host-has-workspaces','remove or move its workspaces first');
        await hosts.remove(principal,host_id);
        profiles.dropHost(host_id); // a removed host no longer holds a profile in use
        return {host_id,removed:true};
      }
      case 'workspace.create': fields(input,['host_id','root','name'],['host_id','root','name']);
        return workspaces.create(principal,{host_id:text(input.host_id,'host_id'),root:text(input.root,'root',4096),name:text(input.name,'name',100)});
      case 'workspace.list': fields(input,['host_id']);return workspaces.list(principal,{host_id:input.host_id});
      case 'workspace.get': fields(input,['workspace_id'],['workspace_id']);return workspaces.get(principal,text(input.workspace_id,'workspace_id'));
      case 'workspace.reconnect': fields(input,['workspace_id'],['workspace_id']);return workspaces.reconnect(principal,text(input.workspace_id,'workspace_id'));
      case 'workspace.remove': fields(input,['workspace_id'],['workspace_id']);
        git.forget(workspaces.get(principal,text(input.workspace_id,'workspace_id')).anchor_path);
        transfers.forget(workspaces.get(principal,text(input.workspace_id,'workspace_id')).anchor_path,input.workspace_id);
        await workspaces.remove(principal,text(input.workspace_id,'workspace_id'));return {workspace_id:input.workspace_id,removed:true};
      case 'git.status': fields(input,['workspace_id'],['workspace_id']);return gitOf(principal,input).status(signal);
      case 'git.diff': fields(input,['workspace_id','path','staged','untracked'],['workspace_id','path']);
        return gitOf(principal,input).diff({path:input.path,staged:input.staged===true,untracked:input.untracked===true},signal);
      case 'git.log': fields(input,['workspace_id','limit','ref'],['workspace_id']);return gitOf(principal,input).log({limit:input.limit,ref:input.ref},signal);
      case 'git.branches': fields(input,['workspace_id'],['workspace_id']);return gitOf(principal,input).branches(signal);
      case 'git.stage': case 'git.unstage': case 'git.discard': case 'git.commit': case 'git.switch': case 'git.init': {
        fields(input,['workspace_id','paths','confirm','message','amend','identity','branch','create'],['workspace_id']);
        const service=gitOf(principal,input),operation=method.slice(4);
        const result=operation==='stage'?await service.stage(input.paths,signal)
          :operation==='unstage'?await service.unstage(input.paths,signal)
          :operation==='discard'?await service.discard({paths:input.paths,confirm:input.confirm},signal)
          :operation==='commit'?await service.commit({message:input.message,amend:input.amend===true,identity:input.identity},signal)
          :operation==='switch'?await service.switchBranch({branch:input.branch,create:input.create===true},signal)
          :await service.init(signal);
        // What changed is audited, never the content: counts and names of branches, the length of a message.
        store.audit(principal,method,input.workspace_id,'done',{paths:Array.isArray(input.paths)?input.paths.length:undefined,branch:input.branch,message_length:typeof input.message==='string'?input.message.length:undefined});
        return result;
      }
      // Files of a workspace, between the browser and the host (transfer/file-transfer.mjs). Paths are relative to the workspace root.
      case 'file.list': fields(input,['workspace_id','path'],['workspace_id']);
        return transfers.for(workspaceOf(principal,input).anchor_path).list(input.path ?? '',signal);
      case 'file.download': {
        fields(input,['workspace_id','path','offset','length','version'],['workspace_id','path']);
        const result=await transfers.for(workspaceOf(principal,input).anchor_path).download({path:input.path,offset:input.offset,length:input.length,version:input.version},signal);
        if(!(input.offset>0)) store.audit(principal,'file.download',input.workspace_id,'started',{path:String(input.path).slice(0,200),size:result.size});
        return result;
      }
      case 'file.upload.begin': {
        fields(input,['workspace_id','path','name','size','overwrite'],['workspace_id','name','size']);
        const workspace=workspaceOf(principal,input);
        const started=await transfers.begin(principal,workspace.workspace_id,workspace.anchor_path,{path:input.path ?? '',name:input.name,size:input.size,overwrite:input.overwrite===true},signal);
        store.audit(principal,'file.upload',workspace.workspace_id,'started',{path:`${input.path ?? ''}/${String(input.name).slice(0,200)}`,size:input.size,overwrite:input.overwrite===true});
        return started;
      }
      case 'file.upload.chunk': fields(input,['upload_id','offset','data'],['upload_id','offset','data']);
        return transfers.chunk(principal,text(input.upload_id,'upload_id'),{offset:input.offset,data:input.data});
      case 'file.upload.commit': {
        fields(input,['upload_id'],['upload_id']);
        const result=await transfers.commit(principal,text(input.upload_id,'upload_id'));
        store.audit(principal,'file.upload',text(input.upload_id,'upload_id'),'done',{size:result.size});
        return result;
      }
      case 'file.upload.abort': fields(input,['upload_id'],['upload_id']);return transfers.abort(principal,text(input.upload_id,'upload_id'));
      case 'diag.session.create': case 'diag.session.close': case 'diag.native': case 'diag.spawn': case 'diag.tool': case 'diag.terminal': case 'diag.prompt': case 'diag.preStep': case 'diag.watch.open': case 'diag.watch.frames': case 'diag.watch.close': case 'diag.search': {
        // Test-only: drives the real native services without a browser. Never enabled in a deployment.
        requireThat(process.env.AGENT_STUDIO_DIAGNOSTICS==='1','unknown-method');
        if(method==='diag.session.create') {
          fields(input,['workspace_id'],['workspace_id']);
          const workspace=workspaces.get(principal,text(input.workspace_id,'workspace_id'));
          const sessionId=randomUUID();
          diagnosticSessions.set(sessionId,await ctx.agents.create({sessionId,meta:{cwd:workspace.anchor_path}}));
          await ctx.workspaceRegistry.get(workspace.dsh_workspace_id).attachSession(sessionId);
          return {session_id:sessionId};
        }
        if(method==='diag.session.close') {
          fields(input,['session_id'],['session_id']);
          await diagnosticSessions.get(input.session_id)?.dispose();diagnosticSessions.delete(input.session_id);
          return {closed:true};
        }
        if(method==='diag.spawn') {
          // What a CLI backend plugin does: spawn through the host service with the session's cwd.
          fields(input,['cwd','argv','env'],['cwd','argv']);
          const handle=ctx.subprocess.spawn({argv:input.argv,cwd:input.cwd,graceMs:1000,env:input.env ?? {},stdio:{stdin:'ignore',stdout:'pipe',stderr:'pipe'}});
          let stdout='';for await (const chunk of handle.stdout) stdout+=chunk;
          handle.stderr.resume();
          return {stdout,exit_code:(await handle.done).exitCode};
        }
        if(method==='diag.tool') {
          // What dsh's agent loop does for one model tool call, without a model.
          fields(input,['session_id','name','args'],['session_id','name','args']);
          const agent=ctx.agents.get(input.session_id);
          requireThat(agent!==undefined,'session-not-live');
          const batch=await agent.ctx.tools.execute({agent,signal:signal,calls:[{type:'tool-call',id:`diag-${randomUUID()}`,name:input.name,arguments:JSON.stringify(input.args)}]});
          const {result}=batch.results[0];
          return {is_error:result.isError===true,content:result.content,meta:result.meta ?? null,value:result.value ?? null};
        }
        if(method==='diag.search') {
          // The resident search worker of every open environment.
          return [...hosts.environments.values()].map(environment=>({key:environment.key,search:environment.search?.state ?? 'none'}));
        }
        if(method==='diag.watch.open') {
          // The native change feed of a workspace directory, the way dsh's file tree opens it.
          fields(input,['workspace_id','path'],['workspace_id']);
          const workspace=workspaces.get(principal,text(input.workspace_id,'workspace_id'));
          const controller=new AbortController(),frames=[],watch_id=randomUUID();
          const feed=ctx.workspaceFiles.changes({sessionId:`diag-${watch_id}`,workspaceRoot:workspace.anchor_path},input.path ?? '.',controller.signal);
          void (async()=>{try {for await (const frame of feed) frames.push(frame);} catch(error) {frames.push({kind:'error',message:String(error?.message ?? error)});}})();
          diagnosticWatches.set(watch_id,{controller,frames});
          return {watch_id};
        }
        if(method==='diag.watch.frames') {fields(input,['watch_id'],['watch_id']);return {frames:diagnosticWatches.get(input.watch_id)?.frames ?? []};}
        if(method==='diag.watch.close') {
          fields(input,['watch_id'],['watch_id']);
          diagnosticWatches.get(input.watch_id)?.controller.abort();diagnosticWatches.delete(input.watch_id);
          return {closed:true};
        }
        if(method==='diag.preStep') {
          // One agent-loop step's context admission (project instructions, references), without a model:
          // dsh runs the loop inside the agent's initiator boundary, and so does this.
          fields(input,['session_id'],['session_id']);
          const agent=ctx.agents.get(input.session_id);
          requireThat(agent!==undefined,'session-not-live');
          const [{createUserMessage},{scopeTarget}]=await Promise.all([import('@deepseek-ai/dsh-llm'),import('@deepseek-ai/dsh-scope')]);
          const message=createUserMessage({content:[{type:'text',text:'hello'}],source:{kind:'user'}});
          const decision=await ctx.agents.withInitiator(agent,()=>ctx.waterfall(scopeTarget(agent,agent),'agent/pre-step',
            {agent,messages:[message],turn:1,step:1,signal,modelSelection:{}},async()=>({kind:'enter',messages:[message]})));
          return {kind:decision.kind,texts:(decision.messages ?? []).flatMap(entry=>entry.content.filter(block=>block.type==='text').map(block=>block.text))};
        }
        if(method==='diag.prompt') {
          // The system prompt the model would receive for this session, as plain text.
          fields(input,['session_id'],['session_id']);
          const agent=ctx.agents.get(input.session_id);
          requireThat(agent!==undefined,'session-not-live');
          const assembly=await agent.ctx.systemPrompt.assemble({agent,signal});
          return {text:[...assembly.sections,...assembly.contexts].map(entry=>`${entry.name}: ${entry.text}`).join('\n')};
        }
        if(method==='diag.terminal') {
          // The browser terminal's own controller, called the way dsh's Gateway calls it.
          fields(input,['session_id','action','terminal_id'],['session_id','action']);
          const agent=ctx.agents.get(input.session_id),controller=agent?.ctx.get('terminalController');
          requireThat(controller!==undefined,'terminal-unavailable');
          if(input.action==='shells') return (await controller.shells(agent,signal)).map(shell=>({name:shell.name,path:shell.path}));
          if(input.action==='create') return controller.create(agent,{id:input.terminal_id,cols:80,rows:24},signal);
          if(input.action==='close') {await controller.close(agent,input.terminal_id);return {closed:true};}
          throw new StudioError('unknown-method');
        }
        fields(input,['namespace','method','args'],['namespace','method','args']);
        return ctx.typertGateway.invoke({namespace:input.namespace,method:input.method,args:input.args,peer:ctx.connection.browserPeer,signal});
      }
      default: throw new StudioError('unknown-method');
    }
  }

  // Calls from the command line and the MCP server say so (`_via`), and anything that is not a read is audited with that
  // origin, so what an automation or an agent did can be told apart from what a person did in the page.
  // Reads, and the data windows of a transfer (the start and the end of each are audited on their own), are not.
  const READ_ONLY=/^status$|\.(?:list|get|check|versions|describe|browse|status|log|branches|diff|download|chunk|select|export)$/;
  const ORIGINS=new Set(['cli','mcp']);
  async function rpc(method,input,signal,peer) {
    let principal;
    try {
      principal=principalOf(peer);
      requireThat(!signal.aborted,'cancelled');
      let via;
      if(input!==null && typeof input==='object' && !Array.isArray(input) && Object.hasOwn(input,'_via')) {
        via=input._via;requireThat(ORIGINS.has(via),'invalid-input','_via');
        input=Object.fromEntries(Object.entries(input).filter(([key])=>key!=='_via'));
      }
      const value=await dispatch(method,input,signal,principal);
      if(via!==undefined && !READ_ONLY.test(String(method))) store.audit(principal,'rpc.external',String(method).slice(0,100),via,{});
      return {ok:true,value};
    } catch(error) {
      const code=error instanceof StudioError?error.code:'internal';
      store.audit(principal ?? 'unauthenticated','rpc.denied',String(method).slice(0,100),'denied',{code});
      if(!(error instanceof StudioError)) ctx.logger.error('agent-studio RPC failed (%s): %s',method,error);
      return {ok:false,error:{code:`agent-studio/${code}`,message:error instanceof StudioError?error.message:process.env.AGENT_STUDIO_DIAGNOSTICS==='1'?String(error?.stack ?? error):'Operation failed; see the server log',details:{}}};
    }
  }
  ctx.effect(()=>ctx.connection.rpc.handle('/agent-studio-rpc',rpc),'agent-studio: authenticated RPC');

  // Readiness for launchers: the login URL is only written once dsh has settled.
  void ctx.loader.await().then(()=>{
    const origin=ctx.webServer.getOrigin();
    const loginFile=join(root,'login.url');
    writeFileSync(loginFile,`${ctx.connection.authenticatedUrl(`${origin}/`)}\n`,{mode:0o600});chmodSync(loginFile,0o600);
    const readyTemp=join(root,'ready.json.tmp');
    writeFileSync(readyTemp,JSON.stringify({pid:process.pid,origin,login_file:loginFile,root,shims},null,2),{mode:0o600});
    renameSync(readyTemp,join(root,'ready.json'));
  }).catch(error=>{ctx.logger.error('agent-studio readiness failed: %s',error);process.exitCode=1;});
}
