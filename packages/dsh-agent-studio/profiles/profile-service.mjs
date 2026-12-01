// Environment profiles for session backends on hosts (FR-05, V-105).
//
// A profile says what environment the Claude Code and Codex processes started on
// a host get: plain variables (an endpoint address, a model name) and references to
// credentials. A host has at most one profile. The value of a credential is never
// kept here: a profile names a reference, the value lives in dsh's own credential
// store (`ctx.credentials`), and it is read into memory only to be handed to the
// backend process that needs it.
//
//  - versions never change once written; updating a profile adds a version and
//    only backend processes started afterwards use it;
//  - the variables go to the backend CLIs and to nothing else: the model's own tools,
//    the terminal and every other process on the host never receive them
//    (router/session-router.mjs applies them to claude and codex spawns only);
//  - a credential reference must live in this package's own namespace
//    (AGENT_STUDIO_...), so this package can neither read nor hand out any
//    credential dsh keeps for itself;
//  - what a profile may set is limited: nothing that changes how programs are
//    found or loaded on the host (PATH, LD_*, NODE_OPTIONS, ...).
import {createHash} from 'node:crypto';
import {StudioError,fields,id,now,requireThat,text} from '../store.mjs';

export const BACKENDS=Object.freeze(['claude','codex']);
export const DOCUMENT_FORMAT='agent-studio-profiles/1';
export const CREDENTIAL_REF=/^AGENT_STUDIO_[A-Z0-9_]{1,100}$/;
export const LIMITS=Object.freeze({variables:32,value:4096,secret:16384,name:100,profiles:100});
const ENV_NAME=/^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
// Variables that decide how the host finds or loads programs and libraries, how its shells and git behave, or how
// this package talks to the host: none of them is a profile's to set.
const FORBIDDEN_ENV=/^(?:PATH|HOME|USER|LOGNAME|SHELL|IFS|PS[1-4]|PROMPT_COMMAND|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|GCONV_PATH|LOCPATH|NLSPATH|TZDIR|HOSTALIASES|MALLOC_[A-Z0-9_]*|SSLKEYLOGFILE|NODE_OPTIONS|NODE_PATH|NODE_TLS_REJECT_UNAUTHORIZED|PYTHON[A-Z0-9_]*|PERL5?[A-Z0-9_]*|RUBY[A-Z0-9_]*|GIT_[A-Z0-9_]*|SSH_[A-Z0-9_]*|DSH_[A-Z0-9_]*|AGENT_STUDIO_[A-Z0-9_]*)$/;
const PLAIN_VALUE=/^[^\u0000-\u0008\u000a-\u001f\u007f]*$/;
// A plain value is stored in the database in the clear, so what looks like a secret is refused there: the name says it is
// one (TOKEN, API_KEY, ...), the value has the shape of a well-known token, or a URL carries a password. Secrets belong in
// credentials. (A heuristic against accidents, not a promise that nothing secret can be typed.)
const SECRET_NAME=/(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|AUTH|CREDENTIALS?|PRIVATE_?KEY|ACCESS_?KEY)(?:_|$)/i;
const SECRET_VALUE=/^(?:sk-[A-Za-z0-9_-]{10,}|sk_[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|xox[abprs]-|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,})|:\/\/[^/\s:@]+:[^/\s@]+@/;
// This package's own configuration lives in variables of its namespace; they are not credentials to hand out.
const OWN_CONFIGURATION=/^AGENT_STUDIO_(?:ROOT|SSH_[A-Z0-9_]*|DIAGNOSTICS|SDK|SIDEBAR|HELPER_[A-Z0-9_]*|PLAYWRIGHT|STATE[A-Z0-9_]*)$/;

const canonical=value=>Array.isArray(value)?value.map(canonical)
  :value!==null && typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const digestOf=content=>createHash('sha256').update(JSON.stringify(content)).digest('hex');

const GIT_HOST=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
export const GIT_DEFAULT_USERNAME='x-access-token';

/**
 * The git section: a token for https remotes on the listed hosts, used by push and pull on the host and by nothing else.
 * `{hosts:[github.com], username?:x-access-token, credentials:{token:AGENT_STUDIO_GIT_TOKEN}}`
 */
