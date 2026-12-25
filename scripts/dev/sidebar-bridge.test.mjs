// The Sidebar (dsh-better-sidebar) on host workspaces: the routes that answer from the host (sidebar/bridge.mjs).
// Unit tests with fakes pin the wire shapes, the refusals and the hand-over to the Sidebar's own handler for local
// sessions; the browser test runs the REAL Sidebar in a real dsh against a real SSH host and looks at what the page shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {createRequire} from 'node:module';
import {execFileSync,spawnSync} from 'node:child_process';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';
import {HANDLERS,RELAYED_METHODS,SESSION_METHODS,compileExclude,installSidebarBridge,relativeToWorkspace,statusEntry} from '../../packages/dsh-agent-studio/sidebar/bridge.mjs';
import {clientPath,clientRelative} from '../../packages/dsh-agent-studio/sidebar/wire.mjs';
import {rebase,rebaseText} from '../../packages/dsh-agent-studio/sidebar/relay.mjs';

// ---- fakes

const ANCHOR='/central/anchors/ws-1/billing';
const HOST='/hosts/a/billing';
const workspace={name:'billing',anchor_path:ANCHOR,remote_root:HOST};
const live={sessionId:'session-1',cwd:ANCHOR,anchor:ANCHOR,workspace};

function harness({session=id=>id==='session-1'?live:undefined,admit=()=>true,original=()=>undefined,files={},git={}}={}) {
  const routes=new Map();
  const webServer={register:route=>{if(routes.has(route.path)) throw new Error('duplicate');routes.set(route.path,route);return ()=>routes.delete(route.path);}};
  const dispose=installSidebarBridge({webServer,admit,session,files:()=>files,git:()=>git,original});
  return {routes,dispose};
}
function request(method,body,{verb='POST'}={}) {
  const bytes=Buffer.from(typeof body==='string'?body:JSON.stringify(body));
  return {url:`/sidebar/api/${method}`,method:verb,headers:{'content-length':String(bytes.length)},[Symbol.asyncIterator]:async function*(){yield bytes;}};
}
function response() {
  const out={status:undefined,headers:undefined,body:undefined};
  return Object.assign(out,{writeHead(status,headers){out.status=status;out.headers=headers;},end(text){out.body=text===undefined?undefined:JSON.parse(text);},once(){}});
}
async function call(h,method,body,options) {
  const res=response();
  await h.routes.get(`/sidebar/api/${method}`).handler(request(method,body,options),res);
  return res;
}

test('one exact route per session method, none for the rest of the Sidebar, all removed on dispose',()=>{
  const h=harness();
  assert.deepEqual([...h.routes.keys()].sort(),[...SESSION_METHODS,...RELAYED_METHODS].map(method=>`/sidebar/api/${method}`).sort());
  assert.deepEqual(RELAYED_METHODS,['changes.ops','media.list'],'the Sidebar answers these from session logs and bridge rebases workspace paths');
  assert.ok(h.routes.has('/sidebar/api/fs.trees') && h.routes.has('/sidebar/api/git.status'));
  for(const other of ['settings.get','session.phase','sidechat.prompt','git.commit-model']) assert.equal(h.routes.has(`/sidebar/api/${other}`),false,`${other} stays the Sidebar's`);
  assert.ok([...h.routes.values()].every(route=>route.kind==='exact'),'exact routes shadow the Sidebar\'s prefix route');
  h.dispose();
  assert.equal(h.routes.size,0);
});

test('admission is the Sidebar\'s own rule, and only POST is accepted',async()=>{
  const closed=harness({admit:()=>false});
  assert.deepEqual([(await call(closed,'fs.tree',{sessionId:'session-1'})).status,(await call(closed,'fs.tree',{sessionId:'session-1'})).body.error.code],[403,'forbidden']);
  const open=harness();
  const refused=await call(open,'fs.tree',{sessionId:'session-1'},{verb:'GET'});
  assert.deepEqual([refused.status,refused.body.error.code],[405,'method-error']);
  const malformed=await call(open,'fs.tree','{ not json');
  assert.deepEqual([malformed.status,malformed.body.error.code],[400,'bad-request']);
  const array=await call(open,'fs.tree','[]');
  assert.equal(array.status,400);
});

test('a session outside any host workspace goes to the Sidebar\'s own handler, with the same body and response',async()=>{
  const seen=[];
  const h=harness({original:()=>async(req,res)=>{
    let text='';for await (const chunk of req) text+=chunk;
    seen.push({url:req.url,method:req.method,text});
    res.writeHead(200,{});res.end(JSON.stringify({ok:true,value:'from the sidebar'}));
  }});
  const res=await call(h,'fs.tree',{sessionId:'session-local',path:'/home/me'});
  assert.deepEqual([res.status,res.body],[200,{ok:true,value:'from the sidebar'}]);
  assert.deepEqual(seen,[{url:'/sidebar/api/fs.tree',method:'POST',text:JSON.stringify({sessionId:'session-local',path:'/home/me'})}],'the body is replayed untouched');
  // A request without a session id is not ours either.
  assert.equal((await call(h,'fs.tree',{path:'/x'})).body.value,'from the sidebar');
  // The Sidebar is not installed: the answer an unknown method gets from dsh anyway.
  const bare=harness();
  const missing=await call(bare,'fs.tree',{sessionId:'session-local'});
  assert.deepEqual([missing.status,missing.body.error.code],[404,'not-found']);
});

test('the session log\'s paths are given on in the host\'s terms: whole path segments only, in every string',()=>{
  assert.equal(rebaseText(`${ANCHOR}/src/a.js`,ANCHOR,HOST),`${HOST}/src/a.js`);
  assert.equal(rebaseText(ANCHOR,ANCHOR,HOST),HOST,'the directory itself');
  assert.equal(rebaseText(`${ANCHOR}/`,ANCHOR,HOST),`${HOST}/`);
  assert.equal(rebaseText(`{"file_path":"${ANCHOR}/a.txt","note":"also ${ANCHOR}/b.txt (${ANCHOR})"}`,ANCHOR,HOST),
    `{"file_path":"${HOST}/a.txt","note":"also ${HOST}/b.txt (${HOST})"}`,'inside the JSON text a call carries, and in prose');
  // Not the same place: a sibling that shares the prefix, or a longer path that merely contains it.
  for(const other of [`${ANCHOR}2/a.txt`,`${ANCHOR}-old/a.txt`,`${ANCHOR}.bak`,`/elsewhere${ANCHOR}/a.txt`,`x${ANCHOR}/a.txt`,'/central/anchors/ws-1']) assert.equal(rebaseText(other,ANCHOR,HOST),other,other);
  // A replacement that looks like a replacement pattern is still just a path.
  assert.equal(rebaseText(`${ANCHOR}/a`,ANCHOR,'/hosts/$&/x'),'/hosts/$&/x/a');
  assert.equal(rebaseText('nothing to do','/','/h'),'nothing to do','a root of "/" is never rewritten');
  const data={events:[{type:'tool/call',seq:1,data:{callId:'c1',name:'write',arguments:`{"file_path":"${ANCHOR}/a.txt"}`}},{type:'x',data:{n:1,flag:true,none:null,list:[`${ANCHOR}/z`,2]}}],lastSeq:1};
  const out=rebase(data,ANCHOR,HOST);
  assert.equal(out.events[0].data.arguments,`{"file_path":"${HOST}/a.txt"}`);
  assert.deepEqual(out.events[1].data,{n:1,flag:true,none:null,list:[`${HOST}/z`,2]});
  assert.equal(out.lastSeq,1);assert.match(data.events[0].data.arguments,/central/,'the input is not changed');
});

