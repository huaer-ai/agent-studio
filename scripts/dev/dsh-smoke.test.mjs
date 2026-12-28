// End-to-end against a REAL dsh process (the pinned SDK's web profile) with the
// Agent Studio plugin and a real OpenSSH fixture host: register a host, create a
// workspace on it, create a session in that workspace, and read the host's
// files through dsh's own native Gateway — no browser, no model.
// Skips unless the SDK, the SSH packages and the SSH fixture are available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,readlinkSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
function reason() {
  if(!existsSync(join(SDK,'node_modules/@deepseek-ai/dsh-web-app/package.json'))) return `dsh SDK not found at ${SDK}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(join(modules,'@deepseek-ai/dsh-ssh/lib/helper.js'))) return `dsh SSH packages not found in ${modules}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(fixturePath)) return `SSH host fixture not found at ${fixturePath}; run scripts/ci/ssh-host-fixture.sh`;
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8'));
  try {execFileSync(join(fixture.bin,'ssh'),[fixture.hosts[0].alias,'true'],{timeout:10000,stdio:'ignore'});}
  catch {return 'SSH host fixture is not reachable; restart scripts/ci/ssh-host-fixture.sh';}
  return false;
}
const skip=reason();
const fixture=skip?undefined:JSON.parse(readFileSync(fixturePath,'utf8'));
if(fixture) process.env.PATH=`${fixture.bin}:${process.env.PATH}`;

const native=(dsh,session_id,method,args)=>dsh.rpc('diag.native',{namespace:'workspaceFiles',method,args:{workspaceFileScopeId:session_id,...args}});
const state={};
test.after(async()=>{await state.dsh?.stop();});

test('a real dsh serves a host workspace to a new session through its native file API',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0];
  // A previous run (or a failed one) may have left files in the fixture project.
  rmSync(join(host.workspace,'e2e'),{recursive:true,force:true});
  mkdirSync(join(host.workspace,'e2e/src'),{recursive:true});
  writeFileSync(join(host.workspace,'e2e/a.txt'),'bytes on the host\n');
  writeFileSync(join(host.workspace,'e2e/src/b.txt'),'nested on the host\n');
  state.root=mkdtempSync(join(tmpdir(),'agent-studio-dsh-'));
  state.dsh=await startDsh({root:state.root,sdk:SDK,modules,env:{AGENT_STUDIO_DIAGNOSTICS:'1'}});
  const {dsh}=state;
  // The RPC is dsh-authenticated: no cookie, no service.
  const anonymous=await fetch(`${dsh.origin}/agent-studio-rpc/status`,{method:'POST',headers:{'content-type':'application/json',origin:dsh.origin},body:'{}'});
  assert.ok(!anonymous.ok,`unauthenticated RPC must be refused, got ${anonymous.status}`);
  assert.equal((await dsh.rpc('status')).hosts,0);

  const registered=await dsh.rpc('host.register',{name:'e2e-host',alias:host.alias,tags:['linux','e2e'],node:process.execPath,install_root:join(host.workspace,'..','helper')});
  assert.equal(registered.state,'ready');
  assert.deepEqual((await dsh.rpc('host.list',{tags:['e2e']})).map(item=>item.name),['e2e-host']);
  state.host_id=registered.host_id;
  const workspace=await dsh.rpc('workspace.create',{host_id:registered.host_id,root:join(host.workspace,'e2e'),name:'e2e project'});
  assert.deepEqual(workspace.connection,{state:'connected'});
  state.workspace=workspace;

  const {session_id}=await dsh.rpc('diag.session.create',{workspace_id:workspace.workspace_id});
  const listing=await native(dsh,session_id,'list',{location:{path:workspace.anchor_path}});
  assert.deepEqual(listing.entries.map(entry=>entry.name).sort(),['a.txt','src']);
  const read=await native(dsh,session_id,'read',{location:{path:join(workspace.anchor_path,'a.txt')},range:{}});
  assert.equal(read.text,'bytes on the host');
  assert.equal(read.absolutePath,join(host.workspace,'e2e/a.txt'),'paths are in the host namespace');
  const nested=await native(dsh,session_id,'read',{location:{path:join(workspace.anchor_path,'src/b.txt')},range:{}});
  assert.equal(nested.text,'nested on the host');
  const found=await native(dsh,session_id,'search',{location:{path:workspace.anchor_path},request:{query:'b.txt',excludedPaths:[],includeHidden:false,respectGitignore:true}});
  assert.ok(JSON.stringify(found).includes('b.txt'),'search ran on the host');
  assert.deepEqual(readdirSync(workspace.anchor_path),[],'the central anchor never holds project files');
  // The search ran through the environment's resident worker once it was up: one small program on the host, ripgrep only.
  for(let attempt=0;attempt<100;attempt++) {
    if((await dsh.rpc('diag.search',{})).every(environment=>environment.search==='ready')) break;
    await sleep(100);
  }
  assert.deepEqual(await dsh.rpc('diag.search',{}),[{key:`ws:${workspace.workspace_id}`,search:'ready'}],'the worker is up for the open workspace');
  assert.equal(searchWorkers().length,1,'and it runs on the host');
  const again=await native(dsh,session_id,'search',{location:{path:workspace.anchor_path},request:{query:'b.txt',excludedPaths:[],includeHidden:false,respectGitignore:true}});
  assert.ok(JSON.stringify(again).includes('b.txt'),'a search through the running worker finds the file');

  // What a CLI backend plugin (Claude Code, Codex) does: spawn on the HOST service with the session's cwd.
  const spawned=await dsh.rpc('diag.spawn',{cwd:workspace.anchor_path,argv:['/bin/sh','-c','pwd; printf "secret=[%s] lang=[%s]\\n" "$ANTHROPIC_API_KEY" "$LANG"'],
    env:{LANG:'C.UTF-8',ANTHROPIC_API_KEY:'central-secret'}});
  const [cwd,line]=spawned.stdout.trim().split('\n');
  assert.equal(spawned.exit_code,0);
  assert.equal(cwd,join(host.workspace,'e2e'),'the process ran in the host directory, not the anchor');
  assert.equal(line,'secret=[] lang=[C.UTF-8]','central credentials never reach the host');
  assert.doesNotMatch(spawned.stdout,/central-secret/);
});

