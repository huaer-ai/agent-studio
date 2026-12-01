// Structured Git for a workspace: what the Git panel shows and does, run on the host.
//
// Everything goes through one injected `run(argv, {cwd, env, maxBytes, signal})`, which in
// production is a process started on the workspace's host and in tests a local child process,
// so the same code is exercised against real git either way.
//
// A person drives this from a browser, so it is built to be safe to point at any repository:
//  - hooks never run (`core.hooksPath=/dev/null`), no external diff or textconv program runs,
//    no pager, no editor, no prompt, no credential helper, no signature program;
//  - what those switches cannot turn off, a repository's own configuration that names programs
//    git would run while comparing or writing files (clean and smudge filters, `include`
//    directives that could bring them in, a `core.worktree` pointing elsewhere), is refused
//    before every operation (`git-unsafe-config`) and the person is told to review it in a
//    terminal. Only the repository's own configuration is judged: the host user's global and
//    system configuration is theirs, and the standard git-lfs filters are known;
//  - every path is a literal pathspec (`GIT_LITERAL_PATHSPECS`) after `--`, relative and inside the
//    workspace, so a file called `--help`, `-x`, `*` or `:(top)x` means just that;
//  - output is bounded; a command that fails says why in the error, not "failed".
import {posix} from 'node:path';
import {createHash} from 'node:crypto';
import {StudioError,requireThat} from '../store.mjs';

export const LIMITS=Object.freeze({output:1<<20,diff:512*1024,log:200,paths:500,message:10000});
const BASE_CONFIG=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.pager=cat','-c','core.editor=:','-c','credential.helper=','-c','advice.detachedHead=false','-c','color.ui=false',
  '-c','gpg.program=false','-c','gpg.openpgp.program=false','-c','gpg.x509.program=false','-c','gpg.ssh.program=false','-c','log.showSignature=false'];
// The only filter commands accepted from a repository's own configuration: git-lfs as it installs itself.
const LFS_FILTERS=new Set(['git-lfs clean -- %f','git-lfs smudge -- %f','git-lfs smudge --skip -- %f','git-lfs filter-process','git-lfs filter-process --skip']);
const GUARD_TTL_MS=1000;
const IDENTITY_UNKNOWN=/author identity unknown|empty ident name|unable to auto-detect email address|please tell me who you are/i;
const BASE_ENV={LC_ALL:'C',GIT_TERMINAL_PROMPT:'0',GIT_LITERAL_PATHSPECS:'1',GIT_PAGER:'cat',GIT_EDITOR:':',GIT_ASKPASS:'true'};
const BRANCH=/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/** A relative path inside the workspace that git must treat literally; anything else is refused. */
export function literalPath(value) {
  requireThat(typeof value==='string' && value.length>0 && value.length<=4096 && !value.includes('\0') && !value.includes('\n'),'invalid-git-path');
  // A leading `-` or `:` is harmless: every path follows `--` and pathspec magic is switched off.
  requireThat(!value.startsWith('/'),'invalid-git-path',`not a relative path: ${value.slice(0,80)}`);
  const normalized=posix.normalize(value),bare=normalized.replace(/\/+$/,'');
  requireThat(bare!=='' && bare!=='.' && bare!=='..' && !bare.startsWith('../'),'invalid-git-path',`outside the workspace: ${value.slice(0,80)}`);
  return normalized;
}
const literalPaths=values=>{
  requireThat(Array.isArray(values) && values.length>0 && values.length<=LIMITS.paths,'invalid-git-path',`between 1 and ${LIMITS.paths} paths`);
  return [...new Set(values.map(literalPath))];
};

const OID=/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/,SHORT_OID=/^[0-9a-f]{7,64}$/;
/** Output of the history reads (a page of commits with their whole messages), well above the panel's own limit. */
const HISTORY_BYTES=8*1024*1024,GRAPH_MAX_OFFSET=10000,GRAPH_MAX_TAGS=5000,GRAPH_MAX_BRANCHES=1000;
const graphFailure=(code,message)=>new StudioError(code,message);

