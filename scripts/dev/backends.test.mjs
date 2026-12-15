// Claude Code and Codex session backends in a host workspace.
//
// The plugins are third-party and unmodified (installed by scripts/ci/setup-deps.sh); the real
// dsh loads them. The CLIs they launch are tiny scripts of ours on the host that record how they
// were started, so what is checked is the environment around a model call (where the CLI runs, with
// what environment, which executable) and not any model: a real turn needs the host's own login.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {environmentArgv,executablesFromTools} from '../../packages/dsh-agent-studio/router/session-router.mjs';
import {SHIMMED_CLIS,installShims} from '../../packages/dsh-agent-studio/shims.mjs';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';

test('any central claude or codex executable is the host\'s own on a host',()=>{
  const host=executablesFromTools({rg:'/usr/bin/rg',claude:'/home/me/.local/bin/claude',codex:null,agy:'/opt/agy/bin/agy'});
  assert.deepEqual(host,{rg:'/usr/bin/rg',git:'git',claude:'/home/me/.local/bin/claude',codex:'codex',agy:'/opt/agy/bin/agy',opencode:'opencode'},'what the host reported, its PATH otherwise');
  const sdkBundled='/central/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude';
  for(const central of ['/central/state/shims/claude',sdkBundled,'/opt/claude/bin/claude','claude']) {
    assert.deepEqual(environmentArgv([central,'--output-format','stream-json'],host),['/home/me/.local/bin/claude','--output-format','stream-json'],central);
  }
  assert.deepEqual(environmentArgv(['/central/state/shims/codex','app-server'],host),['codex','app-server']);
  assert.deepEqual(environmentArgv(['/central/bin/agy','acp'],host),['/opt/agy/bin/agy','acp']);
  assert.deepEqual(environmentArgv(['/central/bin/opencode','acp'],host),['opencode','acp']);
  assert.deepEqual(environmentArgv(['/central/bin/codexish','x'],host),['/central/bin/codexish','x'],'only known agent CLI names');
  assert.deepEqual(environmentArgv(['/bin/bash','-c','claude --help'],host),['/bin/bash','-c','claude --help'],'a command line mentioning them is not touched');
  assert.deepEqual(executablesFromTools(),{rg:'rg',git:'git',claude:'claude',codex:'codex',agy:'agy',opencode:'opencode'});
});

test('the central placeholders forward to a real CLI when there is one and otherwise say there is none',()=>{
  const root=mkdtempSync(join(tmpdir(),'agent-studio-shims-'));
  try {
    const shims=installShims(root);
    assert.deepEqual(SHIMMED_CLIS,['claude','codex']);
    installShims(root); // idempotent
    for(const name of SHIMMED_CLIS) {
      const empty=join(root,'empty');mkdirSync(empty,{recursive:true});
      const alone=spawnSync(join(shims,name),['--version'],{env:{PATH:`${shims}:${empty}`},encoding:'utf8'});
      assert.equal(alone.status,127,'no real CLI: exit 127, which the plugins report as an unavailable model list');
      assert.match(alone.stderr,new RegExp(`${name} is not installed on the central machine`));
      const real=join(root,'real');mkdirSync(real,{recursive:true});
      writeFileSync(join(real,name),`#!/bin/sh\necho "real ${name} with $*"\n`);chmodSync(join(real,name),0o755);
      const forwarded=spawnSync(join(shims,name),['app-server','--flag'],{env:{PATH:`${shims}:${real}:${empty}`},encoding:'utf8'});
      assert.equal(forwarded.status,0);
      assert.equal(forwarded.stdout.trim(),`real ${name} with app-server --flag`,'a placeholder never runs itself in a loop');
    }
  } finally {rmSync(root,{recursive:true,force:true});}
});