// Processes running the resident search worker (its program text is its command line).
function searchWorkers() {
  const found=[];
  for(const pid of readdirSync('/proc').filter(name=>/^\d+$/.test(name))) {
    try {if(readFileSync(`/proc/${pid}/cmdline`,'utf8').includes('Resident search worker: the half of the program that runs ON the host')) found.push(Number(pid));} catch { /* process gone or not ours */ }
  }
  return found;
}

// Process ids whose working directory is exactly `directory` (what a terminal shell started there looks like).
function processesIn(directory) {
  const found=[];
  for(const pid of readdirSync('/proc').filter(name=>/^\d+$/.test(name))) {
    try {if(readlinkSync(`/proc/${pid}/cwd`)===directory) found.push(Number(pid));} catch { /* process gone or not ours */ }
  }
  return found;
}

test('native tools and the terminal of a session created by dsh itself run on the host',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0],{dsh,workspace}=state,root=join(host.workspace,'e2e');
  // The browser path: dsh's own session controller creates the session, never our code.
  const created=await dsh.rpc('diag.native',{namespace:'session',method:'create',args:{request:{workspaceId:workspace.dsh_workspace_id}}});
  const session_id=state.toolSession=created.sessionId;
  const tool=(name,args)=>dsh.rpc('diag.tool',{session_id,name,args});
  const text=result=>result.content.map(block=>block.text ?? '').join('');

  // bash: the command runs in the host project, in the host's sandbox, without central environment.
  const shell=await tool('bash',{description:'host facts',command:'pwd; echo from-bash > from-bash.txt; env | sort'});
  assert.equal(shell.is_error,false,text(shell));
  const lines=text(shell).split('\n');
  assert.equal(lines[0],root,'bash ran in the host project directory');
  assert.equal(readFileSync(join(root,'from-bash.txt'),'utf8'),'from-bash\n');
  assert.match(text(shell),/^NO_COLOR=1$/m,'the bash tool\'s output settings reach the host');
  assert.doesNotMatch(text(shell),/DSH_HOME=|DSH_PROFILE_DIR=|DSH_NODE_EXECUTABLE=/,'central harness paths never reach the host');
  assert.doesNotMatch(text(shell),new RegExp(state.root.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')),'no central path appears in the host environment');
  // workspace-write means the PROJECT on the host: writing next to it is denied by the host's own sandbox.
  const outside=join(host.workspace,'outside-from-bash.txt');
  const denied=await tool('bash',{description:'write outside the project',command:`echo no > ${outside}; echo rc=$?`});
  assert.equal(existsSync(outside),false,'the host sandbox confines the command to the workspace root');
  assert.doesNotMatch(text(denied),/rc=0/);

  // What the model SEES is the host project, not the central anchor.
  const prompt=(await dsh.rpc('diag.prompt',{session_id})).text;
  assert.ok(prompt.includes(`Current working directory: ${JSON.stringify(root)}`),'the prompt names the host project directory');
  assert.ok(!prompt.includes(workspace.anchor_path),'the central anchor never appears in the prompt');
  const seen=await tool('read',{file_path:'a.txt'});
  assert.ok(text(seen).includes(`<path>${join(root,'a.txt')}</path>`),text(seen));
  assert.ok(!text(seen).includes(workspace.anchor_path),'tool results show host paths');
  const pwd=async workdir=>{
    const result=await tool('bash',{description:'Check command directory',command:'pwd',workdir});
    assert.equal(result.is_error,false,text(result));
    return text(result).trim();
  };
  assert.equal(await pwd(),root,'the working directory reads as the host path');
  // The tool result keeps the anchor in its metadata: dsh's own UI links files through it.
  assert.equal(seen.meta?.path?.startsWith(workspace.anchor_path),true,JSON.stringify(seen.meta));
  // A host path handed to a tool that mints a session cwd is refused; the model is told what to pass.
  const refused=await tool('subagent',{description:'x',prompt:'x',cwd:root}).catch(error=>({is_error:true,content:[{text:error.message}]}));
  assert.equal(refused.is_error,true);
  assert.match(text(refused),/relative to the workspace/);

  // Background jobs outlive the tool call that started them and still run on the host.
  const background=await tool('bash',{description:'background marker',command:'pwd > background-marker.txt',run_in_background:true});
  assert.equal(background.is_error,false,text(background));
  for(let attempt=0;attempt<80 && !existsSync(join(root,'background-marker.txt'));attempt++) await sleep(100);
  assert.equal(readFileSync(join(root,'background-marker.txt'),'utf8').trim(),root,'a background job ran in the host project directory');
  const promoted=await tool('bash',{description:'promoted on timeout',command:'pwd; sleep 2',timeoutMs:500});
  assert.equal(promoted.is_error,false,text(promoted));
  assert.equal(promoted.value.kind,'promoted');
  assert.ok(promoted.value.jobId);
  const finished=await tool('job_output',{job_id:promoted.value.jobId,wait:true,timeout_ms:30000});
  assert.equal(finished.is_error,false,text(finished));
  assert.equal(finished.value.job.status,'completed');
  // RC2 consumes partial output on promotion. The first bytes may arrive only after promotion.
  assert.equal((promoted.value.output+finished.value.text).split('\n')[0],root,'the promoted job ran in the host project');

  // File tools: relative and host-absolute paths both reach the host, never the central machine.
  assert.match(text(await tool('read',{file_path:'a.txt'})),/bytes on the host/);
  assert.match(text(await tool('read',{file_path:join(root,'a.txt')})),/bytes on the host/);
  // The grep and glob tools run ripgrep too, through the same resident worker, and see the host's files.
  const grep=await tool('grep',{pattern:'bytes on the host'});
  assert.equal(grep.is_error,false,text(grep));
  assert.ok(text(grep).includes('a.txt'),text(grep));
  const glob=await tool('glob',{pattern:'**/*.txt'});
  assert.equal(glob.is_error,false,text(glob));
  assert.ok(text(glob).includes('a.txt') && text(glob).includes('b.txt'),text(glob));
  const wrote=await tool('write',{file_path:'from-write.txt',content:'via write\n'});
  assert.equal(wrote.is_error,false,text(wrote));
  assert.equal(readFileSync(join(root,'from-write.txt'),'utf8'),'via write\n');
  const edited=await tool('edit',{file_path:'from-write.txt',old_string:'via',new_string:'by'});
  assert.equal(edited.is_error,false,text(edited));
  assert.equal(readFileSync(join(root,'from-write.txt'),'utf8'),'by write\n');
  assert.deepEqual(readdirSync(workspace.anchor_path),[],'the central anchor never holds project files');

  // In RC2 workdir is scoped to one command. The next command must use the original cwd.
  assert.equal(await pwd('src'),join(root,'src'));
  assert.equal(await pwd(),root);
  assert.equal(await pwd(join(root,'src')),join(root,'src'));
  for(const run_in_background of [false,true]) {
    const escaped=await tool('bash',{description:'Check invalid workdir',command:'pwd',workdir:'..',run_in_background});
    assert.equal(escaped.is_error,true);
    assert.match(text(escaped),/working-directory-outside-workspace/);
  }
  assert.equal(await pwd(),root);

  // The browser terminal: its shell starts in the host project, never in the central anchor.
  assert.ok((await dsh.rpc('diag.terminal',{session_id,action:'shells'})).length>0);
  const before=new Set(processesIn(root));
  const terminal=await dsh.rpc('diag.terminal',{session_id,action:'create',terminal_id:'e2e-terminal'});
  assert.equal(terminal.state,'running');
  let started=[];
  for(let attempt=0;attempt<80 && started.length===0;attempt++) {
    started=processesIn(root).filter(pid=>!before.has(pid));
    if(started.length===0) await sleep(100);
  }
  assert.ok(started.length>0,'a terminal process runs in the host project directory');
  assert.deepEqual(processesIn(workspace.anchor_path),[],'nothing runs in the central anchor');
  // dsh gives a closing shell a grace period and reports "surviving pids" when a busy machine overruns it,
  // which says nothing about where the shell ran. What matters here is that it ends, on the host.
  await dsh.rpc('diag.terminal',{session_id,action:'close',terminal_id:'e2e-terminal'}).catch(error=>{
    if(!/surviving pids/.test(error.message)) throw error;
  });
  let remaining=started;
  for(let attempt=0;attempt<100 && remaining.length>0;attempt++) {
    remaining=processesIn(root).filter(pid=>started.includes(pid));
    if(remaining.length>0) await sleep(100);
  }
  assert.deepEqual(remaining,[],'the terminal\'s shell on the host ends after the terminal is closed');
  assert.deepEqual(readdirSync(workspace.anchor_path),[],'the central anchor stays empty after the terminal');
});