test('changes.ops is answered by the Sidebar itself, with the events\' paths in the host\'s terms',async()=>{
  const asked=[];
  const events=[{type:'tool/call',seq:3,time:1,data:{callId:'c1',name:'edit',arguments:JSON.stringify({file_path:`${ANCHOR}/src/a.js`,old_string:'1',new_string:'2'})}}];
  const original=()=>async(req,res)=>{
    let text='';for await (const chunk of req) text+=chunk;
    asked.push({url:req.url,method:req.method,text});
    res.writeHead(200,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify({ok:true,value:{events,lastSeq:3}}));
  };
  const h=harness({original});
  const res=await call(h,'changes.ops',{sessionId:'session-1',afterSeq:-1,wait:false});
  assert.equal(res.status,200);
  assert.deepEqual(JSON.parse(res.body.value.events[0].data.arguments),{file_path:`${HOST}/src/a.js`,old_string:'1',new_string:'2'},'the path is the host\'s');
  assert.equal(res.body.value.lastSeq,3,'the rest of the answer is the Sidebar\'s');
  assert.deepEqual(asked,[{url:'/sidebar/api/changes.ops',method:'POST',text:JSON.stringify({sessionId:'session-1',afterSeq:-1,wait:false})}],'the Sidebar got the request as it was');
  // A session outside any host workspace gets the Sidebar's answer untouched.
  const local=await call(h,'changes.ops',{sessionId:'session-local'});
  assert.equal(JSON.parse(local.body.value.events[0].data.arguments).file_path,`${ANCHOR}/src/a.js`,'nothing is rewritten for a local session');
  // Its refusals go on as they are, and without the Sidebar the method is simply unknown.
  const refusing=harness({original:()=>async(req,res)=>{for await (const chunk of req) void chunk;res.writeHead(400,{});res.end(JSON.stringify({ok:false,error:{code:'bad-request',message:'afterSeq must be an integer of at least -1'}}));}});
  const refused=await call(refusing,'changes.ops',{sessionId:'session-1',afterSeq:'x'});
  assert.deepEqual([refused.status,refused.body.error.code,refused.body.error.message],[400,'bad-request','afterSeq must be an integer of at least -1']);
  const garbled=harness({original:()=>async(req,res)=>{for await (const chunk of req) void chunk;res.writeHead(200,{});res.end('not json');}});
  const raw=await (async()=>{const out={};const r=Object.assign(out,{writeHead(status){out.status=status;},end(text){out.text=text;},once(){}});await garbled.routes.get('/sidebar/api/changes.ops').handler(request('changes.ops',{sessionId:'session-1'}),r);return out;})();
  assert.deepEqual([raw.status,String(raw.text)],[200,'not json'],'an answer it cannot read goes on as it was');
  const bare=await call(harness(),'changes.ops',{sessionId:'session-1'});
  assert.deepEqual([bare.status,bare.body.error.code],[404,'not-found']);
  // The client going away while the Sidebar's handler waits is the Sidebar's to hear, and nothing is sent after it.
  let heard=0,sent=0;
  const waiting=harness({original:()=>async(req,res)=>{for await (const chunk of req) void chunk;await new Promise(resolve=>res.once('close',()=>{heard++;resolve();}));}});
  const listeners=[];
  await waiting.routes.get('/sidebar/api/changes.ops').handler(request('changes.ops',{sessionId:'session-1',wait:true}),
    {writeHead(){sent++;},end(){sent++;},once(name,fn){listeners.push([name,fn]);if(name==='close') setTimeout(fn,5);},off(){}});
  assert.deepEqual([heard,sent],[1,0]);
});

test('session.cwd names the workspace and does not reveal the central parent directory',async()=>{
  const h=harness();
  const res=await call(h,'session.cwd',{sessionId:'session-1'});
  assert.deepEqual(res.body,{ok:true,value:{sessionId:'session-1',cwd:HOST,root:'billing',parent:null}},'the client is shown the host\'s directory');
});

test('a listing is one request to the host, directories flagged, paths in the namespace the client sends back',async()=>{
  const asked=[];
  const files={list:async relative=>{asked.push(relative);return {path:relative,truncated:false,entries:[{name:'src',type:'directory'},{name:'.git',type:'directory'},{name:'link',type:'other'},{name:'README.md',type:'file',size:9}]};}};
  const h=harness({files});
  const tree=await call(h,'fs.tree',{sessionId:'session-1'});
  assert.deepEqual(asked,['']);
  assert.deepEqual(tree.body.value,{path:ANCHOR,truncated:false,entries:[
    {name:'src',path:`${HOST}/src`,isDir:true,hidden:false,isSymlink:false,broken:false},
    {name:'.git',path:`${HOST}/.git`,isDir:true,hidden:true,isSymlink:false,broken:false},
    {name:'link',path:`${HOST}/link`,isDir:false,hidden:false,isSymlink:false,broken:false},
    {name:'README.md',path:`${HOST}/README.md`,isDir:false,hidden:false,isSymlink:false,broken:false},
  ]},'entries carry the host\'s paths; the level echoes the path it was asked for');
  // Batch: absolute and relative paths, the exclude patterns, and a level that fails is reported in place.
  asked.length=0;
  const failing={list:async relative=>{asked.push(relative);if(relative==='broken') throw Object.assign(new Error('no such directory'),{code:'not-found'});return {entries:[{name:'node_modules',type:'directory'},{name:'a.js',type:'file'}],truncated:false};}};
  const batch=await call(harness({files:failing}),'fs.trees',{sessionId:'session-1',paths:[ANCHOR,`${HOST}/src`,'lib','broken'],exclude:['**/node_modules']});
  assert.deepEqual(asked.sort(),['','broken','lib','src'],'both namespaces and relative paths reach the same workspace');
  const levels=batch.body.value.levels;
  assert.deepEqual(levels.map(level=>level.path),[ANCHOR,`${HOST}/src`,'lib','broken'],'each level echoes its question');
  assert.deepEqual(levels[0].entries.map(entry=>entry.name),['a.js'],'the excluded name is not listed');
  assert.deepEqual([levels[3].entries,levels[3].error],[[],'no such directory']);
  // Limits and refusals.
  const many=await call(harness({files}),'fs.trees',{sessionId:'session-1',paths:Array.from({length:65},(_,index)=>`d${index}`)});
  assert.equal(many.status,400);
  assert.equal((await call(harness({files}),'fs.trees',{sessionId:'session-1',paths:[]})).status,400);
});

test('paths outside the workspace and the home shorthand are refused before anything runs on the host',()=>{
  assert.equal(relativeToWorkspace(ANCHOR,ANCHOR,ANCHOR),'');
  assert.equal(relativeToWorkspace(ANCHOR,ANCHOR,`${ANCHOR}/a/b`),'a/b');
  assert.equal(relativeToWorkspace(ANCHOR,ANCHOR,'a/./b'),'a/b');
  assert.equal(relativeToWorkspace(ANCHOR,`${ANCHOR}/src`,'x'),'src/x','relative to the session\'s own folder');
  for(const bad of ['/etc','/central/anchors/ws-1','../x',`${ANCHOR}/../x`,'~','~/x','a\0b']) assert.throws(()=>relativeToWorkspace(ANCHOR,ANCHOR,bad),{code:'bad-request'},bad);
});

test('the client\'s paths: the host\'s own and the session\'s are both accepted, and only paths inside the workspace',()=>{
  for(const [input,expected] of [[HOST,''],[`${HOST}/src/a.js`,'src/a.js'],[`${HOST}/src/../b`,'b'],[ANCHOR,''],[`${ANCHOR}/src`,'src'],['src/x','src/x'],['.','']]) assert.equal(clientRelative(live,input),expected,input);
  // A path that only looks like the host's directory is not inside it.
  for(const bad of [`${HOST}-other/x`,'/hosts/a','/hosts/a/billing/../../b','/etc/passwd','~/x','../x',`${HOST}/\0`]) assert.throws(()=>clientRelative(live,bad),{code:'bad-request'},bad);
  assert.equal(clientPath(live,'src/a.js'),`${HOST}/src/a.js`);assert.equal(clientPath(live,''),HOST);
});

test('exclude patterns: names, **/names and path patterns; junk is ignored',()=>{
  const excluded=compileExclude(['**/node_modules','.git','*.log','build/out','',7,null]);
  assert.equal(excluded('node_modules','node_modules'),true);
  assert.equal(excluded('.git','.git'),true);
  assert.equal(excluded('a.log','a.log'),true);
  assert.equal(excluded('out','build/out'),true);
  assert.equal(excluded('out','other/out'),false);
  assert.equal(excluded('src','src'),false);
  assert.equal(compileExclude(undefined)('x','x'),false);
});

test('git.status: branch, upstream, detached and the two-letter state of each path',async()=>{
  const status={repository:true,truncated:false,branch:{head:'main',upstream:'origin/main',ahead:2,behind:1,detached:false},entries:[
    {path:'a.txt',index:'M',worktree:'.',kind:'modified'},{path:'b.txt',index:'.',worktree:'M',kind:'modified'},{path:'c.txt',index:'A',worktree:'M',kind:'added'},
    {path:'d.txt',index:'.',worktree:'?',kind:'untracked'},{path:'e.txt',index:'.',worktree:'D',kind:'deleted'},{path:'f.txt',index:'U',worktree:'U',kind:'conflicted'}]};
  const value=(await call(harness({git:{status:async()=>status}}),'git.status',{sessionId:'session-1'})).body.value;
  assert.deepEqual(value.entries.map(entry=>[entry.path,entry.xy]),[['a.txt','M '],['b.txt',' M'],['c.txt','AM'],['d.txt','??'],['e.txt',' D'],['f.txt','UU']]);
  assert.deepEqual([value.isRepo,value.branch,value.upstream,value.ahead,value.behind,value.detached],[true,'main','origin/main',2,1,undefined]);
  assert.equal(statusEntry(status.entries[3]).xy,'??');
  const detached=(await call(harness({git:{status:async()=>({repository:true,branch:{head:'(detached)',upstream:null,ahead:0,behind:0,detached:true},entries:[]})}}),'git.status',{sessionId:'session-1'})).body.value;
  assert.deepEqual([detached.branch,detached.detached,detached.upstream],[undefined,true,undefined]);
  const none=(await call(harness({git:{status:async()=>({repository:false})}}),'git.status',{sessionId:'session-1'})).body.value;
  assert.deepEqual(none,{isRepo:false,entries:[]});
  assert.deepEqual((await call(harness(),'git.worktrees',{sessionId:'session-1'})).body.value,[]);
});

