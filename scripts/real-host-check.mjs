#!/usr/bin/env node
// Real-host acceptance check: run this on the machine that will host dsh, against one real
// machine you reach over SSH, and paste the printed report back. It is the part of V-108 that
// can be automated; docs/11-real-host-acceptance.md says what stays manual.
//
//   node scripts/real-host-check.mjs --alias SSH_ALIAS [--node /path/to/node/on/host]
//        [--install-root DIR] [--base-dir /absolute/dir/on/host] [--iterations 10]
//        [--json report.json] [--keep]
//
// What it does, in order, and what it leaves behind:
//  - uses `ssh` only to look at the host and to make ONE scratch directory, `.agent-studio-check-<12 hex>`
//    under $HOME (or --base-dir), holding two probe scripts and a work directory;
//  - starts its OWN private dsh (state in a temporary directory here, never your real dsh), registers the
//    host in it (this uploads the verified helper into --install-root, as registering any host does), opens the
//    scratch work directory as a workspace, and measures and checks the things in the report;
//  - never runs the real `claude` or `codex` and never touches any file outside the scratch directory and the
//    helper install directory; the probes stand in for the CLIs and only print their environment;
//  - removes the scratch directory, the workspace, the host record, the profile and the check credential at the
//    end, unless --keep. The helper stays installed (it is what a real registration needs anyway).
// The report holds no alias, host name, user name or path: platform, versions, timings and pass/fail only.
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {startDsh} from './dev/dsh-process.mjs';

const REPO=fileURLToPath(new URL('../',import.meta.url));
const args=process.argv.slice(2);
const option=(name,fallback)=>{const at=args.indexOf(name);return at<0?fallback:args[at+1];};
const alias=option('--alias');
const nodeOnHost=option('--node');
const installRoot=option('--install-root');
const baseDir=option('--base-dir');
const iterations=Number(option('--iterations','10'));
const jsonOut=option('--json','real-host-report.json');
const keep=args.includes('--keep');
if(args.includes('--help') || !alias) {
  console.error('usage: node scripts/real-host-check.mjs --alias SSH_ALIAS [--node PATH] [--install-root DIR] [--base-dir DIR] [--iterations N] [--json FILE] [--keep]');
  process.exit(alias?0:2);
}
if(!/^[A-Za-z0-9._@:-]{1,200}$/.test(alias) || alias.startsWith('-')) {console.error('the alias must be a plain SSH host alias');process.exit(2);}
if(baseDir!==undefined && !/^\/[A-Za-z0-9._/@+-]{1,300}$/.test(baseDir)) {console.error('--base-dir must be an absolute path of plain characters');process.exit(2);}
if(!Number.isInteger(iterations) || iterations<3 || iterations>100) {console.error('--iterations must be between 3 and 100');process.exit(2);}

const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
const MODULES=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
if(!existsSync(join(SDK,'node_modules/@deepseek-ai/dsh-web-app/package.json')) || !existsSync(join(MODULES,'@deepseek-ai/dsh-ssh/lib/helper.js'))) {
  console.error('the dsh SDK and the SSH packages are not installed here: run scripts/ci/setup-deps.sh first');process.exit(2);
}