// The session plugins are installed by setup-deps.sh; without them, or without the SSH fixture, the real-dsh test skips.
const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
function reason() {
  if(!existsSync(join(SDK,'node_modules/@deepseek-ai/dsh-web-app/package.json'))) return `dsh SDK not found at ${SDK}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(join(modules,'@deepseek-ai/dsh-ssh/lib/helper.js'))) return `dsh SSH packages not found in ${modules}`;
  for(const plugin of ['dsh-plugin-claude','dsh-plugin-codex-app-server']) if(!existsSync(join(REPO,'.deps/plugins/node_modules',plugin,'package.json'))) return `${plugin} not installed; run scripts/ci/setup-deps.sh`;
  if(!existsSync(fixturePath)) return `SSH host fixture not found at ${fixturePath}; run scripts/ci/ssh-host-fixture.sh`;
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8'));
  try {execFileSync(join(fixture.bin,'ssh'),[fixture.hosts[0].alias,'true'],{timeout:10000,stdio:'ignore'});}
  catch {return 'SSH host fixture is not reachable; restart scripts/ci/ssh-host-fixture.sh';}
  return false;
}
const skip=reason();
const fixture=skip?undefined:JSON.parse(readFileSync(fixturePath,'utf8'));
if(fixture) process.env.PATH=`${fixture.bin}:${process.env.PATH}`;
const state={};
test.after(async()=>{await state.dsh?.stop();});

/** A CLI of ours on the host: records how it was started, then exits like a CLI that failed to authenticate. */
function stubCli(directory,name,record) {
  mkdirSync(directory,{recursive:true});
  const path=join(directory,name);
  // Written to a side file and renamed into place, so a reader that sees the record sees all of it (a plain redirect
  // creates the file first and fills it afterwards, and a test that polls for its existence can read half of it).
  writeFileSync(path,`#!/bin/sh\n{ echo "cwd=$(pwd)"; echo "argv=$*"; env | sort; } > ${record}.partial && mv ${record}.partial ${record}\nexit 3\n`);
  chmodSync(path,0o755);
  return path;
}
const waitFor=async(path)=>{for(let attempt=0;attempt<120;attempt++) {if(existsSync(path)) return readFileSync(path,'utf8');await sleep(250);}assert.fail(`${path} was never written`);};

test('Claude Code and Codex run on the host, in the project, with nothing from the central environment',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0],project=join(host.workspace,'backend-project'),bin=join(host.workspace,'..','cli-bin');
  const records={claude:join(host.workspace,'..','claude-record.txt'),codex:join(host.workspace,'..','codex-record.txt')};
  rmSync(project,{recursive:true,force:true});mkdirSync(project,{recursive:true});
  for(const record of Object.values(records)) rmSync(record,{force:true});
  const claude=stubCli(bin,'claude',records.claude),codex=stubCli(bin,'codex',records.codex);
  state.root=mkdtempSync(join(tmpdir(),'agent-studio-backends-'));
  // The central dsh holds credentials of its own; none of them may reach a host.
  const dsh=state.dsh=await startDsh({root:state.root,sdk:SDK,modules,backends:true,env:{AGENT_STUDIO_DIAGNOSTICS:'1',ANTHROPIC_API_KEY:'central-secret-for-claude',OPENAI_API_KEY:'central-secret-for-codex',DSH_HOME_MARKER:'central'}});

  // A pinned path that is not executable is refused, with the reason.
  await assert.rejects(dsh.rpc('host.register',{name:'bad-host',alias:host.alias,node:process.execPath,install_root:join(host.workspace,'..','helper'),executables:{claude:join(bin,'missing')}}),
    error=>/claude-not-executable/.test(error.message));
  await assert.rejects(dsh.rpc('host.register',{name:'odd-host',alias:host.alias,executables:{bash:'/bin/bash'}}),error=>error.code==='agent-studio/invalid-executables');
  for(const failed of await dsh.rpc('host.list',{})) await dsh.rpc('host.remove',{host_id:failed.host_id});

  const registered=await dsh.rpc('host.register',{name:'cli-host',alias:host.alias,node:process.execPath,install_root:join(host.workspace,'..','helper'),executables:{claude,codex}});
  assert.equal(registered.tools.claude,claude);
  assert.equal(registered.tools.codex,codex);
  const refreshed=await dsh.rpc('host.refresh',{host_id:registered.host_id,node:process.execPath,install_root:join(host.workspace,'..','helper')});
  assert.equal(refreshed.tools.claude,claude,'a pinned path survives a refresh');
  const workspace=await dsh.rpc('workspace.create',{host_id:registered.host_id,root:project,name:'backend-project'});

  // Both plugins load in the real dsh and offer their models.
  const catalog=await dsh.rpc('diag.native',{namespace:'models',method:'catalog',args:{}});
  assert.deepEqual([...catalog.routableProviders].sort(),['claude-code','codex']);
  assert.deepEqual(catalog.failures,[]);

  for(const [provider,name,pattern] of [['claude-code','claude',/stream-json/],['codex','codex',/app-server/]]) {
    assert.ok(catalog.groups.find(group=>group.id===provider)?.models.some(model=>model.id==='default'),`${provider} offers default`);
    const {sessionId}=await dsh.rpc('diag.native',{namespace:'session',method:'create',args:{request:{workspaceId:workspace.dsh_workspace_id}}});
    await dsh.rpc('diag.native',{namespace:'session',method:'selectModel',args:{request:{sessionId,provider,model:'default'}}});
    await dsh.rpc('diag.native',{namespace:'session',method:'prompt',args:{request:{requestId:`request-${name}`,sessionId,mode:'queue',content:[{type:'text',text:'say hello'}]}}});
    const record=await waitFor(records[name]);
    const lines=record.split('\n');
    assert.equal(lines.find(line=>line.startsWith('cwd=')),`cwd=${project}`,`${name} started in the host project, not in the central anchor`);
    assert.match(lines.find(line=>line.startsWith('argv=')),pattern,`${name} got the arguments its plugin built`);
    assert.doesNotMatch(record,/central-secret|DSH_HOME_MARKER|ANTHROPIC_API_KEY|OPENAI_API_KEY/,`no central credential or variable reaches the host (${name})`);
    assert.ok(lines.some(line=>line.startsWith('HOME=')) && lines.some(line=>line.startsWith('PATH=')),'the host\'s own environment is what the CLI sees');
    assert.doesNotMatch(record,new RegExp(state.root.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')),'no central path appears in its environment');
    assert.deepEqual(readdirSyncSafe(workspace.anchor_path),[],'the central anchor stays empty');
  }
});

