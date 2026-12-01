// The file tree's live refresh on host workspaces: a small WebSocket server side (no dependency) and the change feed that
// polls the listings of the folders the client has expanded. Real sockets and Node's own WebSocket client.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {once} from 'node:events';
import {acceptKey,acceptWebSocket,frame} from '../../packages/dsh-agent-studio/sidebar/ws.mjs';
import {createPollingWatcher,installRawRoutes} from '../../packages/dsh-agent-studio/sidebar/raw-routes.mjs';

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
/** A client socket that has ended, whichever way it ended; never waits forever. */
const ended=socket=>Promise.race([new Promise(resolve=>{socket.addEventListener('close',()=>resolve('closed'));socket.addEventListener('error',()=>resolve('error'));}),sleep(4000).then(()=>'still open')]);
async function waitFor(check,message,timeout=5000) {
  const until=Date.now()+timeout;
  while(Date.now()<until) {if(await check()) return;await sleep(10);}
  assert.fail(message);
}

/** An HTTP server whose upgrades go to `handler(req,socket,head)`. */
async function serve(handler) {
  const server=http.createServer((req,res)=>{res.writeHead(404);res.end();});
  const sockets=new Set();
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  server.on('upgrade',handler);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  // Upgraded sockets are no longer the HTTP server's own: end them here so closing the server does not wait for them.
  return {server,port:server.address().port,close:()=>{for(const socket of sockets) socket.destroy();return new Promise(resolve=>server.close(resolve));}};
}

