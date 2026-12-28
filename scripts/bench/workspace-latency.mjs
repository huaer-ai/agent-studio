#!/usr/bin/env node
// V-002 workspace latency benchmark (CK-02, NF-02).
//
// Measures sidebar-class operations through the real stack — native dsh
// workspaceFiles → session router → official dsh SSH backend → OpenSSH →
// fixture sshd — at injected round-trip times, and compares p95 with the
// budgets in docs/09-workspace-data-plane.md section 2.
//
//   node scripts/bench/workspace-latency.mjs [--rtt 0,30,100,200] [--iterations 20]
//        [--json out.json] [--check-round-trips] [--check-p95 [op,op,...]] [--no-accelerate] [--no-resident-search]
//
// --check-round-trips fails when an operation needs more round trips than its
// ceiling (a structural property, immune to runner noise; this is the CI gate).
// --check-p95 fails when a p95 exceeds its budget (all budgeted ops, or only
// the listed ones); use it on dedicated hardware, because shared CI disks add
// fsync outliers of hundreds of milliseconds even at 0ms RTT.
// --no-accelerate measures the unoptimized native call pattern.
// --no-resident-search measures file search through the official subprocess spawn alone (no resident host worker).
//
// Needs scripts/ci/ssh-host-fixture.sh (host-1) and scripts/ci/setup-deps.sh.
// Latency comes from a user-space delay proxy, so no netem, root or sudo.
import {existsSync,mkdirSync,readFileSync,writeFileSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {startDelayProxy} from './delay-proxy.mjs';
import {localHelperDigest,provisionHelper,openSshEnvironment} from '../../packages/dsh-agent-studio/hosts/ssh-host.mjs';
import {SessionRouter,routeWorkspaceFiles} from '../../packages/dsh-agent-studio/router/session-router.mjs';
import {ResidentSearch} from '../../packages/dsh-agent-studio/router/search-worker.mjs';

const REPO=fileURLToPath(new URL('../../',import.meta.url));
const args=process.argv.slice(2);
const option=(name,fallback)=>{const at=args.indexOf(name);return at<0?fallback:args[at+1];};
const rtts=option('--rtt','0,30,100,200').split(',').map(Number);
const iterations=Number(option('--iterations','20'));
const jsonOut=option('--json',undefined);
const checkAt=args.indexOf('--check-p95');
const checkValue=checkAt>=0 && args[checkAt+1] && !args[checkAt+1].startsWith('--')?args[checkAt+1]:undefined;
const check=checkAt<0?undefined:new Set(checkValue?checkValue.split(','):[]);
const checkRoundTrips=args.includes('--check-round-trips');
const accelerate=!args.includes('--no-accelerate');
const resident=!args.includes('--no-resident-search');
if(rtts.some(value=>!Number.isInteger(value) || value<0 || value%2) || !(iterations>=3)) {
  console.error('--rtt takes even non-negative integers (ms); --iterations >= 3');process.exit(2);
}

// p95 budgets: r + fixed overhead (docs/09 section 2). Small files only, so
// transfer time is negligible against the fixed overhead.
const BUDGETS={list:30,stat:30,read:30,save:30,search:100};
// Round-trip ceilings (p50-derived, at RTT > 0). Current measured values plus
// slack for ssh framing; V-103 lowers read, search and spawn.
// File search is one round trip plus the search itself through the resident worker, about seven through the official spawn.
const MAX_ROUND_TRIPS={list:1.3,stat:1.3,save:1.3,read:2.3,search:resident?3:7.5,spawn:6.5};

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
for(const [path,hint] of [[fixturePath,'scripts/ci/ssh-host-fixture.sh start'],[join(modules,'@deepseek-ai/dsh-ssh'),'scripts/ci/setup-deps.sh'],[join(SDK,'node_modules/@deepseek-ai/dsh-api-workspace-files'),'scripts/ci/setup-deps.sh']]) {
  if(!existsSync(path)) {console.error(`missing ${path}; run ${hint}`);process.exit(2);}
}
const fixture=JSON.parse(readFileSync(fixturePath,'utf8'));
const host=fixture.hosts[0];

// A private ssh config adds one delayed alias per proxy while keeping the
// fixture's pinned host key (HostKeyAlias = the real endpoint).
const benchDir=join(fixture.root,'bench');mkdirSync(join(benchDir,'bin'),{recursive:true});
const benchConfig=join(benchDir,'ssh_config');
function writeConfig(proxies) {
  let text=`Include ${fixture.sshConfig}\n`;
  for(const [alias,port] of proxies) text+=`Host ${alias}\n  HostName 127.0.0.1\n  Port ${port}\n  HostKeyAlias [127.0.0.1]:${host.port}\n  User ${process.env.USER ?? 'root'}\n  IdentityFile ${join(fixture.root,'client_key')}\n  IdentitiesOnly yes\n  UserKnownHostsFile ${join(fixture.root,'known_hosts')}\n  StrictHostKeyChecking yes\n  BatchMode yes\n`;
  writeFileSync(benchConfig,text);
}
writeFileSync(join(benchDir,'bin/ssh'),`#!/bin/sh\nexec /usr/bin/ssh -F "${benchConfig}" "$@"\n`);chmodSync(join(benchDir,'bin/ssh'),0o755);
process.env.PATH=`${join(benchDir,'bin')}:${process.env.PATH}`;
const user=(await import('node:os')).userInfo().username;
process.env.USER=user;

const root=join(host.workspace,'bench');mkdirSync(join(root,'src'),{recursive:true});
writeFileSync(join(root,'a.txt'),'small file for latency measurement\n');
for(let index=0;index<40;index++) writeFileSync(join(root,'src',`file-${index}.txt`),`line ${index}\n`);

const {WorkspaceFiles}=await import(join(SDK,'node_modules/@deepseek-ai/dsh-api-workspace-files/lib/index.js'));
const service=Object.create(WorkspaceFiles.prototype);
Object.assign(service,{ctx:{logger:{error(){},warn(){},debug(){}},get(){return undefined;}},config:{maxBytes:2*1024*1024,
  maxFileBytes:32*1024*1024,maxLines:5000,maxEntries:2000,search:{maxResults:512,maxEntries:100000,graceMs:3000,timeoutMs:30000,stderrMaxBytes:65536}}});
const router=new SessionRouter(),routing=routeWorkspaceFiles(service,router);
const anchor=mkdtempSync(join(tmpdir(),'bench-anchor-'));

writeConfig([]);
const local=await localHelperDigest(modules);
const helper=await provisionHelper(host.alias,{version:local.version,expectedSha256:local.sha256,node:process.execPath,
  installRoot:join(host.workspace,'..','helper'),upload:modules});

const percentile=(values,p)=>{const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.min(sorted.length-1,Math.ceil(p/100*sorted.length)-1)];};
const round=value=>Math.round(value*10)/10;
async function time(fn) {const start=performance.now();await fn();return performance.now()-start;}

