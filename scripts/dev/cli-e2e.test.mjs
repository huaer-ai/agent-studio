// The `agent-studio` command and its MCP server against a REAL dsh with the plugin and a real
// OpenSSH fixture host: both run as separate processes, authenticate with the login file the
// plugin writes, and do real work (register a host, open a workspace, move files, apply a
// profile, set a credential). Skips with a reason unless the SDK, the SSH packages and the
// SSH fixture are available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
const CLI=join(REPO,'packages/dsh-agent-studio/cli/agent-studio.mjs');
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
const state={};
test.after(async()=>{await state.dsh?.stop();});

const run=(args,{input,encoding='utf8',root=state.stateRoot}={})=>{
  const result=spawnSync(process.execPath,[CLI,...(root===null?[]:['--state',root]),...args],{input,encoding,timeout:120000,env:{PATH:process.env.PATH,HOME:process.env.HOME}});
  return {status:result.status,stdout:result.stdout,stderr:result.stderr,json:()=>JSON.parse(result.stdout)};
};
const waitUntil=async(check,message)=>{for(let attempt=0;attempt<120;attempt++) {if(await check()) return;await sleep(250);}assert.fail(message);};

/** An MCP server process; `ask` sends one request and resolves with its answer. */
function mcp(args) {
  const child=spawn(process.execPath,[CLI,'--state',state.stateRoot,'mcp',...args],{stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,HOME:process.env.HOME}});
  const waiting=new Map();let buffer='',next=1;
  child.stdout.on('data',chunk=>{
    buffer+=chunk;
    for(let newline=buffer.indexOf('\n');newline>=0;newline=buffer.indexOf('\n')) {
      const message=JSON.parse(buffer.slice(0,newline));buffer=buffer.slice(newline+1);
      waiting.get(message.id)?.(message);waiting.delete(message.id);
    }
  });
  const ask=(method,params)=>new Promise(resolve=>{const id=next++;waiting.set(id,resolve);child.stdin.write(`${JSON.stringify({jsonrpc:'2.0',id,method,params})}\n`);});
  const tool=async(name,args={})=>{const answer=await ask('tools/call',{name,arguments:args});return {isError:answer.result.isError,text:answer.result.content[0].text};};
  const stop=()=>new Promise(resolve=>{child.once('exit',(code)=>resolve(code));child.stdin.end();});
  return {ask,tool,stop,init:()=>ask('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'e2e',version:'1'}})};
}

test('the command line works a real dsh: hosts, workspaces, files, profiles, credentials, and refuses what it should',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0];
  state.root=mkdtempSync(join(tmpdir(),'agent-studio-cli-e2e-'));
  // dsh's own MCP client is told to start our MCP server, so the same dsh is also a real client of it (the second test).
  const mcpPlugin={id:'mcp-agent-studio',name:'@deepseek-ai/dsh-mcp-client',config:{serverName:'agentstudio',transport:'stdio',command:process.execPath,
    args:[CLI,'--state',join(state.root,'state'),'mcp','--allow-write'],startupTimeoutMs:60000}};
  const dsh=state.dsh=await startDsh({root:state.root,sdk:SDK,modules,env:{AGENT_STUDIO_DIAGNOSTICS:'1'},extraPlugins:[mcpPlugin]});
  state.stateRoot=join(state.root,'state');
  const base=mkdtempSync(join(tmpdir(),'agent-studio-cli-work-')),project=join(base,'project');
  mkdirSync(join(project,'docs'),{recursive:true});writeFileSync(join(project,'docs/readme.txt'),'from the host\n');
  try {
    // Reaching it, and not reaching it.
    const status=run(['status']);
    assert.equal(status.status,0,status.stderr);
    assert.equal(status.json().version,'0.5');
    const lost=run(['status'],{root:join(base,'nothing-here')});
    assert.equal(lost.status,3);assert.match(lost.stderr,/not-running/);
    assert.equal(run(['status'],{root:null}).status,3,'no root at all');
    assert.equal(run(['nonsense']).status,2);

    // A host and a workspace, through the same methods as the panel.
    const registered=run(['host','register','--name','cli-host','--alias',host.alias,'--tag','gpu','--node',process.execPath,'--install-root',join(host.workspace,'..','helper')]);
    assert.equal(registered.status,0,registered.stderr);
    const hostRow=registered.json();
    assert.equal(hostRow.state,'ready');assert.deepEqual(hostRow.tags,['gpu']);
    assert.deepEqual(run(['host','list','--tag','gpu']).json().map(row=>row.host_id),[hostRow.host_id]);
    assert.deepEqual(run(['host','list','--tag','nope']).json(),[]);
    assert.deepEqual(run(['host','tags',hostRow.host_id,'gpu','trusted']).json().tags,['gpu','trusted']);
    // Choosing by tag: the real host answers the probe over SSH, and the choice is recorded.
    const picked=run(['host','select','--tag','gpu']);
    assert.equal(picked.status,0,picked.stderr);
    const selection=picked.json();
    assert.equal(selection.chosen,hostRow.host_id);
    assert.ok(selection.candidates[0].resources.cores>=1 && selection.candidates[0].score>=0 && selection.taken_at);
    assert.equal(run(['host','select','--tag','nope']).json().reason,'no-host-with-tags','no qualifying host is an answer with a reason, not a crash');
    const refused=run(['host','get','host-does-not-exist']);
    assert.equal(refused.status,1);assert.match(refused.stderr,/host-not-found/);
    const created=run(['workspace','create','--host',hostRow.host_id,'--root',project,'--name','cli-project']);
    assert.equal(created.status,0,created.stderr);
    const workspace=created.json();
    await waitUntil(()=>run(['workspace','get',workspace.workspace_id]).json().connection.state==='connected','the workspace connects');
    assert.deepEqual(run(['workspace','list','--host',hostRow.host_id]).json().map(row=>row.name),['cli-project']);

    // Files: up and down, byte for byte, including a file larger than one chunk.
    assert.deepEqual(run(['files','list',workspace.workspace_id]).json().entries.map(entry=>entry.name),['docs']);
    const payload=randomBytes(1300*1000+9),local=join(base,'payload.bin'),back=join(base,'back.bin');
    writeFileSync(local,payload);
    const uploaded=run(['files','upload',workspace.workspace_id,local,'--to','docs']);
    assert.equal(uploaded.status,0,uploaded.stderr);assert.equal(uploaded.json().size,payload.length);
    assert.ok(readFileSync(join(project,'docs/payload.bin')).equals(payload),'the host holds the bytes');
    const again=run(['files','upload',workspace.workspace_id,local,'--to','docs']);
    assert.equal(again.status,1);assert.match(again.stderr,/file-exists/);
    assert.equal(run(['files','upload',workspace.workspace_id,local,'--to','docs','--overwrite']).status,0);
    assert.equal(run(['files','download',workspace.workspace_id,'docs/payload.bin','--out',back]).status,0);
    assert.ok(readFileSync(back).equals(payload),'and the download is the same bytes');
    const piped=run(['files','download',workspace.workspace_id,'docs/readme.txt'],{encoding:'buffer'});
    assert.equal(piped.stdout.toString(),'from the host\n','without --out the bytes go to standard output and nothing else does');
    assert.equal(run(['files','download',workspace.workspace_id,'../outside']).status,1);

    // Profiles are applied declaratively; a credential value comes in on standard input and is never echoed.
    const content=join(base,'profile.json');
    writeFileSync(content,JSON.stringify({backends:{claude:{env:{ANTHROPIC_BASE_URL:'https://models.example.test/anthropic'},credentials:{ANTHROPIC_AUTH_TOKEN:'AGENT_STUDIO_CLAUDE_TOKEN'}}}}));
    const first=run(['profile','apply','team','--file',content]).json();
    assert.equal(first.current_version,1);
    assert.equal(run(['profile','apply','team','--file',content]).json().current_version,1,'applying the same content again changes nothing');
    // The declarative document: export to a file, change it, preview, apply, and applying again changes nothing.
    const exported=join(base,'profiles.json');
    const exportRun=run(['profile','export','--out',exported]);
    assert.equal(exportRun.status,0,exportRun.stderr);assert.equal(exportRun.json().profiles,1);
    const document=JSON.parse(readFileSync(exported,'utf8'));
    assert.equal(document.format,'agent-studio-profiles/1');assert.deepEqual(document.profiles.map(entry=>entry.name),['team']);
    document.profiles[0].content.backends.claude.env.ANTHROPIC_MODEL='from-the-file';
    document.profiles.push({name:'second',content:{backends:{codex:{env:{OPENAI_BASE_URL:'https://second.example.test'}}}}});
    writeFileSync(exported,JSON.stringify(document));
    const preview=run(['profile','import','--file',exported,'--dry-run']).json();
    assert.deepEqual(preview.results.map(entry=>[entry.name,entry.action]),[['team','update'],['second','create']]);
    assert.equal(run(['profile','get',first.profile_id]).json().current_version,1,'the preview changed nothing');
    const imported=run(['profile','import','--file',exported]);
    assert.equal(imported.status,0,imported.stderr);
    assert.deepEqual(imported.json().results.map(entry=>[entry.name,entry.action]),[['team','updated'],['second','created']]);
    assert.equal(run(['profile','get',first.profile_id]).json().current_version,2);
    assert.ok(run(['profile','import','--file',exported]).json().results.every(entry=>entry.action==='unchanged'));
    writeFileSync(exported,JSON.stringify({format:'agent-studio-profiles/1',profiles:[{name:'bad',content:{backends:{claude:{env:{PATH:'/evil'}}}}}]}));
    const badImport=run(['profile','import','--file',exported]);
    assert.equal(badImport.status,1);assert.match(badImport.stderr,/invalid-profile-variable/);
    assert.equal(run(['profile','list']).json().length,2,'a refused document changes nothing');
    assert.equal(run(['profile','remove',run(['profile','list']).json().find(profile=>profile.name==='second').profile_id,'--yes']).status,0);
    // `--version` belongs to the command here, and still prints the program's version when it stands alone.
    assert.equal(run(['profile','get',first.profile_id,'--version','1']).json().version,1);
    assert.equal(run(['--version'],{root:null}).stdout.trim(),'0.5.0');
    const SECRET='sk-cli-SECRET-0123456789';
    const set=run(['credential','set','AGENT_STUDIO_CLAUDE_TOKEN'],{input:`${SECRET}\n`});
    assert.equal(set.status,0,set.stderr);
    assert.equal((set.stdout+set.stderr).includes(SECRET),false,'the value is not printed back');
    assert.deepEqual(run(['credential','describe','AGENT_STUDIO_CLAUDE_TOKEN']).json(),{AGENT_STUDIO_CLAUDE_TOKEN:{configured:true,writable:true}});
    assert.equal(run(['credential','describe','DEEPSEEK_API_KEY']).status,1,'dsh\'s own credentials are out of reach');
    assert.equal(run(['profile','check',first.profile_id]).json().ready,true);
    assert.equal(run(['host','profile',hostRow.host_id,first.profile_id]).json().profile_id,first.profile_id);
    assert.equal(run(['host','get',hostRow.host_id]).json().profile_id,first.profile_id);
    assert.equal(run(['profile','remove',first.profile_id,'--yes']).status,1,'a profile in use cannot be removed');
    assert.equal(run(['host','profile',hostRow.host_id,'none']).status,0);

    // MCP, read only: reads work, nothing else is even offered.
    const reader=mcp([]);
    const init=await reader.init();
    assert.equal(init.result.serverInfo.name,'agent-studio');
    const names=(await reader.ask('tools/list')).result.tools.map(tool=>tool.name);
    assert.ok(names.includes('host_list') && !names.includes('workspace_create') && !names.includes('workspace_remove'));
    const hosts=await reader.tool('host_list',{tags:['gpu']});
    assert.equal(hosts.isError,false);assert.deepEqual(JSON.parse(hosts.text).map(row=>row.host_id),[hostRow.host_id]);
    assert.equal(JSON.parse((await reader.tool('host_select',{tags:['gpu']})).text).chosen,hostRow.host_id,'an agent can ask which host has room');
    assert.equal((await reader.tool('workspace_get',{workspace_id:workspace.workspace_id})).isError,false);
    assert.deepEqual((await reader.tool('files_list',{workspace_id:workspace.workspace_id})).isError,false);
    const blocked=await reader.tool('workspace_remove',{workspace_id:workspace.workspace_id,confirm:true});
    assert.equal(blocked.isError,true);assert.match(blocked.text,/tool-not-available/);
    assert.equal((await reader.tool('profile_get',{profile_id:first.profile_id})).text.includes(SECRET),false,'no credential value through MCP');
    assert.equal(await reader.stop(),0,'the server ends when its input does');

    // MCP with the destructive tier: removal needs confirm: true as well.
    const admin=mcp(['--allow-destructive']);
    await admin.init();
    assert.ok((await admin.ask('tools/list')).result.tools.some(tool=>tool.name==='workspace_remove'));
    assert.equal((await admin.tool('workspace_reconnect',{workspace_id:workspace.workspace_id})).isError,false);
    const unconfirmed=await admin.tool('workspace_remove',{workspace_id:workspace.workspace_id,confirm:false});
    assert.equal(unconfirmed.isError,true);assert.match(unconfirmed.text,/confirmation-required/);
    assert.equal(run(['workspace','list']).json().length,1,'nothing was removed without confirmation');
    const removed=await admin.tool('workspace_remove',{workspace_id:workspace.workspace_id,confirm:true});
    assert.equal(removed.isError,false,removed.text);
    assert.deepEqual(run(['workspace','list']).json(),[]);
    await admin.stop();

    // Destructive CLI commands also need their flag; the audit tells automation from a person.
    assert.equal(run(['host','remove',hostRow.host_id]).status,2);
    assert.equal(run(['host','remove',hostRow.host_id,'--yes']).status,0);
    assert.equal(run(['credential','unset','AGENT_STUDIO_CLAUDE_TOKEN','--yes']).status,0);
    const db=new DatabaseSync(join(state.stateRoot,'bindings.sqlite'),{readOnly:true}),db2=new DatabaseSync(join(state.stateRoot,'bindings.sqlite'),{readOnly:true});
    const external=db.prepare("SELECT resource_id AS resource,outcome FROM audit_events WHERE action='rpc.external' ORDER BY rowid").all().map(row=>`${row.resource}:${row.outcome}`);
    db.close();
    const selections=db2.prepare("SELECT outcome FROM audit_events WHERE action='host.select' ORDER BY rowid").all().map(row=>row.outcome);
    assert.ok(selections.includes('chosen') && selections.includes('no-host-with-tags'),`selections recorded: ${selections.join(',')}`);
    db2.close();
    for(const expected of ['host.register:cli','workspace.create:cli','host.tags:cli','file.upload.begin:cli','profile.apply:cli','credential.set:cli','host.profile:cli','workspace.reconnect:mcp','workspace.remove:mcp','host.remove:cli','credential.unset:cli']) {
      assert.ok(external.includes(expected),`audited: ${expected} (saw ${external.join(', ')})`);
    }
    assert.equal(external.some(entry=>/^status$|\.(list|get|describe|check|download|chunk|versions|browse|status|log|branches|diff|select)$/.test(entry.split(':')[0])),false,'reads and data windows are not audited as external writes');
    assert.equal(readFileSync(join(state.stateRoot,'bindings.sqlite')).includes(SECRET),false,'the value is not in the database');
  } finally {
    for(const row of (run(['workspace','list']).stdout?JSON.parse(run(['workspace','list']).stdout):[])) run(['workspace','remove',row.workspace_id,'--yes']);
    rmSync(base,{recursive:true,force:true});
  }
});

