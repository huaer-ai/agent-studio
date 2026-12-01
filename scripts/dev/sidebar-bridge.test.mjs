// The Sidebar (dsh-better-sidebar) on host workspaces: the routes that answer from the host (sidebar/bridge.mjs).
// Unit tests with fakes pin the wire shapes, the refusals and the hand-over to the Sidebar's own handler for local
// sessions; the browser test runs the REAL Sidebar in a real dsh against a real SSH host and looks at what the page shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {execFileSync,spawnSync} from 'node:child_process';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';
import {HANDLERS,SESSION_METHODS,compileExclude,installSidebarBridge,relativeToWorkspace,statusEntry} from '../../packages/dsh-agent-studio/sidebar/bridge.mjs';

// ---- fakes

const ANCHOR='/central/anchors/ws-1/billing';
const workspace={name:'billing',anchor_path:ANCHOR};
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
  assert.deepEqual([...h.routes.keys()].sort(),SESSION_METHODS.map(method=>`/sidebar/api/${method}`).sort());
  assert.ok(h.routes.has('/sidebar/api/fs.trees') && h.routes.has('/sidebar/api/git.status'));
  for(const other of ['settings.get','session.phase','sidechat.prompt','git.commit-model','changes.ops']) assert.equal(h.routes.has(`/sidebar/api/${other}`),false,`${other} stays the Sidebar's`);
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

test('session.cwd names the workspace and does not reveal the central parent directory',async()=>{
  const h=harness();
  const res=await call(h,'session.cwd',{sessionId:'session-1'});
  assert.deepEqual(res.body,{ok:true,value:{sessionId:'session-1',cwd:ANCHOR,root:'billing',parent:null}});
});

test('a listing is one request to the host, directories flagged, paths in the namespace the client sends back',async()=>{
  const asked=[];
  const files={list:async relative=>{asked.push(relative);return {path:relative,truncated:false,entries:[{name:'src',type:'directory'},{name:'.git',type:'directory'},{name:'link',type:'other'},{name:'README.md',type:'file',size:9}]};}};
  const h=harness({files});
  const tree=await call(h,'fs.tree',{sessionId:'session-1'});
  assert.deepEqual(asked,['']);
  assert.deepEqual(tree.body.value,{path:ANCHOR,truncated:false,entries:[
    {name:'src',path:`${ANCHOR}/src`,isDir:true,hidden:false,isSymlink:false,broken:false},
    {name:'.git',path:`${ANCHOR}/.git`,isDir:true,hidden:true,isSymlink:false,broken:false},
    {name:'link',path:`${ANCHOR}/link`,isDir:false,hidden:false,isSymlink:false,broken:false},
    {name:'README.md',path:`${ANCHOR}/README.md`,isDir:false,hidden:false,isSymlink:false,broken:false},
  ]});
  // Batch: absolute and relative paths, the exclude patterns, and a level that fails is reported in place.
  asked.length=0;
  const failing={list:async relative=>{asked.push(relative);if(relative==='broken') throw Object.assign(new Error('no such directory'),{code:'not-found'});return {entries:[{name:'node_modules',type:'directory'},{name:'a.js',type:'file'}],truncated:false};}};
  const batch=await call(harness({files:failing}),'fs.trees',{sessionId:'session-1',paths:[ANCHOR,`${ANCHOR}/src`,'lib','broken'],exclude:['**/node_modules']});
  assert.deepEqual(asked.sort(),['','broken','lib','src']);
  const levels=batch.body.value.levels;
  assert.deepEqual(levels.map(level=>level.path),[ANCHOR,`${ANCHOR}/src`,`${ANCHOR}/lib`,'broken']);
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
  assert.ok(unbridged.includes('git.push') && unbridged.includes('fs.read'));
  const h=harness();
  const res=await call(h,'git.push',{sessionId:'session-1'});
  assert.deepEqual([res.status,res.body.error.code,res.body.error.message],[503,'unavailable','git.push is not available for host workspaces yet']);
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
    assert.ok(calls.includes('git.status') && calls.some(call=>call.startsWith('fs.trees')),`the page asked the Sidebar's routes (${[...new Set(calls)].join(', ')})`);
    assert.deepEqual(problems,[],'the page raised no errors');
  } finally {
    await browser.close();
    for(const workspace of await dsh.rpc('workspace.list',{})) await dsh.rpc('workspace.remove',{workspace_id:workspace.workspace_id}).catch(()=>{});
    for(const entry of await dsh.rpc('host.list',{})) await dsh.rpc('host.remove',{host_id:entry.host_id}).catch(()=>{});
    await dsh.stop();
    rmSync(base,{recursive:true,force:true});
  }
});

async function expectEventually(check,message,timeoutMs=30000) {
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline) {if(await check()) return;await new Promise(resolve=>setTimeout(resolve,150));}
  assert.fail(message);
}