const results=[];
for(const rtt of rtts) {
  const proxy=await startDelayProxy({targetPort:host.port,delayMs:rtt/2});
  const alias=`bench-rtt-${rtt}`;writeConfig([[alias,proxy.port]]);
  let environment;
  const connect=await time(async()=>{environment=await openSshEnvironment({alias,workspace:root,modules,helper});});
  const search=resident?new ResidentSearch({subprocess:environment.subprocess,node:helper.node ?? process.execPath,cwd:root}):undefined;
  if(search && !await search.warm()) throw new Error('the resident search worker did not start');
  router.bind('bench',{key:`bench-${rtt}`,root,anchor,fs:environment.fs,subprocess:environment.subprocess,search,accelerate});
  const scope={sessionId:'bench',roots:[{host:{kind:'local'},rootDir:anchor}]};
  const fsTarget=await environment.fs.resolve('a.txt',{cwd:root});
  const ops={
    list:()=>service.list(scope,{path:join(anchor,'src')}),
    stat:()=>service.stat(scope,{path:join(anchor,'a.txt')}),
    read:()=>service.read(scope,{path:join(anchor,'a.txt')},{}),
    save:async()=>{
      const before=await environment.fs.stat(fsTarget);
      return {measure:()=>environment.fs.writeText(fsTarget,`saved ${Date.now()}\n`,{kind:'replaceIfVersion',version:before.version})};
    },
    search:()=>service.search(scope,{path:anchor},{query:'file-3',excludedPaths:[],includeHidden:false,respectGitignore:true},AbortSignal.timeout(30000)),
    spawn:async()=>{
      const handle=environment.subprocess.spawn({argv:['/bin/true'],cwd:root,graceMs:1000,env:{},stdio:{stdin:'ignore',stdout:'pipe',stderr:'pipe'}});
      handle.stdout.resume();handle.stderr.resume();await handle.done;
    },
  };
  const row={rtt,connectMs:round(connect),ops:{}};
  for(const [name,op] of Object.entries(ops)) {
    const samples=[];
    for(let index=0;index<iterations+2;index++) {
      let elapsed;
      if(name==='save') {const prepared=await op();elapsed=await time(prepared.measure);}
      else elapsed=await time(op);
      if(index>=2) samples.push(elapsed); // two warm-up rounds
    }
    row.ops[name]={p50:round(percentile(samples,50)),p95:round(percentile(samples,95))};
  }
  search?.close();await environment.close();await proxy.close();
  results.push(row);
}
routing.dispose();

