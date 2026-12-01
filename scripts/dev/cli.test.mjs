// The command line and the MCP server, without a dsh: argument parsing, how each command becomes
// RPC calls, the MCP protocol and its permission tiers, over fake RPC and real streams.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {UsageError,parseArgs} from '../../packages/dsh-agent-studio/cli/args.mjs';
import http from 'node:http';
import {ClientError,connect,plainFetch,readReady} from '../../packages/dsh-agent-studio/cli/client.mjs';
import {CHUNK,COMMANDS,USAGE,execute} from '../../packages/dsh-agent-studio/cli/commands.mjs';
import {MAX_TEXT,PROTOCOL_VERSIONS,TOOLS,createServer,offered,serveStdio} from '../../packages/dsh-agent-studio/cli/mcp-server.mjs';

/** A fake io that records every RPC call. */
function fakeIo(answers={}) {
  const calls=[],written=[],out=[];
  return {calls,written,out,
    async call(method,payload) {calls.push([method,payload]);const answer=answers[method];return typeof answer==='function'?answer(payload):answer ?? {ok:method};},
    async readText(path) {if(path in (answers.files ?? {})) return answers.files[path];throw new Error('ENOENT');},
    async readSecret() {return answers.secret ?? 'the-secret';},
    async fileSize(path) {return answers.sizes[path];},
    async readFileChunk(path,offset,length) {return Buffer.from(answers.contents[path]).subarray(offset,offset+length);},
    async writeFile(path,bytes) {written.push([path,Buffer.from(bytes)]);},
    async writeOut(bytes) {out.push(Buffer.from(bytes));}};
}
const run=async(line,answers)=>{const io=fakeIo(answers);const value=await execute(line.split(' ').filter(Boolean),io);return {value,calls:io.calls,io};};
const usage=promise=>assert.rejects(promise,error=>error instanceof UsageError);

test('arguments: values, repeated options, flags, and everything unknown is refused',()=>{
  const spec={flags:['yes'],values:['name'],lists:['tag']};
  assert.deepEqual(parseArgs(['a','--name','x','--tag=1','--tag','2','--yes','b'],spec),{positional:['a','b'],options:{name:'x',tag:['1','2'],yes:true}});
  assert.deepEqual(parseArgs(['--','--yes','-'],spec),{positional:['--yes','-'],options:{}},'after -- everything is positional');
  assert.deepEqual(parseArgs(['-'],spec).positional,['-'],'a lone dash is the standard input marker, not an option');
  assert.throws(()=>parseArgs(['--bogus'],spec),UsageError);
  assert.throws(()=>parseArgs(['--name'],spec),/needs a value/);
  assert.throws(()=>parseArgs(['--yes=1'],spec),/takes no value/);
});

