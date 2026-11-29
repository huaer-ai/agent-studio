// Claude Code and Codex session backends in a host workspace.
//
// The plugins are third-party and unmodified (installed by scripts/ci/setup-deps.sh); the real
// dsh loads them. The CLIs they launch are tiny scripts of ours on the host that record how they
// were started, so what is checked is the environment around a model call (where the CLI runs, with
// what environment, which executable) and not any model: a real turn needs the host's own login.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {environmentArgv,executablesFromTools} from '../../packages/dsh-agent-studio/router/session-router.mjs';
import {SHIMMED_CLIS,installShims} from '../../packages/dsh-agent-studio/shims.mjs';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';

test('any central claude or codex executable is the host\'s own on a host',()=>{
  const host=executablesFromTools({rg:'/usr/bin/rg',claude:'/home/me/.local/bin/claude',codex:null});
  assert.deepEqual(host,{rg:'/usr/bin/rg',git:'git',claude:'/home/me/.local/bin/claude',codex:'codex'},'what the host reported, its PATH otherwise');
  const sdkBundled='/central/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude';
  for(const central of ['/central/state/shims/claude',sdkBundled,'/opt/claude/bin/claude','claude']) {
    assert.deepEqual(environmentArgv([central,'--output-format','stream-json'],host),['/home/me/.local/bin/claude','--output-format','stream-json'],central);
  }
  assert.deepEqual(environmentArgv(['/central/state/shims/codex','app-server'],host),['codex','app-server']);
  assert.deepEqual(environmentArgv(['/central/bin/codexish','x'],host),['/central/bin/codexish','x'],'only those two names');
  assert.deepEqual(environmentArgv(['/bin/bash','-c','claude --help'],host),['/bin/bash','-c','claude --help'],'a command line mentioning them is not touched');
  assert.deepEqual(executablesFromTools(),{rg:'rg',git:'git',claude:'claude',codex:'codex'});
});

test('the central placeholders forward to a real CLI when there is one and otherwise say there is none',()=>{
  const root=mkdtempSync(join(tmpdir(),'agent-studio-shims-'));
  try {
    const shims=installShims(root);
    assert.deepEqual(SHIMMED_CLIS,['claude','codex']);
    installShims(root); // idempotent
    for(const name of SHIMMED_CLIS) {
      const alone=spawnSync(join(shims,name),['--version'],{env:{PATH:`${shims}:/usr/bin:/bin`},encoding:'utf8'});
      assert.equal(alone.status,127,'no real CLI: exit 127, which the plugins report as an unavailable model list');
      assert.match(alone.stderr,new RegExp(`${name} is not installed on the central machine`));
      const real=join(root,'real');mkdirSync(real,{recursive:true});
      writeFileSync(join(real,name),`#!/bin/sh\necho "real ${name} with $*"\n`);chmodSync(join(real,name),0o755);
      const forwarded=spawnSync(join(shims,name),['app-server','--flag'],{env:{PATH:`${shims}:${real}:/usr/bin:/bin`},encoding:'utf8'});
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
  writeFileSync(path,`#!/bin/sh\n{ echo "cwd=$(pwd)"; echo "argv=$*"; env | sort; } > ${record}\nexit 3\n`);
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
  const catalog=await dsh.rpc('diag.native',{namespace:'session',method:'modelCatalog',args:{}});
  assert.deepEqual([...catalog.routableProviders].sort(),['claude-code','codex']);
  assert.deepEqual(catalog.failures,[]);

  for(const [provider,name,pattern] of [['claude-code','claude',/stream-json/],['codex','codex',/app-server/]]) {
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

function readdirSyncSafe(path) {
  try {return execFileSync('ls',['-A',path],{encoding:'utf8'}).split('\n').filter(Boolean);} catch {return [];}
}