// ---------------------------------------------------------------------------------------------- helpers
const quote=value=>`'${String(value).replace(/'/g,`'\\''`)}'`;
const SSH_OPTIONS=['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=15'];
const ssh=(command,{input,timeout=60000,extra=[]}={})=>spawnSync('ssh',[...SSH_OPTIONS,...extra,alias,command],{input,encoding:'utf8',timeout});
const percentile=(sorted,p)=>sorted[Math.min(sorted.length-1,Math.ceil(p/100*sorted.length)-1)];
const summarize=samples=>{
  const sorted=[...samples].sort((a,b)=>a-b);
  return {n:sorted.length,min:round(sorted[0]),p50:round(percentile(sorted,50)),p95:round(percentile(sorted,95)),max:round(sorted.at(-1))};
};
const round=value=>Math.round(value*10)/10;
const now=()=>performance.now();

const checks=[],timings={};
let scratch,redactions=[[alias,'<alias>']];
let dsh,hostRow,workspace,profile,cleaned=false,control,stateRoot;
const redact=text=>redactions.reduce((out,[from,to])=>from?String(out).split(from).join(to):out,String(text)).replace(/\/(?:home|Users|root)\/[^\s'":,;)]*/g,'<path>').slice(0,400);
function record(name,ok,detail,ms) {
  checks.push({name,ok,...(ms===undefined?{}:{ms:round(ms)}),...(detail===undefined?{}:{detail:redact(detail)})});
  console.log(`${ok?'  ok  ':' FAIL '} ${name}${detail?`  — ${redact(detail)}`:''}`);
  return ok;
}
async function step(name,work) {
  const start=now();
  try {
    const detail=await work();
    record(name,true,typeof detail==='string'?detail:undefined,now()-start);
    return {ok:true,value:detail};
  } catch(error) {
    record(name,false,`${error?.code?`${error.code}: `:''}${error?.message ?? error}`,now()-start);
    return {ok:false,error};
  }
}
async function measure(name,work,{budget,warmup=2}={}) {
  const samples=[];
  try {
    for(let i=0;i<warmup;i++) await work(-1-i);
    for(let i=0;i<iterations;i++) {const start=now();await work(i);samples.push(now()-start);}
  } catch(error) {
    record(`timing: ${name}`,false,`${error?.code?`${error.code}: `:''}${error?.message ?? error}`);
    return undefined;
  }
  timings[name]=summarize(samples);
  if(budget!==undefined) timings[name].budget=budget;
  return timings[name];
}

// ---------------------------------------------------------------------------------------------- preflight
console.log(`Real-host check (${iterations} iterations per measurement). Looking at the host over ssh...`);
const probe=ssh('uname -sm; node --version 2>/dev/null || echo no-node; for t in rg git tar sha256sum; do command -v $t >/dev/null 2>&1 && echo "$t=yes" || echo "$t=no"; done');
if(probe.status!==0) {
  const why=/host key verification failed/i.test(probe.stderr)?'the host key is not in known_hosts: run `ssh <alias>` once by hand and accept it (this program, like dsh, never accepts unknown host keys)'
    :/permission denied/i.test(probe.stderr)?'key authentication failed: the alias must log in without a password (BatchMode)'
    :/could not resolve|timed out|refused|unreachable/i.test(probe.stderr)?'the host could not be reached':'ssh failed';
  console.error(`FAIL cannot use the alias over ssh: ${why}\n${redact(probe.stderr).slice(0,300)}`);
  process.exit(3);
}
const lines=probe.stdout.trim().split('\n');
const facts={platform:lines[0],node:lines[1],tools:Object.fromEntries(lines.slice(2).map(line=>line.split('=')))};
record('host reachable over ssh with key authentication',true,`${facts.platform}, node ${facts.node}`);
const nodeOk=/^v(\d+)\./.exec(facts.node ?? '')?.[1]>=22 || nodeOnHost!==undefined;
if(!record('node 22 or newer on the host (or --node given)',nodeOk,nodeOk?undefined:'dsh\'s helper needs Node 22+: install it or pass --node')) process.exit(3);
if(facts.tools.tar!=='yes' || facts.tools.sha256sum!=='yes') {record('tar and sha256sum on the host',false,'the helper upload needs both');process.exit(3);}
record('tar and sha256sum on the host',true);
record('ripgrep on the host (search needs it)',facts.tools.rg==='yes',facts.tools.rg==='yes'?undefined:'without rg, search falls back to being unavailable');

// Round-trip baseline: a command over a multiplexed connection costs about one round trip.
control=join(mkdtempSync(join(tmpdir(),'agent-studio-check-ssh-')),'m');
const fresh=[],muxed=[];
for(let i=0;i<Math.min(iterations,5);i++) {const start=now();ssh('true');fresh.push(now()-start);}
const master=spawn('ssh',[...SSH_OPTIONS,'-M','-S',control,'-N',alias],{stdio:'ignore'});
for(let i=0;i<50 && !existsSync(control);i++) await new Promise(resolve=>setTimeout(resolve,100));
const baselineOpen=existsSync(control);
if(baselineOpen) {
  for(let i=0;i<iterations+2;i++) {
    const start=now(),ran=spawnSync('ssh',['-S',control,'-o','BatchMode=yes',alias,'true']);
    if(ran.status===0 && i>=2) muxed.push(now()-start);
  }
}
master.kill();
timings['ssh new connection']=summarize(fresh);
// Without a multiplexed connection the round trip can only be estimated from a full ssh command (a handshake is several round trips).
if(muxed.length<3) record('open-connection baseline for the round trip',false,'could not multiplex a connection; the round trip is estimated as a quarter of a new connection\'s cost');
const rtt=muxed.length>=3?(timings['ssh command on open connection (about one round trip)']=summarize(muxed)).p50:round(timings['ssh new connection'].p50/4);
console.log(`  ..   one round trip is about ${rtt} ms${muxed.length>=3?'':' (estimated)'}; a new connection costs ${timings['ssh new connection'].p50} ms`);

// ---------------------------------------------------------------------------------------------- scratch directory
const hex=randomBytes(6).toString('hex');
const made=ssh(`set -e; umask 077; d=${baseDir?quote(baseDir):'"$HOME"'}/.agent-studio-check-${hex}; mkdir "$d" "$d/bin" "$d/work"; cd "$d" && pwd -P`);
if(made.status!==0 || !new RegExp(`/\\.agent-studio-check-${hex}$`).test(made.stdout.trim())) {record('create the scratch directory on the host',false,made.stderr);await cleanup();process.exit(3);}
scratch=made.stdout.trim();redactions.unshift([scratch,'<scratch>']);
record('create the scratch directory on the host',true,'one directory, removed at the end');
for(const name of ['claude','codex']) {
  const wrote=ssh(`cat > ${quote(`${scratch}/bin/${name}`)} && chmod 755 ${quote(`${scratch}/bin/${name}`)}`,{input:'#!/bin/sh\nenv | sort\n'});
  if(wrote.status!==0) {record(`write the ${name} probe`,false,wrote.stderr);await cleanup();process.exit(3);}
}

// ---------------------------------------------------------------------------------------------- a private dsh
async function cleanup() {
  if(cleaned) return;
  cleaned=true;
  if(dsh) {
    for(const [method,payload] of [['host.profile',hostRow&&{host_id:hostRow.host_id,profile_id:null}],['profile.remove',profile&&{profile_id:profile.profile_id}],
      ['credential.unset',{ref:'AGENT_STUDIO_CHECK_TOKEN'}],['workspace.remove',workspace&&{workspace_id:workspace.workspace_id}],['host.remove',hostRow&&{host_id:hostRow.host_id}]]) {
      if(payload) await dsh.rpc(method,payload).catch(()=>{});
    }
    await dsh.stop().catch(()=>{});
  }
  if(scratch && !keep && /\/\.agent-studio-check-[0-9a-f]{12}$/.test(scratch)) ssh(`rm -rf -- ${quote(scratch)}`);
  if(control) rmSync(join(control,'..'),{recursive:true,force:true});
  if(stateRoot) rmSync(stateRoot,{recursive:true,force:true});
}
process.on('SIGINT',()=>{cleanup().finally(()=>process.exit(130));});

stateRoot=mkdtempSync(join(tmpdir(),'agent-studio-check-dsh-'));
const CENTRAL_SECRET='check-central-secret-not-for-the-host';
try {
  console.log('Starting a private dsh with the Agent Studio plugin...');
  dsh=await startDsh({root:stateRoot,sdk:SDK,modules:MODULES,env:{AGENT_STUDIO_DIAGNOSTICS:'1',ANTHROPIC_API_KEY:CENTRAL_SECRET}});
  record('private dsh with the plugin started',true);

  const registered=await step('register the host (uploads and verifies the helper)',async()=>{
    hostRow=await dsh.rpc('host.register',{name:'real-host-check',alias,...(nodeOnHost?{node:nodeOnHost}:{}),...(installRoot?{install_root:installRoot}:{}),
      executables:{claude:`${scratch}/bin/claude`,codex:`${scratch}/bin/codex`}});
    if(hostRow.state!=='ready') throw new Error(`state ${hostRow.state}`);
    return `${hostRow.platform ?? 'platform unknown'}, node ${hostRow.node?.version}, helper ${hostRow.helper?.version}`;
  });
  if(!registered.ok) throw registered.error;
  redactions.push([hostRow.hostname,'<hostname>']);
  facts.helper=hostRow.helper?.version;facts.node_version=hostRow.node?.version;

  await step('open the scratch directory as a workspace',async()=>{
    workspace=await dsh.rpc('workspace.create',{host_id:hostRow.host_id,root:`${scratch}/work`,name:'real-host-check'});
    for(let i=0;i<40 && workspace.connection.state!=='connected';i++) {await new Promise(resolve=>setTimeout(resolve,250));workspace=await dsh.rpc('workspace.get',{workspace_id:workspace.workspace_id});}
    if(workspace.connection.state!=='connected') throw new Error(`connection ${workspace.connection.state}`);
  });
  if(!workspace || workspace.connection.state!=='connected') throw new Error('no workspace to continue with');
  const id=workspace.workspace_id,anchor=workspace.anchor_path;

  // ---- files and Git through the plugin's own RPC
  const upload=async(name,bytes,path='')=>{
    const begun=await dsh.rpc('file.upload.begin',{workspace_id:id,path,name,size:bytes.length,overwrite:true});
    for(let offset=0;offset<bytes.length;offset+=begun.chunk_bytes) await dsh.rpc('file.upload.chunk',{upload_id:begun.upload_id,offset,data:bytes.subarray(offset,offset+begun.chunk_bytes).toString('base64')});
    return dsh.rpc('file.upload.commit',{upload_id:begun.upload_id});
  };
  const download=async(path)=>{
    const parts=[];let offset=0,version;
    for(;;) {
      const window=await dsh.rpc('file.download',{workspace_id:id,path,offset,length:512*1024,...(version===undefined?{}:{version})});
      version=window.version;parts.push(Buffer.from(window.data,'base64'));offset+=window.length;
      if(window.eof) return Buffer.concat(parts);
    }
  };
  await step('upload and download 4 MiB, byte for byte',async()=>{
    const bytes=randomBytes(4*1024*1024);
    let start=now();await upload('big.bin',bytes);const up=now()-start;
    start=now();const back=await download('big.bin');const down=now()-start;
    if(!back.equals(bytes)) throw new Error('the downloaded bytes differ');
    timings['transfer 4 MiB up (MiB/s)']={value:round(4/(up/1000))};timings['transfer 4 MiB down (MiB/s)']={value:round(4/(down/1000))};
    return `${timings['transfer 4 MiB up (MiB/s)'].value} MiB/s up, ${timings['transfer 4 MiB down (MiB/s)'].value} MiB/s down`;
  });
  await step('upload refuses to replace a file unless told to',async()=>{
    await upload('guard.txt',Buffer.from('one'));
    const begun=await dsh.rpc('file.upload.begin',{workspace_id:id,path:'',name:'guard.txt',size:3}).then(()=>undefined,error=>error);
    if(begun?.code!=='agent-studio/file-exists') throw new Error(`expected file-exists, got ${begun?.code}`);
  });
  await step('a path leaving the workspace is refused',async()=>{
    const refused=await dsh.rpc('file.download',{workspace_id:id,path:'../../../etc/passwd'}).then(()=>undefined,error=>error);
    if(refused?.code!=='agent-studio/invalid-path') throw new Error(`expected invalid-path, got ${refused?.code}`);
  });
  const git=(method,payload={})=>dsh.rpc(`git.${method}`,{workspace_id:id,...payload});
  const gitOk=facts.tools.git==='yes';
  if(!gitOk) record('git on the host',false,'git is not installed: the Git panel and its measurements are skipped');
  else {
    await step('Git: init, stage, commit, log, status',async()=>{
      await git('init');
      await upload('readme.md',Buffer.from('hello\n'));
      await git('stage',{paths:['readme.md']});
      const committed=await git('commit',{message:'check',identity:{name:'Check',email:'check@example.invalid'}});
      const status=await git('status');
      if(committed.commit?.subject!=='check' || status.entries.some(entry=>entry.path==='readme.md')) throw new Error('unexpected Git state');
    });
  }

  // ---- the native file API of a session, as the browser uses it
  const session=await dsh.rpc('diag.session.create',{workspace_id:id}).catch(error=>{record('create a session for the native measurements',false,error.message);return undefined;});
  // Tools run in a session dsh itself creates (as the browser does), not in the files-only one above.
  const toolSession=await dsh.rpc('diag.native',{namespace:'session',method:'create',args:{request:{workspaceId:workspace.dsh_workspace_id}}}).then(created=>created.sessionId,()=>undefined);
  if(session) {
    const native=(method,payload)=>dsh.rpc('diag.native',{namespace:'workspaceFiles',method,args:{workspaceFileScopeId:session.session_id,...payload}});
    for(let i=0;i<20;i++) await upload(`file-${String(i).padStart(2,'0')}.txt`,Buffer.from(`content ${i}\n`),'');
    await measure('list a directory (native)',()=>native('list',{location:{path:anchor}}),{budget:30});
    await measure('read a small file (native)',()=>native('read',{location:{path:join(anchor,'file-01.txt')},range:{}}),{budget:30});
    await measure('search for a file (native)',()=>native('search',{location:{path:anchor},request:{query:'file-07',excludedPaths:[],includeHidden:false,respectGitignore:true}}),{budget:100});
    if(toolSession) await measure('save a new file (native write tool)',i=>dsh.rpc('diag.tool',{session_id:toolSession,name:'write',args:{file_path:`saved-${i}.txt`,content:'x\n'}}),{budget:30});
    await measure('start a process (routed spawn)',()=>dsh.rpc('diag.spawn',{cwd:anchor,argv:['/bin/sh','-c','true']}));
  }
  if(gitOk) await measure('Git status (panel)',()=>git('status'));
  await measure('upload 1 KiB (plugin RPC)',i=>upload(`small-${i}.bin`,Buffer.alloc(1024,i&255)));
  await measure('download 1 KiB (plugin RPC)',()=>download('small-0.bin'));
  await measure('workspace.get (central only, the control)',()=>dsh.rpc('workspace.get',{workspace_id:id}),{warmup:1});

  // ---- environment profiles reach a backend process on this host, and nothing else
  await step('a profile reaches the backend CLI process on the host and nothing else',async()=>{
    const token=`check-${randomBytes(8).toString('hex')}`;
    profile=await dsh.rpc('profile.create',{name:'real-host-check',content:{backends:{claude:{env:{ANTHROPIC_BASE_URL:'https://check.invalid/anthropic'},credentials:{ANTHROPIC_AUTH_TOKEN:'AGENT_STUDIO_CHECK_TOKEN'}}}}});
    await dsh.rpc('host.profile',{host_id:hostRow.host_id,profile_id:profile.profile_id});
    const missing=await dsh.rpc('diag.spawn',{cwd:anchor,argv:['claude','--probe']}).then(()=>undefined,error=>error);
    if(missing?.code!=='agent-studio/credential-not-configured') throw new Error(`a missing credential must stop the backend, got ${missing?.code}`);
    await dsh.rpc('credential.set',{ref:'AGENT_STUDIO_CHECK_TOKEN',value:token});
    const ran=await dsh.rpc('diag.spawn',{cwd:anchor,argv:['claude','--probe']});
    if(!ran.stdout.includes(`ANTHROPIC_AUTH_TOKEN=${token}`) || !ran.stdout.includes('ANTHROPIC_BASE_URL=https://check.invalid/anthropic')) throw new Error('the profile did not reach the CLI process');
    if(ran.stdout.includes(CENTRAL_SECRET)) throw new Error('a central secret reached the host');
    const plain=await dsh.rpc('diag.spawn',{cwd:anchor,argv:['/bin/sh','-c','env']});
    if(/ANTHROPIC_|AGENT_STUDIO_CHECK/.test(plain.stdout) || plain.stdout.includes(token) || plain.stdout.includes(CENTRAL_SECRET)) throw new Error('a profile value reached an ordinary process');
    return 'CLI process: yes; ordinary process: no; central environment: no';
  });

  // ---- the connection survives a reconnect and the host is still the same machine
  await step('reconnect keeps the same machine identity',async()=>{
    const before=(await dsh.rpc('host.get',{host_id:hostRow.host_id})).identity;
    await dsh.rpc('workspace.reconnect',{workspace_id:id});
    const after=await dsh.rpc('host.refresh',{host_id:hostRow.host_id,...(nodeOnHost?{node:nodeOnHost}:{}),...(installRoot?{install_root:installRoot}:{})});
    if(after.identity!==before) throw new Error('the identity changed');
    const state=(await dsh.rpc('workspace.get',{workspace_id:id})).connection.state;
    if(state!=='connected') throw new Error(`workspace ${state}`);
  });
} catch(error) {
  record('check aborted',false,error?.message ?? String(error));
} finally {
  await cleanup();
  record(keep?'cleanup skipped (--keep): the scratch directory is still on the host':'cleanup: scratch directory, workspace, host record, profile and check credential removed',true);
}

// ---------------------------------------------------------------------------------------------- report
const budgetOf=timing=>timing.budget===undefined?undefined:round(rtt+timing.budget);
for(const [name,timing] of Object.entries(timings)) {
  if(timing.p50!==undefined && !name.startsWith('ssh ')) timing.round_trips=round(timing.p50/rtt);
  if(timing.budget!==undefined) {timing.budget_ms=budgetOf(timing);timing.within_budget=timing.p95<=timing.budget_ms;delete timing.budget;}
}
const failed=checks.filter(check=>!check.ok).length;
const report={generated:new Date().toISOString(),iterations,host:{platform:facts.platform,node:facts.node_version ?? facts.node,helper:facts.helper,tools:{rg:facts.tools.rg==='yes',git:facts.tools.git==='yes'}},
  round_trip_ms:rtt,timings,checks,summary:{passed:checks.length-failed,failed}};
writeFileSync(jsonOut,`${JSON.stringify(report,null,2)}\n`);
console.log('\n=== report (no alias, host name, user name or path in it; the same text is in '+jsonOut+') ===');
console.log(`host: ${report.host.platform}, node ${report.host.node}, helper ${report.host.helper}, rg ${report.host.tools.rg}, git ${report.host.tools.git}`);
console.log(`one round trip ≈ ${rtt} ms; ${iterations} iterations each; p50 / p95 in ms, ≈ round trips, budget (docs/09 section 2: r + overhead)`);
for(const [name,timing] of Object.entries(timings)) {
  if(timing.p50===undefined) console.log(`  ${name.padEnd(56)} ${timing.value}`);
  else console.log(`  ${name.padEnd(56)} ${String(timing.p50).padStart(8)} / ${String(timing.p95).padEnd(8)}${timing.round_trips!==undefined?` ≈${timing.round_trips} rt`:''}${timing.budget_ms!==undefined?`  budget ${timing.budget_ms} ${timing.within_budget?'ok':'OVER'}`:''}`);
}
console.log(`checks: ${report.summary.passed} passed, ${failed} failed`);
for(const check of checks.filter(item=>!item.ok)) console.log(`  FAILED: ${check.name}${check.detail?` — ${check.detail}`:''}`);
process.exit(failed===0?0:1);