test('a method that is not bridged yet says so, and a workspace that is down says to reconnect it',async()=>{
  const unbridged=SESSION_METHODS.filter(method=>!(method in HANDLERS));
  assert.ok(unbridged.includes('git.suggest-message') && unbridged.includes('archive.build'));
  assert.equal(unbridged.includes('git.push') || unbridged.includes('git.pull'),false,'push and pull are bridged');
  assert.equal(unbridged.includes('fs.read'),false,'reading a file is bridged');
  const h=harness();
  const res=await call(h,'git.suggest-message',{sessionId:'session-1'});
  assert.deepEqual([res.status,res.body.error.code,res.body.error.message],[503,'unavailable','git.suggest-message is not available for host workspaces yet']);
  const down=harness({files:{list:async()=>{throw Object.assign(new Error('environment-connecting'),{code:'environment-connecting'});}}});
  const failed=await call(down,'fs.tree',{sessionId:'session-1'});
  assert.deepEqual([failed.status,failed.body.error.code],[503,'unavailable']);
  assert.match(failed.body.error.message,/not connected.*Reconnect it in Hosts/);
  const wrong=await call(harness({git:{status:async()=>{throw Object.assign(new Error('boom'),{code:'git-failed'});}}}),'git.status',{sessionId:'session-1'});
  assert.deepEqual([wrong.status,wrong.body.error.code,wrong.body.error.message],[400,'git-error','boom']);
});

test('git.status carries the line counts of each side when something changed',async()=>{
  const status={repository:true,branch:{head:'main',upstream:null,ahead:0,behind:0,detached:false},entries:[{path:'a.txt',index:'M',worktree:'M',kind:'modified'},{path:'bin',index:'A',worktree:'.',kind:'added'},{path:'u.txt',index:'.',worktree:'?',kind:'untracked'}]};
  const git={status:async()=>status,numstat:async()=>({staged:{'a.txt':{additions:1,deletions:0},bin:{binary:true}},unstaged:{'a.txt':{additions:2,deletions:3}}})};
  const entries=(await call(harness({git}),'git.status',{sessionId:'session-1'})).body.value.entries;
  assert.deepEqual(entries[0],{path:'a.txt',xy:'MM',staged:{additions:1,deletions:0},unstaged:{additions:2,deletions:3}});
  assert.deepEqual(entries[1],{path:'bin',xy:'A ',staged:{binary:true}});
  assert.deepEqual(entries[2],{path:'u.txt',xy:'??'},'an untracked file has no counts, never an invented 0');
  let asked=0;
  const clean=await call(harness({git:{status:async()=>({...status,entries:[]}),numstat:async()=>{asked++;return {};}}}),'git.status',{sessionId:'session-1'});
  assert.equal(asked,0,'nothing changed: no extra reads');assert.deepEqual(clean.body.value.entries,[]);
});

test('git writes: paths in the client\'s namespace become workspace paths, "all" is all, and nothing outside the workspace is touched',async()=>{
  const log=[];
  const git=new Proxy({},{get:(_,name)=>async(...args)=>{log.push([name,...args.filter(arg=>arg!==undefined && typeof arg!=='object' || (arg && !arg.aborted && !('onabort' in arg)))]);
    if(name==='status') return {repository:true,branch:{head:'main'},entries:[{path:'u.txt',index:'.',worktree:'?',kind:'untracked'},{path:'t.txt',index:'.',worktree:'M',kind:'modified'}]};
    if(name==='diff'||name==='diffAll'||name==='diffHead'||name==='commitDiff') return {diff:`diff of ${name}`,text:'x'};
    if(name==='branches') return {branches:[{name:'main',remote:false,current:true},{name:'dev',remote:false,current:false},{name:'origin/main',remote:true,current:false}]};
    if(name==='show') return {content:null};
    return {};
  }});
  const h=harness({git});
  const id='session-1';
  assert.deepEqual((await call(h,'git.stage',{sessionId:id,path:`${ANCHOR}/src/a.js`})).body,{ok:true,value:{ok:true}});
  assert.deepEqual(log.at(-1).slice(0,2),['stage',['src/a.js']].slice(0,2));
  await call(h,'git.stage',{sessionId:id});await call(h,'git.unstage',{sessionId:id});await call(h,'git.unstage',{sessionId:id,path:'b.txt'});
  assert.deepEqual(log.filter(entry=>['stageAll','unstageAll','unstage'].includes(entry[0])).map(entry=>entry[0]),['stageAll','unstageAll','unstage']);
  assert.equal((await call(h,'git.stage',{sessionId:id,path:'/etc/passwd'})).status,400,'a path outside the workspace is refused');
  assert.equal((await call(h,'git.diff',{sessionId:id,path:'a.txt',staged:true})).body.value.diff,'x');
  assert.equal((await call(h,'git.diff',{sessionId:id})).body.value.diff,'diff of diffAll','no path: the whole workspace');
  assert.equal((await call(h,'git.diff-head',{sessionId:id,path:'a.txt'})).body.value.diff,'diff of diffHead');
  assert.equal((await call(h,'git.commit-diff',{sessionId:id,hash:'abc1234'})).body.value.diff,'diff of commitDiff');
  assert.equal((await call(h,'git.commit',{sessionId:id,message:''})).status,400,'a commit needs a message');
  assert.deepEqual((await call(h,'git.branch',{sessionId:id})).body.value,{current:'main',names:['main','dev']},'local branches only');
  assert.deepEqual((await call(h,'git.blame',{sessionId:id,path:'a.txt',startLine:1,endLine:2})).body.value,{lines:[]});
  assert.equal((await call(h,'git.show',{sessionId:id,rev:'HEAD',path:'a.txt'})).body.value.content,null);
  // Discarding restores tracked files; an untracked file is not deleted by it, as in the Sidebar itself.
  assert.equal((await call(h,'git.discard',{sessionId:id,path:'t.txt'})).status,200);
  const untracked=await call(h,'git.discard',{sessionId:id,path:'u.txt'});
  assert.deepEqual([untracked.status,untracked.body.error.code],[400,'git-error']);
  assert.match(untracked.body.error.message,/did not match any file/);
  assert.equal(log.filter(entry=>entry[0]==='discard').length,1,'only the tracked path reached the service');
});

test('git.log, graph and history pass their paging through, and a stale cursor keeps its own code',async()=>{
  const seen=[];
  const git={
    logAll:async options=>{seen.push(['logAll',options]);return [{hash:'abc1234',hashFull:'a'.repeat(40),parents:[],subject:'s',author:'a',date:'2024-01-01 10:00:00 +0000',refs:'HEAD -> main'}];},
    graph:async options=>{seen.push(['graph',options]);if(options.cursor==='old') throw Object.assign(new Error('Graph changed; refresh'),{code:'graph-stale'});return {isRepo:true,entries:[],branches:[],hasMore:false,snapshot:'x'};},
    history:async options=>{seen.push(['history',options]);throw Object.assign(new Error('too many'),{code:'graph-limit'});},
  };
  const h=harness({git});
  assert.equal((await call(h,'git.log',{sessionId:'session-1',count:500,skip:3})).body.value[0].subject,'s');
  assert.deepEqual(seen[0],['logAll',{count:200,skip:3}],'the count is capped');
  await call(h,'git.log',{sessionId:'session-1',count:'x'});assert.deepEqual(seen[1],['logAll',{count:undefined,skip:undefined}]);
  assert.equal((await call(h,'git.graph',{sessionId:'session-1',count:50,branch:'refs/heads/main'})).body.value.isRepo,true);
  const stale=await call(h,'git.graph',{sessionId:'session-1',cursor:'old'});
  assert.deepEqual([stale.status,stale.body.error.code],[409,'graph-stale']);
  const limit=await call(h,'git.history',{sessionId:'session-1'});
  assert.deepEqual([limit.status,limit.body.error.code],[400,'graph-limit']);
});

test('git.push and git.pull: the host profile\'s credentials go to the service, an unset token says so, and the Sidebar gets its own answer shape',async()=>{
  const calls=[];
  const git={push:async(options)=>{calls.push(['push',options]);return {output:'done'};},pull:async(options)=>{calls.push(['pull',options]);return {output:'done'};}};
  const credentials=[{host:'github.com',username:'x-access-token',token:'tok'}];
  const seen=[];
  const exact=new Map();
  const webServer={register:route=>{exact.set(route.path,route);return ()=>exact.delete(route.path);}};
  installSidebarBridge({webServer,admit:()=>true,session:id=>id==='session-1'?live:undefined,files:()=>({}),git:()=>git,original:()=>undefined,rawRoutes:false,
    credentials:current=>{seen.push(current.workspace.name);return credentials;}});
  const post=async(method)=>{const res=response();await exact.get(`/sidebar/api/${method}`).handler(request(method,{sessionId:'session-1'}),res);return res;};
  assert.deepEqual((await post('git.push')).body,{ok:true,value:{ok:true}});
  assert.deepEqual((await post('git.pull')).body,{ok:true,value:{ok:true}});
  assert.deepEqual(calls.map(call=>call[0]),['push','pull']);
  assert.deepEqual(calls[0][1],{credentials},'what the host\'s profile allows, for the hosts it lists');
  assert.deepEqual(seen,['billing','billing'],'asked for the host workspace\'s own profile');
  // Without a profile credential configured: the reference is named and git is not run.
  const unset=new Map();
  const web2={register:route=>{unset.set(route.path,route);return ()=>unset.delete(route.path);}};
  installSidebarBridge({webServer:web2,admit:()=>true,session:()=>live,files:()=>({}),git:()=>git,original:()=>undefined,rawRoutes:false,
    credentials:()=>{throw Object.assign(new Error('the host\'s profile needs AGENT_STUDIO_GIT_TOKEN for git, which is not set'),{code:'credential-not-configured'});}});
  const res=response();await unset.get('/sidebar/api/git.push').handler(request('git.push',{sessionId:'session-1'}),res);
  assert.deepEqual([res.status,res.body.error.code],[400,'git-error']);assert.match(res.body.error.message,/AGENT_STUDIO_GIT_TOKEN/);
  assert.equal(calls.length,2,'git did not run');
  // git's own refusal is shown as git's.
  const refusing={push:async()=>{throw Object.assign(new Error('fatal: The current branch main has no upstream branch.'),{code:'git-failed'});}};
  const web3=new Map();
  installSidebarBridge({webServer:{register:route=>{web3.set(route.path,route);return ()=>{};}},admit:()=>true,session:()=>live,files:()=>({}),git:()=>refusing,original:()=>undefined,rawRoutes:false});
  const refused=response();await web3.get('/sidebar/api/git.push').handler(request('git.push',{sessionId:'session-1'}),refused);
  assert.deepEqual([refused.status,refused.body.error.code],[400,'git-error']);assert.match(refused.body.error.message,/no upstream branch/);
});