test('project instructions and skills of a workspace session come from the host, the central user\'s own from the central machine',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0],{dsh,workspace}=state,root=join(host.workspace,'e2e');
  // The project (on the host): an instruction file and a skill.
  mkdirSync(join(root,'.agents/skills/host-skill'),{recursive:true});
  writeFileSync(join(root,'AGENTS.md'),'HOST_PROJECT_RULE_7731: say hello from the host.\n');
  writeFileSync(join(root,'.agents/skills/host-skill/SKILL.md'),'---\nname: host-skill\ndescription: A skill that lives in the host project.\n---\nHOST_SKILL_BODY_5521\n');
  // The central user's own (dsh home and agents home of the central dsh process): they follow the person, not the project.
  writeFileSync(join(state.root,'dsh/AGENTS.md'),'CENTRAL_GLOBAL_RULE_4410: the user\'s own preference.\n');
  mkdirSync(join(state.root,'home/.agents/skills/central-skill'),{recursive:true});
  writeFileSync(join(state.root,'home/.agents/skills/central-skill/SKILL.md'),'---\nname: central-skill\ndescription: A skill from the central user.\n---\nCENTRAL_SKILL_BODY_9001\n');

  const created=await dsh.rpc('diag.native',{namespace:'session',method:'create',args:{request:{workspaceId:workspace.dsh_workspace_id}}});
  const session_id=created.sessionId;
  // One step of the agent loop, run inside the agent's initiator boundary the way dsh runs it.
  const step=await dsh.rpc('diag.preStep',{session_id});
  const context=step.texts.join('\n');
  assert.match(context,/HOST_PROJECT_RULE_7731/,'the project\'s AGENTS.md comes from the host');
  assert.match(context,/CENTRAL_GLOBAL_RULE_4410/,'the user\'s global instructions are not lost');
  assert.match(context,/`host-skill`: A skill that lives in the host project\./,'project skills are discovered on the host');
  assert.match(context,/`central-skill`: A skill from the central user\./,'the user\'s own skills are still listed');
  assert.deepEqual(readdirSync(workspace.anchor_path),[],'the central anchor stays empty');
  const text=result=>result.content.map(block=>block.text ?? '').join('');
  const hostSkill=await dsh.rpc('diag.tool',{session_id,name:'skill',args:{name:'host-skill'}});
  assert.equal(hostSkill.is_error,false,text(hostSkill));
  assert.match(text(hostSkill),/HOST_SKILL_BODY_5521/);
  assert.ok(text(hostSkill).includes(join(root,'.agents/skills/host-skill')),'the skill\'s base directory is the host path');
  const centralSkill=await dsh.rpc('diag.tool',{session_id,name:'skill',args:{name:'central-skill'}});
  assert.equal(centralSkill.is_error,false,text(centralSkill));
  assert.match(text(centralSkill),/CENTRAL_SKILL_BODY_9001/);
  // The skill picker lists a session's skills outside any agent loop; it sees the project's too.
  const picker=JSON.stringify(await dsh.rpc('diag.native',{namespace:'skills',method:'list',args:{request:{sessionId:session_id}}}));
  assert.match(picker,/host-skill/,'the picker lists the host project\'s skills');
  assert.match(picker,/central-skill/);
  // Later tests expect a bare project.
  rmSync(join(root,'AGENTS.md'),{force:true});rmSync(join(root,'.agents'),{recursive:true,force:true});
});

