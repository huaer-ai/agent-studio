// Offline red/green comparison. Run with Node 24+, git, tar, and local Go >=1.24.
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {EventEmitter, once} from 'node:events';
import {cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const base='884b1af582763522c0d71934dae0e477740ea793';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const scratch=realpathSync(tmpdir()), work=mkdtempSync(join(scratch,'issue30-'));
const old=join(work,'base'),now=join(work,'now');
const goSource=`package main
import ("context"; "os"; "github.com/deepseek-ai/agent-studio-daemon/internal/rpc")
func main() { if err := new(rpc.Server).ServeConn(context.Background(), os.Stdin, os.Stdout); err != nil {panic(err)} }
`;

function build(tree) {
  const cwd=join(tree,'daemon'), cmd=join(cwd,'issue30fixture'), bin=join(cmd,'fixture');
  mkdirSync(cmd);writeFileSync(join(cmd,'main.go'),goSource);
  execFileSync(process.env.GO || 'go',['build','-o',bin,'./issue30fixture'],{cwd,stdio:'inherit',
    env:{...process.env,GOWORK:'off',GOTOOLCHAIN:'local',GOPROXY:'off',CGO_ENABLED:'0',GOTELEMETRY:'off'}});
  return bin;
}

// Use a memory socket: real handshake, masked client text frame, unmasked server text frames; no port.
function clientFrame(value) {
  const data=Buffer.from(JSON.stringify(value)), mask=Buffer.from([1,2,3,4]);
  assert.ok(data.length<65536);
  const header=data.length<126?[0x81,0x80|data.length]:[0x81,0xfe,data.length>>8,data.length&255];
  for(let i=0;i<data.length;i++) data[i]^=mask[i%4];
  return Buffer.concat([Buffer.from(header),mask,data]);
}
function socketFixture(frames) {
  const socket=new EventEmitter();
  socket.write=data=>{
    if(typeof data==='string') {assert.match(data,/101 Switching Protocols/);return true;}
    assert.equal(data[0],0x81);assert.ok(data[1]<=126);
    const extended=data[1]===126, body=data.subarray(extended?4:2);
    assert.equal(body.length,extended?data.readUInt16BE(2):data[1]);
    frames.push(JSON.parse(body));return true;
  };
  return socket;
}
function rewrite(path,text,sec) {writeFileSync(path,text);utimesSync(path,sec,sec);}

async function run(mode,studio,binary) {
  const load=path=>import(pathToFileURL(join(studio,'packages/dsh-agent-studio',path)));
  const [{DaemonClient},{openDaemonEnvironment},{WorkspaceTransfers},{installRawRoutes},{buildRouterEntry},{SessionRouter}]=
    await Promise.all(['hosts/daemon-client.mjs','hosts/daemon-environment.mjs','transfer/file-transfer.mjs','sidebar/raw-routes.mjs',
      'providers/workspace-helpers.mjs','router/session-router.mjs'].map(load));
  const dir=join(work,`case-${mode}`),root=join(dir,'project'),watched=join(root,'expanded'),file=join(watched,'f.txt'),outside=join(dir,'outside.txt');
  mkdirSync(watched,{recursive:true});rewrite(file,'one',1700000000);rewrite(outside,'abc',1700000000);
  symlinkSync(outside,join(watched,'outside-link'));
  for(let i=0;i<32;i++) writeFileSync(join(watched,`s${i}`),String(i));
  const child=spawn(binary,[],{env:{},stdio:['pipe','pipe','inherit']}),exited=once(child,'exit');
  const daemon=DaemonClient.fromStdio(child),calls=[],call=daemon.call.bind(daemon);
  daemon.call=(method,params,opts)=>{calls.push({method,params});return call(method,params,opts);};
  const environment=openDaemonEnvironment({daemon,host_id:'fixture',root,key:'env',generation:1,container_id:'fixture'});
  const anchor=join(dir,'central-anchor'),row={kind:'sandbox',remote_root:root,container_id:'fixture'};
  const router=new SessionRouter();router.bindWorkspace(anchor,buildRouterEntry({environment,row,activeDaemon:daemon}));
  const transfers=new WorkspaceTransfers(router),frames=[],batches=[],changes=[],snapshots=[];
  const socket=socketFixture(frames),path='/sidebar/ws/fs-watch',upgrade={path,handler:()=>assert.fail('watch was not intercepted')};
  const server={upgrades:new Map([[path,upgrade]]),exact:new Map(),register(){},registerUpgrade(){}};
  let next,release;
  try {
    release=installRawRoutes({webServer:server,admit:()=>true,session:id=>id==='s'?{sessionId:id,anchor,cwd:anchor,workspace:row}:undefined,
      files:key=>({list:async relative=>{
        const result=await transfers.for(key).list(relative);
        snapshots.push({key,relative,result});return result;
      }})});
    // Capture only the poller's scheduler at construction; RPC deadlines still use real timers.
    const realTimer=globalThis.setTimeout;
    try {
      globalThis.setTimeout=(fn,ms)=>{assert.ok(ms===0 || ms===2000);next=fn;return 1;};
      upgrade.handler({url:`${path}?sessionId=s`,headers:{upgrade:'websocket','sec-websocket-key':'YWdlbnQtc3R1ZGlvLXRlc3Q=','sec-websocket-version':'13'}},socket);
    } finally {globalThis.setTimeout=realTimer;}
    socket.emit('data',clientFrame({op:'watch',path:watched}));
    assert.deepEqual(frames.shift(),{dir:watched,ok:true});
    async function tick() {
      const before=frames.length,at=calls.length;
      assert.equal(typeof next,'function');const fn=next;next=undefined;await fn();
      changes.push(frames.length-before);batches.push(calls.slice(at).map(x=>x.method));
    }
    await tick();await tick();
    rewrite(outside,'bcd',1700000001);await tick();
    rewrite(file,'two',1700000002);await tick();await tick();await tick();
    rewrite(file,'three',1700000003);await tick();await tick();

    assert.equal(snapshots.length,8,'each poll must successfully list the directory');
    const entries=snapshots.map(({key,relative,result})=>{
      assert.equal(key,anchor);assert.equal(relative,'expanded');assert.equal(result.entries.length,34);
      const link=result.entries.find(e=>e.name==='outside-link');assert.equal(link.type,'other');
      if(mode!=='base') assert.deepEqual(link,{name:'outside-link',type:'other'});
      return result.entries.find(e=>e.name==='f.txt');
    });
    assert.deepEqual(entries.map(e=>e.size),[3,3,3,3,3,3,5,5]);
    if(mode==='base') assert.ok(entries.every(e=>e.version===undefined));
    else {assert.ok(entries.every(e=>typeof e.version==='string' && e.version.length>0));assert.notEqual(entries[2].version,entries[3].version);}
    const hits=mode==='base'?[0,0,0,0,0,0,1,0]:[0,0,0,1,0,0,1,0];
    assert.deepEqual(changes,hits,'baseline, unchanged, outside-only, three equal-size polls, larger, unchanged');
    for(const frame of frames) assert.deepEqual(frame,{dir:watched});
    for(const [i,batch] of batches.entries()) {
      const fallback=['fs.resolve','fs.resolve','fs.stat','fs.list'];
      const expected=mode==='fast'?['fs.workspaceList']:mode==='compat' && i===0?['fs.workspaceList',...fallback]:fallback;
      assert.deepEqual(batch,expected);
    }
    for(const {method,params} of calls) if(method==='fs.stat') assert.equal(params.target.targetKey,watched,'stat only the directory');
    const counts={};for(const {method} of calls) counts[method]=(counts[method] || 0)+1;
    console.log(JSON.stringify({mode,entries:34,changes,rpc:counts}));
  } finally {socket.emit('close');release?.();transfers.dispose();await environment.close();daemon.close();assert.deepEqual(await exited,[0,null]);}
}

try {
  const parts=['daemon/go.mod','daemon/internal','daemon/proto'];
  mkdirSync(old);mkdirSync(join(now,'daemon'),{recursive:true});
  const archive=execFileSync('git',['archive','--format=tar',base,...parts,'packages/dsh-agent-studio'],{cwd:repo,maxBuffer:64<<20});
  execFileSync('tar',['-xf','-','-C',old],{input:archive});
  for(const part of parts) cpSync(join(repo,part),join(now,part),{recursive:true});
  const oldBin=build(old),newBin=build(now);
  await run('base',old,oldBin);await run('fast',repo,newBin);await run('compat',repo,oldBin);
} finally {
  assert.equal(dirname(realpathSync(work)),scratch);assert.equal(realpathSync(work),work);assert.ok(basename(work).startsWith('issue30-'));
  rmSync(work,{recursive:true});
}
