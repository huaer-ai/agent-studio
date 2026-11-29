// Structured Git for a workspace: what the Git panel shows and does, run on the host.
//
// Everything goes through one injected `run(argv, {cwd, env, maxBytes, signal})`, which in
// production is a process started on the workspace's host and in tests a local child process,
// so the same code is exercised against real git either way.
//
// A person drives this from a browser, so it is built to be safe to point at any repository:
//  - hooks never run (`core.hooksPath=/dev/null`), no external diff or textconv program runs,
//    no pager, no editor, no prompt, no credential helper: a repository's own configuration and
//    attributes cannot make a status or a commit execute anything;
//  - every path is a literal pathspec (`GIT_LITERAL_PATHSPECS`) after `--`, relative and inside the
//    workspace, so a file called `--help`, `-x`, `*` or `:(top)x` means just that;
//  - output is bounded; a command that fails says why in the error, not "failed".
import {posix} from 'node:path';
import {StudioError,requireThat} from '../store.mjs';

export const LIMITS=Object.freeze({output:1<<20,diff:512*1024,log:200,paths:500,message:10000});
const BASE_CONFIG=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.pager=cat','-c','core.editor=:','-c','credential.helper=','-c','advice.detachedHead=false','-c','color.ui=false'];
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
const LOG_FORMAT='%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s%x1e';

export class GitService {
  /**
   * @param options.run async (argv, {cwd, env, maxBytes, signal}) => {exitCode, stdout, stderr, truncated}
   * @param options.root the workspace root on the machine git runs on
   * @param options.git the git executable there (default `git`)
   */
  constructor({run,root,git='git'}) {
    requireThat(typeof run==='function' && typeof root==='string' && root.startsWith('/'),'invalid-git-service');
    this.run=run;this.root=root;this.git=git;this.queue=Promise.resolve();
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
    const work=this.queue.then(action,action);
    this.queue=work.then(()=>undefined,()=>undefined);
    return work;
  }

  /** `{repository:false}` outside a repository, otherwise where the workspace sits in it. */
  async repository(signal) {
    const result=await this.run([this.git,...BASE_CONFIG,'rev-parse','--show-toplevel','--show-prefix'],{cwd:this.root,env:{...BASE_ENV,GIT_OPTIONAL_LOCKS:'0'},maxBytes:4096,signal});
    if(result.exitCode!==0) {
      if(/not a git repository/i.test(result.stderr)) return {repository:false};
      throw Object.assign(new StudioError('git-failed',String(result.stderr).trim().slice(0,500)),{stderr:result.stderr});
    }
    const [toplevel,prefix=''] = String(result.stdout).split('\n');
    return {repository:true,toplevel,prefix};
  }

  async status(signal) {
    const where=await this.repository(signal);
    if(!where.repository) return {repository:false};
    const {stdout,truncated}=await this.#git(['status','--porcelain=v2','--branch','-z','--untracked-files=normal','--no-renames','--','.'],{readOnly:true,signal});
    return {repository:true,toplevel:where.toplevel,truncated,...parseStatus(String(stdout),where.prefix)};
  }

  /** The diff of one path: staged or not; an untracked file is shown as entirely added. */
  async diff({path,staged=false,untracked=false},signal) {
    const target=literalPath(path);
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

  async stage(paths,signal) {const list=literalPaths(paths);return this.#write(async()=>{await this.#git(['add','--',...list],{signal});return this.status(signal);});}
  async unstage(paths,signal) {const list=literalPaths(paths);return this.#write(async()=>{await this.#git(['reset','-q','--',...list],{ok:[0,1],signal});return this.status(signal);});}

  /** Throw away changes to paths: tracked files go back to the index, untracked ones are deleted. Needs `confirm: true`. */
  async discard({paths,confirm},signal) {
    requireThat(confirm===true,'confirmation-required','discarding cannot be undone: pass confirm: true');
    const list=literalPaths(paths);
    return this.#write(async()=>{
      const current=await this.status(signal);
      requireThat(current.repository,'not-a-repository');
      const byPath=new Map(current.entries.map(entry=>[entry.path,entry]));
      const untracked=list.filter(path=>byPath.get(path)?.kind==='untracked'),tracked=list.filter(path=>!untracked.includes(path));
      if(tracked.length) await this.#git(['restore','--worktree','--',...tracked],{signal});
      if(untracked.length) await this.#git(['clean','-f','-q','-d','--',...untracked],{signal});
      return this.status(signal);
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
      return this.status(signal);
    });
  }

  async init(signal) {
    return this.#write(async()=>{
      requireThat(!(await this.repository(signal)).repository,'already-a-repository');
      await this.#git(['init','-q','-b','main'],{signal});
      return this.status(signal);
    });
  }
}