test('dsh\'s native change feed follows a host directory, also for changes nothing in dsh made',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0],{dsh,workspace}=state,root=join(host.workspace,'e2e');
  const {watch_id}=await dsh.rpc('diag.watch.open',{workspace_id:workspace.workspace_id,path:'.'});
  const frames=async()=>(await dsh.rpc('diag.watch.frames',{watch_id})).frames;
  const until=async(predicate,message)=>{
    let seen=[];
    for(let attempt=0;attempt<100;attempt++) {seen=await frames();if(predicate(seen)) return seen;await sleep(100);}
    assert.fail(`${message}; frames: ${JSON.stringify(seen)}`);
  };
  try {
    await until(list=>list.some(frame=>frame.kind==='ready'),'the feed is ready (the host fs accepts a watch)');
    assert.ok(!(await frames()).some(frame=>frame.kind==='error'),'the watch is supported on a host workspace');
    const before=(await frames()).length;
    // Something other than dsh adds an entry on the host: the directory token moves and the feed says so.
    writeFileSync(join(root,'created-by-someone-else.txt'),'new\n');
    await until(list=>list.slice(before).some(frame=>frame.kind==='change'),'a file added on the host is reported');
    // What an agent writes through dsh shows up as well.
    const mark=(await frames()).length;
    const session=await dsh.rpc('diag.native',{namespace:'session',method:'create',args:{request:{workspaceId:workspace.dsh_workspace_id}}});
    const wrote=await dsh.rpc('diag.tool',{session_id:session.sessionId,name:'write',args:{file_path:'written-by-agent.txt',content:'hello\n'}});
    assert.equal(wrote.is_error,false);
    await until(list=>list.slice(mark).some(frame=>frame.kind==='change'),'an agent\'s write is reported');
    const last=(await frames()).filter(frame=>frame.kind==='change').at(-1);
    assert.equal(last.change.absolutePath,root,'the change names the watched host directory');
  } finally {
    await dsh.rpc('diag.watch.close',{watch_id});
    rmSync(join(root,'created-by-someone-else.txt'),{force:true});rmSync(join(root,'written-by-agent.txt'),{force:true});
  }
});