/** `git diff --numstat -z --no-renames` as `{path: {additions,deletions} | {binary:true}}`: no counts exist for a path git has no row for. */
export function parseNumstat(output) {
  const counts={};
  for(const record of String(output).split('\0')) {
    const match=/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record);
    if(match) counts[match[3]]=match[1]==='-'?{binary:true}:{additions:Number(match[1]),deletions:Number(match[2])};
  }
  return counts;
}
const encodeCursor=(fingerprint,offset)=>Buffer.from(JSON.stringify({version:1,fingerprint,offset})).toString('base64url');
function decodeCursor(value) {
  if(value===undefined) return undefined;
  try {
    requireThat(typeof value==='string' && value.length<=512,'bad-request');
    const parsed=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    requireThat(parsed?.version===1 && /^[a-f0-9]{64}$/.test(parsed.fingerprint) && Number.isSafeInteger(parsed.offset) && parsed.offset>=1 && parsed.offset<=GRAPH_MAX_OFFSET,'bad-request');
    return parsed;
  } catch { throw graphFailure('bad-request','Invalid graph cursor'); }
}
/** Records of `git log --format=%H%x00%P%x00%an%x00%ai%x00%s%x00%B%x00`: six NUL-terminated fields each. */
function parseGraphRecords(output,decorations) {
  const fields=String(output).split('\0'),entries=[];
  for(let at=0;at+5<fields.length;at+=6) {
    const hashFull=fields[at].trim(),parents=fields[at+1].split(' ').filter(Boolean);
    if(!OID.test(hashFull) || parents.some(parent=>!OID.test(parent))) throw graphFailure('git-failed','Invalid Git history output');
    entries.push({hash:hashFull.slice(0,7),hashFull,parents,author:fields[at+2],date:fields[at+3],subject:fields[at+4],message:fields[at+5],refs:decorations?.get(hashFull) ?? []});
  }
  return entries;
}

const KINDS={M:'modified',A:'added',D:'deleted',R:'renamed',C:'copied',T:'typechange',U:'conflicted'};

/** Parse `git status --porcelain=v2 --branch -z` into the branch and a flat list of changed paths. */
export function parseStatus(output,prefix='') {
  const branch={head:null,oid:null,upstream:null,ahead:0,behind:0,detached:false};
  const entries=[];
  const fields=output.split('\0');
  const inside=path=>prefix===''?path:path.startsWith(prefix)?path.slice(prefix.length):undefined;
  for(let at=0;at<fields.length;at++) {
    const field=fields[at];
    if(field==='') continue;
    if(field.startsWith('# ')) {
      const [key,...rest]=field.slice(2).split(' ');
      const value=rest.join(' ');
      if(key==='branch.head') {branch.head=value;branch.detached=value==='(detached)';}
      else if(key==='branch.oid') branch.oid=value==='(initial)'?null:value;
      else if(key==='branch.upstream') branch.upstream=value;
      else if(key==='branch.ab') {const [ahead,behind]=value.split(' ');branch.ahead=Number(ahead.slice(1));branch.behind=Number(behind.slice(1));}
      continue;
    }
    const type=field[0];
    if(type==='?') {
      const path=inside(field.slice(2));
      if(path!==undefined) entries.push({path,index:'.',worktree:'?',kind:'untracked',staged:false,unstaged:true});
    } else if(type==='1' || type==='2' || type==='u') {
      const parts=field.split(' ');
      const xy=parts[1];
      const skip=type==='1'?8:type==='2'?9:10;
      const path=parts.slice(skip).join(' ');
      let orig;
      if(type==='2') orig=fields[++at]; // the origin path follows as its own field
      const relative=inside(path);
      if(relative===undefined) continue;
      const [index,worktree]=[xy[0],xy[1]];
      const conflicted=type==='u';
      const letter=conflicted?'U':index!=='.'?index:worktree;
      entries.push({path:relative,...(orig!==undefined?{orig:inside(orig) ?? orig}:{}),index,worktree,
        kind:conflicted?'conflicted':KINDS[letter] ?? 'modified',staged:!conflicted && index!=='.',unstaged:conflicted || worktree!=='.'});
    }
  }
  entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  return {branch,entries};
}

/** Parse `git log` records written with the separators of {@link LOG_FORMAT}. */
export function parseLog(output) {
  return output.split('\x1e').map(record=>record.replace(/^\n/,'')).filter(Boolean).map(record=>{
    const [hash,short,author,email,date,parents,refs,subject]=record.split('\x1f');
    return {hash,short,author,email,date,parents:parents?parents.split(' '):[],refs:refs?refs.split(', ').filter(Boolean):[],subject};
  });
}
/** Entries of `git config --show-scope --list -z`: scope and key, then key and value, each ended by NUL. */
export function parseConfigList(text) {
  const parts=String(text).split('\0'),entries=[];
  for(let at=0;at+1<parts.length;at+=2) {
    const newline=parts[at+1].indexOf('\n');
    entries.push({scope:parts[at],key:(newline===-1?parts[at+1]:parts[at+1].slice(0,newline)).toLowerCase(),value:newline===-1?'':parts[at+1].slice(newline+1)});
  }
  return entries;
}
// What only a push or a pull would make git run: how to reach a remote (a program to run instead of ssh, a proxy program, a
// helper for a transport), what to run on the other end of a local-path remote, and a credential helper of the repository's own.
const NETWORK_KEYS=/^core\.(?:sshcommand|gitproxy|askpass)$|^remote\..+\.(?:uploadpack|receivepack|vcs)$|^credential\.(?:.+\.)?helper$|^protocol\..+\.allow$/;
/**
 * The keys of a repository's own configuration (local and worktree layers) that name programs git would run, or move the work tree.
 * With `network`, also those a push or pull would run (see NETWORK_KEYS).
 */