test('dsh\'s own MCP client lists and calls the tools of the MCP server, under the names a model sees',{skip,timeout:300000},async()=>{
  const {dsh}=state;
  // A session needs a workspace; use one of our own on the fixture host.
  const host=fixture.hosts[0],root=mkdtempSync(join(tmpdir(),'agent-studio-mcp-client-'));
  const registered=await dsh.rpc('host.register',{name:'mcp-host',alias:host.alias,node:process.execPath,install_root:join(host.workspace,'..','helper')});
  const workspace=await dsh.rpc('workspace.create',{host_id:registered.host_id,root,name:'mcp-client'});
  try {
    const {sessionId}=await dsh.rpc('diag.native',{namespace:'session',method:'create',args:{request:{workspaceId:workspace.dsh_workspace_id}}});
    const tool=(name,args={})=>dsh.rpc('diag.tool',{session_id:sessionId,name,args});
    const text=result=>result.content.map(block=>block.text ?? '').join('');
    const listed=await tool('mcp__agentstudio__host_list');
    assert.equal(listed.is_error,false,text(listed));
    assert.deepEqual(JSON.parse(text(listed)).map(row=>row.name),['mcp-host'],'dsh called our server, which called the real RPC');
    const opened=await tool('mcp__agentstudio__workspace_list');
    assert.deepEqual(JSON.parse(text(opened)).map(row=>row.name),['mcp-client']);
    // The server\'s own checks reach the model as tool errors, and what is not offered does not exist.
    const bad=await tool('mcp__agentstudio__host_get',{host_id:'nope'});
    assert.equal(bad.is_error,true);assert.match(text(bad),/host-not-found/);
    const missing=await tool('mcp__agentstudio__workspace_remove',{workspace_id:workspace.workspace_id,confirm:true}).catch(error=>({is_error:true,content:[{text:error.message}]}));
    assert.equal(missing.is_error,true,'removal is not offered under --allow-write');
    assert.equal((await dsh.rpc('workspace.list',{})).length,1,'and nothing was removed');
  } finally {
    await dsh.rpc('workspace.remove',{workspace_id:workspace.workspace_id}).catch(()=>{});
    await dsh.rpc('host.remove',{host_id:registered.host_id}).catch(()=>{});
    rmSync(root,{recursive:true,force:true});
  }
});