test('the Git operations run on the host: init, status, stage, commit, diff, log and branches',{skip,timeout:600000},async()=>{
  // The fixture host is this machine, and its project directories sit inside this very checkout: use a directory
  // outside any repository, opened as a workspace of its own.
  const {dsh}=state,root=mkdtempSync(join(tmpdir(),'agent-studio-git-e2e-'));
  const workspace=await dsh.rpc('workspace.create',{host_id:state.host_id,root,name:'git-e2e'});
  const id=workspace.workspace_id;
  const git=(method,args={})=>dsh.rpc(`git.${method}`,{workspace_id:id,...args});
  try {
    assert.deepEqual(await git('status'),{repository:false},'a directory that is not a repository says so');
    const initial=await git('init');
    assert.equal(initial.repository,true);
    assert.ok(existsSync(join(root,'.git')),'the repository was created on the host');
    writeFileSync(join(root,'g1.txt'),'first\n');
    assert.deepEqual((await git('status')).entries.filter(entry=>entry.path==='g1.txt').map(entry=>entry.kind),['untracked']);
    assert.ok((await git('diff',{path:'g1.txt',untracked:true})).text.includes('+first'));
    const staged=await git('stage',{paths:['g1.txt']});
    assert.deepEqual(staged.entries.filter(entry=>entry.path==='g1.txt').map(entry=>[entry.kind,entry.staged]),[['added',true]]);
    // A host without a git identity says so; the person can give one for the commit.
    const committed=await git('commit',{message:'first commit',identity:{name:'E2E',email:'e2e@example.test'}});
    assert.equal(committed.commit.subject,'first commit');
    assert.equal(committed.commit.author,'E2E');
    writeFileSync(join(root,'g1.txt'),'first\nsecond\n');
    assert.ok((await git('diff',{path:'g1.txt'})).text.includes('+second'));
    await assert.rejects(git('discard',{paths:['g1.txt']}),error=>error.code==='agent-studio/confirmation-required');
    assert.equal(readFileSync(join(root,'g1.txt'),'utf8'),'first\nsecond\n','nothing is discarded without confirmation');
    await git('discard',{paths:['g1.txt'],confirm:true});
    assert.equal(readFileSync(join(root,'g1.txt'),'utf8'),'first\n');
    const created=await git('switch',{branch:'e2e-branch',create:true});
    assert.equal(created.branch.head,'e2e-branch');
    assert.deepEqual((await git('branches')).branches.map(branch=>branch.name).sort(),['e2e-branch','main']);
    assert.equal((await git('log')).commits.length,1);
    // A path outside the workspace and an option-looking branch are refused before anything runs.
    await assert.rejects(git('stage',{paths:['../x']}),error=>error.code==='agent-studio/invalid-git-path');
    await assert.rejects(git('switch',{branch:'--detach'}),error=>error.code==='agent-studio/invalid-git-ref');
    assert.deepEqual(readdirSync(workspace.anchor_path),[],'the central anchor stays empty');
  } finally {
    await dsh.rpc('workspace.remove',{workspace_id:id}).catch(()=>{});
    rmSync(root,{recursive:true,force:true});
  }
});