test('every command is one RPC call of the panel\'s own methods, with exactly the arguments it was given',async()=>{
  const cases=[
    ['status',['status',{}]],
    ['host list',['host.list',{}]],
    ['host list --tag gpu --tag trusted',['host.list',{tags:['gpu','trusted']}]],
    ['host get h1',['host.get',{host_id:'h1'}]],
    ['host select',['host.select',{}]],
    ['host select --tag gpu --tag linux',['host.select',{tags:['gpu','linux']}]],
    ['host register --name box --alias box-ssh --tag gpu --node /usr/bin/node --claude /opt/claude',['host.register',{name:'box',alias:'box-ssh',tags:['gpu'],node:'/usr/bin/node',executables:{claude:'/opt/claude'}}]],
    ['host refresh h1',['host.refresh',{host_id:'h1'}]],
    ['host tags h1 a b',['host.tags',{host_id:'h1',tags:['a','b']}]],
    ['host tags h1',['host.tags',{host_id:'h1',tags:[]}]],
    ['host remove h1 --yes',['host.remove',{host_id:'h1'}]],
    ['host browse h1 /srv --hidden',['host.browse',{host_id:'h1',path:'/srv',hidden:true}]],
    ['host profile h1 p1',['host.profile',{host_id:'h1',profile_id:'p1'}]],
    ['host profile h1 none',['host.profile',{host_id:'h1',profile_id:null}]],
    ['workspace list',['workspace.list',{}]],
    ['workspace list --host h1',['workspace.list',{host_id:'h1'}]],
    ['workspace create --host h1 --root /srv/app --name app',['workspace.create',{host_id:'h1',root:'/srv/app',name:'app'}]],
    ['workspace get w1',['workspace.get',{workspace_id:'w1'}]],
    ['workspace reconnect w1',['workspace.reconnect',{workspace_id:'w1'}]],
    ['workspace remove w1 --yes',['workspace.remove',{workspace_id:'w1'}]],
    ['profile list',['profile.list',{}]],
    ['profile get p1 --version 2',['profile.get',{profile_id:'p1',version:2}]],
    ['profile versions p1',['profile.versions',{profile_id:'p1'}]],
    ['profile check p1',['profile.check',{profile_id:'p1'}]],
    ['profile remove p1 --yes',['profile.remove',{profile_id:'p1'}]],
    ['credential describe AGENT_STUDIO_A AGENT_STUDIO_B',['credential.describe',{refs:['AGENT_STUDIO_A','AGENT_STUDIO_B']}]],
    ['credential unset AGENT_STUDIO_A --yes',['credential.unset',{ref:'AGENT_STUDIO_A'}]],
    ['git status w1',['git.status',{workspace_id:'w1'}]],
    ['git log w1 --limit 5',['git.log',{workspace_id:'w1',limit:5}]],
    ['git branches w1',['git.branches',{workspace_id:'w1'}]],
    ['git diff w1 src/a.js --staged',['git.diff',{workspace_id:'w1',path:'src/a.js',staged:true,untracked:false}]],
    ['files list w1 src',['file.list',{workspace_id:'w1',path:'src'}]],
    ['files list w1',['file.list',{workspace_id:'w1'}]],
    ['rpc host.get {"host_id":"h9"}',['host.get',{host_id:'h9'}]],
    ['rpc status',['status',{}]],
  ];
  for(const [line,expected] of cases) {
    const {calls}=await run(line);
    assert.deepEqual(calls,[expected],line);
  }
});

test('wrong usage is refused before anything is sent, and destructive commands need --yes',async()=>{
  for(const line of ['','nonsense','host','host nonsense','host get','host get a b','host register --name x','workspace create --host h','profile get p --version 0','profile get p --version x','host remove h1','workspace remove w1','profile remove p1','credential unset REF','profile apply name','git diff w1','host list --bogus','rpc']) {
    const io=fakeIo();
    await assert.rejects(execute(line.split(' ').filter(Boolean),io),error=>error instanceof UsageError,line);
    assert.deepEqual(io.calls,[],`nothing was sent for: ${line}`);
  }
  await usage(execute(['rpc','status','{not json'],fakeIo()));
});

test('profiles are applied from a file or standard input, and invalid JSON is a usage error',async()=>{
  const content={backends:{claude:{env:{ANTHROPIC_MODEL:'m'}}}};
  const answers={files:{'p.json':JSON.stringify(content),'-':JSON.stringify(content),'bad.json':'{ nope'}};
  assert.deepEqual((await run('profile apply team --file p.json',answers)).calls,[['profile.apply',{name:'team',content}]]);
  assert.deepEqual((await run('profile create team --file -',answers)).calls,[['profile.create',{name:'team',content}]]);
  assert.deepEqual((await run('profile update p1 --file p.json',answers)).calls,[['profile.update',{profile_id:'p1',content}]]);
  await usage(run('profile apply team --file bad.json',answers));
  await usage(run('profile apply team --file missing.json',answers));
});

test('a credential value is read from standard input or a prompt, never from the command line, and is not printed back',async()=>{
  const {value,calls}=await run('credential set AGENT_STUDIO_CLAUDE_TOKEN',{secret:'sk-never-in-argv','credential.set':{ref:'AGENT_STUDIO_CLAUDE_TOKEN',configured:true}});
  assert.deepEqual(calls,[['credential.set',{ref:'AGENT_STUDIO_CLAUDE_TOKEN',value:'sk-never-in-argv'}]]);
  assert.equal(JSON.stringify(value).includes('sk-never-in-argv'),false);
  await usage(execute(['credential','set','A','--value','x'],fakeIo()));
  await usage(execute(['credential','set','A','extra'],fakeIo()));
  assert.ok(/standard input/.test(COMMANDS['credential set'].usage));
});