test('an environment profile gives each backend CLI its endpoint and credentials, and nothing else on the host',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0],{dsh}=state;
  const [registered]=await dsh.rpc('host.list',{}),[workspace]=await dsh.rpc('workspace.list',{});
  const records={claude:join(host.workspace,'..','claude-record.txt'),codex:join(host.workspace,'..','codex-record.txt')};
  for(const record of Object.values(records)) rmSync(record,{force:true});
  const SECRET='sk-profile-SECRET-0123456789',SECOND='sk-profile-ROTATED-9876543210',CODEX_SECRET='sk-codex-SECRET-5555';
  const run=async(provider,name)=>{
    rmSync(records[name],{force:true});
    const {sessionId}=await dsh.rpc('diag.native',{namespace:'session',method:'create',args:{request:{workspaceId:workspace.dsh_workspace_id}}});
    await dsh.rpc('diag.native',{namespace:'session',method:'selectModel',args:{request:{sessionId,provider,model:'default'}}});
    await dsh.rpc('diag.native',{namespace:'session',method:'prompt',args:{request:{requestId:`profile-${name}-${Date.now()}`,sessionId,mode:'queue',content:[{type:'text',text:'say hello'}]}}});
    return (await waitFor(records[name])).split('\n');
  };
  const variable=(lines,name)=>lines.find(line=>line.startsWith(`${name}=`))?.slice(name.length+1);
  const content={backends:{
    claude:{env:{ANTHROPIC_BASE_URL:'https://models.example.test/anthropic',ANTHROPIC_MODEL:'team-model'},credentials:{ANTHROPIC_AUTH_TOKEN:'AGENT_STUDIO_CLAUDE_TOKEN'}},
    codex:{env:{OPENAI_BASE_URL:'https://models.example.test/openai'},credentials:{OPENAI_API_KEY:'AGENT_STUDIO_CODEX_KEY'}}}};

  // What may and may not be put in a profile or in the credential store is decided by the server.
  await assert.rejects(dsh.rpc('profile.create',{name:'bad',content:{backends:{claude:{env:{PATH:'/tmp/evil'}}}}}),error=>error.code==='agent-studio/invalid-profile-variable');
  await assert.rejects(dsh.rpc('profile.create',{name:'bad',content:{backends:{claude:{credentials:{TOKEN:'DEEPSEEK_API_KEY'}}}}}),error=>error.code==='agent-studio/invalid-credential-ref');
  await assert.rejects(dsh.rpc('credential.set',{ref:'DEEPSEEK_API_KEY',value:'x'}),error=>error.code==='agent-studio/invalid-credential-ref','dsh\'s own credentials are not reachable from here');
  await assert.rejects(dsh.rpc('credential.describe',{refs:['ANTHROPIC_API_KEY']}),error=>error.code==='agent-studio/invalid-credential-ref');

  const profile=await dsh.rpc('profile.create',{name:'team-endpoint',content});
  assert.ok(profile.digest);
  const assigned=await dsh.rpc('host.profile',{host_id:registered.host_id,profile_id:profile.profile_id});
  assert.equal(assigned.profile_id,profile.profile_id);
  assert.equal((await dsh.rpc('host.get',{host_id:registered.host_id})).profile_id,profile.profile_id);
  assert.equal((await dsh.rpc('profile.check',{profile_id:profile.profile_id})).ready,false,'neither credential is set yet');

  // A backend whose credential is not set does not start at all, and the error names the reference.
  await assert.rejects(dsh.rpc('diag.spawn',{cwd:workspace.anchor_path,argv:['claude','--probe']}),error=>error.code==='agent-studio/credential-not-configured' && /AGENT_STUDIO_CLAUDE_TOKEN/.test(error.message));
  assert.equal(existsSync(records.claude),false,'nothing was started on the host');

  // The value goes in through the server's RPC and is never read back.
  const stored=await dsh.rpc('credential.set',{ref:'AGENT_STUDIO_CLAUDE_TOKEN',value:SECRET});
  assert.deepEqual(stored,{ref:'AGENT_STUDIO_CLAUDE_TOKEN',configured:true});
  assert.deepEqual(await dsh.rpc('credential.describe',{refs:['AGENT_STUDIO_CLAUDE_TOKEN','AGENT_STUDIO_CODEX_KEY']}),{AGENT_STUDIO_CLAUDE_TOKEN:{configured:true,writable:true},AGENT_STUDIO_CODEX_KEY:{configured:false,writable:true}});
  await dsh.rpc('credential.set',{ref:'AGENT_STUDIO_CODEX_KEY',value:CODEX_SECRET});
  assert.equal((await dsh.rpc('profile.check',{profile_id:profile.profile_id})).ready,true);

  // The real Claude Code plugin starts the host's CLI with its own variables; the Codex ones are not there.
  const claude=await run('claude-code','claude');
  assert.equal(variable(claude,'ANTHROPIC_BASE_URL'),'https://models.example.test/anthropic');
  assert.equal(variable(claude,'ANTHROPIC_MODEL'),'team-model');
  assert.equal(variable(claude,'ANTHROPIC_AUTH_TOKEN'),SECRET,'the credential reached the CLI process');
  assert.equal(variable(claude,'OPENAI_API_KEY'),undefined);assert.equal(variable(claude,'OPENAI_BASE_URL'),undefined);
  assert.doesNotMatch(claude.join('\n'),new RegExp(`${CODEX_SECRET}|central-secret`),'nothing of the other backend or of the central environment');
  const codex=await run('codex','codex');
  assert.equal(variable(codex,'OPENAI_BASE_URL'),'https://models.example.test/openai');
  assert.equal(variable(codex,'OPENAI_API_KEY'),CODEX_SECRET);
  assert.equal(variable(codex,'ANTHROPIC_AUTH_TOKEN'),undefined);assert.equal(variable(codex,'ANTHROPIC_BASE_URL'),undefined);
  assert.doesNotMatch(codex.join('\n'),new RegExp(`${SECRET}|central-secret`));

  // The model's own tools on the same host never see them.
  const {sessionId:session_id}=await dsh.rpc('diag.native',{namespace:'session',method:'create',args:{request:{workspaceId:workspace.dsh_workspace_id}}});
  const shell=await dsh.rpc('diag.tool',{session_id,name:'bash',args:{description:'environment',command:'env | sort'}});
  const shellText=shell.content.map(block=>block.text ?? '').join('');
  assert.equal(shell.is_error,false,shellText);
  assert.doesNotMatch(shellText,new RegExp(`ANTHROPIC_|OPENAI_|${SECRET}|${CODEX_SECRET}|models\\.example\\.test`),'the bash tool\'s environment has nothing from the profile');

  // A rotated credential reaches the next process without a restart.
  await dsh.rpc('credential.set',{ref:'AGENT_STUDIO_CLAUDE_TOKEN',value:SECOND});
  assert.equal(variable(await run('claude-code','claude'),'ANTHROPIC_AUTH_TOKEN'),SECOND);

  // A value changed through dsh's own settings (its credentials controller, not our RPC) is noticed too.
  const THIRD='sk-profile-THIRD-1122334455';
  await dsh.rpc('diag.native',{namespace:'credentials',method:'set',args:{ref:'AGENT_STUDIO_CLAUDE_TOKEN',value:THIRD}});
  let seen;
  for(let attempt=0;attempt<10 && seen!==THIRD;attempt++) {seen=variable(await run('claude-code','claude'),'ANTHROPIC_AUTH_TOKEN');if(seen!==THIRD) await sleep(300);}
  assert.equal(seen,THIRD,'the next backend process got the value set in dsh\'s own settings');

  // Single-version in-place profile update (Q9=A) updates digest and applies immediately.
  const next=await dsh.rpc('profile.update',{profile_id:profile.profile_id,content:{backends:{...content.backends,claude:{...content.backends.claude,env:{...content.backends.claude.env,ANTHROPIC_MODEL:'next-model'}}}}});
  assert.notEqual(next.digest,profile.digest);
  assert.equal(variable(await run('claude-code','claude'),'ANTHROPIC_MODEL'),'next-model');
  assert.equal((await dsh.rpc('profile.update',{profile_id:profile.profile_id,content:next.content})).digest,next.digest,'the same content is a no-op');

  // No value anywhere Agent Studio keeps or returns.
  const answers=JSON.stringify([await dsh.rpc('profile.list',{}),await dsh.rpc('host.list',{}),await dsh.rpc('workspace.list',{}),await dsh.rpc('profile.check',{profile_id:profile.profile_id})]);
  for(const value of [SECRET,SECOND,THIRD,CODEX_SECRET]) assert.equal(answers.includes(value),false,'not in an RPC answer');
  for(const name of readdirSync(join(state.root,'state')).filter(entry=>entry.includes('.sqlite'))) {
    for(const value of [SECRET,SECOND,THIRD,CODEX_SECRET]) assert.equal(readFileSync(join(state.root,'state',name)).includes(value),false,`not in ${name}`);
  }

  // Without a profile the host's CLIs get no extra variables; a profile in use cannot be deleted.
  await assert.rejects(dsh.rpc('profile.remove',{profile_id:profile.profile_id}),error=>error.code==='agent-studio/profile-in-use');
  await dsh.rpc('host.profile',{host_id:registered.host_id,profile_id:null});
  const bare=await run('claude-code','claude');
  assert.equal(variable(bare,'ANTHROPIC_AUTH_TOKEN'),undefined);assert.equal(variable(bare,'ANTHROPIC_BASE_URL'),undefined);
  assert.deepEqual(await dsh.rpc('profile.remove',{profile_id:profile.profile_id}),{profile_id:profile.profile_id,removed:true});
  await dsh.rpc('credential.unset',{ref:'AGENT_STUDIO_CLAUDE_TOKEN'});await dsh.rpc('credential.unset',{ref:'AGENT_STUDIO_CODEX_KEY'});
});

function readdirSyncSafe(path) {
  try {return execFileSync('ls',['-A',path],{encoding:'utf8'}).split('\n').filter(Boolean);} catch {return [];}
}