export function unsafeConfigKeys(entries,{network=false}={}) {
  const bad=[];
  for(const {scope,key,value} of entries) {
    if(scope!=='local' && scope!=='worktree') continue;
    if(/^filter\..+\.(?:clean|smudge|process)$/.test(key)) {if(!LFS_FILTERS.has(value.trim())) bad.push(key);}
    else if(/^include\.path$|^includeif\..+\.path$|^core\.worktree$|^merge\..+\.driver$/.test(key)) bad.push(key);
    else if(network && NETWORK_KEYS.test(key)) bad.push(key);
  }
  return [...new Set(bad)];
}
/** A network command waits for the remote: well beyond the seconds a status deserves. */
export const NETWORK_TIMEOUT_MS=5*60*1000;
// Non-interactive and strict: ssh never asks (a passphrase, or whether to trust a host key), forwards nothing, and is the program
// named here rather than one a repository's configuration names; only ssh, https and local-path remotes are spoken to (never `ext::`
// command transports or the unauthenticated git protocol).
const NETWORK_ENV=Object.freeze({GIT_SSH_COMMAND:'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ClearAllForwardings=yes',GIT_ALLOW_PROTOCOL:'ssh:https:file'});
const REMOTE_HOST=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
const CONTROL=/[\u0000-\u001f\u007f]/;
/** Text with every secret replaced. */
const redact=(text,secrets)=>secrets.reduce((out,secret)=>secret?out.split(secret).join('***'):out,String(text));

/**
 * Git's credential configuration for a token given to specific hosts. The token and user name travel only in the environment of
 * the one git process (never in its arguments, a file or the repository's configuration); each host gets its own helper, scoped
 * by URL, so a remote on any other host is never offered it. The helper answers `get` and nothing else.
 * @param credentials [{host, username, token}]
 * @param scheme `https`, the only scheme a token is ever sent over (the tests of the mechanism use a local http server)
 */
export function credentialConfig(credentials,scheme='https') {
  requireThat(Array.isArray(credentials) && credentials.length<=16,'invalid-credentials','at most 16 credentials');
  const config=['-c','credential.helper='],env={};
  credentials.forEach((credential,index)=>{
    requireThat(credential!==null && typeof credential==='object' && typeof credential.host==='string' && REMOTE_HOST.test(credential.host),'invalid-credentials','a credential names a host like github.com');
    requireThat(typeof credential.token==='string' && credential.token.length>=1 && credential.token.length<=16384 && !CONTROL.test(credential.token),'invalid-credentials','the token is not usable');
    requireThat(typeof credential.username==='string' && credential.username.length>=1 && credential.username.length<=200 && !CONTROL.test(credential.username),'invalid-credentials','the user name is not usable');
    const user='AGENT_STUDIO_GIT_USER_'+index,secret='AGENT_STUDIO_GIT_TOKEN_'+index;
    env[user]=credential.username;
    env[secret]=credential.token;
    const helper='!f() { test "$1" = get && printf \'username=%s\\npassword=%s\\n\' "$'+user+'" "$'+secret+'"; }; f';
    config.push('-c','credential.'+scheme+'://'+credential.host+'.helper='+helper);
  });
  return {config,env,secrets:credentials.map(credential=>credential.token)};
}
const LOG_FORMAT='%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s%x1e';

export class GitService {
  /**
   * @param options.run async (argv, {cwd, env, maxBytes, signal}) => {exitCode, stdout, stderr, truncated}
   * @param options.root the workspace root on the machine git runs on
   * @param options.git the git executable there (default `git`)
   */
  constructor({run,root,git='git',credentialScheme='https',protocols}) {
    requireThat(typeof run==='function' && typeof root==='string' && root.startsWith('/'),'invalid-git-service');
    this.run=run;this.root=root;this.git=git;this.queue=Promise.resolve();this.checkedAt=0;
    // Only the tests of the credential mechanism change these (a local http server instead of https).
    this.credentialScheme=credentialScheme;this.protocols=protocols;
  }