// ---- the real Sidebar in a real dsh, in a real browser

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
const SIDEBAR=process.env.AGENT_STUDIO_SIDEBAR ?? join(REPO,'.deps/sidebar/node_modules/dsh-better-sidebar');

function loadPlaywright() {
  const bases=[process.env.AGENT_STUDIO_PLAYWRIGHT && join(process.env.AGENT_STUDIO_PLAYWRIGHT,'x.js'),join(REPO,'.deps/browser/node_modules/x.js'),import.meta.url].filter(Boolean);
  for(const base of bases) {try {return createRequire(base)('playwright');} catch { /* next */ }}
  return undefined;
}
const playwright=loadPlaywright();
function reason() {
  if(!existsSync(join(SIDEBAR,'lib/index.js'))) return `dsh-better-sidebar not found at ${SIDEBAR}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(join(SDK,'node_modules/@deepseek-ai/dsh-web-app/package.json'))) return `dsh SDK not found at ${SDK}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(join(modules,'@deepseek-ai/dsh-ssh/lib/helper.js'))) return `dsh SSH packages not found in ${modules}; run scripts/ci/setup-deps.sh`;
  if(playwright===undefined) return 'Playwright not found; set AGENT_STUDIO_PLAYWRIGHT to a node_modules directory containing it';
  if(!existsSync(playwright.chromium.executablePath())) return 'Playwright has no Chromium installed; run `playwright install chromium`';
  if(!existsSync(fixturePath)) return `SSH host fixture not found at ${fixturePath}; run scripts/ci/ssh-host-fixture.sh`;
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8'));
  try {execFileSync(join(fixture.bin,'ssh'),[fixture.hosts[0].alias,'true'],{timeout:10000,stdio:'ignore'});}
  catch {return 'SSH host fixture is not reachable; restart scripts/ci/ssh-host-fixture.sh';}
  return false;
}
const skip=reason();