function normalizeGit(git) {
  fields(git,['hosts','username','credentials'],['hosts','credentials']);
  requireThat(Array.isArray(git.hosts) && git.hosts.length>=1 && git.hosts.length<=16,'invalid-profile','git.hosts lists 1 to 16 hosts');
  for(const host of git.hosts) requireThat(typeof host==='string' && GIT_HOST.test(host),'invalid-profile',`git.hosts: "${String(host).slice(0,60)}" is not a host name like github.com (no wildcards, no scheme)`);
  requireThat(new Set(git.hosts).size===git.hosts.length,'invalid-profile','git.hosts lists a host twice');
  const username=git.username ?? GIT_DEFAULT_USERNAME;
  requireThat(typeof username==='string' && username.length>=1 && username.length<=200 && PLAIN_VALUE.test(username) && !SECRET_VALUE.test(username),'invalid-profile','git.username must be a short single-line string');
  fields(git.credentials,['token'],['token']);
  requireThat(typeof git.credentials.token==='string' && CREDENTIAL_REF.test(git.credentials.token) && !OWN_CONFIGURATION.test(git.credentials.token),'invalid-credential-ref','git.credentials.token: a reference looks like AGENT_STUDIO_GIT_TOKEN');
  return {hosts:[...git.hosts].sort(),username,credentials:{token:git.credentials.token}};
}

/** Validate and normalize a profile's content: `{backends:{claude?:{env?,credentials?},codex?:{...}},git?:{hosts,username?,credentials:{token}}}`. */
export function normalizeContent(input) {
  fields(input,['backends','git'],[]);
  const backends=input.backends ?? {};
  requireThat(backends!==null && typeof backends==='object' && !Array.isArray(backends),'invalid-profile','backends must be an object');
  const result={};
  for(const name of Object.keys(backends)) {
    requireThat(BACKENDS.includes(name),'invalid-profile',`unknown backend: ${name.slice(0,40)}`);
    const entry=backends[name];
    fields(entry,['env','credentials'],[]);
    const env=entry.env ?? {},credentials=entry.credentials ?? {};
    for(const [label,map] of [['env',env],['credentials',credentials]]) requireThat(map!==null && typeof map==='object' && !Array.isArray(map),'invalid-profile',`${name}.${label} must be an object`);
    requireThat(Object.keys(env).length+Object.keys(credentials).length<=LIMITS.variables,'invalid-profile',`at most ${LIMITS.variables} variables per backend`);
    for(const [variable,value] of Object.entries(env)) {
      requireThat(ENV_NAME.test(variable) && !FORBIDDEN_ENV.test(variable),'invalid-profile-variable',`${name}: ${variable.slice(0,60)} cannot be set by a profile`);
      requireThat(typeof value==='string' && value.length<=LIMITS.value && PLAIN_VALUE.test(value),'invalid-profile',`${name}.${variable}: the value must be a short single-line string`);
      requireThat(!SECRET_NAME.test(variable) && !SECRET_VALUE.test(value),'secret-in-plain-value',`${name}.${variable} looks like a secret: put it in credentials (a reference like AGENT_STUDIO_CLAUDE_TOKEN), not in a plain value`);
    }
    for(const [variable,ref] of Object.entries(credentials)) {
      requireThat(ENV_NAME.test(variable) && !FORBIDDEN_ENV.test(variable),'invalid-profile-variable',`${name}: ${variable.slice(0,60)} cannot be set by a profile`);
      requireThat(!Object.hasOwn(env,variable),'invalid-profile',`${name}.${variable} is both a plain value and a credential`);
      requireThat(typeof ref==='string' && CREDENTIAL_REF.test(ref) && !OWN_CONFIGURATION.test(ref),'invalid-credential-ref',`${name}.${variable}: a reference looks like AGENT_STUDIO_CLAUDE_TOKEN`);
    }
    if(Object.keys(env).length>0 || Object.keys(credentials).length>0) result[name]={env,credentials};
  }
  return canonical({backends:result,...(input.git!==undefined?{git:normalizeGit(input.git)}:{})});
}