  async #git(args,{ok=[0],env={},maxBytes=LIMITS.output,signal,readOnly=false,timeoutMs,secrets=[]}={}) {
    const result=await this.run([this.git,...BASE_CONFIG,...args],{cwd:this.root,env:{...BASE_ENV,...(readOnly?{GIT_OPTIONAL_LOCKS:'0'}:{}),...env},maxBytes,signal,...(timeoutMs?{timeoutMs}:{})});
    if(!ok.includes(result.exitCode)) {
      // What git said, without any token it was given (git does not print one, but a remote's message could echo a URL).
      const said=redact(String(result.stderr||result.stdout||''),secrets);
      // The lines git marks as the failure come first (a push's advice follows them and would push them out of view).
      const lines=said.trim().split('\n'),marked=lines.filter(line=>/^(?:fatal|error):/i.test(line));
      let detail=(marked.length>0?marked.slice(0,4):lines.slice(-4)).join(' ').slice(0,500);
      // Git words "I do not know who you are" three ways (which one depends on its version and on the account's real name);
      // all of them mean the same thing and the way out is the same.
      if(IDENTITY_UNKNOWN.test(said)) detail=`git does not know who is committing on this machine: set user.name and user.email there (git config --global user.name "Your Name"), or give a name and email for this commit. Git said: ${detail}`.slice(0,600);
      throw Object.assign(new StudioError('git-failed',detail || `git ${args[0]} exited ${result.exitCode}`),{exitCode:result.exitCode,stderr:redact(String(result.stderr ?? ''),secrets)});
    }
    return result;
  }
  /** Writes take the repository's index lock one at a time; reads never wait for them. */
  #write(action,{network=false}={}) {
    const guarded=async()=>{await this.guard(undefined,{fresh:true,network});return action();};
    const work=this.queue.then(guarded,guarded);
    this.queue=work.then(()=>undefined,()=>undefined);
    return work;
  }

  /**
   * Refuse a repository whose own configuration would make git run programs (see the header). A clean verdict
   * is trusted for a moment so a burst of reads costs one check; writes always check afresh.
   */
  async guard(signal,{fresh=false,network=false}={}) {
    if(!fresh && this.checkedAt>0 && Date.now()-this.checkedAt<GUARD_TTL_MS) return;
    const result=await this.run([this.git,...BASE_CONFIG,'config','--show-scope','--list','-z'],{cwd:this.root,env:{...BASE_ENV,GIT_OPTIONAL_LOCKS:'0'},maxBytes:LIMITS.output,signal});
    // Anything but a listing (not a repository, an old git without --show-scope) is for the real command to report.
    if(result.exitCode!==0) return;
    const bad=unsafeConfigKeys(parseConfigList(result.stdout),{network});
    this.checkedAt=0;
    requireThat(bad.length===0,'git-unsafe-config',`the repository's own configuration (${bad.slice(0,5).join(', ')}) makes git run programs; review .git/config in a terminal before using it here`);
    this.checkedAt=Date.now();
  }

  /** `{repository:false}` outside a repository, otherwise where the workspace sits in it. */
  async repository(signal,{trusted=false}={}) {
    if(!trusted) await this.guard(signal);
    const result=await this.run([this.git,...BASE_CONFIG,'rev-parse','--show-toplevel','--show-prefix'],{cwd:this.root,env:{...BASE_ENV,GIT_OPTIONAL_LOCKS:'0'},maxBytes:4096,signal});
    if(result.exitCode!==0) {
      if(/not a git repository/i.test(result.stderr)) return {repository:false};
      throw Object.assign(new StudioError('git-failed',String(result.stderr).trim().slice(0,500)),{stderr:result.stderr});
    }
    const [toplevel,prefix=''] = String(result.stdout).split('\n');
    return {repository:true,toplevel,prefix};
  }

  /** `trusted` is for the steps of a write, which has just checked the repository afresh itself. */
  async status(signal,{trusted=false}={}) {
    const where=await this.repository(signal,{trusted});
    if(!where.repository) return {repository:false};
    const {stdout,truncated}=await this.#git(['status','--porcelain=v2','--branch','-z','--untracked-files=normal','--no-renames','--','.'],{readOnly:true,signal});
    return {repository:true,toplevel:where.toplevel,truncated,...parseStatus(String(stdout),where.prefix)};
  }

  /** The diff of one path: staged or not; an untracked file is shown as entirely added. */
  async diff({path,staged=false,untracked=false},signal) {
    const target=literalPath(path);
    await this.guard(signal);
    const flags=['--no-color','--no-ext-diff','--no-textconv','--no-renames','-U3'];
    const result=untracked
      ?await this.#git(['diff','--no-index',...flags,'--','/dev/null',target],{ok:[0,1],maxBytes:LIMITS.diff,readOnly:true,signal})
      :await this.#git(['diff',...(staged?['--cached']:[]),...flags,'--',target],{maxBytes:LIMITS.diff,readOnly:true,signal});
    return {path:target,staged,text:String(result.stdout),truncated:result.truncated===true};
  }

  async log({limit=30,ref}={},signal) {
    requireThat(Number.isInteger(limit) && limit>=1 && limit<=LIMITS.log,'invalid-git-limit');
    if(ref!==undefined) requireThat(typeof ref==='string' && BRANCH.test(ref),'invalid-git-ref');
    const result=await this.#git(['log','-n',String(limit),'--no-color','--no-show-signature','--no-notes',`--format=${LOG_FORMAT}`,...(ref?[ref]:[]),'--'],{ok:[0,128],readOnly:true,signal});
    if(result.exitCode===0) return {commits:parseLog(String(result.stdout))};
    // A branch with no commits yet is an empty history; any other failure (an unknown ref) is an error.
    if(/does not have any commits yet/i.test(result.stderr)) return {commits:[]};
    throw Object.assign(new StudioError('git-failed',String(result.stderr).trim().slice(0,500)),{stderr:result.stderr});
  }

  async branches(signal) {
    const result=await this.#git(['for-each-ref','--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(upstream:short)%1f%(objectname:short)%1f%(subject)','refs/heads','refs/remotes'],{readOnly:true,signal});
    const branches=String(result.stdout).split('\n').filter(Boolean).map(line=>{
      const [head,ref,name,upstream,commit,subject]=line.split('\x1f');
      return {name,ref,remote:ref.startsWith('refs/remotes/'),current:head==='*',upstream:upstream||null,commit,subject};
    }).filter(branch=>!branch.name.endsWith('/HEAD'));
    return {branches};
  }

  async stage(paths,signal) {const list=literalPaths(paths);return this.#write(async()=>{await this.#git(['add','--',...list],{signal});return this.status(signal,{trusted:true});});}
  async unstage(paths,signal) {const list=literalPaths(paths);return this.#write(async()=>{await this.#git(['reset','-q','--',...list],{ok:[0,1],signal});return this.status(signal,{trusted:true});});}

  /** Throw away changes to paths: tracked files go back to the index, untracked ones are deleted. Needs `confirm: true`. */
  async discard({paths,confirm},signal) {
    requireThat(confirm===true,'confirmation-required','discarding cannot be undone: pass confirm: true');
    const list=literalPaths(paths);
    return this.#write(async()=>{
      const current=await this.status(signal,{trusted:true});
      requireThat(current.repository,'not-a-repository');
      const byPath=new Map(current.entries.map(entry=>[entry.path,entry]));
      const untracked=list.filter(path=>byPath.get(path)?.kind==='untracked'),tracked=list.filter(path=>!untracked.includes(path));
      if(tracked.length) await this.#git(['restore','--worktree','--',...tracked],{signal});
      if(untracked.length) await this.#git(['clean','-f','-q','-d','--',...untracked],{signal});
      return this.status(signal,{trusted:true});
    });
  }

  /** Commit what is staged. `identity` (name and email) applies to this commit only. */
  async commit({message,amend=false,identity},signal) {
    requireThat(typeof message==='string' && message.trim().length>0 && message.length<=LIMITS.message && !message.includes('\0'),'invalid-commit-message');
    const args=[];
    if(identity!==undefined) {
      requireThat(identity!==null && typeof identity==='object' && typeof identity.name==='string' && typeof identity.email==='string'
        && /^[^\n\0]{1,200}$/.test(identity.name) && /^[^\s<>\0]{1,200}$/.test(identity.email),'invalid-git-identity');
      args.push('-c',`user.name=${identity.name}`,'-c',`user.email=${identity.email}`);
    }
    return this.#write(async()=>{
      await this.#git([...args,'commit','-q','--no-verify','--no-gpg-sign',...(amend?['--amend']:[]),'-m',message],{signal});
      const head=await this.log({limit:1},signal);
      return {commit:head.commits[0] ?? null};
    });
  }

  /** Switch branch, or create one and switch to it. */
  async switchBranch({branch,create=false},signal) {
    requireThat(typeof branch==='string' && BRANCH.test(branch),'invalid-git-ref');
    return this.#write(async()=>{
      await this.#git(['check-ref-format','--branch',branch],{signal});
      await this.#git(['switch','-q',...(create?['-c']:[]),branch],{signal});
      return this.status(signal,{trusted:true});
    });
  }

  /** Line counts of every changed path, kept apart for the two sides: `{staged, unstaged}`, each `{path: counts}`. */
  async numstat(signal) {
    await this.guard(signal);
    const flags=['diff','--numstat','-z','--no-renames','--no-ext-diff','--no-textconv','--relative'];
    const [unstaged,staged]=await Promise.all([
      this.#git([...flags,'--','.'],{ok:[0,1],readOnly:true,signal}),
      this.#git([...flags,'--cached','--','.'],{ok:[0,1,128],readOnly:true,signal}),
    ]);
    return {staged:parseNumstat(staged.stdout),unstaged:parseNumstat(unstaged.stdout)};
  }

  /** One path's whole uncommitted change, working tree against HEAD (the editor's gutter); empty before the first commit. */
  async diffHead({path},signal) {
    const target=literalPath(path);
    await this.guard(signal);
    const flags=['--no-color','--no-ext-diff','--no-textconv','--no-renames','-U3'];
    let result=await this.#git(['diff','HEAD',...flags,'--',target],{ok:[0,1,128],maxBytes:LIMITS.diff,readOnly:true,signal});
    // Before the first commit there is no HEAD: the question is then what the index would commit.
    if(result.exitCode===128) result=await this.#git(['diff','--cached',...flags,'--',target],{ok:[0,1,128],maxBytes:LIMITS.diff,readOnly:true,signal});
    return {diff:result.exitCode===0?String(result.stdout):'',truncated:result.truncated===true};
  }

  /** The diff of the whole workspace, unstaged or staged; untracked files are not in it (the status lists them). */
  async diffAll({staged=false}={},signal) {
    await this.guard(signal);
    const result=await this.#git(['diff',...(staged?['--cached']:[]),'--no-color','--no-ext-diff','--no-textconv','--no-renames','-U3','--','.'],{ok:[0,1,128],maxBytes:LIMITS.diff,readOnly:true,signal});
    return {diff:result.exitCode===0?String(result.stdout):'',truncated:result.truncated===true};
  }

  /** What one commit changed. */
  async commitDiff({hash},signal) {
    requireThat(typeof hash==='string' && SHORT_OID.test(hash),'invalid-git-ref');
    await this.guard(signal);
    const result=await this.#git(['show','--no-color','--no-ext-diff','--no-textconv','--no-renames','-U3','--format=',hash,'--'],{maxBytes:LIMITS.diff,readOnly:true,signal});
    return {diff:String(result.stdout),truncated:result.truncated===true};
  }

  /** A file as it was at HEAD, at a commit, or in the index (`rev` ':'); `null` when that revision has no such path. */
  async show({rev,path},signal) {
    requireThat(typeof rev==='string' && (rev==='HEAD' || rev===':' || SHORT_OID.test(rev)),'invalid-git-ref');
    const target=literalPath(path);
    await this.guard(signal);
    const result=await this.#git(['show',rev===':'?`:${target}`:`${rev}:${target}`],{ok:[0,128],maxBytes:LIMITS.diff,readOnly:true,signal});
    return {content:result.exitCode===0?String(result.stdout):null};
  }

  /** The newest commits of every ref, the way the commit list of the Git panel reads them. */
  async logAll({count=30,skip=0}={},signal) {
    requireThat(Number.isInteger(count) && count>=1 && count<=LIMITS.log && Number.isInteger(skip) && skip>=0 && skip<=GRAPH_MAX_OFFSET,'invalid-git-limit');
    await this.guard(signal);
    const result=await this.#git(['log','--all','--topo-order','-n',String(count),'--skip',String(skip),'--decorate=short','--no-color','--no-show-signature','--no-notes',
      '--pretty=format:%h%x1f%s%x1f%an%x1f%ai%x1f%H%x1f%D%x1f%P%x1e','--'],{ok:[0,128],maxBytes:HISTORY_BYTES,readOnly:true,signal});
    if(result.exitCode!==0) return [];
    return String(result.stdout).split('\x1e').map(record=>record.replace(/^\n/,'')).filter(Boolean).map(record=>{
      const [hash,subject,author,date,hashFull,refs,parents]=record.split('\x1f');
      return {hash,hashFull,parents:parents?parents.split(' '):[],subject,author,date,refs:refs ?? ''};
    });
  }

  /** The refs and HEAD, and a fingerprint of them: a page cursor from another state of the repository is refused as stale. */
  async #snapshot({branch,toplevel},signal) {
    const raw=String((await this.#git(['for-each-ref','--sort=refname','--format=%(refname)%00%(objectname)','refs/heads/','refs/remotes/'],{readOnly:true,maxBytes:HISTORY_BYTES,signal})).stdout);
    const branches=raw.trimEnd().split('\n').filter(Boolean).map(line=>{
      const [ref,hashFull]=line.split('\0');
      if(!ref || !OID.test(hashFull ?? '')) throw graphFailure('git-failed','Invalid Git reference output');
      return {ref,name:ref.replace(/^refs\/(heads|remotes)\//,''),hashFull};
    });
    if(branches.length>GRAPH_MAX_BRANCHES) throw graphFailure('graph-limit',`Too many branches for graph (limit ${GRAPH_MAX_BRANCHES})`);
    const head=String((await this.#git(['rev-parse','--verify','--quiet','HEAD'],{ok:[0,1],readOnly:true,signal})).stdout).trim();
    const symbolic=String((await this.#git(['symbolic-ref','--quiet','HEAD'],{ok:[0,1],readOnly:true,signal})).stdout).trim();
    if(head && !OID.test(head)) throw graphFailure('git-failed','Invalid HEAD');
    if(!head && (!symbolic || branches.some(item=>item.ref===symbolic))) throw graphFailure('git-failed','Cannot resolve HEAD');
    const rawTags=String((await this.#git(['for-each-ref','--sort=refname',`--count=${GRAPH_MAX_TAGS}`,'--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)','refs/tags/'],{readOnly:true,maxBytes:HISTORY_BYTES,signal})).stdout);
    const tags=rawTags.trimEnd().split('\n').filter(Boolean).flatMap(line=>{
      const [ref,object,type,peeled,peeledType]=line.split('\0');
      const hashFull=peeled || object;
      if((peeled?peeledType:type)!=='commit') return [];
      if(!ref?.startsWith('refs/tags/') || !OID.test(hashFull ?? '')) throw graphFailure('git-failed','Invalid Git tag output');
      return [{name:`tag: ${ref.slice('refs/tags/'.length)}`,hashFull}];
    });
    const fingerprint=createHash('sha256').update(JSON.stringify({root:toplevel,branch,branches,tags:rawTags,head,symbolic})).digest('hex');
    const selected=branch===undefined?undefined:branches.find(item=>item.ref===branch);
    const tips=branch===undefined?[...new Set([...branches.map(item=>item.hashFull),...(head?[head]:[])])].sort():selected?[selected.hashFull]:[];
    const decorations=new Map();
    for(const item of [...branches,...tags]) decorations.set(item.hashFull,[...(decorations.get(item.hashFull) ?? []),item.name]);
    if(head) decorations.set(head,['HEAD',...(decorations.get(head) ?? [])]);
    return {branches,fingerprint,tips,decorations,selected};
  }

  /** Commits of all branches (or one) in graph order with their parents, a page at a time; a cursor pins the state it was issued in. */
  async graph({branch,count=50,cursor}={},signal) {
    requireThat(typeof count==='number' && Number.isSafeInteger(count) && count>=1,'invalid-git-limit');
    if(branch!==undefined) requireThat(typeof branch==='string' && branch.length<=1024 && /^refs\/(heads|remotes)\/.+/.test(branch),'invalid-git-ref');
    const limit=Math.min(count,200),position=decodeCursor(cursor);
    const where=await this.repository(signal);
    if(!where.repository) {
      if(position) throw graphFailure('graph-stale','Graph repository changed; refresh');
      return {isRepo:false,entries:[],branches:[],hasMore:false,snapshot:''};
    }
    const before=await this.#snapshot({branch,toplevel:where.toplevel},signal);
    if(position && position.fingerprint!==before.fingerprint) throw graphFailure('graph-stale','Graph changed; refresh');
    if(branch!==undefined && !before.selected) throw graphFailure('bad-request','Unknown graph branch');
    const offset=position?.offset ?? 0;
    let entries=[];
    if(before.tips.length) {
      const result=await this.#git(['log','--topo-order','--no-decorate','--no-show-signature','--encoding=UTF-8',`--max-count=${limit+1}`,`--skip=${offset}`,
        '--format=%H%x00%P%x00%an%x00%ai%x00%s%x00%B%x00',...before.tips,'--'],{readOnly:true,maxBytes:HISTORY_BYTES,signal});
      entries=parseGraphRecords(result.stdout,before.decorations);
    }
    const after=await this.#snapshot({branch,toplevel:where.toplevel},signal);
    if(after.fingerprint!==before.fingerprint) throw graphFailure('graph-stale','Graph changed; refresh');
    const hasMore=entries.length>limit;
    if(hasMore && offset+limit>GRAPH_MAX_OFFSET) throw graphFailure('graph-limit',`Graph history limit reached (${GRAPH_MAX_OFFSET})`);
    return {isRepo:true,root:where.toplevel,entries:entries.slice(0,limit),branches:before.branches,hasMore,...(hasMore?{nextCursor:encodeCursor(before.fingerprint,offset+limit)}:{}),snapshot:before.fingerprint};
  }

  /** The same pages without the branch list, for a repository with too many branches to draw. */
  async history({count=50,cursor}={},signal) {
    requireThat(typeof count==='number' && Number.isSafeInteger(count) && count>=1,'invalid-git-limit');
    const limit=Math.min(count,200),position=decodeCursor(cursor);
    const where=await this.repository(signal);
    if(!where.repository) {
      if(position) throw graphFailure('graph-stale','History repository changed; refresh');
      return {isRepo:false,entries:[],hasMore:false,snapshot:''};
    }
    const before=await this.#snapshot({toplevel:where.toplevel},signal);
    if(position && position.fingerprint!==before.fingerprint) throw graphFailure('graph-stale','History changed; refresh');
    const offset=position?.offset ?? 0;
    const result=await this.#git(['log','--branches','--remotes','HEAD','--topo-order','--no-decorate','--no-show-signature','--encoding=UTF-8',`--max-count=${limit+1}`,`--skip=${offset}`,
      '--format=%H%x00%P%x00%an%x00%ai%x00%s%x00%B%x00','--'],{ok:[0,128],readOnly:true,maxBytes:HISTORY_BYTES,signal});
    const entries=result.exitCode===0?parseGraphRecords(result.stdout,before.decorations):[];
    const after=await this.#snapshot({toplevel:where.toplevel},signal);
    if(after.fingerprint!==before.fingerprint) throw graphFailure('graph-stale','History changed; refresh');
    const hasMore=entries.length>limit;
    if(hasMore && offset+limit>GRAPH_MAX_OFFSET) throw graphFailure('graph-limit',`History limit reached (${GRAPH_MAX_OFFSET})`);
    return {isRepo:true,root:where.toplevel,entries:entries.slice(0,limit),hasMore,...(hasMore?{nextCursor:encodeCursor(before.fingerprint,offset+limit)}:{}),snapshot:before.fingerprint};
  }

  /** Stage or unstage everything under the workspace. */
  async stageAll(signal) {return this.#write(async()=>{await this.#git(['add','-A','--','.'],{signal});return this.status(signal,{trusted:true});});}
  async unstageAll(signal) {return this.#write(async()=>{await this.#git(['reset','-q','--','.'],{ok:[0,1],signal});return this.status(signal,{trusted:true});});}

  /** Undo one commit with a new commit, or apply one onto the current branch; a conflict is left for a terminal, as git leaves it. */
  async revert({hash},signal) {
    requireThat(typeof hash==='string' && SHORT_OID.test(hash),'invalid-git-ref');
    return this.#write(async()=>{await this.#git(['revert','--no-edit',hash],{signal});return this.status(signal,{trusted:true});});
  }
  async cherryPick({hash},signal) {
    requireThat(typeof hash==='string' && SHORT_OID.test(hash),'invalid-git-ref');
    return this.#write(async()=>{await this.#git(['cherry-pick',hash],{signal});return this.status(signal,{trusted:true});});
  }

  /**
   * Push the current branch to its upstream (`git push`); a branch without one fails with git's own message, as in a terminal.
   * `credentials` ([{host, username, token}], from the host's profile) are offered to https remotes on those hosts only.
   */
  async push({credentials=[]}={},signal) {return this.#network(['push','--no-recurse-submodules'],credentials,signal);}
  /** Bring the upstream's changes in by fast-forward only (`git pull --ff-only`): a diverged branch fails, it is never merged here. */
  async pull({credentials=[]}={},signal) {return this.#network(['pull','--ff-only','--no-recurse-submodules'],credentials,signal);}

  async #network(args,credentials,signal) {
    const {config,env,secrets}=credentialConfig(credentials,this.credentialScheme);
    return this.#write(async()=>{
      const result=await this.#git([...config,...args],{signal,secrets,timeoutMs:NETWORK_TIMEOUT_MS,
        env:{...NETWORK_ENV,...(this.protocols?{GIT_ALLOW_PROTOCOL:this.protocols}:{}),...env}});
      return {output:redact(String(result.stderr||result.stdout).trim().slice(-2000),secrets)};
    },{network:true});
  }

  async init(signal) {
    return this.#write(async()=>{
      requireThat(!(await this.repository(signal,{trusted:true})).repository,'already-a-repository');
      await this.#git(['init','-q','-b','main'],{signal});
      return this.status(signal,{trusted:true});
    });
  }
}
