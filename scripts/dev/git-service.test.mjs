// The Git service against REAL git in temporary repositories: what it reports and does, and that a
// repository's own configuration, hooks and file names cannot make it run anything or mean anything else.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawnSync} from 'node:child_process';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {GitService,LIMITS,credentialConfig,literalPath,parseConfigList,parseLog,parseNumstat,parseStatus,unsafeConfigKeys} from '../../packages/dsh-agent-studio/git/git-service.mjs';

const hasGit=spawnSync('git',['--version']).status===0;
const skip=hasGit?false:'git is not installed';
const exec=promisify(execFile);

// A throwaway home so no developer or CI configuration decides anything.
const home=mkdtempSync(join(tmpdir(),'agent-studio-git-home-'));
test.after(()=>rmSync(home,{recursive:true,force:true}));
const identity={GIT_AUTHOR_NAME:'Tester',GIT_AUTHOR_EMAIL:'tester@example.test',GIT_COMMITTER_NAME:'Tester',GIT_COMMITTER_EMAIL:'tester@example.test'};
const environment=(extra={})=>({PATH:process.env.PATH,HOME:home,XDG_CONFIG_HOME:join(home,'xdg'),...extra});

/** What production supplies from the host: run one command, bounded. */
const run=(withIdentity=true)=>async(argv,{cwd,env={},maxBytes})=>{
  try {
    const {stdout,stderr}=await exec(argv[0],argv.slice(1),{cwd,env:environment({...(withIdentity?identity:{}),...env}),maxBuffer:maxBytes+1,encoding:'utf8'});
    return {exitCode:0,stdout,stderr,truncated:false};
  } catch(error) {
    if(error.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return {exitCode:0,stdout:String(error.stdout).slice(0,maxBytes),stderr:'',truncated:true};
    return {exitCode:typeof error.code==='number'?error.code:-1,stdout:String(error.stdout ?? ''),stderr:String(error.stderr ?? error.message),truncated:false};
  }
};
const git=(cwd,...args)=>spawnSync('git',args,{cwd,env:environment(identity),encoding:'utf8'});
function repo(files={}) {
  const root=mkdtempSync(join(tmpdir(),'agent-studio-git-'));
  git(root,'init','-q','-b','main');
  for(const [name,content] of Object.entries(files)) {mkdirSync(join(root,name,'..'),{recursive:true});writeFileSync(join(root,name),content);}
  return root;
}
const committed=(files)=>{const root=repo(files);git(root,'add','-A');git(root,'commit','-q','-m','first');return root;};
const service=(root,withIdentity=true)=>new GitService({run:run(withIdentity),root});
const paths=status=>status.entries.map(entry=>`${entry.index}${entry.worktree} ${entry.path}`);

test('parsing: porcelain v2 entries and log records',()=>{
  const status=parseStatus(['# branch.oid abc','# branch.head main','# branch.upstream origin/main','# branch.ab +2 -1',
    '1 .M N... 100644 100644 100644 a b sub/a.txt','1 A. N... 000000 100644 100644 0 b new file.txt',
    '2 R. N... 100644 100644 100644 a b R100 renamed.txt','old.txt','u UU N... 1 2 3 4 a b c conflict.txt','? untracked.txt',''].join('\0'));
  assert.deepEqual(status.branch,{head:'main',oid:'abc',upstream:'origin/main',ahead:2,behind:1,detached:false});
  assert.deepEqual(status.entries.map(entry=>[entry.path,entry.kind,entry.staged,entry.unstaged,entry.orig]),[
    ['conflict.txt','conflicted',false,true,undefined],['new file.txt','added',true,false,undefined],
    ['renamed.txt','renamed',true,false,'old.txt'],['sub/a.txt','modified',false,true,undefined],['untracked.txt','untracked',false,true,undefined]]);
  const inside=parseStatus('1 .M N... 100644 100644 100644 a b sub/a.txt\0?  outside.txt\0','sub/');
  assert.deepEqual(inside.entries.map(entry=>entry.path),['a.txt'],'paths are relative to a workspace that is a subdirectory, and others are left out');
  assert.deepEqual(parseStatus('# branch.oid (initial)\0# branch.head (detached)\0').branch,{head:'(detached)',oid:null,upstream:null,ahead:0,behind:0,detached:true});
  const commits=parseLog('a1\x1fa\x1fAnn\x1fa@x\x1f2026-01-01T00:00:00+00:00\x1fp1 p2\x1fHEAD -> main, tag: v1\x1fsubject here\x1e\nb2\x1fb\x1fBob\x1fb@x\x1f2026-01-02T00:00:00+00:00\x1f\x1f\x1fsecond\x1e');
  assert.deepEqual(commits.map(commit=>[commit.short,commit.parents,commit.refs,commit.subject]),[['a',['p1','p2'],['HEAD -> main','tag: v1'],'subject here'],['b',[],[],'second']]);
});

test('paths are plain relative paths inside the workspace',()=>{
  for(const ok of ['a.txt','dir/b.txt','--help','-x','*','a b/c','dir/','.hidden','ünï.txt',':(top)x']) assert.equal(literalPath(ok),ok.replace(/^\.\//,''));
  assert.equal(literalPath('./a/../b.txt'),'b.txt');
  for(const bad of ['','/etc/passwd','..','../x','a/../../x','.','./','a\nb','a\0b',5,undefined,'x'.repeat(5000)]) assert.throws(()=>literalPath(bad),{code:'invalid-git-path'},String(bad).slice(0,20));
});

test('outside a repository there is nothing to show, and init makes one',{skip},async()=>{
  const root=mkdtempSync(join(tmpdir(),'agent-studio-git-none-'));
  try {
    const git_=service(root);
    assert.deepEqual(await git_.status(),{repository:false});
    await assert.rejects(git_.stage(['a.txt']),{code:'git-failed'});
    const created=await git_.init();
    assert.equal(created.repository,true);
    assert.equal(created.branch.head,'main');
    await assert.rejects(git_.init(),{code:'already-a-repository'});
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('status reports staged, unstaged, untracked, deleted and conflicted paths with the branch',{skip},async()=>{
  const root=committed({'a.txt':'one\n','b.txt':'two\n','dir/c.txt':'three\n','gone.txt':'bye\n'});
  try {
    writeFileSync(join(root,'a.txt'),'one changed\n');
    writeFileSync(join(root,'b.txt'),'two changed\n');git(root,'add','b.txt');writeFileSync(join(root,'b.txt'),'two changed again\n');
    rmSync(join(root,'gone.txt'));
    writeFileSync(join(root,'new file.txt'),'x\n');mkdirSync(join(root,'newdir'));writeFileSync(join(root,'newdir/y.txt'),'y\n');
    const status=await service(root).status();
    assert.equal(status.repository,true);
    assert.equal(status.branch.head,'main');
    assert.deepEqual(paths(status),['.M a.txt','MM b.txt','.D gone.txt','.? new file.txt','.? newdir/']);
    assert.equal(status.entries.find(entry=>entry.path==='b.txt').staged,true);
    assert.equal(status.entries.find(entry=>entry.path==='b.txt').unstaged,true);
    // Conflicts.
    git(root,'checkout','-q','-b','side');writeFileSync(join(root,'dir/c.txt'),'side\n');git(root,'commit','-qam','side');
    git(root,'checkout','-q','main');git(root,'checkout','-q','--','.');writeFileSync(join(root,'dir/c.txt'),'main\n');git(root,'commit','-qam','main');
    git(root,'merge','side');
    const conflicted=await service(root).status();
    assert.equal(conflicted.entries.find(entry=>entry.path==='dir/c.txt').kind,'conflicted');
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('a fresh repository, a detached head and an upstream are described correctly',{skip},async()=>{
  const fresh=repo();
  const remote=mkdtempSync(join(tmpdir(),'agent-studio-git-remote-'));
  try {
    const empty=await service(fresh).status();
    assert.equal(empty.branch.oid,null,'no commit yet');
    assert.deepEqual((await service(fresh).log()).commits,[],'and an empty history, not an error');
    writeFileSync(join(fresh,'a.txt'),'a\n');git(fresh,'add','a.txt');git(fresh,'commit','-qm','one');
    git(remote,'init','-q','--bare','-b','main');
    git(fresh,'remote','add','origin',remote);git(fresh,'push','-q','-u','origin','main');
    writeFileSync(join(fresh,'b.txt'),'b\n');git(fresh,'add','b.txt');git(fresh,'commit','-qm','two');
    const ahead=await service(fresh).status();
    assert.deepEqual([ahead.branch.upstream,ahead.branch.ahead,ahead.branch.behind],['origin/main',1,0]);
    git(fresh,'checkout','-q','--detach','HEAD~1');
    const detached=await service(fresh).status();
    assert.equal(detached.branch.detached,true);
    const branches=(await service(fresh).branches()).branches;
    assert.ok(branches.some(branch=>branch.name==='main' && !branch.remote && branch.upstream==='origin/main'));
    assert.ok(branches.some(branch=>branch.name==='origin/main' && branch.remote));
    assert.ok(!branches.some(branch=>branch.name.endsWith('/HEAD')));
  } finally {rmSync(fresh,{recursive:true,force:true});rmSync(remote,{recursive:true,force:true});}
});

test('diffs: unstaged, staged, untracked, binary and oversized, for odd names too',{skip},async()=>{
  const root=committed({'a.txt':'one\ntwo\nthree\n','dir with space/ü.txt':'x\n'});
  try {
    writeFileSync(join(root,'a.txt'),'one\nTWO\nthree\n');
    const unstaged=await service(root).diff({path:'a.txt'});
    assert.match(unstaged.text,/^diff --git a\/a.txt b\/a.txt/m);
    assert.match(unstaged.text,/^-two$/m);assert.match(unstaged.text,/^\+TWO$/m);
    assert.equal((await service(root).diff({path:'a.txt',staged:true})).text,'','nothing is staged yet');
    git(root,'add','a.txt');
    assert.match((await service(root).diff({path:'a.txt',staged:true})).text,/^\+TWO$/m);
    writeFileSync(join(root,'dir with space/ü.txt'),'changed\n');
    assert.match((await service(root).diff({path:'dir with space/ü.txt'})).text,/^\+changed$/m);
    writeFileSync(join(root,'fresh.txt'),'brand new\n');
    const untracked=await service(root).diff({path:'fresh.txt',untracked:true});
    assert.match(untracked.text,/^\+brand new$/m,'an untracked file is shown as entirely added');
    writeFileSync(join(root,'bin.dat'),Buffer.from([0,1,2,3,0,255]));git(root,'add','bin.dat');
    assert.match((await service(root).diff({path:'bin.dat',staged:true})).text,/Binary files/);
    writeFileSync(join(root,'huge.txt'),'line of text\n'.repeat(200000));
    const huge=await service(root).diff({path:'huge.txt',untracked:true});
    assert.equal(huge.truncated,true);
    assert.ok(huge.text.length<=LIMITS.diff+1);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('log lists commits newest first with their refs, and refuses a made-up ref',{skip},async()=>{
  const root=committed({'a.txt':'1\n'});
  try {
    for(const word of ['two','three']) {writeFileSync(join(root,'a.txt'),`${word}\n`);git(root,'commit','-qam',`commit ${word}`);}
    git(root,'tag','v1');
    const {commits}=await service(root).log({limit:2});
    assert.deepEqual(commits.map(commit=>commit.subject),['commit three','commit two']);
    assert.ok(commits[0].refs.some(ref=>/main/.test(ref)) && commits[0].refs.some(ref=>/v1/.test(ref)));
    assert.equal(commits[0].author,'Tester');assert.equal(commits[0].parents.length,1);
    assert.match(commits[0].date,/^\d{4}-\d\d-\d\dT/);
    assert.equal((await service(root).log({limit:1,ref:'v1'})).commits.length,1);
    await assert.rejects(service(root).log({ref:'no-such-branch'}),{code:'git-failed'});
    await assert.rejects(service(root).log({ref:'--all'}),{code:'invalid-git-ref'});
    await assert.rejects(service(root).log({limit:0}),{code:'invalid-git-limit'});
    await assert.rejects(service(root).log({limit:LIMITS.log+1}),{code:'invalid-git-limit'});
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('stage, unstage, discard, commit and switch do exactly what they say (E19)',{skip},async()=>{
  const root=committed({'a.txt':'one\n','b.txt':'two\n'});
  try {
    const git_=service(root);
    writeFileSync(join(root,'a.txt'),'one!\n');writeFileSync(join(root,'b.txt'),'two!\n');writeFileSync(join(root,'c.txt'),'new\n');
    let status=await git_.stage(['a.txt','c.txt']);
    assert.deepEqual(paths(status),['M. a.txt','.M b.txt','A. c.txt']);
    status=await git_.unstage(['c.txt']);
    assert.deepEqual(paths(status),['M. a.txt','.M b.txt','.? c.txt']);
    await assert.rejects(git_.discard({paths:['b.txt']}),{code:'confirmation-required'});
    assert.equal(readFileSync(join(root,'b.txt'),'utf8'),'two!\n','nothing was discarded without confirmation');
    status=await git_.discard({paths:['b.txt','c.txt'],confirm:true});
    assert.deepEqual(paths(status),['M. a.txt']);
    assert.equal(readFileSync(join(root,'b.txt'),'utf8'),'two\n');assert.equal(existsSync(join(root,'c.txt')),false,'an untracked file is deleted, a tracked one restored');
    const committed_=await git_.commit({message:'update a'});
    assert.equal(committed_.commit.subject,'update a');
    assert.deepEqual((await git_.status()).entries,[]);
    await assert.rejects(git_.commit({message:'nothing to commit'}),error=>error.code==='git-failed');
    await assert.rejects(git_.commit({message:'   '}),{code:'invalid-commit-message'});
    await assert.rejects(git_.commit({message:'x'.repeat(LIMITS.message+1)}),{code:'invalid-commit-message'});
    writeFileSync(join(root,'a.txt'),'amended\n');await git_.stage(['a.txt']);
    assert.equal((await git_.commit({message:'update a, amended',amend:true})).commit.subject,'update a, amended');
    assert.equal((await git_.log()).commits.length,2,'an amend replaces the last commit');
    // Branches.
    const created=await git_.switchBranch({branch:'feature/x',create:true});
    assert.equal(created.branch.head,'feature/x');
    assert.equal((await git_.switchBranch({branch:'main'})).branch.head,'main');
    await assert.rejects(git_.switchBranch({branch:'nope'}),{code:'git-failed'});
    for(const bad of ['--detach','-c','a b','../x','','x'.repeat(300)]) await assert.rejects(git_.switchBranch({branch:bad,create:true}),{code:'invalid-git-ref'},bad);
    await assert.rejects(git_.switchBranch({branch:'bad..name',create:true}),{code:'git-failed'});
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('committing needs an identity, which can be given for that one commit',{skip},async()=>{
  const root=committed({'a.txt':'1\n'});
  try {
    writeFileSync(join(root,'a.txt'),'2\n');
    const anonymous=service(root,false);
    await anonymous.stage(['a.txt']);
    // Whichever way this git words it (it depends on its version and on the account), the message says how to go on.
    await assert.rejects(anonymous.commit({message:'no identity'}),error=>error.code==='git-failed' && /set user\.name and user\.email/.test(error.message));
    const result=await anonymous.commit({message:'with identity',identity:{name:'Someone Else',email:'else@example.test'}});
    assert.equal(result.commit.author,'Someone Else');
    for(const bad of [{name:'',email:'x@y'},{name:'N',email:'has space@y'},{name:'N\nM',email:'a@b'},{name:'N'},null]) {
      writeFileSync(join(root,'a.txt'),`${Math.random()}\n`);await anonymous.stage(['a.txt']);
      await assert.rejects(anonymous.commit({message:'x',identity:bad}),{code:'invalid-git-identity'});
    }
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('every way git says it does not know who is committing gets the same advice',async()=>{
  for(const said of ['Author identity unknown\n\n*** Please tell me who you are.\n\nfatal: unable to auto-detect email address (got \'runner@host.(none)\')',
    'fatal: empty ident name (for <runner@runnervm.cloudapp.net>) not allowed','fatal: unable to auto-detect email address (got \'x@y.(none)\')']) {
    const svc=new GitService({root:'/work/p',run:async argv=>argv.includes('commit')?{exitCode:128,stdout:Buffer.alloc(0),stderr:Buffer.from(said)}:{exitCode:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)}});
    await assert.rejects(svc.commit({message:'m'}),error=>error.code==='git-failed' && /set user\.name and user\.email/.test(error.message) && /git config --global/.test(error.message),said);
  }
  const other=new GitService({root:'/work/p',run:async argv=>argv.includes('commit')?{exitCode:1,stdout:Buffer.alloc(0),stderr:Buffer.from('error: pathspec \'x\' did not match')}:{exitCode:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)}});
  await assert.rejects(other.commit({message:'m'}),error=>error.code==='git-failed' && !/user\.name/.test(error.message),'an unrelated failure gets no identity advice');
});

test('file names that look like options, pathspecs or traversal are only ever file names',{skip},async()=>{
  const root=committed({'seed.txt':'s\n'});
  try {
    const git_=service(root),odd=['--help','-x','*','?.txt',':(top)y','a b.txt','--exec=touch evil'];
    for(const name of odd) writeFileSync(join(root,name),`${name}\n`);
    writeFileSync(join(root,'other.txt'),'must not be swept up by the glob\n');
    const staged=await git_.stage(['*']);
    assert.deepEqual(paths(staged).filter(line=>line.startsWith('A.')).map(line=>line.slice(3)),['*'],'`*` stages the file called *, not everything');
    await git_.stage(odd);
    assert.deepEqual(paths(await git_.status()).filter(line=>line.startsWith('A.')).length,odd.length);
    assert.ok(!existsSync(join(root,'evil')));
    await git_.unstage(['--help','-x']);
    const after=paths(await git_.status());
    assert.ok(after.includes('.? --help') && after.includes('.? -x'));
    assert.match((await git_.diff({path:'--help',untracked:true})).text,/^\+--help$/m);
    await assert.rejects(git_.stage(['../outside']),{code:'invalid-git-path'});
    await assert.rejects(git_.stage(['/etc/passwd']),{code:'invalid-git-path'});
    await assert.rejects(git_.stage([]),{code:'invalid-git-path'});
    await assert.rejects(git_.stage(Array.from({length:LIMITS.paths+1},(_,index)=>`f${index}`)),{code:'invalid-git-path'});
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('a repository\'s hooks, external diff and textconv programs never run',{skip},async()=>{
  const root=committed({'a.txt':'one\n','b.txt':'two\n'});
  const marker=join(root,'..',`marker-${Date.now()}`);
  try {
    for(const hook of ['pre-commit','commit-msg','post-commit','pre-push','post-checkout','post-merge','prepare-commit-msg']) {
      writeFileSync(join(root,'.git/hooks',hook),`#!/bin/sh\ntouch ${marker}\n`);chmodSync(join(root,'.git/hooks',hook),0o755);
    }
    writeFileSync(join(root,'.gitattributes'),'*.txt diff=evil\n');
    git(root,'config','diff.evil.textconv',`sh -c 'touch ${marker}; cat "$0"'`);
    git(root,'config','diff.external',`sh -c 'touch ${marker}'`);
    git(root,'config','core.fsmonitor',`touch ${marker}; echo`);
    git(root,'config','core.pager',`touch ${marker}; cat`);
    const git_=service(root);
    writeFileSync(join(root,'a.txt'),'one changed\n');
    // SEC-02: repo-local diff.*.textconv is refused fail-closed before any git command executes.
    await assert.rejects(()=>git_.status(),err=>err?.code==='git-unsafe-config');
    assert.equal(existsSync(marker),false,'textconv was blocked before execution');
    git(root,'config','--unset','diff.evil.textconv');
    await git_.status();
    await git_.diff({path:'a.txt'});
    await git_.stage(['a.txt']);
    await git_.diff({path:'a.txt',staged:true});
    await git_.commit({message:'hooks must not run'});
    await git_.switchBranch({branch:'other',create:true});
    await git_.switchBranch({branch:'main'});
    await git_.log();await git_.branches();
    assert.equal(existsSync(marker),false,'nothing the repository configured was executed');
    // The same repository does run them when git is used directly: the protection is ours.
    git(root,'commit','--allow-empty','-qm','direct');
    assert.equal(existsSync(marker),true,'the hooks are real, so the check above means something');
  } finally {rmSync(root,{recursive:true,force:true});rmSync(marker,{force:true});}
});

test('a workspace that is a subdirectory of a repository sees and changes only its own part',{skip},async()=>{
  const top=committed({'outer.txt':'o\n','pkg/inner.txt':'i\n','pkg/deep/x.txt':'x\n'});
  try {
    const root=join(top,'pkg');
    writeFileSync(join(top,'outer.txt'),'o changed\n');writeFileSync(join(root,'inner.txt'),'i changed\n');writeFileSync(join(root,'deep/new.txt'),'n\n');
    const git_=service(root);
    const status=await git_.status();
    assert.equal(status.toplevel,top.replace(/\/$/,''));
    assert.deepEqual(paths(status),['.M inner.txt','.? deep/new.txt'].sort(),'paths are relative to the workspace and outer.txt is not listed');
    const staged=await git_.stage(['inner.txt']);
    assert.deepEqual(paths(staged),['.? deep/new.txt','M. inner.txt'].sort());
    assert.equal(paths(await service(top).status()).includes('.M outer.txt'),true,'the file outside was untouched');
    assert.match((await git_.diff({path:'inner.txt',staged:true})).text,/\+i changed/);
  } finally {rmSync(top,{recursive:true,force:true});}
});

test('writes queue behind each other so the index lock is never contended',{skip},async()=>{
  const root=committed({'seed.txt':'s\n'});
  try {
    const git_=service(root),names=Array.from({length:12},(_,index)=>`file-${index}.txt`);
    for(const name of names) writeFileSync(join(root,name),`${name}\n`);
    const results=await Promise.allSettled(names.map(name=>git_.stage([name])));
    assert.deepEqual(results.map(result=>result.status),names.map(()=>'fulfilled'),results.filter(result=>result.status==='rejected').map(result=>result.reason.message).join('; '));
    assert.equal(paths(await git_.status()).filter(line=>line.startsWith('A.')).length,12);
    // One failed write does not poison the queue.
    await assert.rejects(git_.commit({message:'x',identity:{name:'',email:''}}));
    assert.equal((await git_.commit({message:'all of them'})).commit.subject,'all of them');
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('configuration parsing: only a repository\'s own filters, includes and work tree are judged, and git-lfs as installed is known',()=>{
  const listing=[['system','filter.evil.clean','sh -c x'],['global','core.worktree','/elsewhere'],['local','core.bare','false'],['local','filter.lfs.clean','git-lfs clean -- %f'],
    ['local','filter.lfs.smudge','git-lfs smudge --skip -- %f'],['local','filter.lfs.process','git-lfs filter-process --skip'],['local','filter.evil.smudge','sh -c "touch x; cat"'],
    ['worktree','include.path','/tmp/other'],['local','includeIf.gitdir:/x/.path','/tmp/y'],['local','core.worktree','/home'],['local','merge.tool.driver','x'],['local','filter.lfs.required','true'],
    ['command','filter.cmd.clean','x']].map(([scope,key,value])=>`${scope}\0${key}\n${value}\0`).join('');
  const entries=parseConfigList(listing);
  assert.equal(entries.length,13);assert.deepEqual(entries[3],{scope:'local',key:'filter.lfs.clean',value:'git-lfs clean -- %f'});
  assert.deepEqual(unsafeConfigKeys(entries),['filter.evil.smudge','include.path','includeif.gitdir:/x/.path','core.worktree','merge.tool.driver'],'system, global and command layers are not the repository\'s');
  assert.deepEqual(unsafeConfigKeys(parseConfigList('')),[]);
  assert.deepEqual(unsafeConfigKeys(parseConfigList('local\0filter.lfs.clean\ngit-lfs clean -- %f\0')),[],'git-lfs\'s own definition is accepted');
});

test('a repository whose own configuration names programs git would run is refused, and nothing runs',{skip},async()=>{
  const root=committed({'a.txt':'one\n'});
  const marker=join(root,'..',`filter-marker-${Date.now()}`);
  try {
    writeFileSync(join(root,'.gitattributes'),'*.txt filter=evil\n');
    git(root,'config','filter.evil.clean',`sh -c 'touch ${marker}; cat'`);
    writeFileSync(join(root,'a.txt'),'one changed\n');
    const g=service(root);
    const unsafe=error=>error.code==='git-unsafe-config' && /filter\.evil\.clean/.test(error.message) && !/touch/.test(error.message);
    await assert.rejects(g.status(),unsafe);
    await assert.rejects(g.diff({path:'a.txt'}),unsafe);
    await assert.rejects(g.stage(['a.txt']),unsafe);
    await assert.rejects(g.discard({paths:['a.txt'],confirm:true}),unsafe);
    await assert.rejects(g.commit({message:'m'}),unsafe);
    await assert.rejects(g.switchBranch({branch:'other',create:true}),unsafe);
    assert.equal(existsSync(marker),false,'the filter never ran');
    // Git itself would have run it: the guard is what stands between a click and the program.
    git(root,'add','a.txt');
    assert.equal(existsSync(marker),true,'the filter is real, so the refusal above means something');
  } finally {rmSync(root,{recursive:true,force:true});rmSync(marker,{force:true});}
});

test('an include directive or a work tree pointing elsewhere is refused too; removing it makes the repository usable again',{skip},async()=>{
  const root=committed({'a.txt':'one\n'});
  try {
    const g=service(root);
    assert.equal((await g.status()).repository,true);
    git(root,'config','include.path','/tmp/does-not-matter');
    await sleepMs(1100); // a clean verdict is trusted for one second
    await assert.rejects(g.status(),error=>error.code==='git-unsafe-config' && /include\.path/.test(error.message));
    git(root,'config','--unset','include.path');
    await sleepMs(1100);
    assert.equal((await g.status()).repository,true);
    git(root,'config','core.worktree','/tmp');
    await assert.rejects(g.stage(['a.txt']),error=>error.code==='git-unsafe-config' && /core\.worktree/.test(error.message),'writes check afresh, ignoring the grace period');
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('git-lfs\'s own filter definition does not make a repository unusable',{skip},async()=>{
  const root=committed({'a.txt':'one\n'});
  try {
    git(root,'config','filter.lfs.clean','git-lfs clean -- %f');git(root,'config','filter.lfs.smudge','git-lfs smudge -- %f');
    git(root,'config','filter.lfs.process','git-lfs filter-process');git(root,'config','filter.lfs.required','true');
    assert.equal((await service(root).status()).repository,true);
  } finally {rmSync(root,{recursive:true,force:true});}
});
const sleepMs=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// ---- what the Sidebar's Git panel reads and does beyond the first panel: counts, history, graph, whole-tree staging

test('numstat keeps the two sides apart and has no number for a binary file',{skip},async()=>{
  const root=committed({'a.txt':'1\n2\n3\n','b.txt':'x\n'});
  writeFileSync(join(root,'a.txt'),'1\n2 changed\n3\n4\n');          // worktree: +2 -1
  writeFileSync(join(root,'b.txt'),'x\ny\n');git(root,'add','b.txt'); // staged: +1
  writeFileSync(join(root,'b.txt'),'x\ny\nz\n');                      // and the worktree too: +1
  writeFileSync(join(root,'bin.dat'),Buffer.from([0,1,2,3,0]));git(root,'add','bin.dat');
  const {staged,unstaged}=await service(root).numstat();
  assert.deepEqual(unstaged,{'a.txt':{additions:2,deletions:1},'b.txt':{additions:1,deletions:0}});
  assert.deepEqual(staged,{'b.txt':{additions:1,deletions:0},'bin.dat':{binary:true}});
  assert.deepEqual(parseNumstat('3\t0\tnew name with spaces.txt\0-\t-\timg.png\0'),{'new name with spaces.txt':{additions:3,deletions:0},'img.png':{binary:true}});
  assert.deepEqual(await service(committed({'z.txt':'1\n'})).numstat(),{staged:{},unstaged:{}});
});

test('diffHead, commitDiff and show: the whole uncommitted change, one commit, and a file at a revision',{skip},async()=>{
  const root=committed({'a.txt':'one\n','--help':'odd name\n'});
  const first=git(root,'rev-parse','HEAD').stdout.trim();
  writeFileSync(join(root,'a.txt'),'two\n');git(root,'add','a.txt');writeFileSync(join(root,'a.txt'),'three\n');
  const svc=service(root);
  const head=(await svc.diffHead({path:'a.txt'})).diff;
  assert.match(head,/-one/);assert.match(head,/\+three/);assert.doesNotMatch(head,/\+two/,'staged and unstaged together, against HEAD');
  assert.equal((await svc.diffHead({path:'--help'})).diff,'','an unchanged path with an option-looking name has no diff');
  git(root,'commit','-q','-am','second');
  const second=git(root,'rev-parse','HEAD').stdout.trim();
  assert.match((await svc.commitDiff({hash:second})).diff,/\+three/);
  assert.match((await svc.commitDiff({hash:first.slice(0,10)})).diff,/\+one/);
  assert.equal((await svc.show({rev:'HEAD',path:'a.txt'})).content,'three\n');
  assert.equal((await svc.show({rev:first,path:'a.txt'})).content,'one\n');
  assert.equal((await svc.show({rev:'HEAD',path:'--help'})).content,'odd name\n');
  assert.equal((await svc.show({rev:'HEAD',path:'nope.txt'})).content,null,'no such path at that revision');
  writeFileSync(join(root,'a.txt'),'four\n');git(root,'add','a.txt');
  assert.equal((await svc.show({rev:':',path:'a.txt'})).content,'four\n','":" reads the index');
  for(const rev of ['-x','--output=/tmp/x','HEAD~1','main',':0','a b']) await assert.rejects(svc.show({rev,path:'a.txt'}),{code:'invalid-git-ref'},rev);
  await assert.rejects(svc.commitDiff({hash:'--output=/tmp/pwn'}),{code:'invalid-git-ref'});
  await assert.rejects(svc.show({rev:'HEAD',path:'/etc/passwd'}),{code:'invalid-git-path'});
  await assert.rejects(svc.diffHead({path:'../x'}),{code:'invalid-git-path'});
  const fresh=repo({'a.txt':'x\n'});
  assert.equal((await service(fresh).diffHead({path:'a.txt'})).diff,'','before the first commit an unstaged file has nothing to compare with');
  git(fresh,'add','a.txt');
  assert.match((await service(fresh).diffHead({path:'a.txt'})).diff,/\+x/,'and a staged one is compared with the empty tree');
  writeFileSync(join(root,'a.txt'),'five\n');
  assert.match((await svc.diffAll({staged:true})).diff,/\+four/);
  assert.match((await svc.diffAll()).diff,/\+five/,'the whole workspace, both sides apart');
  assert.equal((await svc.diffAll({staged:true})).diff.includes('five'),false);
});

test('logAll lists the commits of every branch with parents and decorations',{skip},async()=>{
  const root=committed({'a.txt':'1\n'});
  git(root,'switch','-q','-c','feature');writeFileSync(join(root,'f.txt'),'f\n');git(root,'add','-A');git(root,'commit','-q','-m','on feature');
  git(root,'switch','-q','main');
  const entries=await service(root).logAll({count:10});
  assert.deepEqual(entries.map(entry=>entry.subject),['on feature','first']);
  const [top,bottom]=entries;
  assert.match(top.hashFull,/^[0-9a-f]{40}$/);assert.equal(top.hash,top.hashFull.slice(0,7));
  assert.deepEqual(top.parents,[bottom.hashFull]);assert.deepEqual(bottom.parents,[]);
  assert.match(top.refs,/feature/);assert.match(bottom.refs,/HEAD -> main/);
  assert.match(top.date,/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4}$/,'the format of %ai');
  assert.equal((await service(root).logAll({count:1,skip:1})).length,1);
  assert.deepEqual(await service(repo({})).logAll(),[],'no commits yet');
  await assert.rejects(service(root).logAll({count:0}),{code:'invalid-git-limit'});
});

test('graph and history: pages, a cursor that refuses a changed repository, branches, tags and HEAD',{skip},async()=>{
  const root=committed({'a.txt':'1\n'});
  for(const n of [2,3,4]) {writeFileSync(join(root,'a.txt'),`${n}\n`);git(root,'commit','-q','-am',`c${n}`);}
  git(root,'tag','v1');git(root,'tag','-a','v2','-m','annotated');
  git(root,'switch','-q','-c','side','HEAD~2');writeFileSync(join(root,'s.txt'),'s\n');git(root,'add','-A');git(root,'commit','-q','-m','side work\n\nbody line');
  git(root,'switch','-q','main');
  const svc=service(root);
  const page=await svc.graph({count:2});
  assert.equal(page.isRepo,true);assert.equal(page.entries.length,2);assert.equal(page.hasMore,true);assert.ok(page.nextCursor);
  assert.deepEqual(page.branches.map(branch=>branch.name).sort(),['main','side']);
  assert.ok(page.branches.every(branch=>/^refs\/heads\//.test(branch.ref) && /^[0-9a-f]{40}$/.test(branch.hashFull)));
  const all=await svc.graph({count:50});
  assert.deepEqual(all.entries.map(entry=>entry.subject).sort(),['c2','c3','c4','first','side work']);
  assert.equal(all.hasMore,false);assert.equal(all.nextCursor,undefined);
  const side=all.entries.find(entry=>entry.subject==='side work');
  assert.equal(side.message.trim(),'side work\n\nbody line','the whole message, not only the subject');
  assert.match(side.refs.join(),/side/);
  const tip=all.entries.find(entry=>entry.subject==='c4');
  assert.deepEqual(tip.refs.slice(0,2),['HEAD','main'].slice(0,2));
  assert.ok(tip.refs.includes('tag: v1') && tip.refs.includes('tag: v2'),'a lightweight and an annotated tag decorate the commit they name');
  // The second page continues where the first stopped, and no commit is seen twice.
  const next=await svc.graph({count:2,cursor:page.nextCursor});
  const seen=[...page.entries,...next.entries,...(next.hasMore?(await svc.graph({count:2,cursor:next.nextCursor})).entries:[])].map(entry=>entry.hashFull);
  assert.equal(new Set(seen).size,seen.length);
  // One branch only.
  const only=await svc.graph({branch:'refs/heads/side',count:50});
  assert.deepEqual(only.entries.map(entry=>entry.subject),['side work','c2','first']);
  await assert.rejects(svc.graph({branch:'refs/heads/nope'}),{code:'bad-request'});
  await assert.rejects(svc.graph({branch:'--all'}),{code:'invalid-git-ref'});
  await assert.rejects(svc.graph({cursor:'not a cursor'}),{code:'bad-request'});
  // A cursor from before a new commit is stale.
  writeFileSync(join(root,'a.txt'),'5\n');git(root,'commit','-q','-am','c5');
  await assert.rejects(svc.graph({count:2,cursor:page.nextCursor}),{code:'graph-stale'});
  // History: the same commits as a flat list.
  const history=await svc.history({count:2});
  assert.equal(history.entries.length,2);assert.equal(history.hasMore,true);
  await assert.rejects(svc.history({count:2,cursor:page.nextCursor}),{code:'graph-stale'},'a cursor from another listing or state');
  // Not a repository, and a repository without commits.
  assert.deepEqual(await service(mkdtempSync(join(tmpdir(),'agent-studio-nogit-'))).graph(),{isRepo:false,entries:[],branches:[],authors:[],hasMore:false,snapshot:''});
  const empty=await service(repo({})).graph().catch(error=>error);
  assert.ok(empty.isRepo===true || empty instanceof Error,'an unborn branch is answered or refused, never invented');
});

test('stageAll and unstageAll act on the whole workspace, and revert and cherry-pick make real commits',{skip},async()=>{
  const root=committed({'a.txt':'1\n'});
  writeFileSync(join(root,'a.txt'),'2\n');writeFileSync(join(root,'new.txt'),'n\n');writeFileSync(join(root,'*'),'star\n');
  const svc=service(root);
  const staged=await svc.stageAll();
  assert.deepEqual(staged.entries.filter(entry=>entry.staged).map(entry=>entry.path).sort(),['*','a.txt','new.txt']);
  assert.deepEqual((await svc.unstageAll()).entries.filter(entry=>entry.staged),[]);
  await svc.stageAll();await svc.commit({message:'second'});
  const second=git(root,'rev-parse','HEAD').stdout.trim();
  await svc.revert({hash:second});
  assert.equal(readFileSync(join(root,'a.txt'),'utf8'),'1\n');
  assert.match(git(root,'log','-1','--format=%s').stdout,/Revert "second"/);
  git(root,'switch','-q','-c','other','HEAD~2');
  await svc.cherryPick({hash:second});
  assert.equal(readFileSync(join(root,'a.txt'),'utf8'),'2\n');
  await assert.rejects(svc.revert({hash:'--abort'}),{code:'invalid-git-ref'});
  await assert.rejects(svc.cherryPick({hash:'HEAD'}),{code:'invalid-git-ref'});
});

// ---- push and pull: the remote's side of the story, and what a repository's configuration may not make git run

import http from 'node:http';

const bareRemote=()=>{
  const bare=mkdtempSync(join(tmpdir(),'agent-studio-git-bare-'));
  git(bare,'init','-q','--bare','-b','main');
  return bare;
};
const cloneOf=bare=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-studio-git-clone-'));
  git(dir,'clone','-q',bare,'.');
  return dir;
};
const commitFile=(root,name,content,message)=>{writeFileSync(join(root,name),content);git(root,'add','-A');git(root,'commit','-q','-m',message);};

test('push and pull: the upstream receives a commit, a fast-forward comes in, a diverged branch is refused',{skip},async()=>{
  const bare=bareRemote();
  const a=committed({'a.txt':'1\n'});
  git(a,'remote','add','origin',bare);
  // No upstream yet: git's own words, as in a terminal.
  await assert.rejects(service(a).push(),error=>error.code==='git-failed' && /no upstream branch/i.test(error.message));
  git(a,'push','-q','-u','origin','main');
  commitFile(a,'a.txt','2\n','second');
  const pushed=await service(a).push();
  assert.equal(typeof pushed.output,'string');
  assert.equal(git(bare,'rev-list','--count','main').stdout.trim(),'2','the remote has the commit');
  // A second clone gets it by fast-forward.
  const b=cloneOf(bare);
  commitFile(a,'a.txt','3\n','third');await service(a).push();
  await service(b).pull();
  assert.equal(readFileSync(join(b,'a.txt'),'utf8'),'3\n');
  // Diverged: a local commit here and another upstream. The pull is refused and nothing is merged.
  commitFile(b,'b.txt','local\n','local work');
  commitFile(a,'a.txt','4\n','fourth');await service(a).push();
  const head=git(b,'rev-parse','HEAD').stdout.trim();
  await assert.rejects(service(b).pull(),error=>error.code==='git-failed' && /fast-forward|diverg/i.test(error.message));
  assert.equal(git(b,'rev-parse','HEAD').stdout.trim(),head,'the branch was not touched');
  assert.equal(git(b,'status','--porcelain').stdout.trim(),'');
});

test('a repository whose own configuration names programs for a remote is refused for push and pull, while reading still works',{skip},async()=>{
  for(const [key,value] of [['core.sshCommand','sh -c "touch MARK"'],['core.gitProxy','touch MARK'],['remote.origin.uploadpack','touch MARK'],['remote.origin.receivepack','touch MARK'],
    ['credential.helper','!touch MARK'],['credential.https://example.com.helper','!touch MARK'],['core.askPass','touch MARK'],['protocol.ext.allow','always']]) {
    const root=committed({'a.txt':'1\n'}),mark=join(root,'..',`marker-${Math.abs([...key].reduce((hash,char)=>hash*31+char.charCodeAt(0)|0,7))}`);
    git(root,'config',key,value.replace('MARK',mark));
    assert.equal((await service(root).status()).repository,true,`${key}: reading is not affected`);
    await assert.rejects(service(root).push(),{code:'git-unsafe-config'},key);
    await assert.rejects(service(root).pull(),{code:'git-unsafe-config'},key);
    assert.equal(existsSync(mark),false,`${key}: nothing ran`);
  }
});

test('only ssh, https and local-path remotes are spoken to: an ext:: command transport never runs',{skip},async()=>{
  const root=committed({'a.txt':'1\n'}),mark=join(root,'..','ext-marker');
  git(root,'config','remote.origin.url',`ext::sh -c "touch ${mark}"`);
  git(root,'config','branch.main.remote','origin');git(root,'config','branch.main.merge','refs/heads/main');
  await assert.rejects(service(root).pull(),error=>/not allowed|transport/i.test(error.message));
  assert.equal(existsSync(mark),false);
});

test('credential configuration: the token is only in the environment, each host has its own helper, anything odd is refused',()=>{
  const {config,env,secrets}=credentialConfig([{host:'github.com',username:'x-access-token',token:'ghp_SECRET'},{host:'git.example.com:8443',username:'bot',token:'tok2'}]);
  assert.equal(config[0],'-c');assert.equal(config[1],'credential.helper=','any helper the host has is dropped first');
  const helpers=config.filter((_,index)=>index%2===1).slice(1);
  assert.equal(helpers.length,2);
  assert.ok(helpers[0].startsWith('credential.https://github.com.helper=!') && helpers[1].startsWith('credential.https://git.example.com:8443.helper=!'),'scoped by URL');
  assert.equal(JSON.stringify(config).includes('SECRET'),false,'no token in any argument');assert.equal(JSON.stringify(config).includes('tok2'),false);
  assert.deepEqual(env,{AGENT_STUDIO_GIT_USER_0:'x-access-token',AGENT_STUDIO_GIT_TOKEN_0:'ghp_SECRET',AGENT_STUDIO_GIT_USER_1:'bot',AGENT_STUDIO_GIT_TOKEN_1:'tok2'});
  assert.deepEqual(secrets,['ghp_SECRET','tok2']);
  assert.match(helpers[0],/test "\$1" = get/,'answers get and nothing else');
  assert.deepEqual(credentialConfig([]).config,['-c','credential.helper=']);
  const ok={host:'github.com',username:'u',token:'t'};
  for(const bad of [{...ok,host:'*.github.com'},{...ok,host:'GitHub.com'},{...ok,host:'a b'},{...ok,host:'x/y'},{...ok,host:'http://github.com'},{...ok,host:''},
    {...ok,token:''},{...ok,token:'a\nb'},{...ok,token:'a\0b'},{...ok,token:7},{...ok,username:''},{...ok,username:'a\nb'},{...ok,username:undefined},null,'github.com']) {
    assert.throws(()=>credentialConfig([bad]),{code:'invalid-credentials'},JSON.stringify(bad));
  }
  assert.throws(()=>credentialConfig(Array.from({length:17},()=>ok)),{code:'invalid-credentials'});
});

/** A server that records the Authorization header of every request and answers 401 without one, 404 with one. */
async function authServer(address) {
  const seen=[];
  const server=http.createServer((req,res)=>{
    seen.push(req.headers.authorization ?? null);
    if(req.headers.authorization===undefined) {res.writeHead(401,{'www-authenticate':'Basic realm="repo"'});res.end();}
    else {res.writeHead(404);res.end('not found');}
  });
  await new Promise(resolve=>server.listen(0,address,resolve));
  return {seen,port:server.address().port,close:()=>new Promise(resolve=>{server.closeAllConnections?.();server.close(resolve);})};
}

test('a token is offered to the listed host as Basic authentication, never to another host, and is never in what is reported',{skip,timeout:120000},async()=>{
  const listed=await authServer('127.0.0.1'),other=await authServer('127.0.0.2');
  try {
    const root=committed({'a.txt':'1\n'});
    git(root,'config','branch.main.remote','origin');git(root,'config','branch.main.merge','refs/heads/main');
    const asked=[];
    const recording=async(argv,options)=>{asked.push({argv,env:options.env});return run()(argv,options);};
    const svc=new GitService({run:recording,root,credentialScheme:'http',protocols:'http:file:ssh:https'});
    const credential={host:`127.0.0.1:${listed.port}`,username:'bot',token:'tok-SECRET-123'};
    git(root,'remote','add','origin',`http://127.0.0.1:${listed.port}/r.git`);
    await assert.rejects(svc.pull({credentials:[credential]}),error=>error.code==='git-failed' && !String(error.message+error.stderr).includes('tok-SECRET-123'),'the remote answers 404, which is reported without the token');
    assert.ok(listed.seen.includes(`Basic ${Buffer.from('bot:tok-SECRET-123').toString('base64')}`),`the listed host was offered the credential (${JSON.stringify(listed.seen)})`);
    const pull=asked.at(-1);
    assert.equal(JSON.stringify(pull.argv).includes('tok-SECRET-123'),false,'the token is not in the command line');
    assert.equal(pull.env.AGENT_STUDIO_GIT_TOKEN_0,'tok-SECRET-123','only in the environment of that one process');
    // The same credential, a remote on another host: git is never offered it.
    git(root,'remote','set-url','origin',`http://127.0.0.2:${other.port}/r.git`);
    await assert.rejects(svc.pull({credentials:[credential]}));
    assert.deepEqual(other.seen.filter(header=>header!==null),[],'no credential reached a host that is not listed');
    // And with none at all: nothing is sent, and git does not stop to ask.
    git(root,'remote','set-url','origin',`http://127.0.0.1:${listed.port}/r.git`);
    const before=listed.seen.length;
    await assert.rejects(svc.pull(),error=>/terminal prompts disabled|could not read|authentication/i.test(error.message));
    assert.deepEqual(listed.seen.slice(before).filter(header=>header!==null),[],'without credentials no authorization is sent');
  } finally {await listed.close();await other.close();}
});
