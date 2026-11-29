// `host` environment provider (ADR-02, FR-02, FR-03): registered machines
// reached over SSH; an environment is a directory on such a host, without
// isolation. Persistence is the schema-11 `hosts` table.
//
// Provider contract (docs/03-system-architecture.md section 5), as covered here:
//  - discovery:  list / get / select hosts with tags, state and identity; rank them by room to spare (FR-15)
//  - lifecycle:  register / refresh / remove a host (directories need none)
//  - connect:    openEnvironment returns fs/subprocess for one root
//  - events:     onEvent('lost' | 'generation') for loss and identity change
import {posix} from 'node:path';
import {randomUUID} from 'node:crypto';
import {StudioError,requireThat,now} from '../store.mjs';
import {ResidentSearch} from '../router/search-worker.mjs';
import {executablesFromTools} from '../router/session-router.mjs';
import {SSH_ALIAS,localHelperDigest,provisionHelper,openSshEnvironment,browseDirectory,readHostIdentity,readHostResources,headroom} from '../hosts/ssh-host.mjs';

export const HOST_NAME=/^[a-z0-9][a-z0-9-]{0,62}$/;
export const HOST_TAG=/^[a-z0-9][a-z0-9_.:-]{0,31}$/;
const MAX_TAGS=32;

function normalizeTags(tags) {
  requireThat(Array.isArray(tags) && tags.length<=MAX_TAGS,'invalid-host-tags');
  for(const tag of tags) requireThat(typeof tag==='string' && HOST_TAG.test(tag),'invalid-host-tag',`invalid tag: ${String(tag)}`);
  return [...new Set(tags)].sort();
}
function view(row) {
  if(!row) return row;
  return {host_id:row.host_id,name:row.name,transport:row.transport,alias:row.alias,tags:JSON.parse(row.tags_json),
    state:row.state,generation:row.generation,identity:row.identity,hostname:row.hostname,platform:row.platform,
    helper:{version:row.helper_version,path:row.helper_path,sha256:row.helper_sha256},
    node:{path:row.node_path,version:row.node_version},tools:JSON.parse(row.tools_json),
    error_code:row.error_code,created_at:row.created_at,updated_at:row.updated_at};
}

export class HostProvider {
  /**
   * @param options.store Agent Studio Store (schema >= 11)
   * @param options.modules node_modules directory holding the official dsh SSH packages
   */
  constructor({store,modules,provision=provisionHelper,open=openSshEnvironment,browse=browseDirectory,identity=readHostIdentity,resources=readHostResources,residentSearch=true,clock=()=>new Date()}) {
    this.resourcesImpl=resources;this.clock=clock;this.store=store;this.modules=modules;this.provision=provision;this.openImpl=open;this.browseImpl=browse;this.identityImpl=identity;this.residentSearch=residentSearch;
    this.environments=new Map();this.listeners=new Set();this.digest=undefined;
  }
  onEvent(listener) {this.listeners.add(listener);return ()=>this.listeners.delete(listener);}
  emit(event) {for(const listener of this.listeners) {try {listener(event);} catch { /* listeners cannot break the provider */ }}}
  localDigest() {return this.digest ??= localHelperDigest(this.modules);}
  row(principal,host_id) {
    const row=this.store.db.prepare('SELECT * FROM hosts WHERE host_id=? AND principal_id=?').get(host_id,principal);
    requireThat(row && row.state!=='removed','host-not-found');
    return row;
  }
  get(principal,host_id) {return view(this.row(principal,host_id));}
  list(principal,{tags=[]}={}) {
    const wanted=normalizeTags(tags);
    return this.store.db.prepare("SELECT * FROM hosts WHERE principal_id=? AND state!='removed' ORDER BY name").all(principal)
      .map(view).filter(host=>wanted.every(tag=>host.tags.includes(tag)))
      .map(host=>({...host,open_environments:[...this.environments.values()].filter(env=>env.host_id===host.host_id).length}));
  }
  /** Ready hosts carrying every tag (FR-15 selection input; the choice itself is the caller's). */
  select(principal,{tags=[]}={}) {return this.list(principal,{tags}).filter(host=>host.state==='ready');}