test('files move between a browser and the host: list, download and upload in chunks, confined to the workspace',{skip,timeout:600000},async()=>{
  const {dsh}=state;
  // Outside any repository, with a link that leads out of the workspace and a file out there that must stay unreachable.
  const base=mkdtempSync(join(tmpdir(),'agent-studio-files-e2e-')),root=join(base,'project'),outside=join(base,'outside');
  mkdirSync(join(root,'docs'),{recursive:true});mkdirSync(outside);
  writeFileSync(join(root,'docs/readme.txt'),'read me\n');writeFileSync(join(outside,'secret.txt'),'do not leak\n');
  symlinkSync(outside,join(root,'link-out'));
  const workspace=await dsh.rpc('workspace.create',{host_id:state.host_id,root,name:'files-e2e'});
  const id=workspace.workspace_id;
  const file=(method,args={})=>dsh.rpc(`file.${method}`,{workspace_id:id,...args});
  const code=expected=>error=>error.code===`agent-studio/${expected}`;
  const uploadPrograms=()=>{
    const found=[];
    for(const pid of readdirSync('/proc').filter(name=>/^\d+$/.test(name))) {
      try {if(readFileSync(`/proc/${pid}/cmdline`,'utf8').includes('One file upload, the half of the program that runs ON the host')) found.push(Number(pid));} catch { /* gone */ }
    }
    return found;
  };
  const send=async(name,payload,extra={})=>{
    const begun=await file('upload.begin',{path:'docs',name,size:payload.length,...extra});
    for(let offset=0;offset<payload.length;offset+=begun.chunk_bytes) {
      await dsh.rpc('file.upload.chunk',{upload_id:begun.upload_id,offset,data:payload.subarray(offset,offset+begun.chunk_bytes).toString('base64')});
    }
    return dsh.rpc('file.upload.commit',{upload_id:begun.upload_id});
  };
  try {
    const listing=await file('list');
    assert.deepEqual(listing.entries.map(entry=>[entry.name,entry.type]),[['docs','directory'],['link-out','other']],'a link out of the workspace is shown but not followed');
    // file.list entries gained a version field in cb935f7 (owner_rpc is add-only), so compare the stable
    // fields and check that the version is a non-empty string (#40).
    const docs=(await file('list',{path:'docs'})).entries;
    assert.deepEqual(docs.map(({name,type,size})=>({name,type,size})),[{name:'readme.txt',type:'file',size:8}]);
    assert.ok(docs.every(entry=>typeof entry.version==='string'&&entry.version.length>0),'each file entry carries a version string');
    const first=await file('download',{path:'docs/readme.txt'});
    assert.equal(Buffer.from(first.data,'base64').toString(),'read me\n');assert.equal(first.eof,true);

    // A file larger than one chunk goes up and comes back byte for byte (about three chunks each way).
    const payload=randomBytes(1300*1000+11);
    const sent=await send('big.bin',payload);
    assert.equal(sent.size,payload.length);
    assert.ok(readFileSync(join(root,'docs/big.bin')).equals(payload),'the host holds exactly what was sent');
    const parts=[];let offset=0,version;
    for(;;) {
      const window=await file('download',{path:'docs/big.bin',offset,version});
      version=window.version;parts.push(Buffer.from(window.data,'base64'));offset+=window.length;
      if(window.eof) break;
    }
    assert.ok(Buffer.concat(parts).equals(payload),'and the download is the same bytes');
    assert.ok(parts.length>=3,`it took ${parts.length} windows`);

    // Replacing needs a say-so; a refused upload changes nothing.
    await assert.rejects(send('big.bin',Buffer.from('other')),code('file-exists'));
    assert.ok(readFileSync(join(root,'docs/big.bin')).equals(payload));
    await send('big.bin',Buffer.from('other'),{overwrite:true});
    assert.equal(readFileSync(join(root,'docs/big.bin'),'utf8'),'other');

    // Whatever the workspace contains, nothing outside it is read or written, and bad requests are named.
    await assert.rejects(file('download',{path:'link-out/secret.txt'}),code('outside-workspace'));
    await assert.rejects(file('list',{path:'link-out'}),code('outside-workspace'));
    await assert.rejects(send('x.txt',Buffer.from('x'),{path:'link-out'}),code('outside-workspace'));
    await assert.rejects(file('download',{path:'../outside/secret.txt'}),code('invalid-path'));
    await assert.rejects(file('upload.begin',{path:'docs',name:'../x',size:1}),code('invalid-name'));
    await assert.rejects(file('upload.begin',{path:'docs',name:'huge',size:101*1024*1024}),code('file-too-large'));
    await assert.rejects(dsh.rpc('file.upload.chunk',{upload_id:'nope',offset:0,data:'AA=='}),code('upload-not-found'));
    assert.deepEqual(readdirSync(outside),['secret.txt'],'nothing was written outside the workspace');

    // A cancelled upload leaves nothing, not even a temporary file, and no program keeps running on the host.
    const begun=await file('upload.begin',{path:'docs',name:'cancelled.bin',size:100});
    await dsh.rpc('file.upload.chunk',{upload_id:begun.upload_id,offset:0,data:Buffer.alloc(40).toString('base64')});
    assert.deepEqual(await dsh.rpc('file.upload.abort',{upload_id:begun.upload_id}),{aborted:true});
    for(let attempt=0;attempt<100 && uploadPrograms().length>0;attempt++) await sleep(100);
    assert.deepEqual(uploadPrograms(),[],'no upload program is left on the host');
    assert.deepEqual(readdirSync(join(root,'docs')).sort(),['big.bin','readme.txt'],'no temporary file and no half file');
    assert.deepEqual(readdirSync(workspace.anchor_path),[],'the central anchor stays empty');
  } finally {
    await dsh.rpc('workspace.remove',{workspace_id:id}).catch(()=>{});
    rmSync(base,{recursive:true,force:true});
  }
});