test('files: a download is assembled window by window, an upload goes up in chunks and is cancelled when it fails',async()=>{
  const payload=Buffer.alloc(CHUNK*2+10,7);
  const windows=({offset,length})=>({data:payload.subarray(offset,offset+length).toString('base64'),offset,length:Math.min(length,payload.length-offset),size:payload.length,version:'v1',eof:offset+length>=payload.length});
  const saved=await run('files download w1 big.bin --out out.bin',{'file.download':windows});
  assert.deepEqual(saved.value,{path:'big.bin',saved_to:'out.bin',size:payload.length});
  assert.equal(saved.calls.length,3);assert.equal(saved.calls[1][1].version,'v1','later windows pin the version');
  assert.ok(saved.io.written[0][1].equals(payload));
  const piped=await run('files download w1 big.bin',{'file.download':windows});
  assert.equal(piped.value,undefined,'without --out nothing but the bytes is printed');
  assert.ok(Buffer.concat(piped.io.out).equals(payload));

  const received=[];
  const answers={sizes:{'/tmp/up.bin':payload.length},contents:{'/tmp/up.bin':payload},
    'file.upload.begin':()=>({upload_id:'u1',chunk_bytes:CHUNK}),'file.upload.chunk':({offset,data})=>{received.push([offset,Buffer.from(data,'base64')]);return {written:offset};},'file.upload.commit':()=>({size:payload.length})};
  const up=await run('files upload w1 /tmp/up.bin --to docs --overwrite',answers);
  assert.deepEqual(up.value,{name:'up.bin',path:'docs',size:payload.length});
  assert.deepEqual(up.calls[0],['file.upload.begin',{workspace_id:'w1',path:'docs',name:'up.bin',size:payload.length,overwrite:true}]);
  assert.ok(Buffer.concat(received.map(([,bytes])=>bytes)).equals(payload));
  // A failing chunk aborts the upload on the server.
  const failing={...answers,'file.upload.chunk':()=>{throw new ClientError('upload-failed','host went away');}};
  const io=fakeIo(failing);
  await assert.rejects(execute(['files','upload','w1','/tmp/up.bin'],io),error=>error.code==='upload-failed');
  assert.deepEqual(io.calls.at(-1),['file.upload.abort',{upload_id:'u1'}]);
});

test('workspace create --tag selects the host with the most room, says which, and fails with the reason when none qualifies',async()=>{
  const chosen={host_id:'h-roomy',name:'roomy',score:0.9,workspaces:1};
  const selection={chosen:'h-roomy',candidates:[chosen,{host_id:'h-busy',name:'busy',score:0.2,workspaces:0}],excluded:[]};
  const io=fakeIo({'host.select':selection,'workspace.create':{workspace_id:'w1'}});
  const notes=[];io.note=text=>notes.push(text);
  const value=await execute(['workspace','create','--tag','gpu','--root','/srv/app','--name','app'],io);
  assert.deepEqual(io.calls,[['host.select',{tags:['gpu']}],['workspace.create',{host_id:'h-roomy',root:'/srv/app',name:'app'}]]);
  assert.deepEqual(value,{workspace_id:'w1'});
  assert.equal(notes.length,1);assert.match(notes[0],/roomy/);assert.match(notes[0],/2 candidate/);
  // Nothing qualifies: no workspace is created, and the reason is the error.
  const none=fakeIo({'host.select':{chosen:null,candidates:[],excluded:[{name:'away',reason:'unreachable'}],reason:'all-unreachable'}});
  await assert.rejects(execute(['workspace','create','--tag','gpu','--root','/srv/app','--name','app'],none),error=>error.code==='no-matching-host' && /all-unreachable/.test(error.message) && /away: unreachable/.test(error.message));
  assert.deepEqual(none.calls.map(call=>call[0]),['host.select']);
  // A host or tags, not both and not neither.
  for(const line of ['workspace create --host h1 --tag gpu --root /r --name n','workspace create --root /r --name n']) await usage(execute(line.split(' '),fakeIo()));
});