test('the real Sidebar shows a host workspace: the project\'s files and its Git changes, not the empty anchor',{skip,timeout:600000},async()=>{
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8')),host=fixture.hosts[0];
  process.env.PATH=`${fixture.bin}:${process.env.PATH}`;
  const base=mkdtempSync(join(tmpdir(),'agent-studio-sidebar-')),project=join(base,'billing');
  mkdirSync(join(project,'src'),{recursive:true});
  writeFileSync(join(project,'README.md'),'# billing\n');writeFileSync(join(project,'src/main.js'),'console.log(1)\n');
  const git=(...args)=>spawnSync('git',args,{cwd:project,env:{...process.env,GIT_AUTHOR_NAME:'T',GIT_AUTHOR_EMAIL:'t@example.test',GIT_COMMITTER_NAME:'T',GIT_COMMITTER_EMAIL:'t@example.test'}});
  git('init','-q','-b','main');git('config','user.name','Sidebar Test');git('config','user.email','sidebar@example.test');git('add','-A');git('commit','-qm','initial');
  const remote=join(base,'remote.git');mkdirSync(remote);spawnSync('git',['init','-q','--bare','-b','main'],{cwd:remote});
  git('remote','add','origin',remote);git('push','-q','-u','origin','main');
  writeFileSync(join(project,'src/main.js'),'console.log(2)\n');
  const dsh=await startDsh({root:mkdtempSync(join(tmpdir(),'agent-studio-sidebar-dsh-')),sdk:SDK,modules,env:{},
    extraPlugins:[{id:'better-sidebar',name:join(SIDEBAR,'lib/index.js'),config:{}}]});
  const browser=await playwright.chromium.launch();
  try {
    const registered=await dsh.rpc('host.register',{name:'sidebar-host',alias:host.alias,node:process.execPath,install_root:join(host.workspace,'..','helper')});
    const workspace=await dsh.rpc('workspace.create',{host_id:registered.host_id,root:project,name:'billing'});
    assert.equal(workspace.anchor_path.split('/').at(-1),'billing','the anchor folder is named after the workspace, so every label shows its name');
    const context=await browser.newContext({viewport:{width:1500,height:900}});
    const origin=new URL(dsh.origin);
    await context.addCookies(dsh.cookie.split('; ').map(pair=>{const [name,...rest]=pair.split('=');return {name,value:rest.join('='),domain:origin.hostname,path:'/'};}));
    const page=await context.newPage();
    const problems=[],calls=[];
    page.on('pageerror',error=>problems.push(error.message));
    page.on('request',request=>{if(request.url().includes('/sidebar/api/')) calls.push(request.url().split('/sidebar/api/')[1]);});
    await page.goto(`${dsh.origin}/`,{waitUntil:'networkidle',timeout:60000});
    await page.getByRole('button',{name:'Continue'}).click({timeout:15000}).catch(()=>{});
    await page.getByText('billing',{exact:true}).first().click({timeout:15000});
    await page.getByText('New Session',{exact:true}).last().click({timeout:15000});
    await page.getByRole('button',{name:'Open right sidebar'}).click({timeout:15000});

    // Files: the project's own entries, listed by the host in one request per level.
    await page.getByText('Browse the workspace tree',{exact:false}).first().click({timeout:15000});
    await page.getByText('README.md',{exact:true}).waitFor({timeout:30000});
    await page.getByText('src',{exact:true}).first().waitFor({timeout:10000});
    assert.equal(await page.getByText(/^ws-[0-9a-f]{8}-/).count(),0,'the anchor\'s internal name is nowhere on the page');
    await page.getByText('src',{exact:true}).first().click();
    await page.getByText('main.js',{exact:true}).waitFor({timeout:30000});
    // The tree follows the host by itself: a file made there appears, and goes when it is removed, with no refresh.
    // (The folders it has expanded are registered with the watch a moment after they are listed, and what happens before that is
    // what the listing already showed.)
    await new Promise(resolve=>setTimeout(resolve,3000));
    writeFileSync(join(project,'live.txt'),'x');
    await page.getByText('live.txt',{exact:true}).waitFor({timeout:20000});
    rmSync(join(project,'live.txt'));
    await page.getByText('live.txt',{exact:true}).waitFor({state:'detached',timeout:20000});

    // Git: the repository on the host, its changed file and its branch.
    await page.getByRole('button',{name:'New tab'}).first().click();
    await page.getByText('Git changes and this session',{exact:false}).first().click({timeout:15000});
    await page.getByText('main.js',{exact:true}).last().waitFor({timeout:30000});
    await page.getByText('main*',{exact:true}).waitFor({timeout:30000});
    assert.equal(await page.getByText('This directory is not a git repository').count(),0);
    // The commit graph reads the host's history, and the changed file carries its line counts.
    await page.getByText('initial',{exact:true}).waitFor({timeout:30000});
    await page.getByText('+1',{exact:true}).first().waitFor({timeout:10000});
    assert.equal(await page.getByText('is not available for host workspaces yet',{exact:false}).count(),0,'nothing in the Git tab is refused');

    // Stage, then commit, from the page; the repository on the host is what changes.
    const onHost=(...args)=>String(git(...args).stdout).trim();
    await page.getByRole('button',{name:'Stage',exact:true}).first().click({timeout:15000});
    await expectEventually(()=>onHost('diff','--cached','--name-only')==='src/main.js','the file is staged on the host');
    await page.getByRole('textbox',{name:/Message \(Ctrl\+Enter/}).fill('change main from the sidebar');
    await page.getByRole('button',{name:'Commit',exact:true}).click({timeout:15000});
    await expectEventually(()=>onHost('log','-1','--format=%s')==='change main from the sidebar','the commit is on the host');
    assert.equal(onHost('status','--porcelain'),'','and the working tree there is clean');
    await page.getByText('change main from the sidebar',{exact:true}).waitFor({timeout:30000});
    await page.getByText('src/main.js',{exact:true}).waitFor({state:'detached',timeout:30000}).catch(()=>{});
    assert.equal(await page.getByRole('button',{name:'Stage',exact:true}).count(),0,'nothing is left to stage');

    // Sync (the Sidebar's push after pull): the commit made above reaches the remote; a commit made elsewhere comes in.
    const atRemote=(...args)=>String(spawnSync('git',args,{cwd:remote}).stdout).trim();
    await page.locator('[data-repo-action="sync"]').first().waitFor({timeout:15000});
    await page.getByRole('button',{name:/Sync Changes:/}).click({timeout:30000});
    await expectEventually(()=>atRemote('log','-1','--format=%s','main')==='change main from the sidebar','the commit was pushed to the remote');
    const elsewhere=mkdtempSync(join(tmpdir(),'agent-studio-sidebar-other-'));
    const other=(...args)=>spawnSync('git',args,{cwd:elsewhere,env:{...process.env,GIT_AUTHOR_NAME:'O',GIT_AUTHOR_EMAIL:'o@example.test',GIT_COMMITTER_NAME:'O',GIT_COMMITTER_EMAIL:'o@example.test'}});
    other('clone','-q',remote,'.');writeFileSync(join(elsewhere,'remote.txt'),'from elsewhere\n');other('add','-A');other('commit','-q','-m','made elsewhere');other('push','-q','origin','main');
    git('fetch','-q'); // the host now knows it is one behind
    await page.getByRole('button',{name:/Sync Changes:/}).click({timeout:30000});
    await expectEventually(()=>onHost('log','-1','--format=%s')==='made elsewhere' && existsSync(join(project,'remote.txt')) && readFileSync(join(project,'remote.txt'),'utf8')==='from elsewhere\n','the commit made elsewhere was pulled into the host\'s working tree');
    assert.equal(onHost('status','--porcelain'),'','and nothing was left half-merged');
    rmSync(elsewhere,{recursive:true,force:true});
    // Files: open and edit a document, search, preview an image and upload a file; the host's files are what change.
    await page.getByRole('tab',{name:/Files/}).first().click();
    await page.getByText('README.md',{exact:true}).first().click();
    const edit=page.getByRole('tablist').getByRole('tab',{name:'Edit',exact:true});
    await edit.click({timeout:15000});
    await edit.and(page.locator('[aria-selected="true"]')).waitFor({timeout:15000});
    assert.equal(await edit.getAttribute('aria-selected'),'true');
    await page.locator('.cm-content[contenteditable=true]:visible').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('edited from the sidebar');
    await page.getByRole('button',{name:'Save',exact:true}).click();
    await expectEventually(()=>readFileSync(join(project,'README.md'),'utf8').endsWith('edited from the sidebar'),'the saved document is on the host');

    await page.getByRole('tab',{name:/Files/}).first().click();
    await page.getByPlaceholder(/Search files by name/).fill('main.js');
    await page.getByText(join(project,'src/main.js'),{exact:true}).waitFor({timeout:30000});
    assert.equal(await page.getByText(/state\/anchors/).count(),0,'results show the host\'s paths, not the central directory behind the workspace');
    await page.getByPlaceholder(/Search files by name/).fill('');

    writeFileSync(join(project,'pic.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==','base64'));
    await page.getByRole('button',{name:'Refresh',exact:true}).first().click();
    await page.getByText('pic.png',{exact:true}).first().click({timeout:30000});
    await expectEventually(async()=>(await page.$$eval('img',images=>images.filter(image=>image.naturalWidth>0).length))>0,'the image\'s bytes arrived from the host and decode');

    await page.getByRole('tab',{name:/Files/}).first().click();
    const chooser=page.waitForEvent('filechooser',{timeout:15000});
    await page.getByRole('button',{name:'Upload files'}).first().click();
    await (await chooser).setFiles({name:'uploaded.txt',mimeType:'text/plain',buffer:Buffer.from('from the browser\n')});
    await expectEventually(()=>existsSync(join(project,'uploaded.txt')) && readFileSync(join(project,'uploaded.txt'),'utf8')==='from the browser\n','the uploaded file is on the host');
    assert.ok(calls.includes('git.status') && calls.includes('git.repositories') && calls.some(call=>call.startsWith('fs.trees')),`the page asked the Sidebar's routes (${[...new Set(calls)].join(', ')})`);
    assert.deepEqual(problems,[],'the page raised no errors');
  } finally {
    await browser.close();
    for(const workspace of await dsh.rpc('workspace.list',{})) await dsh.rpc('workspace.remove',{workspace_id:workspace.workspace_id}).catch(()=>{});
    for(const entry of await dsh.rpc('host.list',{})) await dsh.rpc('host.remove',{host_id:entry.host_id}).catch(()=>{});
    await dsh.stop();
    rmSync(base,{recursive:true,force:true});
  }
});

/**
 * A real dsh with the Sidebar and the test plugin that appends session events, a workspace on the SSH host holding `files`, and a
 * page with a session open in it and the Sidebar's file tree showing. `work` gets what it needs to look at and change things.
 *
 * Note for what a test can prove: the fixture's "host" is this machine, so a host path also exists for dsh itself, and the
 * Sidebar's own routes would answer for it from the local disk. Only the session's own directory (the anchor, empty on this side)
 * tells the bridge from the Sidebar: the bridge understands it, the Sidebar's own routes do not.
 */
async function withHostSession({name,files},work) {
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8')),host=fixture.hosts[0];
  process.env.PATH=`${fixture.bin}:${process.env.PATH}`;
  const base=mkdtempSync(join(tmpdir(),`agent-studio-sidebar-${name}-`)),project=join(base,name);
  mkdirSync(project,{recursive:true});
  for(const [path,content] of Object.entries(files)) {mkdirSync(dirname(join(project,path)),{recursive:true});writeFileSync(join(project,path),content);}
  const dsh=await startDsh({root:mkdtempSync(join(tmpdir(),`agent-studio-sidebar-${name}-dsh-`)),sdk:SDK,modules,env:{},
    extraPlugins:[{id:'better-sidebar',name:join(SIDEBAR,'lib/index.js'),config:{}},
      {id:'test-session-events',name:join(REPO,'scripts/dev/session-events.plugin.mjs'),config:{}}]});
  const browser=await playwright.chromium.launch();
  try {
    const registered=await dsh.rpc('host.register',{name:`${name}-host`,alias:host.alias,node:process.execPath,install_root:join(host.workspace,'..','helper')});
    const workspace=await dsh.rpc('workspace.create',{host_id:registered.host_id,root:project,name});
    const context=await browser.newContext({viewport:{width:1500,height:900}});
    const origin=new URL(dsh.origin);
    await context.addCookies(dsh.cookie.split('; ').map(pair=>{const [key,...rest]=pair.split('=');return {name:key,value:rest.join('='),domain:origin.hostname,path:'/'};}));
    const page=await context.newPage();
    let sessionId;
    page.on('request',request=>{
      if(!request.url().includes('/sidebar/api/') || request.method()!=='POST') return;
      try {const id=request.postDataJSON()?.sessionId;if(typeof id==='string' && id!=='') sessionId=id;} catch { /* not JSON */ }
    });
    await page.goto(`${dsh.origin}/`,{waitUntil:'networkidle',timeout:60000});
    await page.getByRole('button',{name:'Continue'}).click({timeout:15000}).catch(()=>{});
    await page.getByText(name,{exact:true}).first().click({timeout:15000});
    await page.getByText('New Session',{exact:true}).last().click({timeout:15000});
    await page.getByRole('button',{name:'Open right sidebar'}).click({timeout:15000});
    await page.getByText('Browse the workspace tree',{exact:false}).first().click({timeout:15000});
    await expectEventually(()=>sessionId!==undefined,'the page told us which session it is');
    await work({dsh,page,project,workspace,sessionId:()=>sessionId});
  } finally {
    await browser.close();
    for(const entry of await dsh.rpc('workspace.list',{})) await dsh.rpc('workspace.remove',{workspace_id:entry.workspace_id}).catch(()=>{});
    for(const entry of await dsh.rpc('host.list',{})) await dsh.rpc('host.remove',{host_id:entry.host_id}).catch(()=>{});
    await dsh.stop();
    rmSync(base,{recursive:true,force:true});
  }
}

test('a file open in the Sidebar reloads when the model\'s file tools change it, however the model spelled the path',{skip,timeout:600000},async()=>{
  await withHostSession({name:'notes',files:{'note.txt':'version one\n'}},async({dsh,page,project,workspace,sessionId})=>{
    await page.getByText('note.txt',{exact:true}).first().click({timeout:30000});
    await page.getByText('version one',{exact:false}).first().waitFor({timeout:30000});
    // The open file starts watching the session's tool events; what was there before is not a change. Let that first look finish.
    await new Promise(resolve=>setTimeout(resolve,6000));

    // What a model's write tool leaves in the log: the call, then its result. The bytes changed on the host first, as the tool did.
    let calls=0;
    const modelWrites=async(spelledAs,content)=>{
      writeFileSync(join(project,'note.txt'),content);
      const callId=`ops-call-${++calls}`;
      const reply=await (await fetch(`${dsh.origin}/agent-studio-test/session-events`,{method:'POST',headers:{'content-type':'application/json',cookie:dsh.cookie,origin:dsh.origin},
        body:JSON.stringify({sessionId:sessionId(),events:[
          {type:'tool/call',data:{callId,name:'write',arguments:JSON.stringify({file_path:spelledAs,content})}},
          {type:'tool/result',surfaceOp:'append',data:{message:{source:{callId},content:[{type:'text',text:'wrote the file'}],isError:false}}}]})})).json();
      assert.equal(reply.ok,true,JSON.stringify(reply));
    };
    const seen=async(text,message)=>page.getByText(text,{exact:false}).first().waitFor({timeout:20000}).then(()=>true,()=>false).then(shown=>assert.ok(shown,message));
    await modelWrites(join(project,'note.txt'),'version two (the host path)\n');
    await seen('version two','the open file reloaded after a write spelled with the host path');
    await modelWrites('note.txt','version three (relative)\n');
    await seen('version three','the open file reloaded after a write spelled relative to the workspace');
    // A model running inside dsh sees the session's own directory, so that is how it writes the path.
    await modelWrites(join(workspace.anchor_path,'note.txt'),'version four (the session directory)\n');
    await seen('version four','the open file reloaded after a write spelled with the session directory');
  });
});

const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==','base64');

test('the raw routes (file bytes, a page, save, upload) reach the host when the path is the session\'s own directory, which only the bridge understands',{skip,timeout:600000},async()=>{
  await withHostSession({name:'site',files:{
    'page.html':'<!doctype html><link rel="stylesheet" href="style.css"><h1>hello from the host</h1>\n','style.css':'h1{color:rgb(200,0,0)}\n','pic.png':PNG,'note.txt':'before\n'}},
  async({page,project,workspace,sessionId})=>{
    const sid=sessionId(),anchor=workspace.anchor_path;
    const encoded=path=>path.split('/').map(encodeURIComponent).join('/');
    const ask=(url,init)=>page.evaluate(async([target,options])=>{
      const response=await fetch(target,options===undefined?undefined:{method:options.method,headers:options.headers,body:options.body===undefined?undefined:new Uint8Array(options.body)});
      const bytes=new Uint8Array(await response.arrayBuffer());
      return {status:response.status,type:response.headers.get('content-type'),csp:response.headers.get('content-security-policy'),range:response.headers.get('content-range'),bytes:Array.from(bytes)};
    },[url,init]);
    const text=reply=>Buffer.from(reply.bytes).toString('utf8');

    const picture=await ask(`/sidebar/file?sessionId=${sid}&path=${encodeURIComponent(`${anchor}/pic.png`)}`);
    assert.deepEqual([picture.status,picture.type],[200,'image/png'],text(picture));
    assert.ok(Buffer.from(picture.bytes).equals(PNG),'the host\'s bytes');
    const head=await ask(`/sidebar/file?sessionId=${sid}&path=${encodeURIComponent(`${anchor}/pic.png`)}`,{method:'GET',headers:{range:'bytes=0-3'}});
    assert.deepEqual([head.status,head.range,Buffer.from(head.bytes).toString('hex')],[206,`bytes 0-3/${PNG.length}`,'89504e47'],'a range');

    const page_=await ask(`/sidebar/html/${encodeURIComponent(sid)}${encoded(anchor)}/page.html`);
    assert.deepEqual([page_.status,page_.type],[200,'text/html; charset=utf-8'],text(page_));
    assert.match(page_.csp,/^sandbox /,'a page from a host never gets the application\'s origin');
    assert.match(text(page_),/hello from the host/);
    const sheet=await ask(`/sidebar/html/${encodeURIComponent(sid)}${encoded(anchor)}/style.css`);
    assert.deepEqual([sheet.status,sheet.type],[200,'text/css; charset=utf-8'],'what the page loads next to it');

    const saved=await ask(`/sidebar/write?sessionId=${sid}&path=${encodeURIComponent(`${anchor}/note.txt`)}`,{method:'POST',headers:{'content-type':'text/plain'},body:Array.from(Buffer.from('saved through the session directory\n'))});
    assert.equal(saved.status,200,text(saved));
    assert.equal(readFileSync(join(project,'note.txt'),'utf8'),'saved through the session directory\n','the document is on the host');
    assert.equal(existsSync(join(anchor,'note.txt')),false,'and nothing was written into the directory on this side');

    const payload=Buffer.from('uploaded through the session directory');
    const uploaded=await ask(`/sidebar/upload?sessionId=${sid}&dir=${encodeURIComponent(anchor)}&relativePath=${encodeURIComponent('up/new.bin')}`,{method:'POST',headers:{'content-type':'application/octet-stream'},body:Array.from(payload)});
    assert.equal(uploaded.status,200,text(uploaded));
    assert.ok(readFileSync(join(project,'up/new.bin')).equals(payload),'the uploaded file is on the host');
    assert.equal(existsSync(join(anchor,'up')),false,'and nothing was made on this side');

    // The viewer itself: the page renders. (What a page loads next to itself — a style sheet, an image — is not asked for with the
    // cookie from inside the viewer's sandbox, and the Sidebar's own routes refuse such a request the same way: checked, they answer
    // 403. Above, the same style sheet is served correctly to a request that carries the cookie.)
    await page.getByText('page.html',{exact:true}).first().click({timeout:30000});
    await page.frameLocator('iframe[src*="/sidebar/html/"]').getByText('hello from the host').waitFor({timeout:30000});
  });
});

async function expectEventually(check,message,timeoutMs=30000) {
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline) {if(await check()) return;await new Promise(resolve=>setTimeout(resolve,150));}
  assert.fail(message);
}