const base=Object.fromEntries(Object.keys(results[0].ops).map(name=>[name,results.find(row=>row.rtt===0)?.ops[name].p50 ?? 0]));
const failures=[];
for(const row of results) for(const [name,value] of Object.entries(row.ops)) {
  value.roundTrips=row.rtt?round((value.p50-base[name])/row.rtt):null;
  if(checkRoundTrips && value.roundTrips!==null && value.roundTrips>MAX_ROUND_TRIPS[name]) failures.push(`${name} at RTT ${row.rtt}ms: ${value.roundTrips} round trips > ceiling ${MAX_ROUND_TRIPS[name]}`);
  if(BUDGETS[name]!==undefined) {
    value.budget=row.rtt+BUDGETS[name];
    value.withinBudget=value.p95<=value.budget;
    if(!value.withinBudget && check!==undefined && (!check.size || check.has(name))) failures.push(`${name} at RTT ${row.rtt}ms: p95 ${value.p95}ms > budget ${value.budget}ms`);
  }
}
const report={date:new Date().toISOString(),iterations,accelerate,node:process.version,helper:{version:helper.version,sha256:helper.sha256},
  stack:'native workspaceFiles -> session router -> dsh-ssh/fs-ssh/subprocess-ssh -> OpenSSH -> sshd (user-space delay proxy)',results};
if(jsonOut) writeFileSync(jsonOut,JSON.stringify(report,null,2)+'\n');
const names=Object.keys(results[0].ops);
console.log(`| RTT | connect | ${names.map(name=>`${name} p50/p95 (≈RTT)`).join(' | ')} |`);
console.log(`|---|---|${names.map(()=>'---').join('|')}|`);
for(const row of results) console.log(`| ${row.rtt}ms | ${row.connectMs}ms | ${names.map(name=>{const v=row.ops[name];return `${v.p50}/${v.p95}${v.roundTrips===null?'':` (${v.roundTrips})`}${v.withinBudget===false?' ✗':''}`;}).join(' | ')} |`);
if(failures.length) console.log('\nOver limit:\n- '+failures.join('\n- '));
process.exit((check!==undefined || checkRoundTrips) && failures.length?1:0);