test('dsh restarts cleanly and reopens its workspaces on its own',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0];
  const first=await state.dsh.stop();
  assert.equal(first.code,0,'SIGTERM unloads the plugin and exits cleanly');
  for(let attempt=0;attempt<100 && searchWorkers().length>0;attempt++) await sleep(100);
  assert.deepEqual(searchWorkers(),[],'no search worker outlives the dsh that started it');
  state.dsh=await startDsh({root:state.root,sdk:SDK,modules,env:{AGENT_STUDIO_DIAGNOSTICS:'1'}});
  const {dsh}=state;
  // The inventory survived; the connection reopens in the background.
  assert.equal((await dsh.rpc('host.get',{host_id:state.host_id})).name,'e2e-host');
  let current;
  for(let attempt=0;attempt<120;attempt++) {
    current=await dsh.rpc('workspace.get',{workspace_id:state.workspace.workspace_id});
    if(current.connection.state==='connected') break;
    await sleep(250);
  }
  assert.equal(current.connection.state,'connected');
  for(let attempt=0;attempt<100 && searchWorkers().length===0;attempt++) await sleep(100);
  assert.equal(searchWorkers().length,1,'the reopened workspace gets a new worker');
  const {session_id}=await dsh.rpc('diag.session.create',{workspace_id:state.workspace.workspace_id});
  const targetA={location:{path:join(state.workspace.anchor_path,'a.txt')},range:{}};
  assert.equal((await native(dsh,session_id,'read',targetA)).text,'bytes on the host');
  // Removal follows dsh's own rule (a workspace may be deleted while it lists sessions), but
  // those sessions then fail closed instead of reading the deleted anchor.
  await assert.rejects(dsh.rpc('host.remove',{host_id:state.host_id}),error=>error.code==='agent-studio/host-has-workspaces');
  await dsh.rpc('workspace.remove',{workspace_id:state.workspace.workspace_id});
  assert.equal(existsSync(state.workspace.anchor_path),false);
  for(let attempt=0;attempt<100 && searchWorkers().length>0;attempt++) await sleep(100);
  assert.deepEqual(searchWorkers(),[],'removing the workspace ends its search worker on the host');
  await assert.rejects(native(dsh,session_id,'read',targetA),error=>/workspace-removed/.test(error.message));
  // The same holds for native tools: nothing falls back to the central machine.
  const toolSession=await dsh.rpc('diag.tool',{session_id:state.toolSession,name:'bash',args:{description:'must not run',command:'echo ran > should-not-exist.txt'}}).catch(error=>({is_error:true,content:[{text:error.message}]}));
  assert.equal(toolSession.is_error,true,'a removed workspace fails closed for native tools too');
  assert.equal(existsSync(join(host.workspace,'e2e/should-not-exist.txt')),false);
  assert.deepEqual(await dsh.rpc('workspace.list',{}),[]);
  await dsh.rpc('diag.session.close',{session_id});
  await dsh.rpc('host.remove',{host_id:state.host_id});
  assert.deepEqual(await dsh.rpc('host.list',{}),[]);
});