// ---- the raw routes (save, upload, file bytes) and the wrapping that puts them in front of the Sidebar's own

import {byteRange,decodeHtmlPath,installRawRoutes,interceptRoutes,mediaTypeOf} from '../../packages/dsh-agent-studio/sidebar/raw-routes.mjs';

function rawRequest(url,{method='POST',body=[],headers={}}={}) {
  const chunks=body.map(piece=>Buffer.isBuffer(piece)?piece:Buffer.from(piece));
  let read=false;
  return {url,method,headers,get consumed() {return read;},[Symbol.asyncIterator]:async function*(){read=true;for(const chunk of chunks) yield chunk;}};
}
function rawResponse() {
  const out={status:undefined,headers:undefined,chunks:[],ended:false,headersSent:false,
    writeHead(status,headers){out.status=status;out.headers=headers;out.headersSent=true;},
    write(bytes){out.chunks.push(Buffer.from(bytes));return true;},
    end(text){if(text!==undefined) out.chunks.push(Buffer.from(text));out.ended=true;},
    once(){},destroy(){out.destroyed=true;},
    get text(){return Buffer.concat(out.chunks).toString('utf8');},
    get json(){return JSON.parse(Buffer.concat(out.chunks).toString('utf8'));},
  };
  return out;
}
/**
 * A web server with the Sidebar's raw routes registered the way the Sidebar registers them (`/sidebar/write`, `/sidebar/upload`
 * and `/sidebar/archive` exact, `/sidebar/file` and `/sidebar/html` prefix), and the bridge's raw routes installed over it.
 */
function rawHarness({files={},admit=()=>true,session=id=>id==='session-1'?live:undefined,before=true}={}) {
  const exact=new Map(),prefixes=new Map();
  const webServer={exact,prefixes,register(route) {
    const table=route.kind==='prefix'?prefixes:exact;
    if(table.has(route.path)) throw new Error(`duplicate ${route.path}`);
    table.set(route.path,route);return ()=>table.delete(route.path);
  }};
  const calls=[];
  const original=name=>async(req,res)=>{calls.push(name);res.writeHead(200,{});res.end(`the Sidebar's own ${name}`);};
  const register=()=>{for(const [path,kind] of [['/sidebar/write','exact'],['/sidebar/upload','exact'],['/sidebar/archive','exact'],['/sidebar/file','prefix'],['/sidebar/html','prefix']]) webServer.register({kind,path,handler:original(path)});};
  if(before) register();
  const dispose=installRawRoutes({webServer,admit,session,files:()=>files});
  if(!before) register();
  const handle=(path,req)=>{const res=rawResponse();return Promise.resolve((exact.get(path) ?? prefixes.get(path)).handler(req,res)).then(()=>res);};
  return {webServer,exact,prefixes,calls,dispose,handle};
}
const sid='sessionId=session-1';

test('wrapping: routes registered before and after are wrapped once, untouched ones are left alone, and everything is put back',async()=>{
  for(const before of [true,false]) {
    const h=rawHarness({before});
    const own=await h.handle('/sidebar/archive',rawRequest(`/sidebar/archive?${sid}`,{method:'GET'}));
    assert.equal(own.text,"the Sidebar's own /sidebar/archive",'a route that is not ours is not touched');
    const local=await h.handle('/sidebar/file',rawRequest('/sidebar/file?sessionId=other&path=x',{method:'GET'}));
    assert.equal(local.text,"the Sidebar's own /sidebar/file");
    const localPage=await h.handle('/sidebar/html',rawRequest('/sidebar/html/other/home/me/index.html',{method:'GET'}));
    assert.equal(localPage.text,"the Sidebar's own /sidebar/html");assert.deepEqual(h.calls,['/sidebar/archive','/sidebar/file','/sidebar/html']);
    h.dispose();
    assert.equal(Object.hasOwn(h.webServer,'register'),false,'the web server\'s own register is back');
    for(const path of ['/sidebar/write','/sidebar/file','/sidebar/html']) {
      const restored=await h.handle(path,rawRequest(path==='/sidebar/html'?`/sidebar/html/session-1${HOST}/a.html`:`${path}?${sid}&path=a`,{method:path==='/sidebar/write'?'POST':'GET',body:['x']}));
      assert.equal(restored.text,`the Sidebar's own ${path}`,`the original handler of ${path} is back`);
    }
  }
  // A route record that cannot be changed is left alone, and said so.
  const exact=new Map([['/sidebar/write',Object.freeze({kind:'exact',path:'/sidebar/write',handler:()=>{}})]]);
  const logged=[];
  const dispose=interceptRoutes({exact,register(){}},new Map([['/sidebar/write',original=>original]]),(...args)=>logged.push(args));
  assert.equal(logged[0][0],'wrap-failed');dispose();
  // The prefix routes are wrapped too (the Sidebar registers its file and HTML routes that way), whatever else is in the table.
  const prefixes=new Map([['/sidebar/file',{kind:'prefix',path:'/sidebar/file',handler:()=>'original'}],['/sidebar/other',{kind:'prefix',path:'/sidebar/other',handler:()=>'untouched'}],
    ['/sidebar/odd',{kind:'regex',path:'/sidebar/odd',handler:()=>'untouched'}]]);
  const undo=interceptRoutes({prefixes,register(){}},new Map([['/sidebar/file',original=>()=>`wrapped ${original()}`],['/sidebar/odd',()=>()=>'wrapped']]));
  assert.deepEqual([...prefixes.values()].map(route=>route.handler()),['wrapped original','untouched','untouched']);
  undo();assert.equal(prefixes.get('/sidebar/file').handler(),'original');
});

