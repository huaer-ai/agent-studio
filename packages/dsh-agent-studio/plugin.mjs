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

export const name='agent-studio';
export const inject=['connection','webServer','typertGateway','workspaceFiles','subprocess','workspaceRegistry','sessions','agents'];

const HOST_REGISTER=['name','alias','tags','node','install_root','source'];

function privateDirectory(path) {mkdirSync(path,{recursive:true,mode:0o700});chmodSync(path,0o700);}

export async function apply(ctx,config={}) {
  const root=config.root ?? process.env.AGENT_STUDIO_ROOT;
  const modules=config.modules ?? process.env.AGENT_STUDIO_SSH_MODULES;
  requireThat(typeof root==='string' && root.startsWith('/'),'studio-root-required','set config.root or AGENT_STUDIO_ROOT to an absolute directory');
  requireThat(typeof modules==='string' && modules.startsWith('/'),'ssh-modules-required','set config.modules or AGENT_STUDIO_SSH_MODULES to the node_modules holding the dsh SSH packages');
  privateDirectory(root);
  const anchorsRoot=join(root,'anchors');privateDirectory(anchorsRoot);
  // Readiness files belong to one run: a stale pair would point launchers at a dead process.
  for(const stale of ['ready.json','login.url']) rmSync(join(root,stale),{force:true});

  const store=new Store(root);
  const hosts=new HostProvider({store,modules});
  const router=new SessionRouter();
  const workspaces=new WorkspaceProvider({store,hosts,router,registry:ctx.workspaceRegistry,anchorsRoot,
    retry:config.retry ?? {minMs:1000,maxMs:30000}});
  const routing=routeWorkspaceFiles(ctx.workspaceFiles,router),spawning=routeHostSubprocess(ctx.subprocess,router);
  // Unload order: routing first (native methods restored), then connections, then the database.
  ctx.effect(()=>async()=>{
    spawning.dispose();routing.dispose();
    await workspaces.dispose();await hosts.dispose();store.close();
  },'agent-studio: routing, connections and database');
  // Every workspace starts closed; environments open in the background.
  const started=await workspaces.reconcile();
  ctx.logger.info('agent-studio: %d workspace(s) reconnecting',started.workspaces);

  const diagnosticSessions=new Map();
  const principalOf=peer=>{requireThat(peer?.principal?.kind==='owner','unauthorized');return store.principal;};

  async function dispatch(method,input,signal,principal) {
    switch(method) {
      case 'status': fields(input,[]);return {version:'0.5',principal_id:principal,hosts:hosts.list(principal).length,workspaces:workspaces.list(principal).length};
      case 'host.register': {
        fields(input,HOST_REGISTER,['name','alias']);
        return hosts.register(principal,{name:input.name,alias:input.alias,tags:input.tags,node:input.node,installRoot:input.install_root,source:input.source});
      }
      case 'host.list': fields(input,['tags']);return hosts.list(principal,{tags:input.tags});
      case 'host.get': fields(input,['host_id'],['host_id']);return hosts.get(principal,text(input.host_id,'host_id'));
      case 'host.refresh': fields(input,['host_id','node','install_root','source'],['host_id']);
        return hosts.refresh(principal,text(input.host_id,'host_id'),{node:input.node,installRoot:input.install_root,source:input.source});
      case 'host.tags': fields(input,['host_id','tags'],['host_id','tags']);return hosts.setTags(principal,text(input.host_id,'host_id'),input.tags);
      case 'host.remove': {
        fields(input,['host_id'],['host_id']);
        const host_id=text(input.host_id,'host_id');
        requireThat(workspaces.list(principal,{host_id}).length===0,'host-has-workspaces','remove or move its workspaces first');
        await hosts.remove(principal,host_id);return {host_id,removed:true};
      }
      case 'workspace.create': fields(input,['host_id','root','name'],['host_id','root','name']);
        return workspaces.create(principal,{host_id:text(input.host_id,'host_id'),root:text(input.root,'root',4096),name:text(input.name,'name',100)});
      case 'workspace.list': fields(input,['host_id']);return workspaces.list(principal,{host_id:input.host_id});
      case 'workspace.get': fields(input,['workspace_id'],['workspace_id']);return workspaces.get(principal,text(input.workspace_id,'workspace_id'));
      case 'workspace.reconnect': fields(input,['workspace_id'],['workspace_id']);return workspaces.reconnect(principal,text(input.workspace_id,'workspace_id'));
      case 'workspace.remove': fields(input,['workspace_id'],['workspace_id']);
        await workspaces.remove(principal,text(input.workspace_id,'workspace_id'));return {workspace_id:input.workspace_id,removed:true};
      case 'diag.session.create': case 'diag.session.close': case 'diag.native': case 'diag.spawn': {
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
        fields(input,['namespace','method','args'],['namespace','method','args']);
        return ctx.typertGateway.invoke({namespace:input.namespace,method:input.method,args:input.args,peer:ctx.connection.browserPeer,signal});
      }
      default: throw new StudioError('unknown-method');
    }
  }

  async function rpc(method,input,signal,peer) {
    let principal;
    try {
      principal=principalOf(peer);
      requireThat(!signal.aborted,'cancelled');
      return {ok:true,value:await dispatch(method,input,signal,principal)};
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
    writeFileSync(readyTemp,JSON.stringify({pid:process.pid,origin,login_file:loginFile,root},null,2),{mode:0o600});
    renameSync(readyTemp,join(root,'ready.json'));
  }).catch(error=>{ctx.logger.error('agent-studio readiness failed: %s',error);process.exitCode=1;});
}