test('profile export and import: one document in and out, to a file or standard streams, all or nothing on the server',async()=>{
  const document={format:'agent-studio-profiles/1',profiles:[{name:'team',content:{backends:{}}}]};
  const answers={'profile.export':document,'profile.import':{dry_run:false,results:[]},files:{'in.json':JSON.stringify(document),'-':JSON.stringify(document),'bad.json':'{ nope'}};
  // Export: to standard output (the value is the document), for chosen profiles, or to a file.
  let result=await run('profile export',answers);
  assert.deepEqual(result.calls,[['profile.export',{}]]);assert.deepEqual(result.value,document);
  result=await run('profile export p1 p2',answers);
  assert.deepEqual(result.calls,[['profile.export',{profile_ids:['p1','p2']}]]);
  result=await run('profile export --out team.json',answers);
  assert.deepEqual(result.value,{saved_to:'team.json',profiles:1});
  assert.equal(result.io.written[0][0],'team.json');assert.deepEqual(JSON.parse(result.io.written[0][1].toString()),document);
  assert.ok(result.io.written[0][1].toString().endsWith('\n'));
  // Import: from a file or standard input, with or without --dry-run.
  result=await run('profile import --file in.json',answers);
  assert.deepEqual(result.calls,[['profile.import',{document,dry_run:false}]]);
  result=await run('profile import --file - --dry-run',answers);
  assert.deepEqual(result.calls,[['profile.import',{document,dry_run:true}]]);
  await usage(run('profile import',answers));
  await usage(run('profile import --file bad.json',answers));
  await usage(run('profile import --file missing.json',answers));
  await usage(run('profile import extra --file in.json',answers));
});

test('the usage text lists every command',()=>{
  for(const command of Object.values(COMMANDS)) assert.ok(USAGE.includes(command.usage),command.usage);
  assert.ok(USAGE.includes('mcp [--allow-write] [--allow-destructive]'));
});

// ---------------------------------------------------------------------------------------------------- MCP