test('the HTML viewer\'s pages: the host\'s bytes under the Sidebar\'s own headers; what is not ours goes to the Sidebar',async()=>{
  assert.deepEqual(decodeHtmlPath('/sidebar/html/session-1/home/me/my%20site/index.html'),{sessionId:'session-1',path:'/home/me/my site/index.html'});
  for(const odd of ['/sidebar/file/x','/sidebar/html/','/sidebar/html/session-1','/sidebar/html/session-1/','/sidebar/html/session-1/a//b','/sidebar/html/%E0%A4%A/x']) assert.equal(decodeHtmlPath(odd),undefined,odd);
  const content=Buffer.from('<h1>hello</h1>\n');
  const gone=Object.assign(new Error('not found'),{code:'not-found'});
  const files={
    operate:async operation=>{
      if(operation.op!=='stat') throw new Error('unexpected');
      if(operation.path==='gone.html') throw gone;
      return operation.path==='dir'?{isFile:false,size:0}:{isFile:true,size:content.length};
    },
    download:async({offset,length})=>({data:content.subarray(offset,offset+length).toString('base64'),version:{v:1},length:content.length}),
  };
  const h=rawHarness({files});
  const url=(root,path)=>`/sidebar/html/session-1${root}/${path}`.split('/').map(part=>/^[A-Za-z0-9._~-]*$/.test(part)?part:encodeURIComponent(part)).join('/');
  const page=await h.handle('/sidebar/html',rawRequest(url(HOST,'src/index.html'),{method:'GET'}));
  assert.equal(page.status,200);
  assert.deepEqual(page.headers,{'content-type':'text/html; charset=utf-8','cache-control':'no-cache','x-content-type-options':'nosniff','referrer-policy':'no-referrer',
    'content-security-policy':"sandbox allow-scripts allow-popups allow-downloads allow-modals; object-src 'none'",'content-length':String(content.length)});
  assert.equal(page.text,'<h1>hello</h1>\n');
  // The session's own directory names the same file, and a page's neighbours (style sheets, images) are served the same way.
  assert.equal((await h.handle('/sidebar/html',rawRequest(url(ANCHOR,'src/index.html'),{method:'GET'}))).text,'<h1>hello</h1>\n');
  const sheet=await h.handle('/sidebar/html',rawRequest(url(HOST,'src/style.css'),{method:'GET'}));
  assert.deepEqual([sheet.status,sheet.headers['content-type'],sheet.headers['content-security-policy']?.startsWith('sandbox')],[200,'text/css; charset=utf-8',true]);
  // Refusals.
  for(const [request,status,code] of [
    [rawRequest(url(HOST,'../../etc/passwd'),{method:'GET'}),400,'bad-request'],
    [rawRequest(`/sidebar/html/session-1${HOST}/%2e%2e/%2e%2e/etc/passwd`,{method:'GET'}),400,'bad-request'],
    [rawRequest(url('/etc','passwd'),{method:'GET'}),400,'bad-request'],
    [rawRequest(url(HOST,'dir'),{method:'GET'}),400,'fs-error'],
    [rawRequest(url(HOST,'gone.html'),{method:'GET'}),404,'not-found'],
    [rawRequest(url(HOST,'src/index.html'),{method:'POST'}),405,'method-error'],
  ]) {
    const refused=await h.handle('/sidebar/html',request);
    assert.deepEqual([refused.status,refused.json.error.code],[status,code],request.url);
  }
  assert.equal((await rawHarness({files,admit:()=>false}).handle('/sidebar/html',rawRequest(url(HOST,'src/index.html'),{method:'GET'}))).status,403);
  // A session that is not in a host workspace, or a path the Sidebar itself would refuse, is the Sidebar's.
  for(const other of ['/sidebar/html/session-local/home/me/index.html','/sidebar/html/session-1','/sidebar/html/%E0%A4%A/x']) {
    assert.equal((await h.handle('/sidebar/html',rawRequest(other,{method:'GET'}))).text,"the Sidebar's own /sidebar/html",other);
  }
});

test('save: a host session\'s document goes to the host with its baseline; a local session reaches the Sidebar untouched',async()=>{
  const seen=[];
  const files={operate:async(operation,options)=>{seen.push([operation,options.input?.toString('utf8')]);return {mtimeMs:42};}};
  const h=rawHarness({files});
  const saved=await h.handle('/sidebar/write',rawRequest(`/sidebar/write?${sid}&path=${encodeURIComponent(`${ANCHOR}/src/a.js`)}&expectedMtimeMs=7`,{body:['let ','a\n']}));
  assert.deepEqual(saved.json,{ok:true,value:{ok:true,mtimeMs:42}});
  assert.deepEqual(seen,[[{op:'write',path:'src/a.js',maxBytes:8*1024*1024,expectedMtimeMs:7},'let a\n']]);
  await h.handle('/sidebar/write',rawRequest(`/sidebar/write?${sid}&path=n.txt`,{body:['x']}));
  assert.equal('expectedMtimeMs' in seen[1][0],false,'no baseline: a new file');
  const local=rawRequest('/sidebar/write?sessionId=local&path=a',{body:['x']});
  assert.equal((await h.handle('/sidebar/write',local)).text,"the Sidebar's own /sidebar/write");
  assert.equal(local.consumed,false,'the body was never read for a session that is not ours');
  // Refusals.
  assert.equal((await h.handle('/sidebar/write',rawRequest(`/sidebar/write?${sid}&path=a`,{method:'GET'}))).status,405);
  assert.equal((await h.handle('/sidebar/write',rawRequest(`/sidebar/write?${sid}`))).status,400,'a path is required');
  assert.equal((await h.handle('/sidebar/write',rawRequest(`/sidebar/write?${sid}&path=/etc/passwd`))).status,400);
  assert.equal((await rawHarness({files,admit:()=>false}).handle('/sidebar/write',rawRequest(`/sidebar/write?${sid}&path=a`))).status,403);
  const conflict=await rawHarness({files:{operate:async()=>{throw Object.assign(new Error('the file changed on the host since it was opened'),{code:'fs-conflict'});}}}).handle('/sidebar/write',rawRequest(`/sidebar/write?${sid}&path=a&expectedMtimeMs=1`,{body:['x']}));
  assert.deepEqual([conflict.status,conflict.json.error.code],[409,'fs-conflict']);
  const big=await h.handle('/sidebar/write',rawRequest(`/sidebar/write?${sid}&path=a`,{body:[Buffer.alloc(8*1024*1024+1)]}));
  assert.deepEqual([big.status,big.json.error.code],[413,'too-large']);
});

test('upload: streamed in windows to a host program, folders made as needed, nothing published when it fails',async()=>{
  const log=[];
  const files={
    operate:async operation=>{log.push(['operate',operation]);if(operation.name==='exists') throw Object.assign(new Error('exists'),{code:'fs-conflict'});return {path:operation.name};},
    openUpload:async request=>{
      log.push(['open',request]);
      return {writes:[],async write(offset,bytes){this.writes.push([offset,bytes.length]);log.push(['write',offset,bytes.length]);},async finish(){log.push(['finish']);return {size:3*512*1024+5};},abort(){log.push(['abort']);}};
    },
  };
  const h=rawHarness({files});
  const big=Buffer.alloc(3*512*1024+5,1);
  const res=await h.handle('/sidebar/upload',rawRequest(`/sidebar/upload?${sid}&dir=${encodeURIComponent(`${ANCHOR}/up`)}&relativePath=${encodeURIComponent('exists/sub/file.bin')}`,{body:[big.subarray(0,700000),big.subarray(700000)],headers:{'content-length':String(big.length)}}));
  assert.deepEqual(res.json,{ok:true,value:{path:`${HOST}/up/exists/sub/file.bin`,size:big.length}});
  assert.deepEqual(log.filter(entry=>entry[0]==='operate').map(entry=>[entry[1].op,entry[1].path,entry[1].name]),[['mkdir','up','exists'],['mkdir','up/exists','sub']],'an existing folder is fine');
  assert.deepEqual(log.find(entry=>entry[0]==='open')[1],{path:'up/exists/sub',name:'file.bin',size:big.length,overwrite:false});
  const writes=log.filter(entry=>entry[0]==='write');
  assert.ok(writes.every(entry=>entry[2]<=512*1024),'no window is larger than the program accepts');
  assert.deepEqual(writes.map(entry=>entry[1]),writes.map((_,index)=>writes.slice(0,index).reduce((sum,entry)=>sum+entry[2],0)),'in order, each where the last ended');
  assert.equal(writes.reduce((sum,entry)=>sum+entry[2],0),big.length);
  // Refusals before anything is opened.
  for(const [query,headers,status] of [['relativePath=a%2F..%2Fb',{'content-length':'1'},400],['relativePath=ok.txt',{},400],['dir=x',{'content-length':'1'},400]]) {
    const refusedUpload=await h.handle('/sidebar/upload',rawRequest(`/sidebar/upload?${sid}&${query.includes('dir=')?'':`dir=${encodeURIComponent(ANCHOR)}&`}${query}`,{body:['x'],headers}));
    assert.equal(refusedUpload.status,status,query);
  }
  // A failure mid-way aborts the program, so nothing is published.
  log.length=0;
  const failing={operate:async()=>({}),openUpload:async()=>({write:async()=>{throw Object.assign(new Error('no space'),{code:'no-space'});},finish:async()=>({}),abort(){log.push(['abort']);}})};
  const broken=await rawHarness({files:failing}).handle('/sidebar/upload',rawRequest(`/sidebar/upload?${sid}&dir=${encodeURIComponent(ANCHOR)}&relativePath=a.txt`,{body:['abc'],headers:{'content-length':'3'}}));
  assert.deepEqual([broken.status,broken.json.error.code],[400,'fs-error']);assert.deepEqual(log,[['abort']]);
});

