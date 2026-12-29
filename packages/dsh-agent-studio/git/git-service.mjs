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
import { createHash } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import {
  BASE_CONFIG, BASE_ENV, BRANCH, GRAPH_MAX_OFFSET, GRAPH_MAX_TAGS, GUARD_TTL_MS,
  HISTORY_BYTES, IDENTITY_UNKNOWN, LIMITS, LOG_FORMAT, NETWORK_ENV, NETWORK_TIMEOUT_MS, OID, SHORT_OID,
  authorRegexPattern, buildRepositorySummary, credentialConfig, decodeCursor, encodeCursor, gatewayGitConfig, graphFailure, literalPath, literalPaths,
  parseAuthorIdentity, parseConfigList, parseGraphBranches, parseGraphRecords, parseGraphTags, parseLog, parseNumstat, parseShortlogAuthors, parseStatus, redact, unsafeConfigKeys,
} from './git-parse.mjs';
import { runBlame, runWorktrees } from './git-extra.mjs';

export {
  LIMITS, NETWORK_TIMEOUT_MS, literalPath, parseNumstat, parseStatus, parseLog,
  parseConfigList, unsafeConfigKeys, credentialConfig, gatewayGitConfig,
};

export class GitService {
  /**
   * @param options.run async (argv, {cwd, env, maxBytes, signal}) => {exitCode, stdout, stderr, truncated}
   * @param options.root the workspace root on the machine git runs on
   * @param options.git the git executable there (default `git`)
   * @param options.sandbox true for Docker --network none sandboxes (forces zero-secret Egress Gateway routing, I10)
   */
  constructor({run,root,git='git',credentialScheme='https',protocols,sandbox=false}) {
    requireThat(typeof run==='function' && typeof root==='string' && root.startsWith('/'),'invalid-git-service');
    this.run=run;this.root=root;this.git=git;this.queue=Promise.resolve();this.checkedAt=0;
    // Only the tests of the credential mechanism change these (a local http server instead of https).
    this.credentialScheme=credentialScheme;this.protocols=protocols;this.sandbox=sandbox===true;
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
  #write(action,{network=false,signal}={}) {
    signal?.throwIfAborted();
    const waitSlot=()=>{
      if(!signal) return this.queue;
      return new Promise((resolve,reject)=>{
        if(signal.aborted) { reject(signal.reason); return; }
        const onAbort=()=>reject(signal.reason);
        signal.addEventListener('abort',onAbort,{once:true});
        this.queue.then(
          ()=>{ signal.removeEventListener('abort',onAbort); resolve(); },
          ()=>{ signal.removeEventListener('abort',onAbort); resolve(); },
        );
      });
    };
    const guarded=async()=>{
      signal?.throwIfAborted();
      await this.guard(signal,{fresh:true,network});
      signal?.throwIfAborted();
      return action();
    };
    const queued=waitSlot().then(guarded);
    this.queue=this.queue.then(
      ()=>queued.then(()=>undefined,()=>undefined),
      ()=>queued.then(()=>undefined,()=>undefined),
    );
    return queued;
  }

  /**
   * Refuse a repository whose own configuration would make git run programs (see the header). A clean verdict
   * is trusted for a moment so a burst of reads costs one check; writes always check afresh.
   */
  async guard(signal,{fresh=false,network=false}={}) {
    if(!fresh && this.checkedAt>0 && Date.now()-this.checkedAt<GUARD_TTL_MS) return;
    this.checkedAt=0;
    const result=await this.run([this.git,...BASE_CONFIG,'config','--no-includes','--show-scope','--list','-z'],{cwd:this.root,env:{...BASE_ENV,GIT_OPTIONAL_LOCKS:'0'},maxBytes:LIMITS.output,signal});
    if(result.exitCode!==0) {
      const detail=redact(String(result.stderr || result.stdout || '').trim(),[]).slice(0,500);
      throw Object.assign(new StudioError('git-unsafe-config',detail ? `cannot verify repository git configuration: ${detail}` : `cannot verify repository git configuration (exit ${result.exitCode})`),{exitCode:result.exitCode,stderr:redact(String(result.stderr ?? ''),[])});
    }
    if(result.truncated===true) {
      throw new StudioError('git-unsafe-config','cannot verify repository git configuration: config output was truncated');
    }
    const bad=unsafeConfigKeys(parseConfigList(result.stdout),{network});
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
    const {stdout,truncated}=await this.#git(['status','--porcelain=v2','--branch','-z','--untracked-files=normal','--no-renames','--ignore-submodules=dirty','--','.'],{readOnly:true,signal});
    return {repository:true,toplevel:where.toplevel,truncated,...parseStatus(String(stdout),where.prefix)};
  }