export const credentialRef=ref=>{requireThat(typeof ref==='string' && CREDENTIAL_REF.test(ref) && !OWN_CONFIGURATION.test(ref),'invalid-credential-ref','a reference looks like AGENT_STUDIO_CLAUDE_TOKEN');return ref;};
export const credentialValue=value=>{
  requireThat(typeof value==='string' && value.length>=1 && value.length<=LIMITS.secret && !/[\u0000-\u001f\u007f]/.test(value),'invalid-credential-value','a non-empty single-line value');
  return value;
};

function view(row,version,hosts=[]) {
  return {profile_id:row.profile_id,name:row.name,version:version.version,current_version:row.version,digest:version.digest,content:JSON.parse(version.content_json),
    hosts,created_at:row.created_at,updated_at:row.updated_at,version_created_at:version.created_at};
}

export class ProfileService {
  /**
   * @param options.store Agent Studio Store (schema >= 13)
   * @param options.credentials () => dsh's credential provider, or undefined while none is mounted
   * @param options.onChange (host_ids) called after an assignment or a profile changes
   */
  constructor({store,credentials,onChange=()=>{}}) {
    this.store=store;this.credentials=credentials;this.onChange=onChange;
    // Resolved backend variables per host, in memory only: {claude:{ENV:value}, codex:{...}} or {missing:[refs]}.
    this.snapshots=new Map();
  }
  #row(principal,profile_id) {
    const row=this.store.db.prepare('SELECT * FROM environment_profiles WHERE profile_id=? AND principal_id=?').get(profile_id,principal);
    requireThat(row && row.state==='ready','profile-not-found');
    return row;
  }
  #version(row,version=row.version) {
    const found=this.store.db.prepare('SELECT * FROM environment_profile_versions WHERE profile_id=? AND version=?').get(row.profile_id,version);
    requireThat(found,'profile-version-not-found');
    return found;
  }
  #hostsOf(profile_id) {return this.store.db.prepare('SELECT host_id FROM host_profiles WHERE profile_id=? ORDER BY host_id').all(profile_id).map(row=>row.host_id);}

  list(principal) {
    return this.store.db.prepare("SELECT * FROM environment_profiles WHERE principal_id=? AND state='ready' ORDER BY name").all(principal)
      .map(row=>view(row,this.#version(row),this.#hostsOf(row.profile_id)));
  }
  get(principal,profile_id,{version}={}) {
    const row=this.#row(principal,profile_id);
    requireThat(version===undefined || (Number.isInteger(version) && version>=1),'invalid-input','version');
    return view(row,this.#version(row,version),this.#hostsOf(profile_id));
  }
  versions(principal,profile_id) {
    this.#row(principal,profile_id);
    return this.store.db.prepare('SELECT version,digest,created_at FROM environment_profile_versions WHERE profile_id=? ORDER BY version DESC').all(profile_id).map(row=>({...row}));
  }
  assigned(host_id) {return this.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(host_id)?.profile_id ?? null;}

  // The two steps every change is made of. They do not open a transaction: create, update and import each wrap them in one.
  #insertProfile(principal,clean,normal) {
    const profile_id=id('profile'),at=now();
    requireThat(this.store.db.prepare("SELECT COUNT(*) AS n FROM environment_profiles WHERE principal_id=? AND state='ready'").get(principal).n<LIMITS.profiles,'too-many-profiles');
    requireThat(!this.store.db.prepare("SELECT 1 FROM environment_profiles WHERE principal_id=? AND name=? AND state='ready'").get(principal,clean),'profile-exists');
    this.store.db.prepare("INSERT INTO environment_profiles VALUES(?,?,?,1,'ready',?,?)").run(profile_id,principal,clean,at,at);
    this.store.db.prepare('INSERT INTO environment_profile_versions VALUES(?,1,?,?,?)').run(profile_id,JSON.stringify(normal),digestOf(normal),at);
    this.store.audit(principal,'profile.create',profile_id,'ready',{name:clean,digest:digestOf(normal).slice(0,12)});
    return profile_id;
  }
  /** Adds a version when the content differs from the current one (and renames when asked); returns whether the content changed. */
  #addVersion(principal,row,normal,{name}={}) {
    const digest=digestOf(normal),clean=name ?? row.name;
    if(clean!==row.name) requireThat(!this.store.db.prepare("SELECT 1 FROM environment_profiles WHERE principal_id=? AND name=? AND state='ready' AND profile_id!=?").get(principal,clean,row.profile_id),'profile-exists');
    const next=this.#version(row).digest===digest?row.version:row.version+1;
    const changed=next!==row.version;
    if(changed) this.store.db.prepare('INSERT INTO environment_profile_versions VALUES(?,?,?,?,?)').run(row.profile_id,next,JSON.stringify(normal),digest,now());
    if(changed || clean!==row.name) {
      this.store.db.prepare('UPDATE environment_profiles SET name=?,version=?,updated_at=? WHERE profile_id=?').run(clean,next,now(),row.profile_id);
      this.store.audit(principal,'profile.update',row.profile_id,'ready',{name:clean,version:next,digest:digest.slice(0,12)});
    }
    return changed;
  }

  create(principal,{name,content}) {
    const clean=text(name,'name',LIMITS.name),normal=normalizeContent(content);
    let profile_id;
    this.store.transaction(()=>{profile_id=this.#insertProfile(principal,clean,normal);});
    return this.get(principal,profile_id);
  }
  /** A new version when the content changed; the same content again is not a change. */
  update(principal,profile_id,{content,name}) {
    const row=this.#row(principal,profile_id),normal=normalizeContent(content);
    const clean=name===undefined?row.name:text(name,'name',LIMITS.name);
    let changed=false;
    this.store.transaction(()=>{changed=this.#addVersion(principal,row,normal,{name:clean});});
    if(changed) this.onChange(this.#hostsOf(profile_id));
    return this.get(principal,profile_id);
  }

  /**
   * The profiles as a declarative document: names and contents only, no versions, ids, hosts or times, so the same
   * document can be applied to another deployment and applying it twice changes nothing. References to credentials
   * are in it, values never are. `profile_ids` limits it to some profiles; without it, all of them.
   */
  exportDocument(principal,{profile_ids}={}) {
    const wanted=profile_ids===undefined?undefined:new Set(profile_ids);
    const rows=this.store.db.prepare("SELECT * FROM environment_profiles WHERE principal_id=? AND state='ready' ORDER BY name").all(principal);
    if(wanted) for(const id of wanted) requireThat(rows.some(row=>row.profile_id===id),'profile-not-found');
    return {format:DOCUMENT_FORMAT,profiles:rows.filter(row=>!wanted || wanted.has(row.profile_id)).map(row=>({name:row.name,content:JSON.parse(this.#version(row).content_json)}))};
  }

  /** What importing a document would do, checked in full before anything changes: one bad profile refuses the whole document. */
  #planImport(principal,document) {
    fields(document,['format','profiles'],['format','profiles']);
    requireThat(document.format===DOCUMENT_FORMAT,'unsupported-document',`the format is ${String(document.format).slice(0,60)}, this version reads ${DOCUMENT_FORMAT}`);
    requireThat(Array.isArray(document.profiles) && document.profiles.length>=1 && document.profiles.length<=LIMITS.profiles,'invalid-document',`between 1 and ${LIMITS.profiles} profiles`);
    const seen=new Set(),plan=[];
    for(const [at,entry] of document.profiles.entries()) {
      fields(entry,['name','content'],['name','content']);
      const name=text(entry.name,`profiles[${at}].name`,LIMITS.name);
      requireThat(!seen.has(name),'duplicate-profile-name',name);seen.add(name);
      let normal;
      try {normal=normalizeContent(entry.content);}
      catch(error) {throw error instanceof StudioError?new StudioError(error.code,`${name}: ${error.message}`):error;}
      const row=this.store.db.prepare("SELECT * FROM environment_profiles WHERE principal_id=? AND name=? AND state='ready'").get(principal,name);
      const action=!row?'create':this.#version(row).digest===digestOf(normal)?'unchanged':'update';
      plan.push({name,normal,row,action});
    }
    const existing=this.store.db.prepare("SELECT COUNT(*) AS n FROM environment_profiles WHERE principal_id=? AND state='ready'").get(principal).n;
    requireThat(existing+plan.filter(item=>item.action==='create').length<=LIMITS.profiles,'too-many-profiles');
    return plan;
  }
  /**
   * Make this deployment hold these profiles, by name: created when new, a new version when the content differs,
   * untouched when it is the same. All or nothing. `dryRun` only reports what would happen.
   */
  import(principal,document,{dryRun=false}={}) {
    if(dryRun) return {dry_run:true,results:this.#planImport(principal,document).map(item=>({name:item.name,action:item.action,...(item.row?{profile_id:item.row.profile_id,version:item.row.version}:{})}))};
    const results=[],touched=[];
    this.store.transaction(()=>{
      for(const item of this.#planImport(principal,document)) {
        if(item.action==='create') {
          const profile_id=this.#insertProfile(principal,item.name,item.normal);
          results.push({name:item.name,action:'created',profile_id,version:1});
        } else if(item.action==='update') {
          this.#addVersion(principal,item.row,item.normal);
          touched.push(item.row.profile_id);
          results.push({name:item.name,action:'updated',profile_id:item.row.profile_id,version:item.row.version+1});
        } else results.push({name:item.name,action:'unchanged',profile_id:item.row.profile_id,version:item.row.version});
      }
      this.store.audit(principal,'profile.import','document','done',{created:results.filter(r=>r.action==='created').length,updated:touched.length,unchanged:results.filter(r=>r.action==='unchanged').length});
    });
    for(const profile_id of touched) this.onChange(this.#hostsOf(profile_id));
    return {dry_run:false,results};
  }

  /** Declarative: make the profile of this name hold this content, creating it or adding a version, doing nothing when it already does. */
  apply(principal,{name,content}) {
    const clean=text(name,'name',LIMITS.name);
    const existing=this.store.db.prepare("SELECT profile_id FROM environment_profiles WHERE principal_id=? AND name=? AND state='ready'").get(principal,clean);
    return existing?this.update(principal,existing.profile_id,{content}):this.create(principal,{name:clean,content});
  }
  remove(principal,profile_id) {
    const row=this.#row(principal,profile_id);
    requireThat(this.#hostsOf(profile_id).length===0,'profile-in-use','assign the hosts using it another profile first');
    this.store.transaction(()=>{
      this.store.db.prepare("UPDATE environment_profiles SET state='removed',updated_at=? WHERE profile_id=?").run(now(),profile_id);
      this.store.audit(principal,'profile.remove',profile_id,'removed',{name:row.name});
    });
    return {profile_id,removed:true};
  }
  /** Give a host a profile, or none (null). Only backend processes started afterwards are affected. */
  async assign(principal,host_id,profile_id) {
    requireThat(this.store.db.prepare("SELECT 1 FROM hosts WHERE host_id=? AND principal_id=? AND state!='removed'").get(host_id,principal),'host-not-found');
    if(profile_id===null) {
      this.store.db.prepare('DELETE FROM host_profiles WHERE host_id=?').run(host_id);
    } else {
      this.#row(principal,profile_id);
      this.store.db.prepare('INSERT INTO host_profiles VALUES(?,?,?) ON CONFLICT(host_id) DO UPDATE SET profile_id=excluded.profile_id,assigned_at=excluded.assigned_at').run(host_id,profile_id,now());
    }
    this.store.audit(principal,'host.profile',host_id,profile_id===null?'cleared':'assigned',{profile_id});
    await this.refresh(host_id);
    return {host_id,profile_id};
  }

  /** Which credentials a profile needs and whether each is configured: names and facts, never values. */
  async check(principal,profile_id) {
    const row=this.#row(principal,profile_id),content=JSON.parse(this.#version(row).content_json);
    const provider=this.credentials();
    const credentials=[];
    for(const [backend,entry] of Object.entries(content.backends)) {
      for(const [variable,ref] of Object.entries(entry.credentials)) {
        let configured=false;
        if(provider) {try {configured=(await provider.describe(ref)).configured===true;} catch { configured=false; }}
        credentials.push({backend,variable,ref,configured});
      }
    }
    if(content.git) {
      let configured=false;
      if(provider) {try {configured=(await provider.describe(content.git.credentials.token)).configured===true;} catch { configured=false; }}
      credentials.push({backend:'git',variable:'token',ref:content.git.credentials.token,configured});
    }
    return {profile_id,provider_available:provider!==undefined,credentials,ready:credentials.every(entry=>entry.configured)};
  }

  /** Resolve a host's profile into the variables its backend processes get (memory only). Call after anything that could change them. */
  async refresh(host_id) {
    const assignment=this.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(host_id);
    if(!assignment) {this.snapshots.delete(host_id);return;}
    const row=this.store.db.prepare("SELECT * FROM environment_profiles WHERE profile_id=? AND state='ready'").get(assignment.profile_id);
    if(!row) {this.snapshots.delete(host_id);return;}
    const content=JSON.parse(this.#version(row).content_json);
    const provider=this.credentials(),snapshot={version:row.version,backends:{},missing:[]};
    for(const [backend,entry] of Object.entries(content.backends)) {
      const env={...entry.env};
      for(const [variable,ref] of Object.entries(entry.credentials)) {
        let resolved;
        if(provider) {try {resolved=await provider.resolve(ref);} catch { resolved=undefined; }}
        if(resolved?.value) env[variable]=resolved.value;else snapshot.missing.push({backend,ref});
      }
      snapshot.backends[backend]=Object.freeze(env);
    }
    if(content.git) {
      let resolved;
      if(provider) {try {resolved=await provider.resolve(content.git.credentials.token);} catch { resolved=undefined; }}
      if(resolved?.value) snapshot.git=Object.freeze({hosts:content.git.hosts,username:content.git.username,token:resolved.value});
      else snapshot.missing.push({backend:'git',ref:content.git.credentials.token});
    }
    this.snapshots.set(host_id,snapshot);
  }
  async refreshAll() {
    const hosts=this.store.db.prepare('SELECT host_id FROM host_profiles').all();
    await Promise.all(hosts.map(row=>this.refresh(row.host_id)));
  }
  /** The host is gone: it no longer uses any profile. */
  dropHost(host_id) {
    this.store.db.prepare('DELETE FROM host_profiles WHERE host_id=?').run(host_id);
    this.snapshots.delete(host_id);
  }

  /**
   * What a backend process on this host gets, synchronously (a spawn cannot wait). A host without a profile gets
   * nothing extra. A profile whose credential is not configured stops the spawn with that reference's name: a backend
   * that silently ran without its credential would fall back to whatever login the host's own user has.
   */
  /**
   * What a push or pull on this host may use: its profile's token with the hosts it is for, as `[{host, username, token}]`
   * (memory only; empty when the profile has no git section). A token that is not set stops the operation with that
   * reference's name, as a backend's does: running without it would use whatever the host's own user happens to have.
   */
  gitCredentials(host_id) {
    const snapshot=this.snapshots.get(host_id);
    if(snapshot===undefined) {
      requireThat(this.assigned(host_id)===null,'profile-not-ready','the host\'s profile has not been loaded yet; try again');
      return [];
    }
    const missing=snapshot.missing.filter(entry=>entry.backend==='git');
    if(missing.length>0) throw new StudioError('credential-not-configured',`the host's profile needs ${missing[0].ref} for git, which is not set`);
    return snapshot.git?snapshot.git.hosts.map(host=>({host,username:snapshot.git.username,token:snapshot.git.token})):[];
  }

  backendEnv(host_id,backend) {
    const snapshot=this.snapshots.get(host_id);
    if(snapshot===undefined) {
      requireThat(this.assigned(host_id)===null,'profile-not-ready','the host\'s profile has not been loaded yet; try again');
      return {};
    }
    const missing=snapshot.missing.filter(entry=>entry.backend===backend);
    if(missing.length>0) throw new StudioError('credential-not-configured',`the host's profile needs ${[...new Set(missing.map(entry=>entry.ref))].join(', ')}, which is not set`);
    return snapshot.backends[backend] ?? {};
  }
}