  /**
   * FR-15, SC-17: among the ready hosts carrying every tag, the one with the most room to spare, shown before anything is
   * done with it. Each candidate is asked for its cores, load and memory over SSH right now, so "online" means it answered.
   * The order is: known headroom (idle cores and available memory, averaged) first, then fewer ready workspaces, then name.
   * Nothing is chosen for the caller's sake alone: `chosen` is the first candidate, and every number it came from is returned.
   */
  async rank(principal,{tags=[],timeoutMs=15000,concurrency=8}={}) {
    const wanted=normalizeTags(tags);
    const hosts=this.list(principal,{tags:wanted});
    const taken_at=this.clock().toISOString();
    const result={tags:wanted,taken_at,candidates:[],excluded:[],chosen:null};
    if(hosts.length===0) return {...result,reason:'no-host-with-tags'};
    const load=new Map(this.store.db.prepare("SELECT host_id,COUNT(*) AS n FROM workspaces WHERE principal_id=? AND state='ready' GROUP BY host_id").all(principal).map(row=>[row.host_id,row.n]));
    const ready=[];
    for(const host of hosts) {if(host.state==='ready') ready.push(host);else result.excluded.push({host_id:host.host_id,name:host.name,reason:'not-ready',detail:host.state});}
    const probed=new Array(ready.length);
    let next=0;
    await Promise.all(Array.from({length:Math.min(concurrency,ready.length)},async()=>{
      for(let at=next++;at<ready.length;at=next++) {
        const host=ready[at];
        try {probed[at]={host,resources:await this.resourcesImpl(this.row(principal,host.host_id).alias,{timeoutMs})};}
        catch(error) {probed[at]={host,failure:error};}
      }
    }));
    for(const entry of probed) {
      if(entry.failure) {result.excluded.push({host_id:entry.host.host_id,name:entry.host.name,reason:'unreachable',detail:String(entry.failure.code ?? entry.failure.message ?? 'ssh failed').slice(0,120)});continue;}
      const {score,unknown}=headroom(entry.resources);
      result.candidates.push({host_id:entry.host.host_id,name:entry.host.name,tags:entry.host.tags,score,unknown,workspaces:load.get(entry.host.host_id) ?? 0,resources:entry.resources});
    }
    result.candidates.sort((a,b)=>(a.unknown-b.unknown) || (b.score-a.score) || (a.workspaces-b.workspaces) || (a.name<b.name?-1:a.name>b.name?1:0));
    result.chosen=result.candidates[0]?.host_id ?? null;
    if(result.chosen===null) result.reason=ready.length===0?'no-ready-host':'all-unreachable';
    return result;
  }