test('file bytes: windows from the host, ranges, media types, downloads, and a clear refusal for a folder',async()=>{
  const content=Buffer.from('0123456789'.repeat(60000));  // 600000 bytes: more than one window
  const asked=[];
  const files={
    operate:async operation=>{if(operation.op!=='stat') throw new Error('unexpected');return operation.path==='dir'?{isFile:false,size:0}:operation.path==='empty.txt'?{isFile:true,size:0}:{isFile:true,size:content.length};},
    download:async({path,offset,length,version})=>{asked.push([offset,length,version]);const bytes=content.subarray(offset,offset+length);return {data:bytes.toString('base64'),version:{v:1},length:bytes.length};},
  };
  const h=rawHarness({files});
  const whole=await h.handle('/sidebar/file',rawRequest(`/sidebar/file?${sid}&path=${encodeURIComponent(`${ANCHOR}/pic.png`)}`,{method:'GET'}));
  assert.deepEqual([whole.status,whole.headers['content-type'],whole.headers['content-length'],whole.headers['accept-ranges']],[200,'image/png',String(content.length),'bytes']);
  assert.ok(Buffer.concat(whole.chunks).equals(content),'every byte, in order');
  assert.deepEqual(asked.map(entry=>entry[0]),[0,512*1024]);assert.deepEqual(asked[1][2],{v:1},'the version of the first window pins the rest');
  asked.length=0;
  const part=await h.handle('/sidebar/file',rawRequest(`/sidebar/file?${sid}&path=a.txt`,{method:'GET',headers:{range:'bytes=10-19'}}));
  assert.deepEqual([part.status,part.headers['content-range'],part.headers['content-length'],part.text],[206,`bytes 10-19/${content.length}`,'10','0123456789']);
  assert.deepEqual(asked.map(entry=>[entry[0],entry[1]]),[[10,10]],'only the window asked for');
  assert.equal((await h.handle('/sidebar/file',rawRequest(`/sidebar/file?${sid}&path=a.txt`,{method:'GET',headers:{range:`bytes=${content.length}-`}}))).status,416);
  const download=await h.handle('/sidebar/file',rawRequest(`/sidebar/file?${sid}&path=${encodeURIComponent('my doc.txt')}&download=1`,{method:'GET',headers:{range:'bytes=0-0'}}));
  assert.match(download.headers['content-disposition'],/^attachment; filename\*=UTF-8''my%20doc\.txt$/);
  const page=await h.handle('/sidebar/file',rawRequest(`/sidebar/file?${sid}&path=index.html`,{method:'GET',headers:{range:'bytes=0-0'}}));
  assert.match(page.headers['content-security-policy'],/^sandbox/,'a page from a host is never given the application\'s origin');
  const empty=await h.handle('/sidebar/file',rawRequest(`/sidebar/file?${sid}&path=empty.txt`,{method:'GET'}));
  assert.deepEqual([empty.status,empty.headers['content-length'],empty.ended],[200,'0',true]);
  const folder=await h.handle('/sidebar/file',rawRequest(`/sidebar/file?${sid}&path=dir`,{method:'GET'}));
  assert.deepEqual([folder.status,folder.json.error.code],[400,'fs-error']);
  assert.equal((await h.handle('/sidebar/file',rawRequest(`/sidebar/file?${sid}&path=a`,{method:'POST'}))).status,405);
});

test('byte ranges and media types',()=>{
  assert.deepEqual(byteRange('bytes=0-9',100),{start:0,end:9});
  assert.deepEqual(byteRange('bytes=90-',100),{start:90,end:99});
  assert.deepEqual(byteRange('bytes=-10',100),{start:90,end:99},'the last ten bytes');
  assert.deepEqual(byteRange('bytes=5-500',100),{start:5,end:99});
  for(const bad of ['bytes=100-','bytes=-0','bytes=9-2']) assert.equal(byteRange(bad,100),'unsatisfiable',bad);
  for(const none of [undefined,'','items=0-1','bytes=a-b','bytes=-','bytes=0-1,5-6']) assert.equal(byteRange(none,100),undefined,String(none));
  assert.deepEqual(['a.PNG','b.md','c.unknown','d','e.svg'].map(mediaTypeOf),['image/png','text/markdown; charset=utf-8','application/octet-stream','application/octet-stream','image/svg+xml']);
});

test('file API: reads, search, rename, create and remove answer in the client\'s paths and codes',async()=>{
  const seen=[];
  const files={operate:async(operation)=>{seen.push(operation);
    if(operation.op==='read') return {kind:'text',content:'hi',size:2,mtimeMs:5};
    if(operation.op==='search') return {matches:['src/a.js','src'],dirs:['src'],truncated:false};
    if(operation.op==='rename'||operation.op==='mkdir'||operation.op==='createFile'||operation.op==='remove') return {path:operation.op==='rename'?'src/renamed.js':operation.path===''?operation.name:`${operation.path}/${operation.name ?? ''}`.replace(/\/$/,'')};
    return {};}};
  const h=harness({files});
  const id='session-1';
  assert.deepEqual((await call(h,'fs.read',{sessionId:id,path:`${ANCHOR}/a.txt`})).body.value,{kind:'text',content:'hi',size:2,mtimeMs:5});
  assert.deepEqual(seen[0],{op:'read',path:'a.txt',maxEditable:5*1024*1024,head:4096,lineProbe:64*1024,maxLine:20000});
  await call(h,'fs.readPage',{sessionId:id,path:'big.log',offset:300});
  assert.deepEqual(seen[1],{op:'readPage',path:'big.log',offset:300,pageBytes:128*1024});
  assert.equal((await call(h,'fs.read',{sessionId:id,path:''})).status,400,'a path is required');
  const found=(await call(h,'fs.search',{sessionId:id,query:'a',exclude:['**/node_modules','.git','build/out']})).body.value;
  assert.deepEqual(found,{matches:[`${HOST}/src/a.js`,`${HOST}/src`],dirs:[`${HOST}/src`],truncated:false},'results are the host\'s paths');
  assert.deepEqual(seen.at(-1).exclude,{names:['^node_modules$','^\\.git$'],paths:['^build\\/out$']});
  await call(h,'fs.search',{sessionId:id,query:`${HOST}/src`});assert.equal(seen.at(-1).query,'src/','a query naming a place in the workspace searches by path below it');
  await call(h,'fs.search',{sessionId:id,query:`${ANCHOR}/src`});assert.equal(seen.at(-1).query,'src/');
  assert.deepEqual((await call(h,'fs.search',{sessionId:id,query:'/etc'})).body.value,{matches:[],dirs:[],truncated:false});
  assert.deepEqual((await call(h,'fs.rename',{sessionId:id,path:`${HOST}/src/a.js`,name:'renamed.js'})).body.value,{path:`${HOST}/src/renamed.js`});
  assert.deepEqual((await call(h,'fs.mkdir',{sessionId:id,path:`${ANCHOR}/src`,name:'made'})).body.value,{path:`${HOST}/src/made`});
  await call(h,'fs.createFile',{sessionId:id,path:ANCHOR,name:'new.txt'});assert.deepEqual(seen.at(-1),{op:'createFile',path:'',name:'new.txt'},'the root row is the workspace root');
  assert.deepEqual((await call(h,'fs.remove',{sessionId:id,path:`${HOST}/old`})).body.value,{path:`${HOST}/old`});
  // The host program's refusals keep the Sidebar's codes.
  for(const [code,status,wire] of [['fs-conflict',409,'fs-conflict'],['not-found',404,'not-found'],['fs-directory',400,'fs-directory'],['outside-workspace',400,'bad-request'],['permission-denied',400,'fs-error'],['too-large',413,'too-large']]) {
    const res=await call(harness({files:{operate:async()=>{throw Object.assign(new Error(`host said ${code}`),{code});}}}),'fs.read',{sessionId:id,path:'a'});
    assert.deepEqual([res.status,res.body.error.code],[status,wire],code);
  }
  assert.equal(SESSION_METHODS.includes('archive.build'),true);
});
