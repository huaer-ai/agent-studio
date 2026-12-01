// Workspaces (FR-06, SC-02): a directory on a registered host, shown by dsh as
// an ordinary workspace. Its dsh path is a private central anchor directory;
// the router maps every session whose cwd lies in the anchor to the host
// environment, so sessions need no registration of their own and a lost
// connection fails closed instead of falling back to the (empty) anchor.
//
// Persistence is the schema-12 `workspaces` table. Connection state is runtime
// only: after a restart every ready workspace starts suspended
// (`environment-connecting`) until its environment has been reopened.
import {mkdir,rm} from 'node:fs/promises';
import {join,posix} from 'node:path';
import {randomUUID} from 'node:crypto';
import {StudioError,requireThat,now} from '../store.mjs';

export const WORKSPACE_NAME=/^[^\u0000-\u001f]{1,100}$/;

/**
 * The anchor of a new workspace is `<anchors>/<id>/<name>`: dsh and the Sidebar label a workspace by the last part of its
 * directory, so the name a person chose is what they see, and the id above it keeps two workspaces of one name apart.
 * (Workspaces made before this have the anchor `<anchors>/<id>` and keep it.)
 */
export const folderName=name=>{
  const safe=String(name).replace(/[\/\\\u0000-\u001f]/g,'_').trim();
  return safe===''||/^\.+$/.test(safe)?'workspace':safe;
};

function view(row,state) {
  if(!row) return row;
  return {workspace_id:row.workspace_id,name:row.name,host_id:row.host_id,remote_root:row.remote_root,anchor_path:row.anchor_path,
    dsh_workspace_id:row.dsh_workspace_id,state:row.state,error_code:row.error_code,
    connection:state ?? {state:'disconnected'},created_at:row.created_at,updated_at:row.updated_at};
}

export class WorkspaceProvider {
  /**
   * @param options.store Agent Studio Store (schema >= 12)
   * @param options.hosts HostProvider
   * @param options.router SessionRouter
   * @param options.registry dsh `ctx.workspaceRegistry` (create/delete)
   * @param options.anchorsRoot private directory holding one anchor per workspace
   * @param options.retry {minMs,maxMs} reconnect backoff after a lost connection
   * @param options.watch {intervalMs} how often watched files and directories are checked (router/fs-watch.mjs)
   * @param options.profiles ProfileService: environment variables for the backend CLIs started on the host (optional)
   */
  constructor({store,hosts,router,registry,anchorsRoot,retry={minMs:1000,maxMs:30000},watch,profiles,timers={set:setTimeout,clear:clearTimeout}}) {
    this.profiles=profiles;this.store=store;this.hosts=hosts;this.router=router;this.registry=registry;this.anchorsRoot=anchorsRoot;
    this.retry=retry;this.watch=watch;this.timers=timers;this.state=new Map();this.connecting=new Map();this.attempts=new Map();this.pending=new Set();this.disposed=false;
    this.unsubscribe=hosts.onEvent(event=>this.onHostEvent(event));
  }
  row(principal,workspace_id) {
    const row=this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=? AND principal_id=?').get(workspace_id,principal);
    requireThat(row && row.state==='ready','workspace-not-found');
    return row;
  }
  get(principal,workspace_id) {const row=this.row(principal,workspace_id);return view(row,this.state.get(workspace_id));}
  list(principal,{host_id}={}) {
    return this.store.db.prepare("SELECT * FROM workspaces WHERE principal_id=? AND state='ready' ORDER BY name").all(principal)
      .filter(row=>host_id===undefined || row.host_id===host_id).map(row=>view(row,this.state.get(row.workspace_id)));
  }
  setConnection(workspace_id,state,code) {this.state.set(workspace_id,code===undefined?{state}:{state,code});}