  async register(principal,{name,alias,tags=[],node,installRoot,npm,source,executables}) {
    requireThat(typeof name==='string' && HOST_NAME.test(name),'invalid-host-name');
    requireThat(typeof alias==='string' && SSH_ALIAS.test(alias),'invalid-ssh-alias');
    const normalized=normalizeTags(tags),host_id=`host-${randomUUID()}`,at=now();
    this.store.transaction(()=>{
      const taken=this.store.db.prepare("SELECT 1 FROM hosts WHERE principal_id=? AND name=? AND state!='removed'").get(principal,name);
      requireThat(!taken,'host-name-taken');
      this.store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'registering',?,?)`).run(host_id,principal,name,'ssh',alias,JSON.stringify(normalized),at,at);
      this.store.audit(principal,'host.register',host_id,'registering',{name,alias});
    });
    try {
      const facts=await this.verify(alias,{node,installRoot,npm,source,executables});
      this.store.transaction(()=>{
        this.store.db.prepare(`UPDATE hosts SET state='ready',identity=?,hostname=?,platform=?,helper_version=?,helper_path=?,helper_sha256=?,
          node_path=?,node_version=?,tools_json=?,error_code=NULL,updated_at=? WHERE host_id=?`)
          .run(facts.identity,facts.hostname,facts.platform,facts.version,facts.helper,facts.sha256,facts.node,facts.nodeVersion,JSON.stringify(facts.tools),now(),host_id);
        this.store.audit(principal,'host.register',host_id,'ready',{helper_version:facts.version,identity:facts.identity});
      });
    } catch(error) {
      this.store.db.prepare("UPDATE hosts SET state='failed',error_code=?,updated_at=? WHERE host_id=?").run(error.code ?? 'host-register-failed',now(),host_id);
      this.store.audit(principal,'host.register',host_id,'failed',{code:error.code ?? 'host-register-failed'});
      throw error;
    }
    return this.get(principal,host_id);
  }
  /** Provision and verify the helper; by default the local release tree is uploaded (no registry access needed on the host). */
  async verify(alias,{node,installRoot,npm,source='upload',executables}={}) {
    requireThat(['upload','registry'].includes(source),'invalid-helper-source');
    const local=await this.localDigest();
    return this.provision(alias,{version:local.version,expectedSha256:local.sha256,node,installRoot,npm,executables,
      ...(source==='upload'?{upload:this.modules}:{})});
  }
  /** Re-provision and re-check identity; a different machine bumps the generation and closes its environments. */
  async refresh(principal,host_id,{node,installRoot,npm,source,executables}={}) {
    const row=this.row(principal,host_id);
    // Paths a person pinned at registration stay pinned unless they give new ones.
    const pinned=executables ?? JSON.parse(row.tools_json).pinned ?? {};
    const facts=await this.verify(row.alias,{node:node ?? row.node_path ?? undefined,installRoot,npm,source,executables:pinned});
    const changed=row.identity!==null && row.identity!==facts.identity;
    this.store.transaction(()=>{
      this.store.db.prepare(`UPDATE hosts SET state='ready',generation=generation+?,identity=?,hostname=?,platform=?,helper_version=?,helper_path=?,
        helper_sha256=?,node_path=?,node_version=?,tools_json=?,error_code=NULL,updated_at=? WHERE host_id=?`)
        .run(changed?1:0,facts.identity,facts.hostname,facts.platform,facts.version,facts.helper,facts.sha256,facts.node,facts.nodeVersion,JSON.stringify(facts.tools),now(),host_id);
      this.store.audit(principal,'host.refresh',host_id,changed?'identity-changed':'ready',{identity:facts.identity});
    });
    if(changed) {
      await this.closeHost(host_id);
      this.emit({type:'generation',host_id,generation:row.generation+1});
    }
    return this.get(principal,host_id);
  }
  setTags(principal,host_id,tags) {
    this.row(principal,host_id);
    const normalized=normalizeTags(tags);
    this.store.db.prepare('UPDATE hosts SET tags_json=?,updated_at=? WHERE host_id=?').run(JSON.stringify(normalized),now(),host_id);
    this.store.audit(principal,'host.tags',host_id,'updated',{tags:normalized});
    return this.get(principal,host_id);
  }
  async remove(principal,host_id) {
    this.row(principal,host_id);
    await this.closeHost(host_id);
    this.store.db.prepare("UPDATE hosts SET state='removed',updated_at=? WHERE host_id=?").run(now(),host_id);
    this.store.audit(principal,'host.remove',host_id,'removed',{});
  }

  /** List sub-directories on a ready host so a person can choose a workspace root; `path` defaults to the host user's home. */
  async browse(principal,host_id,{path,hidden=false}={}) {
    const row=this.row(principal,host_id);
    requireThat(row.state==='ready','host-not-ready');
    this.store.audit(principal,'host.browse',host_id,'listed',{path:path ?? '~'});
    return {host_id,...await this.browseImpl(row.alias,{path,hidden:hidden===true})};
  }

  /** Open one directory on a ready host as an environment (no isolation). */
  async openEnvironment(principal,{host_id,root,key=`${host_id}:${root}`}) {
    const row=this.row(principal,host_id);
    requireThat(row.state==='ready','host-not-ready');
    requireThat(typeof root==='string' && root.startsWith('/') && posix.normalize(root)===root,'invalid-environment-root');
    requireThat(!this.environments.has(key),'environment-already-open');
    // Every connection first proves the machine behind the alias is the one that was registered, so a reconnect
    // after a lost link never silently lands on a different machine with the same name.
    if(row.identity!==null) {
      const live=await this.identityImpl(row.alias);
      if(live!==row.identity) {
        this.store.audit(principal,'host.identity',host_id,'mismatch',{expected:row.identity.slice(0,12),found:String(live).slice(0,12)});
        throw new StudioError('host-identity-changed',`the machine behind ${row.alias} is not the one that was registered; refresh the host to accept it`);
      }
    }
    const opened=await this.openImpl({alias:row.alias,workspace:root,modules:this.modules,
      helper:{helper:row.helper_path,sha256:row.helper_sha256,node:row.node_path}});
    // One resident search worker per open environment (router/search-worker.mjs); it only ever makes ripgrep
    // runs faster, and a host that cannot run it keeps using the official spawn.
    const search=this.residentSearch && row.node_path?new ResidentSearch({subprocess:opened.subprocess,node:row.node_path,cwd:root,
      onEvent:event=>this.emit({type:`search-${event.type}`,key,host_id,message:event.message})}):undefined;
    const environment={key,host_id,generation:row.generation,root,isolation:'none',fs:opened.fs,subprocess:opened.subprocess,sandbox:opened.sandbox,search,node:row.node_path ?? undefined,executables:executablesFromTools(JSON.parse(row.tools_json)),
      connection:opened.connection,lost:opened.lost,close:async()=>{this.environments.delete(key);search?.close();await opened.close();}};
    this.environments.set(key,environment);
    opened.lost.then(error=>{
      if(this.environments.get(key)!==environment) return;
      this.environments.delete(key);
      this.store.audit(principal,'environment.lost',key,'disconnected',{host_id,code:error.code});
      this.emit({type:'lost',key,host_id,code:error.code});
    });
    return environment;
  }
  /** Bind a session to an open environment; connection loss suspends it (fail closed, no fallback). */
  attach(router,sessionId,environment,{anchor,env}={}) {
    router.bind(sessionId,{key:`${environment.key}#${environment.generation}`,root:environment.root,anchor,env,
      fs:environment.fs,subprocess:environment.subprocess,sandbox:environment.sandbox,search:environment.search,executables:environment.executables});
    environment.search?.warm();
    environment.lost.then(error=>router.suspend(sessionId,error.code));
  }
  async closeHost(host_id) {
    for(const environment of [...this.environments.values()]) if(environment.host_id===host_id) await environment.close();
  }
  async dispose() {for(const environment of [...this.environments.values()]) await environment.close();}
}

export {StudioError};