test('the accept key is the one from RFC 6455',()=>{
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='),'s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('a text conversation: messages both ways, a close from either side, large and empty messages',async()=>{
  const received=[],closed=[];
  const s=await serve((req,socket,head)=>{
    const connection=acceptWebSocket(req,socket,head);
    connection.onMessage(text=>{received.push(text.length);connection.send(`echo:${text.length>200?text.length:text}`);});
    connection.onClose(()=>closed.push(true));
    connection.send('hello from the server');
  });
  try {
    const client=new WebSocket(`ws://127.0.0.1:${s.port}/x`);
    const incoming=[];
    client.addEventListener('message',event=>incoming.push(event.data));
    await once(client,'open');
    await waitFor(()=>incoming.includes('hello from the server'),'the server speaks first');
    client.send('héllo ✓');client.send('');client.send('x'.repeat(300));client.send('y'.repeat(60000));
    await waitFor(()=>incoming.length>=5,'every message is answered');
    assert.deepEqual(incoming.slice(1),['echo:héllo ✓','echo:','echo:300','echo:60000'],'multi-byte text, an empty text and frames of every length class');
    client.close(1000);
    await waitFor(()=>closed.length===1,'the server noticed the close');
  } finally {await s.close();}
});

test('what is not a text conversation is refused: a bad handshake, an oversized message, binary data, an unmasked frame',async()=>{
  let connection;
  const closes=[];
  const s=await serve((req,socket,head)=>{
    connection=acceptWebSocket(req,socket,head);
    connection?.onClose(()=>closes.push('closed'));
  });
  try {
    // A plain GET that claims to upgrade but is not a WebSocket handshake.
    const answer=await new Promise(resolve=>{
      const socket=net.connect(s.port,'127.0.0.1',()=>socket.write('GET /x HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
      let text='';socket.on('data',chunk=>{text+=chunk;});socket.on('close',()=>resolve(text));
    });
    assert.match(answer,/^HTTP\/1\.1 400/);
    // Larger than a frame may be: closed with 1009.
    const big=new WebSocket(`ws://127.0.0.1:${s.port}/x`);
    await once(big,'open');
    const code=new Promise(resolve=>big.addEventListener('close',event=>resolve(event.code)));
    big.send('z'.repeat(70000));
    assert.equal(await code,1009);
    // Binary data: closed with 1003.
    const binary=new WebSocket(`ws://127.0.0.1:${s.port}/x`);
    await once(binary,'open');
    const binaryCode=new Promise(resolve=>binary.addEventListener('close',event=>resolve(event.code)));
    binary.send(new Uint8Array([1,2,3]));
    assert.equal(await binaryCode,1003);
    // A frame from a client that did not mask it: closed with 1002.
    const raw=await new Promise(resolve=>{
      const socket=net.connect(s.port,'127.0.0.1',()=>socket.write('GET /x HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
      let seen=Buffer.alloc(0),sent=false;
      socket.on('data',chunk=>{seen=Buffer.concat([seen,chunk]);if(!sent && seen.includes('\r\n\r\n')) {sent=true;socket.write(Buffer.from([0x81,0x02,0x68,0x69]));}});
      socket.on('close',()=>resolve(seen));
    });
    const tail=raw.subarray(raw.indexOf('\r\n\r\n')+4);
    assert.deepEqual([tail[0],tail.readUInt16BE(2)],[0x88,1002]);
    assert.ok(closes.length>=3,'each ended connection was reported closed');
  } finally {await s.close();}
  assert.equal(frame(0x1,Buffer.from('hi')).toString('hex'),'810268 69'.replace(' ',''));
});

test('the change feed: a baseline in silence, one notice per change, one for a folder that goes away, one when it returns',async()=>{
  const listings={'':[{name:'a',type:'file',size:1}],src:[{name:'x.js',type:'file',size:5}]};
  const pushed=[];
  const watcher=createPollingWatcher({list:async relative=>{if(!(relative in listings)) throw new Error('gone');return {entries:listings[relative]};},push:dir=>pushed.push(dir),intervalMs:15});
  assert.equal(watcher.add('/host/billing',''),true);assert.equal(watcher.add('/host/billing/src','src'),true);
  assert.equal(watcher.add('/host/billing/src','src'),true,'watching twice is one watch');assert.equal(watcher.size,2);
  await sleep(80);
  assert.deepEqual(pushed,[],'what is already there is not news');
  listings.src=[...listings.src,{name:'y.js',type:'file',size:1}];
  await waitFor(()=>pushed.length===1,'a new file is noticed');
  assert.deepEqual(pushed,['/host/billing/src']);
  await sleep(60);assert.equal(pushed.length,1,'and said once');
  listings[''][0]={name:'a',type:'file',size:2};
  await waitFor(()=>pushed.length===2,'a changed size is noticed');assert.equal(pushed[1],'/host/billing');
  delete listings.src;
  await waitFor(()=>pushed.length===3,'a folder that cannot be read is reported');assert.equal(pushed[2],'/host/billing/src');
  await sleep(60);assert.equal(pushed.length,3,'once, not every poll');
  listings.src=[];
  await waitFor(()=>pushed.length===4,'and again when it is back');
  watcher.remove('/host/billing/src');listings[''].push({name:'b',type:'file'});
  await waitFor(()=>pushed.length===5,'the other folder is still watched');
  watcher.close();listings[''].push({name:'c',type:'file'});
  await sleep(80);assert.equal(pushed.length,5,'nothing after close');
  const capped=createPollingWatcher({list:async()=>({entries:[]}),push(){},intervalMs:1000,max:2});
  assert.deepEqual([capped.add('a','a'),capped.add('b','b'),capped.add('c','c')],[true,true,false],'a limit on how many folders one socket watches');capped.close();
});

test('the Sidebar\'s own socket for a host session is answered here, for any other session it is the Sidebar\'s',async()=>{
  const live={sessionId:'session-1',cwd:'/central/anchors/ws-1/billing',anchor:'/central/anchors/ws-1/billing',workspace:{name:'billing',remote_root:'/hosts/a/billing'}};
  const listings={'':[{name:'a.txt',type:'file',size:1}],src:[]};
  const files={list:async relative=>{if(!(relative in listings)) throw new Error('gone');return {entries:listings[relative]};}};
  const upgrades=new Map(),exact=new Map();
  const webServer={upgrades,exact,register(route){exact.set(route.path,route);return ()=>exact.delete(route.path);},registerUpgrade(route){upgrades.set(route.path,route);return ()=>upgrades.delete(route.path);}};
  const original=[];
  webServer.registerUpgrade({path:'/sidebar/ws/fs-watch',handler:(req,socket)=>{original.push(req.url);socket.destroy();}});
  const dispose=installRawRoutes({webServer,admit:req=>!req.url.includes('denied'),session:id=>id==='session-1'?live:undefined,files:()=>files});
  const s=await serve((req,socket,head)=>upgrades.get(new URL(req.url,'http://x').pathname).handler(req,socket,head));
  try {
    const client=new WebSocket(`ws://127.0.0.1:${s.port}/sidebar/ws/fs-watch?sessionId=session-1`);
    const frames=[];
    client.addEventListener('message',event=>frames.push(JSON.parse(event.data)));
    await once(client,'open');
    // The client names folders as its tree keys them: the session's directory first, then the host's paths of the rows.
    client.send(JSON.stringify({op:'watch',path:live.cwd}));
    client.send(JSON.stringify({op:'watch',path:'/hosts/a/billing/src'}));
    client.send(JSON.stringify({op:'watch',path:'/etc'}));
    client.send('not json');client.send(JSON.stringify({op:'dance',path:'x'}));
    await waitFor(()=>frames.length===3,'a verdict for each watch');
    assert.deepEqual(frames,[{dir:live.cwd,ok:true},{dir:'/hosts/a/billing/src',ok:true},{dir:'/etc',ok:false,reason:'that path is outside the workspace'}]);
    await sleep(60);
    listings.src.push({name:'new.js',type:'file',size:3});
    await waitFor(()=>frames.some(frame=>frame.dir==='/hosts/a/billing/src' && frame.ok===undefined),'a change in a watched folder is pushed, named as the client named it');
    client.send(JSON.stringify({op:'unwatch',path:'/hosts/a/billing/src'}));
    await sleep(40);const before=frames.length;
    listings.src.push({name:'later.js',type:'file',size:1});
    await sleep(2500);assert.equal(frames.length,before,'an unwatched folder is not polled');
    client.close();
    // Another session's socket reaches the Sidebar's own handler; one that is not admitted is closed.
    const other=new WebSocket(`ws://127.0.0.1:${s.port}/sidebar/ws/fs-watch?sessionId=local`);
    assert.notEqual(await ended(other),'still open');
    assert.deepEqual(original,['/sidebar/ws/fs-watch?sessionId=local']);
    const denied=new WebSocket(`ws://127.0.0.1:${s.port}/sidebar/ws/fs-watch?sessionId=session-1&denied=1`);
    assert.notEqual(await ended(denied),'still open','a request that is not admitted gets no conversation');
    assert.equal(original.length,1);
  } finally {dispose();await s.close();}
  assert.equal(Object.hasOwn(webServer,'registerUpgrade'),false,'and everything is put back');
});