  /** What to delete with an anchor: the `<id>` folder around a nested anchor, the anchor itself for an older flat one. */
  anchorHome(anchor) {return posix.dirname(anchor)===this.anchorsRoot?anchor:posix.dirname(anchor);}
  async create(principal,{host_id,root,name}) {
    requireThat(typeof name==='string' && WORKSPACE_NAME.test(name),'invalid-workspace-name');
    requireThat(typeof root==='string' && root.startsWith('/') && posix.normalize(root)===root,'invalid-environment-root');
    const host=this.hosts.get(principal,host_id);
    requireThat(host.state==='ready','host-not-ready');
    const workspace_id=`ws-${randomUUID()}`,anchor=join(this.anchorsRoot,workspace_id,folderName(name)),at=now();
    this.store.transaction(()=>{
      const taken=this.store.db.prepare("SELECT 1 FROM workspaces WHERE principal_id=? AND host_id=? AND remote_root=? AND state!='removed'").get(principal,host_id,root);
      requireThat(!taken,'workspace-already-exists');
      this.store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'creating',?,?)`).run(workspace_id,principal,name,host_id,root,anchor,at,at);
      this.store.audit(principal,'workspace.create',workspace_id,'creating',{host_id,root});
    });
    try {
      await mkdir(anchor,{recursive:true,mode:0o700});
      // Suspended before dsh can know the path: nothing can read the anchor as if it were the project.
      this.router.suspendWorkspace(anchor,'environment-connecting');
      await this.connect(workspace_id);
      const dsh=await this.registry.create(anchor,name);
      this.store.db.prepare("UPDATE workspaces SET state='ready',dsh_workspace_id=?,error_code=NULL,updated_at=? WHERE workspace_id=?").run(dsh.id,now(),workspace_id);
      this.store.audit(principal,'workspace.create',workspace_id,'ready',{host_id,root,dsh_workspace_id:dsh.id});
    } catch(error) {
      const code=error.code ?? 'workspace-create-failed';
      await this.close(workspace_id);
      this.router.unbindWorkspace(anchor);
      await rm(this.anchorHome(anchor),{recursive:true,force:true});
      this.store.db.prepare("UPDATE workspaces SET state='failed',error_code=?,updated_at=? WHERE workspace_id=?").run(code,now(),workspace_id);
      this.store.audit(principal,'workspace.create',workspace_id,'failed',{code});
      throw error;
    }
    return this.get(principal,workspace_id);
  }

  /** Open the environment and bind it to the anchor; single-flight per workspace. */
  connect(workspace_id) {
    if(!this.connecting.has(workspace_id)) {
      const work=this.openAndBind(workspace_id).finally(()=>this.connecting.delete(workspace_id));
      this.connecting.set(workspace_id,work);
    }
    return this.connecting.get(workspace_id);
  }
  async openAndBind(workspace_id) {
    const row=this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(workspace_id);
    requireThat(row && row.state!=='removed','workspace-not-found');
    this.setConnection(workspace_id,'connecting');
    this.router.suspendWorkspace(row.anchor_path,'environment-connecting');
    let environment;
    try {
      environment=await this.hosts.openEnvironment(row.principal_id,{host_id:row.host_id,root:row.remote_root,key:`ws:${workspace_id}`});
      // Loaded before the workspace serves, so no backend process can start ahead of its profile.
      await this.profiles?.refresh(row.host_id);
      const target=await environment.fs.resolve('.',{cwd:row.remote_root});
      const info=await environment.fs.stat(target);
      requireThat(info?.type==='directory','environment-root-not-directory');
      if(this.disposed || this.store.db.prepare('SELECT state FROM workspaces WHERE workspace_id=?').get(workspace_id)?.state==='removed') throw new StudioError('workspace-not-found');
      this.router.bindWorkspace(row.anchor_path,{key:`${environment.key}#${environment.generation}`,root:row.remote_root,
        fs:environment.fs,subprocess:environment.subprocess,sandbox:environment.sandbox,search:environment.search,executables:environment.executables,watch:this.watch,
        raw:environment.fs,node:environment.node,backendEnv:this.profiles?name=>this.profiles.backendEnv(row.host_id,name):undefined});
      // The worker starts in the background: a search before it is up simply uses the official spawn.
      environment.search?.warm();
      this.setConnection(workspace_id,'connected');
      this.attempts.delete(workspace_id);
      environment.lost.then(error=>this.onLost(workspace_id,environment,error));
      return environment;
    } catch(error) {
      if(environment) await environment.close().catch(()=>{});
      const code=error.code ?? 'environment-unavailable';
      this.router.suspendWorkspace(row.anchor_path,code);
      this.setConnection(workspace_id,'suspended',code);
      throw error;
    }
  }
  onLost(workspace_id,environment,error) {
    const row=this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(workspace_id);
    if(!row || row.state==='removed' || this.disposed) return;
    const current=this.hosts.environments.get(`ws:${workspace_id}`);
    if(current!==undefined && current!==environment) return; // already replaced by a newer connection
    this.router.suspendWorkspace(row.anchor_path,error.code ?? 'channel-disconnected');
    this.setConnection(workspace_id,'suspended',error.code ?? 'channel-disconnected');
    this.schedule(workspace_id);
  }
  /** Retry with capped exponential backoff; a removed workspace or a changed host identity stops it. */
  schedule(workspace_id) {
    if(this.disposed) return;
    const attempt=(this.attempts.get(workspace_id) ?? 0)+1;this.attempts.set(workspace_id,attempt);
    const delay=Math.min(this.retry.maxMs,this.retry.minMs*2**(attempt-1));
    const timer=this.timers.set(()=>{
      this.pending.delete(timer);
      const current=this.state.get(workspace_id);
      if(this.disposed || current?.state!=='suspended' || current.code==='host-identity-changed') return;
      this.connect(workspace_id).catch(()=>this.schedule(workspace_id));
    },delay);
    timer.unref?.();
    this.pending.add(timer);
  }
  onHostEvent(event) {
    if(event.type!=='generation') return;
    // The machine behind the alias changed: its content is no longer this workspace's content.
    for(const row of this.store.db.prepare("SELECT * FROM workspaces WHERE host_id=? AND state='ready'").all(event.host_id)) {
      this.router.suspendWorkspace(row.anchor_path,'host-identity-changed');
      this.setConnection(row.workspace_id,'suspended','host-identity-changed');
    }
  }
  /** Explicit reconnect, also the way to accept a host whose identity changed. */
  async reconnect(principal,workspace_id) {
    const row=this.row(principal,workspace_id);
    requireThat(row.state==='ready','workspace-not-ready');
    await this.close(workspace_id);
    await this.connect(workspace_id);
    this.store.audit(principal,'workspace.reconnect',workspace_id,'connected',{});
    return this.get(principal,workspace_id);
  }
  /** After a restart: every ready workspace is suspended first, then reopened in the background. */
  async reconcile() {
    const rows=this.store.db.prepare("SELECT * FROM workspaces WHERE state='ready'").all();
    for(const row of rows) {
      this.router.suspendWorkspace(row.anchor_path,'environment-connecting');
      this.setConnection(row.workspace_id,'suspended','environment-connecting');
    }
    const settled=rows.map(row=>this.connect(row.workspace_id).catch(()=>this.schedule(row.workspace_id)));
    return {workspaces:rows.length,settled:Promise.allSettled(settled)};
  }
  async close(workspace_id) {
    const environment=this.hosts.environments.get(`ws:${workspace_id}`);
    if(environment) await environment.close();
  }
  async remove(principal,workspace_id) {
    const row=this.row(principal,workspace_id);
    // dsh refuses to delete a workspace with live sessions: let that stop the removal before anything changes.
    if(row.dsh_workspace_id) await this.registry.delete(row.dsh_workspace_id);
    this.store.db.prepare("UPDATE workspaces SET state='removed',updated_at=? WHERE workspace_id=?").run(now(),workspace_id);
    // A tombstone, not an unbind: sessions dsh still lists in this workspace must fail, not read a bare directory.
    this.router.suspendWorkspace(row.anchor_path,'workspace-removed');
    await this.close(workspace_id);
    this.state.delete(workspace_id);this.attempts.delete(workspace_id);
    await rm(this.anchorHome(row.anchor_path),{recursive:true,force:true});
    this.store.audit(principal,'workspace.remove',workspace_id,'removed',{});
  }
  async dispose() {
    this.disposed=true;this.unsubscribe();
    for(const timer of this.pending) this.timers.clear(timer);
    await Promise.allSettled([...this.connecting.values()]);
  }
}
