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
import {StudioError,requireThat} from '../store.mjs';

export const LIMITS=Object.freeze({output:1<<20,diff:512*1024,log:200,paths:500,message:10000});
const BASE_CONFIG=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.pager=cat','-c','core.editor=:','-c','credential.helper=','-c','advice.detachedHead=false','-c','color.ui=false',
  '-c','gpg.program=false','-c','gpg.openpgp.program=false','-c','gpg.x509.program=false','-c','gpg.ssh.program=false','-c','log.showSignature=false'];
// The only filter commands accepted from a repository's own configuration: git-lfs as it installs itself.
const LFS_FILTERS=new Set(['git-lfs clean -- %f','git-lfs smudge -- %f','git-lfs smudge --skip -- %f','git-lfs filter-process','git-lfs filter-process --skip']);
const GUARD_TTL_MS=1000;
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
/** The keys of a repository's own configuration (local and worktree layers) that name programs git would run, or move the work tree. */
export function unsafeConfigKeys(entries) {
  const bad=[];
  for(const {scope,key,value} of entries) {
    if(scope!=='local' && scope!=='worktree') continue;
    if(/^filter\..+\.(?:clean|smudge|process)$/.test(key)) {if(!LFS_FILTERS.has(value.trim())) bad.push(key);}
    else if(/^include\.path$|^includeif\..+\.path$|^core\.worktree$|^merge\..+\.driver$/.test(key)) bad.push(key);
  }
  return [...new Set(bad)];
}
const LOG_FORMAT='%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s%x1e';

export class GitService {
  /**
   * @param options.run async (argv, {cwd, env, maxBytes, signal}) => {exitCode, stdout, stderr, truncated}
   * @param options.root the workspace root on the machine git runs on
   * @param options.git the git executable there (default `git`)
   */
  constructor({run,root,git='git'}) {
    requireThat(typeof run==='function' && typeof root==='string' && root.startsWith('/'),'invalid-git-service');
    this.run=run;this.root=root;this.git=git;this.queue=Promise.resolve();this.checkedAt=0;
  }

  async #git(args,{ok=[0],env={},maxBytes=LIMITS.output,signal,readOnly=false}={}) {
    const result=await this.run([this.git,...BASE_CONFIG,...args],{cwd:this.root,env:{...BASE_ENV,...(readOnly?{GIT_OPTIONAL_LOCKS:'0'}:{}),...env},maxBytes,signal});
    if(!ok.includes(result.exitCode)) {
      const detail=String(result.stderr||result.stdout||'').trim().split('\n').slice(-4).join(' ').slice(0,500);
      throw Object.assign(new StudioError('git-failed',detail || `git ${args[0]} exited ${result.exitCode}`),{exitCode:result.exitCode,stderr:result.stderr});
    }
    return result;
  }
  /** Writes take the repository's index lock one at a time; reads never wait for them. */
  #write(action) {
    const guarded=async()=>{await this.guard(undefined,{fresh:true});return action();};
    const work=this.queue.then(guarded,guarded);
    this.queue=work.then(()=>undefined,()=>undefined);
    return work;
  }

  /**
   * Refuse a repository whose own configuration would make git run programs (see the header). A clean verdict
   * is trusted for a moment so a burst of reads costs one check; writes always check afresh.
   */
  async guard(signal,{fresh=false}={}) {
    if(!fresh && this.checkedAt>0 && Date.now()-this.checkedAt<GUARD_TTL_MS) return;
    const result=await this.run([this.git,...BASE_CONFIG,'config','--show-scope','--list','-z'],{cwd:this.root,env:{...BASE_ENV,GIT_OPTIONAL_LOCKS:'0'},maxBytes:LIMITS.output,signal});
    // Anything but a listing (not a repository, an old git without --show-scope) is for the real command to report.
    if(result.exitCode!==0) return;
    const bad=unsafeConfigKeys(parseConfigList(result.stdout));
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

  async init(signal) {
    return this.#write(async()=>{
      requireThat(!(await this.repository(signal,{trusted:true})).repository,'already-a-repository');
      await this.#git(['init','-q','-b','main'],{signal});
      return this.status(signal,{trusted:true});
    });
  }
}