  /** Summary row(s) for Better Sidebar 0.36+ Source Control Repositories tree. */
  async repositories(signal) {
    if(!(await this.repository(signal)).repository) return [];
    const [rawStatus,rawRemotes,rawDirs]=await Promise.all([
      this.#git(['status','--porcelain=v2','--branch','-z','--untracked-files=no','--ignore-submodules=dirty'],{readOnly:true,signal}),
      this.#git(['remote'],{readOnly:true,ok:[0,1],signal}),
      this.#git(['rev-parse','--git-dir','--git-common-dir'],{readOnly:true,ok:[0,1],signal}),
    ]);
    const {branch}=parseStatus(String(rawStatus.stdout),'');
    const tag=branch.detached && branch.oid
      ?String((await this.#git(['tag','--points-at','HEAD'],{readOnly:true,ok:[0,1],signal}).catch(()=>({stdout:''}))).stdout ?? '').split(/\r?\n/).map(l=>l.trim()).find(Boolean) ?? ''
      :'';
    return [buildRepositorySummary({root:this.root,branch,tag,rawRemotes:rawRemotes.stdout,rawDirs:rawDirs.stdout})];
  }

  worktrees(signal) { return runWorktrees(s => this.repository(s), (a, o) => this.#git(a, o), signal); }
  blame({path,startLine,endLine}={},signal) { return runBlame(s => this.repository(s), (a, o) => this.#git(a, o), literalPath(path), { startLine, endLine, maxBytes: LIMITS.diff, signal }); }

  /** Validate an untracked diff path via Git's symlink-aware pathspec resolution inside the repository (#238). */
  async #assertUntrackedPath(target,signal) {
    let probe;
    try {
      probe=await this.#git(['ls-files','--others','--cached','-z','--',target],{readOnly:true,signal});
    } catch(err) {
      const detail=String(err?.stderr || err?.message || '');
      if(/beyond a symbolic link|outside repository/i.test(detail)) {
        throw new StudioError('git-outside-workspace',`path is outside the repository or behind a symbolic link: ${target}`);
      }
      if(/not a git repository/i.test(detail)) {
        throw new StudioError('not-a-repository','this directory is not a Git repository');
      }
      throw err;
    }
    const entries=[...new Set(String(probe.stdout).split('\0').filter(Boolean))];
    if(probe.truncated===true || entries.length!==1 || entries[0]!==target) {
      const isGitMeta=target==='.git' || target.startsWith('.git/') || target.includes('/.git/') || target.endsWith('/.git');
      throw new StudioError(isGitMeta?'git-outside-workspace':'not-found',isGitMeta?`cannot diff internal git path: ${target}`:`path is not an accessible file in the repository: ${target}`);
    }
  }

  /** The diff of one path: staged or not; an untracked file is shown as entirely added. */
  async diff({path,staged=false,untracked=false},signal) {
    const target=literalPath(path);
    await this.guard(signal);
    if(untracked) await this.#assertUntrackedPath(target,signal);
    const flags=['--no-color','--no-ext-diff','--no-textconv','--no-renames','-U3'];
    const result=untracked
      ?await this.#git(['diff','--no-index',...flags,'--','/dev/null',target],{ok:[0,1],maxBytes:LIMITS.diff,readOnly:true,signal})
      :await this.#git(['diff',...(staged?['--cached']:[]),'--ignore-submodules=dirty',...flags,'--',target],{maxBytes:LIMITS.diff,readOnly:true,signal});
    return {path:target,staged,text:String(result.stdout),truncated:result.truncated===true};
  }

  async log({limit=30,ref}={},signal) {
    requireThat(Number.isInteger(limit) && limit>=1 && limit<=LIMITS.log,'invalid-git-limit');
    if(ref!==undefined) requireThat(typeof ref==='string' && BRANCH.test(ref),'invalid-git-ref');
    await this.guard(signal);
    const result=await this.#git(['log','-n',String(limit),'--no-color','--no-ext-diff','--no-textconv','--no-show-signature','--no-notes',`--format=${LOG_FORMAT}`,...(ref?[ref]:[]),'--'],{ok:[0,128],readOnly:true,signal});
    if(result.exitCode===0) return {commits:parseLog(String(result.stdout))};
    // A branch with no commits yet is an empty history; any other failure (an unknown ref) is an error.
    if(/does not have any commits yet/i.test(result.stderr)) return {commits:[]};
    throw Object.assign(new StudioError('git-failed',String(result.stderr).trim().slice(0,500)),{stderr:result.stderr});
  }

  async branches(signal) {
    await this.guard(signal);
    const result=await this.#git(['for-each-ref','--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(upstream:short)%1f%(objectname:short)%1f%(subject)','refs/heads','refs/remotes'],{readOnly:true,signal});
    const branches=String(result.stdout).split('\n').filter(Boolean).map(line=>{
      const [head,ref,name,upstream,commit,subject]=line.split('\x1f');
      return {name,ref,remote:ref.startsWith('refs/remotes/'),current:head==='*',upstream:upstream||null,commit,subject};
    }).filter(branch=>!branch.name.endsWith('/HEAD'));
    return {branches};
  }

  async stage(paths,signal) {const list=literalPaths(paths);return this.#write(async()=>{await this.#git(['add','--',...list],{signal});return this.status(signal,{trusted:true});},{signal});}
  async unstage(paths,signal) {const list=literalPaths(paths);return this.#write(async()=>{await this.#git(['reset','-q','--',...list],{ok:[0,1],signal});return this.status(signal,{trusted:true});},{signal});}

  /** Throw away changes to paths: tracked files go back to the index, untracked ones are deleted (unless `trackedOnly`). Needs `confirm: true`. */
  async discard({paths,confirm,trackedOnly=false},signal) {
    requireThat(confirm===true,'confirmation-required','discarding cannot be undone: pass confirm: true');
    const list=literalPaths(paths);
    return this.#write(async()=>{
      const current=await this.status(signal,{trusted:true});
      requireThat(current.repository,'not-a-repository');
      const stripSlash=p=>p.replace(/\/+$/,'');
      const untrackedSet=new Set(),untrackedDirs=[];
      for(const entry of current.entries) {
        if(entry.kind!=='untracked') continue;
        untrackedSet.add(entry.path);
        untrackedSet.add(stripSlash(entry.path));
        if(entry.path.endsWith('/')) untrackedDirs.push(entry.path);
      }
      const isUntracked=path=>untrackedSet.has(path) || untrackedSet.has(stripSlash(path)) || untrackedDirs.some(dir=>path.startsWith(dir));
      const untracked=list.filter(isUntracked),tracked=list.filter(path=>!untracked.includes(path));
      if(trackedOnly) {
        if(untracked.length) throw new StudioError('git-failed','Cannot discard an untracked file from the Sidebar');
        await this.#git(['restore','--worktree','--no-recurse-submodules','--',...list],{signal});
        return this.status(signal,{trusted:true});
      }
      if(tracked.length) await this.#git(['restore','--worktree','--no-recurse-submodules','--',...tracked],{signal});
      if(untracked.length) await this.#git(['clean','-f','-q','-d','--',...untracked],{signal});
      return this.status(signal,{trusted:true});
    },{signal});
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
      const where=await this.repository(signal,{trusted:true});
      if(where.repository && where.prefix) {
        const staged=await this.#git(['diff','--cached','--name-only','--no-ext-diff','--no-textconv','-z'],{ok:[0,1],readOnly:true,signal});
        const outside=String(staged.stdout).split('\0').filter(Boolean).filter(p=>!p.startsWith(where.prefix));
        requireThat(outside.length===0,'git-outside-workspace',`staged changes outside this workspace (${outside.slice(0,3).join(', ')}) cannot be committed from a subdirectory workspace`);
      }
      await this.#git([...args,'commit','-q','--no-verify','--no-gpg-sign',...(amend?['--amend']:[]),'-m',message],{signal});
      const head=await this.log({limit:1},signal);
      return {commit:head.commits[0] ?? null};
    },{signal});
  }

  /** Switch branch, create a new branch, or create a local tracking branch from a remote ref. */
  async switchBranch({branch,create=false,track=false},signal) {
    requireThat(typeof branch==='string' && BRANCH.test(branch),'invalid-git-ref');
    return this.#write(async()=>{
      await this.#git(['check-ref-format','--branch',branch],{signal});
      const mode=track?['--track']:create?['-c']:[];
      await this.#git(['switch','-q','--no-recurse-submodules',...mode,branch],{signal});
      return this.status(signal,{trusted:true});
    },{signal});
  }

  /** Line counts of every changed path, kept apart for the two sides: `{staged, unstaged}`, each `{path: counts}`. */
  async numstat(signal) {
    await this.guard(signal);
    const flags=['diff','--numstat','-z','--no-renames','--no-ext-diff','--no-textconv','--ignore-submodules=dirty','--relative'];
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
    const flags=['--no-color','--no-ext-diff','--no-textconv','--no-renames','--ignore-submodules=dirty','-U3'];
    let result=await this.#git(['diff','HEAD',...flags,'--',target],{ok:[0,1,128],maxBytes:LIMITS.diff,readOnly:true,signal});
    // Before the first commit there is no HEAD: the question is then what the index would commit.
    if(result.exitCode===128) result=await this.#git(['diff','--cached',...flags,'--',target],{ok:[0,1,128],maxBytes:LIMITS.diff,readOnly:true,signal});
    return {diff:result.exitCode===0?String(result.stdout):'',truncated:result.truncated===true};
  }

  /** The diff of the whole workspace, unstaged or staged; untracked files are not in it (the status lists them). */
  async diffAll({staged=false}={},signal) {
    await this.guard(signal);
    const result=await this.#git(['diff',...(staged?['--cached']:[]),'--no-color','--no-ext-diff','--no-textconv','--no-renames','--ignore-submodules=dirty','-U3','--','.'],{ok:[0,1,128],maxBytes:LIMITS.diff,readOnly:true,signal});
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
    const result=await this.#git(['show','--no-textconv','--no-ext-diff',rev===':'?`:./${target}`:`${rev}:./${target}`],{ok:[0,128],maxBytes:LIMITS.diff,readOnly:true,signal});
    return {content:result.exitCode===0?String(result.stdout):null};
  }

  /** The newest commits of every ref, the way the commit list of the Git panel reads them. */
  async logAll({count=30,skip=0}={},signal) {
    requireThat(Number.isInteger(count) && count>=1 && count<=LIMITS.log && Number.isInteger(skip) && skip>=0 && skip<=GRAPH_MAX_OFFSET,'invalid-git-limit');
    await this.guard(signal);
    const result=await this.#git(['log','--all','--topo-order','-n',String(count),'--skip',String(skip),'--decorate=short','--no-color','--no-ext-diff','--no-textconv','--no-show-signature','--no-notes',
      '--pretty=format:%h%x1f%s%x1f%an%x1f%ai%x1f%H%x1f%D%x1f%P%x1e','--'],{ok:[0,128],maxBytes:HISTORY_BYTES,readOnly:true,signal});
    if(result.exitCode!==0) return [];
    return String(result.stdout).split('\x1e').map(record=>record.replace(/^\n/,'')).filter(Boolean).map(record=>{
      const [hash,subject,author,date,hashFull,refs,parents]=record.split('\x1f');
      return {hash,hashFull,parents:parents?parents.split(' '):[],subject,author,date,refs:refs ?? ''};
    });
  }

  /** The refs and HEAD, and a fingerprint of them: a page cursor from another state of the repository is refused as stale. */
  async #snapshot({branch,author,toplevel,enforceBranchLimit=true,kind='graph'},signal) {
    const rawRes=await this.#git(['for-each-ref','--sort=refname','--format=%(refname)%00%(objectname)','refs/heads/','refs/remotes/'],{readOnly:true,maxBytes:HISTORY_BYTES,signal});
    if(rawRes.truncated===true) throw graphFailure('graph-limit','Git reference listing exceeded size limit');
    const branches=parseGraphBranches(rawRes.stdout,{enforceBranchLimit});
    const head=String((await this.#git(['rev-parse','--verify','--quiet','HEAD'],{ok:[0,1],readOnly:true,signal})).stdout).trim();
    const symbolic=String((await this.#git(['symbolic-ref','--quiet','HEAD'],{ok:[0,1],readOnly:true,signal})).stdout).trim();
    if(head && !OID.test(head)) throw graphFailure('git-failed','Invalid HEAD');
    if(!head && (!symbolic || branches.some(item=>item.ref===symbolic))) throw graphFailure('git-failed','Cannot resolve HEAD');
    const rawTags=String((await this.#git(['for-each-ref','--sort=refname',`--count=${GRAPH_MAX_TAGS}`,'--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)','refs/tags/'],{readOnly:true,maxBytes:HISTORY_BYTES,signal})).stdout);
    const tags=parseGraphTags(rawTags);
    const fingerprint=createHash('sha256').update(JSON.stringify({kind,root:toplevel,branch,...(author!==undefined?{author}:{}),branches,tags:rawTags,head,symbolic})).digest('hex');
    const selected=branch===undefined?undefined:branches.find(item=>item.ref===branch);
    const tips=branch===undefined?[...new Set([...branches.map(item=>item.hashFull),...(head?[head]:[])])].sort():selected?[selected.hashFull]:[];
    const decorations=new Map();
    for(const item of [...branches,...tags]) decorations.set(item.hashFull,[...(decorations.get(item.hashFull) ?? []),item.name]);
    if(head) decorations.set(head,['HEAD',...(decorations.get(head) ?? [])]);
    return {branches,fingerprint,tips,decorations,selected,head};
  }

  /** Commits of all branches (or one) in graph order with their parents, a page at a time; a cursor pins the state it was issued in. */
  async graph({branch,author,count=50,cursor}={},signal) {
    requireThat(typeof count==='number' && Number.isSafeInteger(count) && count>=1,'invalid-git-limit');
    if(branch!==undefined) requireThat(typeof branch==='string' && branch.length<=1024 && /^refs\/(heads|remotes)\/.+/.test(branch),'invalid-git-ref');
    const authorFilter=author===undefined?undefined:parseAuthorIdentity(author);
    const authorKey=authorFilter===undefined?undefined:`${authorFilter.name} <${authorFilter.email}>`;
    const limit=Math.min(count,200),position=decodeCursor(cursor);
    const where=await this.repository(signal);
    if(!where.repository) {
      if(position) throw graphFailure('graph-stale','Graph repository changed; refresh');
      return {isRepo:false,entries:[],branches:[],authors:[],hasMore:false,snapshot:''};
    }
    const before=await this.#snapshot({branch,author:authorKey,toplevel:where.toplevel},signal);
    if(position && position.fingerprint!==before.fingerprint) throw graphFailure('graph-stale','Graph changed; refresh');
    if(branch!==undefined && !before.selected) throw graphFailure('bad-request','Unknown graph branch');
    const offset=position?.offset ?? 0;
    const authorsPromise=offset===0 && before.tips.length
      ?this.#git(['shortlog','-s','-n','-e','--group=author',...before.tips,'--'],{readOnly:true,maxBytes:HISTORY_BYTES,signal})
        .then(res=>parseShortlogAuthors(res.stdout)).catch(()=>[])
      :Promise.resolve([]);
    let entries=[];
    if(before.tips.length) {
      const result=await this.#git(['log','--topo-order','--no-decorate','--no-ext-diff','--no-textconv','--no-show-signature','--encoding=UTF-8',
        ...(authorFilter?['-E','--use-mailmap',`--author=${authorRegexPattern(authorFilter.name,authorFilter.email)}`]:[]),
        `--max-count=${limit+1}`,`--skip=${offset}`,
        '--format=%H%x00%P%x00%an%x00%ai%x00%s%x00%B%x00',...before.tips,'--'],{readOnly:true,maxBytes:HISTORY_BYTES,signal});
      entries=parseGraphRecords(result.stdout,before.decorations);
    }
    const authors=await authorsPromise;
    const after=await this.#snapshot({branch,author:authorKey,toplevel:where.toplevel},signal);
    if(after.fingerprint!==before.fingerprint) throw graphFailure('graph-stale','Graph changed; refresh');
    const hasMore=entries.length>limit;
    if(hasMore && offset+limit>GRAPH_MAX_OFFSET) throw graphFailure('graph-limit',`Graph history limit reached (${GRAPH_MAX_OFFSET})`);
    return {isRepo:true,root:where.toplevel,entries:entries.slice(0,limit),branches:before.branches,authors,hasMore,...(hasMore?{nextCursor:encodeCursor(before.fingerprint,offset+limit)}:{}),snapshot:before.fingerprint};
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
    const before=await this.#snapshot({toplevel:where.toplevel,enforceBranchLimit:false,kind:'history'},signal);
    if(position && position.fingerprint!==before.fingerprint) throw graphFailure('graph-stale','History changed; refresh');
    const offset=position?.offset ?? 0;
    const revArgs=['--branches','--remotes',...(before.head?['HEAD']:[])];
    const result=await this.#git(['log',...revArgs,'--topo-order','--no-decorate','--no-ext-diff','--no-textconv','--no-show-signature','--encoding=UTF-8',`--max-count=${limit+1}`,`--skip=${offset}`,
      '--format=%H%x00%P%x00%an%x00%ai%x00%s%x00%B%x00','--'],{readOnly:true,maxBytes:HISTORY_BYTES,signal});
    const entries=parseGraphRecords(result.stdout,before.decorations);
    const after=await this.#snapshot({toplevel:where.toplevel,enforceBranchLimit:false,kind:'history'},signal);
    if(after.fingerprint!==before.fingerprint) throw graphFailure('graph-stale','History changed; refresh');
    const hasMore=entries.length>limit;
    if(hasMore && offset+limit>GRAPH_MAX_OFFSET) throw graphFailure('graph-limit',`History limit reached (${GRAPH_MAX_OFFSET})`);
    return {isRepo:true,root:where.toplevel,entries:entries.slice(0,limit),hasMore,...(hasMore?{nextCursor:encodeCursor(before.fingerprint,offset+limit)}:{}),snapshot:before.fingerprint};
  }

  /** Stage or unstage everything under the workspace. */
  async stageAll(signal) {return this.#write(async()=>{await this.#git(['add','-A','--','.'],{signal});return this.status(signal,{trusted:true});},{signal});}
  async unstageAll(signal) {return this.#write(async()=>{await this.#git(['reset','-q','--','.'],{ok:[0,1],signal});return this.status(signal,{trusted:true});},{signal});}

  /** Undo one commit with a new commit, or apply one onto the current branch; a conflict is left for a terminal, as git leaves it. */
  async revert({hash},signal) {
    requireThat(typeof hash==='string' && SHORT_OID.test(hash),'invalid-git-ref');
    return this.#write(async()=>{await this.#git(['revert','--no-edit','--no-gpg-sign',hash],{signal});return this.status(signal,{trusted:true});},{signal});
  }
  async cherryPick({hash},signal) {
    requireThat(typeof hash==='string' && SHORT_OID.test(hash),'invalid-git-ref');
    return this.#write(async()=>{await this.#git(['cherry-pick','--no-gpg-sign',hash],{signal});return this.status(signal,{trusted:true});},{signal});
  }

  /**
   * Push the current branch to its upstream (`git push`); when `setUpstream` is true and the branch has no upstream yet,
   * binds `-u <remote> <branch>` automatically so newly created local/worktree branches can be pushed cleanly.
   */
  async push({credentials=[],gatewayHosts,setUpstream=false}={},signal) {
    let args=['push','--no-recurse-submodules'];
    if(setUpstream) {
      const cur=await this.status(signal);
      if(cur.branch?.head && !cur.branch?.upstream && cur.branch.head!=='HEAD') {
        const remotesRes=await this.#git(['remote'],{readOnly:true,ok:[0,1],signal});
        const remotes=String(remotesRes.stdout).split('\n').map(s=>s.trim()).filter(Boolean);
        const remote=remotes.includes('origin')?'origin':(remotes.find(r=>!r.startsWith('-')) ?? 'origin');
        args=['push','--no-recurse-submodules','-u','--',remote,cur.branch.head];
      }
    }
    return this.#network(args,credentials,gatewayHosts,signal);
  }
  /** Publish the current branch to origin (or the first configured remote) with `--set-upstream HEAD` (Better Sidebar 0.36+). */
  async publish({credentials=[],gatewayHosts}={},signal) {
    await this.guard(signal,{fresh:true,network:true});
    const remotesRes=await this.#git(['remote'],{readOnly:true,ok:[0,1],signal});
    const remotes=String(remotesRes.stdout ?? '').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
    const remote=remotes.includes('origin')?'origin':remotes[0];
    requireThat(Boolean(remote) && !remote.startsWith('-'),'git-failed',remote?'invalid remote name':'no remote configured');
    return this.#network(['push','--no-recurse-submodules','--set-upstream','--',remote,'HEAD'],credentials,gatewayHosts,signal);
  }
  /** Fetch remote refs (`git fetch --prune`) so ahead/behind counts and remote branches stay up to date. */
  async fetch({credentials=[],gatewayHosts}={},signal) {return this.#network(['fetch','--prune','--no-recurse-submodules'],credentials,gatewayHosts,signal);}
  /** Bring the upstream's changes in by fast-forward only (`git pull --ff-only`): a diverged branch fails, it is never merged here. */
  async pull({credentials=[],gatewayHosts}={},signal) {return this.#network(['pull','--ff-only','--no-recurse-submodules'],credentials,gatewayHosts,signal);}

  async #network(args,credentials,gatewayHosts,signal) {
    const useGateway=this.sandbox || Array.isArray(gatewayHosts);
    const {config,env,secrets}=useGateway
      ?gatewayGitConfig(gatewayHosts ?? credentials,{scheme:this.credentialScheme})
      :credentialConfig(credentials,this.credentialScheme);
    const allowProtocol=this.protocols ?? (useGateway?'http:https':NETWORK_ENV.GIT_ALLOW_PROTOCOL);
    return this.#write(async()=>{
      const result=await this.#git([...config,...args],{signal,secrets,timeoutMs:NETWORK_TIMEOUT_MS,
        env:{...NETWORK_ENV,GIT_ALLOW_PROTOCOL:allowProtocol,...env}});
      return {output:redact(String(result.stderr||result.stdout),secrets).trim().slice(-2000)};
    },{network:true,signal});
  }

  async init(signal) {
    return this.#write(async()=>{
      requireThat(!(await this.repository(signal,{trusted:true})).repository,'already-a-repository');
      await this.#git(['init','-q','-b','main'],{signal});
      return this.status(signal,{trusted:true});
    },{signal});
  }
}