const rpcMessage=(id,method,params)=>({jsonrpc:'2.0',id,method,...(params===undefined?{}:{params})});
async function session(options={}) {
  const calls=[];
  const server=createServer({call:async(method,payload)=>{calls.push([method,payload]);if(options.fail) throw new ClientError('host-not-found','no such host');return options.result ?? {ok:true};},...options});
  const ask=async(method,params,id=1)=>server.handle(rpcMessage(id,method,params));
  await ask('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'t',version:'1'}});
  return {server,ask,calls,names:async()=>(await ask('tools/list')).result.tools.map(tool=>tool.name)};
}

test('MCP: the handshake, protocol negotiation, ping and what must come first',async()=>{
  const server=createServer({call:async()=>({})});
  assert.equal((await server.handle(rpcMessage(1,'tools/list'))).error.code,-32002,'initialize first');
  assert.equal((await server.handle(rpcMessage(2,'ping'))).result && true,true);
  const answer=await server.handle(rpcMessage(3,'initialize',{protocolVersion:'2024-11-05'}));
  assert.equal(answer.result.protocolVersion,'2024-11-05','a version the server knows is answered as asked');
  assert.equal((await server.handle(rpcMessage(4,'initialize',{protocolVersion:'1999-01-01'}))).result.protocolVersion,PROTOCOL_VERSIONS[0],'an unknown one gets the newest');
  assert.deepEqual(answer.result.capabilities,{tools:{listChanged:false}});
  assert.equal(answer.result.serverInfo.name,'agent-studio');
  assert.equal(await server.handle({jsonrpc:'2.0',method:'notifications/initialized'}),undefined,'a notification gets no answer');
  assert.equal((await server.handle(rpcMessage(5,'resources/list'))).error.code,-32601);
  assert.equal((await server.handle({id:6,method:'ping'})).error.code,-32600);
  assert.equal((await server.handle(null)).error.code,-32600);
});

test('MCP: the tools offered grow only with the flags, and the dangerous ones are never offered',async()=>{
  const read=await (await session()).names();
  const write=await (await session({allowWrite:true})).names();
  const all=await (await session({allowDestructive:true})).names();
  assert.deepEqual(read,TOOLS.filter(tool=>tool.mode==='read').map(tool=>tool.name));
  assert.ok(read.length>=10 && read.includes('host_list') && read.includes('git_status') && read.includes('host_select'));
  assert.deepEqual(write.filter(name=>!read.includes(name)).sort(),['host_refresh','host_set_tags','workspace_create','workspace_reconnect']);
  assert.deepEqual(all.filter(name=>!write.includes(name)).sort(),['host_remove','workspace_remove'],'removing needs its own flag, which also allows the writes');
  // Whatever the flags: no registering of hosts, nothing about credentials or profile contents, no transfers, no Git writes.
  for(const name of all) assert.doesNotMatch(name,/register|credential|profile_(apply|create|update|remove)|upload|download|stage|commit|discard|switch/,name);
  const listed=(await (await session({allowDestructive:true})).ask('tools/list')).result.tools;
  for(const tool of listed) {
    assert.equal(tool.inputSchema.type,'object');assert.equal(tool.inputSchema.additionalProperties,false,tool.name);
    assert.equal(typeof tool.annotations.readOnlyHint,'boolean');
  }
  assert.equal(listed.find(tool=>tool.name==='host_list').annotations.readOnlyHint,true);
  assert.equal(listed.find(tool=>tool.name==='host_remove').annotations.destructiveHint,true);
  assert.ok(TOOLS.every(tool=>offered(tool,{allowWrite:true,allowDestructive:true})));
});

test('MCP: a call is one RPC call with checked arguments; anything else is an error result, not a crash',async()=>{
  const s=await session({result:{hosts:['a']},allowWrite:true});
  const call=(name,args,id=10)=>s.ask('tools/call',{name,arguments:args},id);
  const ok=await call('host_list',{tags:['gpu']});
  assert.equal(ok.result.isError,false);assert.deepEqual(JSON.parse(ok.result.content[0].text),{hosts:['a']});
  assert.deepEqual(s.calls.at(-1),['host.list',{tags:['gpu']}]);
  await call('workspace_create',{host_id:'h1',root:'/srv/app',name:'app'});
  assert.deepEqual(s.calls.at(-1),['workspace.create',{host_id:'h1',root:'/srv/app',name:'app'}]);
  const count=s.calls.length;
  for(const [name,args,expected] of [
    ['host_get',{},'invalid-arguments: missing argument: host_id'],['host_get',{host_id:7},'invalid-arguments: invalid argument: host_id'],['host_get',{host_id:'a',extra:1},'invalid-arguments: unknown argument: extra'],
    ['host_get','h1','invalid-arguments: the arguments must be an object'],['git_log',{workspace_id:'w',limit:0},'invalid-arguments'],['git_log',{workspace_id:'w',limit:201},'invalid-arguments'],
    ['host_list',{tags:'gpu'},'invalid-arguments'],['host_get',{host_id:'a\nb'},'invalid-arguments'],
    ['host_remove',{host_id:'h1',confirm:true},'tool-not-available'],['host_register',{name:'x',alias:'y'},'tool-not-available'],['credential_set',{ref:'A',value:'x'},'tool-not-available'],['',{},'tool-not-available'],
  ]) {
    const answer=await call(name,args);
    assert.equal(answer.result.isError,true,`${name} ${JSON.stringify(args)}`);
    assert.ok(answer.result.content[0].text.startsWith(expected),answer.result.content[0].text);
  }
  assert.equal(s.calls.length,count,'a refused call reaches no RPC');
  assert.equal((await s.ask('tools/call',{arguments:{}},11)).error.code,-32602);
  // A server-side refusal comes back as a tool error carrying its code.
  const refused=await (await session({fail:true})).ask('tools/call',{name:'host_get',arguments:{host_id:'h1'}});
  assert.deepEqual(refused.result,{content:[{type:'text',text:'host-not-found: no such host'}],isError:true});
  // A very long answer is cut, with a note.
  const long=await (await session({result:{text:'x'.repeat(MAX_TEXT*2)}})).ask('tools/call',{name:'status',arguments:{}});
  assert.ok(long.result.content[0].text.length<MAX_TEXT+200 && /truncated/.test(long.result.content[0].text));
});

test('MCP: removing needs the flag AND confirm: true in the call, and the confirmation is not passed on',async()=>{
  const s=await session({allowDestructive:true});
  const call=args=>s.ask('tools/call',{name:'workspace_remove',arguments:args});
  const unconfirmed=await call({workspace_id:'w1',confirm:false});
  assert.equal(unconfirmed.result.isError,true);assert.match(unconfirmed.result.content[0].text,/^confirmation-required/);
  assert.deepEqual(s.calls,[]);
  assert.equal((await call({workspace_id:'w1'})).result.content[0].text.startsWith('invalid-arguments: missing argument: confirm'),true);
  assert.equal((await call({workspace_id:'w1',confirm:true})).result.isError,false);
  assert.deepEqual(s.calls,[['workspace.remove',{workspace_id:'w1'}]],'the RPC gets only what it takes');
});

test('MCP: a call can be cancelled by the client',async()=>{
  let seen;
  const server=createServer({call:(method,payload,{signal})=>new Promise((resolve,reject)=>{seen=signal;signal.addEventListener('abort',()=>reject(new ClientError('cancelled','cancelled')),{once:true});})});
  await server.handle(rpcMessage(1,'initialize',{}));
  const pending=server.handle(rpcMessage(2,'tools/call',{name:'status',arguments:{}}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await server.handle({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:2}}),undefined);
  assert.equal(seen.aborted,true);
  assert.equal((await pending).result.isError,true);
});

test('MCP over streams: one message per line, answers in any order, bad input answered, ends when input ends',async()=>{
  const input=new PassThrough(),output=new PassThrough();
  const server=createServer({call:async(method)=>{await new Promise(resolve=>setTimeout(resolve,method==='status'?40:1));return {method};}});
  const lines=[];output.on('data',chunk=>lines.push(...chunk.toString().split('\n').filter(Boolean).map(line=>JSON.parse(line))));
  const served=serveStdio({input,output,server});
  input.write(`${JSON.stringify(rpcMessage(1,'initialize',{}))}\n`);
  input.write('this is not json\n\n');
  input.write(`${JSON.stringify(rpcMessage(2,'tools/call',{name:'status',arguments:{}}))}\n`);
  input.write(`${JSON.stringify(rpcMessage(3,'tools/call',{name:'host_list',arguments:{}}))}\n`);
  input.write(`${JSON.stringify([rpcMessage(4,'ping'),{jsonrpc:'2.0',method:'notifications/initialized'},rpcMessage(5,'ping')])}\n`);
  input.end();
  await served;
  const byId=new Map(lines.flat().map(line=>[line.id,line]));
  assert.equal(lines.find(line=>line.error?.code===-32700).id,null);
  assert.equal(byId.get(1).result.serverInfo.name,'agent-studio');
  assert.deepEqual(JSON.parse(byId.get(2).result.content[0].text),{method:'status'});
  assert.deepEqual(JSON.parse(byId.get(3).result.content[0].text),{method:'host.list'});
  assert.ok([4,5].every(id=>byId.has(id)),'a batch is answered as a batch');
  assert.ok(lines.findIndex(line=>line.id===3)<lines.findIndex(line=>line.id===2),'the quick call did not wait for the slow one');
});

// ------------------------------------------------------------------------------------------ the client

test('plainFetch uses one connection per request, follows no redirect, and fails when the other side hangs up',async()=>{
  const connections=new Set(),seen=[];
  const server=http.createServer((request,response)=>{
    const chunks=[];
    request.on('data',chunk=>chunks.push(chunk));
    request.on('end',()=>{
      seen.push({url:request.url,method:request.method,connection:request.headers.connection,type:request.headers['content-type'],body:Buffer.concat(chunks).toString()});
      if(request.url==='/login') {response.writeHead(303,{location:'/elsewhere','set-cookie':['a=1; Path=/; HttpOnly','b=2; Path=/']});response.end();}
      else if(request.url==='/none') {response.writeHead(204);response.end();}
      else if(request.url==='/hangup') request.socket.destroy();
      else if(request.url==='/slow') { /* never answers */ }
      else {response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({echo:Buffer.concat(chunks).toString()}));}
    });
  });
  server.on('connection',socket=>connections.add(socket));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  try {
    // A request each, and each on a connection of its own (a pooled one could have been closed while idle).
    const first=await plainFetch(`${base}/one`,{method:'POST',headers:{'content-type':'application/json'},body:'{"x":1}'});
    assert.equal(first.status,200);assert.deepEqual(await first.json(),{echo:'{"x":1}'});
    await (await plainFetch(`${base}/two`)).text();
    assert.equal(connections.size,2,'two requests, two connections');
    assert.deepEqual(seen.map(entry=>entry.connection),['close','close']);
    assert.deepEqual([seen[0].method,seen[0].type],['POST','application/json']);
    // The login: the redirect is returned, not followed, and both cookies arrive.
    const login=await plainFetch(`${base}/login`);
    assert.equal(login.status,303);assert.equal(login.headers.get('location'),'/elsewhere');
    assert.deepEqual(login.headers.getSetCookie().map(cookie=>cookie.split(';')[0]),['a=1','b=2']);
    assert.equal(seen.some(entry=>entry.url==='/elsewhere'),false);
    assert.equal((await plainFetch(`${base}/none`)).status,204);
    // Hang-ups and cancellation are errors, not hangs.
    await assert.rejects(plainFetch(`${base}/hangup`));
    await assert.rejects(plainFetch(`${base}/slow`,{signal:AbortSignal.timeout(150)}));
    await assert.rejects(plainFetch('http://127.0.0.1:1/'),error=>error.code==='ECONNREFUSED');
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('the client says why it cannot connect: no root, nothing running, a stale readiness file',async()=>{
  const {mkdtempSync,rmSync,writeFileSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  assert.throws(()=>readReady(undefined),error=>error.code==='no-root');
  const root=mkdtempSync(join(tmpdir(),'agent-studio-cli-'));
  try {
    assert.throws(()=>readReady(root),error=>error.code==='not-running' && /not running/.test(error.message));
    writeFileSync(join(root,'ready.json'),JSON.stringify({pid:2147483646,origin:'http://127.0.0.1:1',login_file:join(root,'login.url')}));
    assert.throws(()=>readReady(root),error=>error.code==='not-running' && /left over/.test(error.message));
    writeFileSync(join(root,'ready.json'),JSON.stringify({pid:process.pid,origin:'http://127.0.0.1:1',login_file:join(root,'login.url')}));
    await assert.rejects(connect({root}),error=>error.code==='login-unreadable');
    writeFileSync(join(root,'login.url'),'http://127.0.0.1:1/login?token=x\n');
    await assert.rejects(connect({root,fetchImpl:async()=>{throw new Error('connection refused');}}),error=>error.code==='unreachable');
    await assert.rejects(connect({root,fetchImpl:async()=>new Response('no',{status:403})}),error=>error.code==='login-failed');
    // A login that works, then the server's own answers: a value, a refusal with its code, a session that lapsed.
    const seen=[];
    const answers=[{ok:true,value:{fine:1}},{ok:false,error:{code:'agent-studio/host-not-found',message:'gone'}}];
    const fetchImpl=async(url,options)=>{
      if(String(url).includes('/login')) return new Response(null,{status:303,headers:{'set-cookie':'dsh-auth-x=abc; Path=/; HttpOnly'}});
      seen.push({url:String(url),body:JSON.parse(options.body),cookie:options.headers.cookie});
      return Response.json({type:'server-response',result:answers.shift()});
    };
    const client=await connect({root,fetchImpl,via:'mcp'});
    assert.deepEqual(await client.call('host.get',{host_id:'h'}),{fine:1});
    assert.equal(seen[0].url,'http://127.0.0.1:1/agent-studio-rpc/host.get');
    assert.equal(seen[0].cookie,'dsh-auth-x=abc');
    assert.deepEqual(seen[0].body.payload,{host_id:'h',_via:'mcp'},'the origin travels with the call');
    await assert.rejects(client.call('host.get',{host_id:'x'}),error=>error.code==='host-not-found' && error.message==='gone');
  } finally {rmSync(root,{recursive:true,force:true});}
});
