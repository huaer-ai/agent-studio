// File transfer (transfer/file-transfer.mjs, transfer/upload.host.mjs), run for real: the upload
// program is a real node child process, the file system is the local one wrapped in the same
// shape the environment's fs has (resolve with symbolic links followed, contains, stat, listDir,
// readByteRange), and the workspace is a real directory with real symbolic links in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {open,readdir,realpath,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {FileTransfer,LIMITS,WorkspaceTransfers,fileName,relativePath} from '../../packages/dsh-agent-studio/transfer/file-transfer.mjs';
import {StudioError} from '../../packages/dsh-agent-studio/store.mjs';
import {localSubprocess} from './local-subprocess.mjs';

/** The environment fs, over local disk. `resolve` follows links like the real one, which is what confinement relies on. */
function localFs() {
  const kind=info=>info.isFile()?'file':info.isDirectory()?'directory':'other';
  return {
    async resolve(path,{cwd='/'}={}) {const absolute=resolve(cwd,path);return {targetKey:await realpath(absolute).catch(()=>absolute)};},
    contains:(parent,child)=>child.targetKey===parent.targetKey || child.targetKey.startsWith(parent.targetKey.endsWith('/')?parent.targetKey:`${parent.targetKey}/`),
    async stat(target) {
      try {const info=await stat(target.targetKey);return {type:kind(info),size:info.size,version:`${info.mtimeMs}:${info.size}`};}
      catch(error) {if(error.code==='ENOENT') return undefined;throw error;}
    },
    async listDir(target) {
      const entries=[];
      for(const entry of await readdir(target.targetKey)) {
        const path=join(target.targetKey,entry);
        const info=await stat(path).catch(()=>undefined);
        entries.push({name:entry,type:info?kind(info):'other',target:{targetKey:await realpath(path).catch(()=>path)},...(info?.isFile()?{size:info.size}:{})});
      }
      return entries;
    },
    async readByteRange(target,{offset,length}) {
      const file=await open(target.targetKey,'r');
      try {const buffer=Buffer.alloc(length);const {bytesRead}=await file.read(buffer,0,length,offset);return buffer.subarray(0,bytesRead);}
      finally {await file.close();}
    },
  };
}

function workspace() {
  const base=mkdtempSync(join(tmpdir(),'agent-studio-transfer-'));
  const root=join(base,'project'),outside=join(base,'outside');
  mkdirSync(join(root,'src/deep'),{recursive:true});mkdirSync(outside);
  writeFileSync(join(root,'a.txt'),'alpha\n');writeFileSync(join(root,'src/b.js'),'let b\n');
  writeFileSync(join(outside,'secret.txt'),'do not leak\n');
  symlinkSync(outside,join(root,'link-out'));          // a directory link leading out of the workspace
  symlinkSync(join(outside,'secret.txt'),join(root,'secret-link.txt')); // a file link leading out
  symlinkSync(join(root,'src'),join(root,'link-in')); // a link that stays inside
  const subprocess=localSubprocess();
  const make=(limits={})=>new FileTransfer({fs:localFs(),subprocess,root,node:process.execPath,limits:{...LIMITS,...limits}});
  return {base,root,outside,subprocess,make,transfer:make(),clean:()=>rmSync(base,{recursive:true,force:true})};
}
const rejects=(promise,code)=>assert.rejects(promise,error=>error instanceof StudioError && error.code===code,code);
const chunksOf=(buffer,size)=>{const parts=[];for(let at=0;at<buffer.length;at+=size) parts.push([at,buffer.subarray(at,at+size)]);return parts;};
async function upload(transfer,request,payload,size=64*1024) {
  const session=await transfer.openUpload({size:payload.length,...request});
  for(const [offset,bytes] of chunksOf(payload,size)) await session.write(offset,bytes);
  return session.finish();
}
const leftovers=dir=>readdirSync(dir).filter(name=>name.endsWith('.upload'));

test('paths and names: relative to the workspace, nothing that leaves it',()=>{
  assert.equal(relativePath(''),'');assert.equal(relativePath('.'),'');assert.equal(relativePath('./'),'');
  assert.equal(relativePath('src//deep/'),'src/deep');assert.equal(relativePath('src/../a.txt'),'a.txt');
  for(const bad of ['/etc/passwd','..','../x','src/../../x','a\0b','a\nb',7,null,'x'.repeat(5000)]) assert.throws(()=>relativePath(bad),error=>error.code==='invalid-path',String(bad).slice(0,20));
  assert.throws(()=>relativePath('',{allowRoot:false}),error=>error.code==='invalid-path');
  for(const bad of ['','.','..','a/b','a\0','a\nb','x'.repeat(201)]) assert.throws(()=>fileName(bad),error=>error.code==='invalid-name',bad.slice(0,10));
  assert.equal(fileName('-rf *.txt'),'-rf *.txt','odd but harmless names are only names');
});

test('listing: directories first, links that leave the workspace are not followed',async()=>{
  const w=workspace();
  try {
    const root=await w.transfer.list('');
    assert.deepEqual(root.entries.map(entry=>[entry.name,entry.type]),[['link-in','directory'],['src','directory'],['a.txt','file'],['link-out','other'],['secret-link.txt','other']].sort((a,b)=>(a[1]==='directory'?0:1)-(b[1]==='directory'?0:1) || (a[0]<b[0]?-1:1)));
    assert.equal(root.entries.find(entry=>entry.name==='a.txt').size,6);
    assert.deepEqual((await w.transfer.list('src')).entries.map(entry=>entry.name),['deep','b.js']);
    assert.equal((await w.transfer.list('link-in')).entries.length,2,'a link that stays inside is fine');
    await rejects(w.transfer.list('link-out'),'outside-workspace');
    await rejects(w.transfer.list('../outside'),'invalid-path');
    await rejects(w.transfer.list('/etc'),'invalid-path');
    await rejects(w.transfer.list('a.txt'),'not-a-directory');
    await rejects(w.transfer.list('nope'),'not-found');
    const capped=await w.make({entries:2}).list('');
    assert.equal(capped.entries.length,2);assert.equal(capped.truncated,true);
  } finally {w.clean();}
});

test('download: windows add up to the exact bytes; a changed file, a link out and a directory are refused',async()=>{
  const w=workspace();
  try {
    const payload=randomBytes(300*1000+17);
    writeFileSync(join(w.root,'blob.bin'),payload);writeFileSync(join(w.root,'empty'),'');
    const transfer=w.make({chunk:64*1024});
    const parts=[];let offset=0,version,windows=0;
    for(;;) {
      const window=await transfer.download({path:'blob.bin',offset,version});
      version??=window.version;windows++;
      assert.equal(window.size,payload.length);
      parts.push(Buffer.from(window.data,'base64'));offset+=window.length;
      if(window.eof) break;
    }
    assert.equal(windows,Math.ceil(payload.length/(64*1024)));
    assert.ok(Buffer.concat(parts).equals(payload),'byte for byte');
    const empty=await transfer.download({path:'empty'});
    assert.deepEqual([empty.length,empty.size,empty.eof],[0,0,true]);
    // A file that changes between windows is an error, not a torn download.
    writeFileSync(join(w.root,'blob.bin'),Buffer.concat([payload,Buffer.from('more')]));
    await rejects(transfer.download({path:'blob.bin',offset:64*1024,version}),'file-changed');
    await rejects(transfer.download({path:'secret-link.txt'}),'outside-workspace');
    await rejects(transfer.download({path:'link-out/secret.txt'}),'outside-workspace');
    await rejects(transfer.download({path:'../outside/secret.txt'}),'invalid-path');
    await rejects(transfer.download({path:'src'}),'not-a-file');
    await rejects(transfer.download({path:'missing'}),'not-found');
    await rejects(transfer.download({path:'a.txt',offset:99}),'invalid-range');
    await rejects(transfer.download({path:'a.txt',length:0}),'invalid-range');
    await rejects(transfer.download({path:'a.txt',length:64*1024+1}),'invalid-range');
    await rejects(w.make({file:100}).download({path:'blob.bin'}),'file-too-large');
    assert.equal((await transfer.download({path:'link-in/b.js'})).size,6,'a link that stays inside is fine');
  } finally {w.clean();}
});

test('upload: the bytes arrive exactly, nothing is left behind, empty files work (E14)',async()=>{
  const w=workspace();
  try {
    const payload=randomBytes(700*1000+3);
    const done=await upload(w.transfer,{path:'src',name:'data.bin'},payload);
    assert.equal(done.size,payload.length);
    assert.ok(readFileSync(join(w.root,'src/data.bin')).equals(payload));
    assert.deepEqual(leftovers(join(w.root,'src')),[]);
    assert.equal((await upload(w.transfer,{path:'',name:'empty.txt'},Buffer.alloc(0))).size,0);
    assert.equal(statSync(join(w.root,'empty.txt')).size,0);
    assert.equal(statSync(join(w.root,'src/data.bin')).mode & 0o777,0o666 & ~process.umask(),'a new file gets the user\'s umask, not a fixed mode');
    // The host program is `node -e <text> <json>`: nothing but an argument array, never a shell line.
    const spec=w.subprocess.spawned.at(-1);
    assert.equal(spec.argv[0],process.execPath);assert.equal(spec.argv[1],'--input-type=module');assert.equal(spec.argv[2],'-e');
    assert.deepEqual(JSON.parse(spec.argv[4]),{root:w.root,dir:'',name:'empty.txt',size:0,max:LIMITS.file,overwrite:false});
    // A name that looks like an option or a path is only a name.
    await upload(w.transfer,{path:'',name:'-rf $(touch pwned).txt'},Buffer.from('x'));
    assert.equal(readFileSync(join(w.root,'-rf $(touch pwned).txt'),'utf8'),'x');
    assert.equal(existsSync(join(w.root,'pwned')),false);
  } finally {w.clean();}
});

test('upload never replaces a file unless asked, and replaces it atomically when asked',async()=>{
  const w=workspace();
  try {
    await rejects(upload(w.transfer,{path:'',name:'a.txt'},Buffer.from('new')),'file-exists');
    assert.equal(readFileSync(join(w.root,'a.txt'),'utf8'),'alpha\n','untouched');
    assert.deepEqual(leftovers(w.root),[]);
    chmodSync(join(w.root,'a.txt'),0o640);
    await upload(w.transfer,{path:'',name:'a.txt',overwrite:true},Buffer.from('replaced'));
    assert.equal(readFileSync(join(w.root,'a.txt'),'utf8'),'replaced');
    assert.equal(statSync(join(w.root,'a.txt')).mode & 0o777,0o640,'the replaced file keeps its mode');
    assert.deepEqual(leftovers(w.root),[]);
    await rejects(upload(w.transfer,{path:'',name:'src',overwrite:true},Buffer.from('x')),'not-a-file');
    await rejects(upload(w.transfer,{path:'',name:'secret-link.txt',overwrite:true},Buffer.from('x')),'not-a-file');
    assert.equal(readFileSync(join(w.outside,'secret.txt'),'utf8'),'do not leak\n','the link\'s target was never written');
  } finally {w.clean();}
});

test('upload cannot be led out of the workspace, or to a place that is not there',async()=>{
  const w=workspace();
  try {
    await rejects(upload(w.transfer,{path:'link-out',name:'x.txt'},Buffer.from('x')),'outside-workspace');
    await rejects(upload(w.transfer,{path:'../outside',name:'x.txt'},Buffer.from('x')),'invalid-path');
    await rejects(upload(w.transfer,{path:'/tmp',name:'x.txt'},Buffer.from('x')),'invalid-path');
    await rejects(upload(w.transfer,{path:'',name:'../x.txt'},Buffer.from('x')),'invalid-name');
    await rejects(upload(w.transfer,{path:'',name:'a/b'},Buffer.from('x')),'invalid-name');
    await rejects(upload(w.transfer,{path:'missing',name:'x.txt'},Buffer.from('x')),'directory-not-found');
    await rejects(upload(w.transfer,{path:'a.txt',name:'x.txt'},Buffer.from('x')),'not-a-directory');
    assert.deepEqual(readdirSync(w.outside),['secret.txt'],'nothing was written outside');
    assert.deepEqual(readdirSync(w.root).sort(),['a.txt','link-in','link-out','secret-link.txt','src']);
  } finally {w.clean();}
});

test('an upload that is cut short, too big, out of order or cancelled leaves nothing',async()=>{
  const w=workspace();
  try {
    const exitOf=async session=>{for(let tries=0;tries<100 && !session.closed;tries++) await sleep(20);};
    // Fewer bytes than announced: refused before anything is published.
    const short=await w.transfer.openUpload({path:'',name:'short.bin',size:10});
    await short.write(0,Buffer.from('abc'));
    await rejects(short.finish(),'size-mismatch');
    // More than announced.
    const long=await w.transfer.openUpload({path:'',name:'long.bin',size:2});
    await rejects(long.write(0,Buffer.from('abcdef')),'size-mismatch');
    long.abort();
    // A chunk that does not continue where the last ended.
    const gap=await w.transfer.openUpload({path:'',name:'gap.bin',size:10});
    await gap.write(0,Buffer.from('abc'));
    await rejects(gap.write(5,Buffer.from('xx')),'upload-out-of-order');
    gap.abort();
    // The host-side limit holds even if central's own check were bypassed.
    await rejects(w.make({file:5}).openUpload({path:'',name:'big.bin',size:6}),'file-too-large');
    // Cancelled halfway.
    const cancelled=await w.transfer.openUpload({path:'',name:'cancelled.bin',size:1000});
    await cancelled.write(0,Buffer.alloc(500));
    assert.equal(leftovers(w.root).length,1,'the temporary file exists while the upload runs');
    cancelled.abort();await exitOf(cancelled);
    for(let tries=0;tries<100 && leftovers(w.root).length>0;tries++) await sleep(20);
    assert.deepEqual(leftovers(w.root),[],'cancelling removes the temporary file');
    for(const name of ['short.bin','long.bin','gap.bin','big.bin','cancelled.bin']) assert.equal(existsSync(join(w.root,name)),false,name);
  } finally {w.clean();}
});

test('a destination directory swapped for a link while the data is in flight cannot redirect the file',async()=>{
  const w=workspace();
  try {
    // First a new file, then the replacement of an existing one (src/b.js exists; so does a decoy of the same name outside).
    for(const [name,overwrite] of [['new.txt',false],['b.js',true]]) {
      writeFileSync(join(w.outside,'b.js'),'outside original\n');
      const session=await w.transfer.openUpload({path:'src',name,size:5,overwrite});
      await session.write(0,Buffer.from('hello'));
      // What a process in the workspace could do meanwhile: replace the directory by a link leading out.
      renameSync(join(w.root,'src'),join(w.root,'src-moved'));
      symlinkSync(w.outside,join(w.root,'src'));
      await rejects(session.finish(),'outside-workspace');
      assert.deepEqual(readdirSync(w.outside).sort(),['b.js','secret.txt'],'nothing new outside the workspace');
      assert.equal(readFileSync(join(w.outside,'b.js'),'utf8'),'outside original\n','and nothing outside was replaced');
      rmSync(join(w.root,'src'));renameSync(join(w.root,'src-moved'),join(w.root,'src'));
      assert.equal(readFileSync(join(w.root,'src/b.js'),'utf8'),'let b\n','the file inside was not replaced either');
    }
  } finally {w.clean();}
});

test('the manager: ownership, idle expiry, a limit on running uploads, and workspaces that go away',async()=>{
  const w=workspace();
  const timers=[],fake={set:(fn,ms)=>{const timer={fn,ms,cleared:false,unref() {}};timers.push(timer);return timer;},clear:timer=>{if(timer) timer.cleared=true;}};
  const router={serving:()=>({key:'k',raw:localFs(),fs:localFs(),subprocess:w.subprocess,root:w.root,node:process.execPath})};
  const manager=new WorkspaceTransfers(router,{limits:{...LIMITS,uploads:2},timers:fake});
  try {
    const begin=(name,principal='owner',workspaceId='ws-1')=>manager.begin(principal,workspaceId,'/anchor',{path:'',name,size:5});
    const first=await begin('one.bin');
    const data=Buffer.from('hello').toString('base64');
    await rejects(manager.chunk('someone-else',first.upload_id,{offset:0,data}),'upload-not-found');
    await rejects(manager.chunk('owner','no-such-upload',{offset:0,data}),'upload-not-found');
    await rejects(manager.chunk('owner',first.upload_id,{offset:0,data:'not base64!'}),'invalid-chunk');
    await rejects(manager.chunk('owner',first.upload_id,{offset:0,data:'A'.repeat(LIMITS.chunk*2)}),'invalid-chunk');
    assert.deepEqual(await manager.chunk('owner',first.upload_id,{offset:0,data}),{written:5});
    assert.deepEqual(await manager.commit('owner',first.upload_id),{size:5});
    assert.equal(readFileSync(join(w.root,'one.bin'),'utf8'),'hello');
    await rejects(manager.commit('owner',first.upload_id),'upload-not-found');
    // At most two at once.
    const a=await begin('a.bin'),b=await begin('b.bin','owner','ws-2');
    await rejects(begin('c.bin'),'too-many-uploads');
    // An idle one is stopped and cleaned up.
    const idle=timers.filter(timer=>!timer.cleared && timer.ms===LIMITS.idleMs);
    assert.equal(idle.length,2);
    idle[0].fn();
    await rejects(manager.chunk('owner',a.upload_id,{offset:0,data}),'upload-not-found');
    // A workspace that goes away takes its uploads with it; the other one is unaffected.
    manager.forget('/anchor','ws-2');
    await rejects(manager.commit('owner',b.upload_id),'upload-not-found');
    for(let tries=0;tries<100 && leftovers(w.root).length>0;tries++) await sleep(20);
    assert.deepEqual(leftovers(w.root),[]);
    assert.deepEqual(manager.abort('owner','gone'),{aborted:false});
    // A host without a registered node cannot upload, and says so.
    const noNode=new WorkspaceTransfers({serving:()=>({key:'k',fs:localFs(),subprocess:w.subprocess,root:w.root})});
    await rejects(noNode.begin('owner','ws-1','/anchor',{path:'',name:'x',size:1}),'upload-unavailable');
  } finally {manager.dispose();w.clean();}
});

test('a workspace that is not serving cannot transfer anything',async()=>{
  const manager=new WorkspaceTransfers({serving:()=>{throw new StudioError('environment-connecting');}});
  assert.throws(()=>manager.for('/anchor'),error=>error.code==='environment-connecting');
  await rejects(manager.begin('owner','ws','/anchor',{path:'',name:'x',size:1}),'environment-connecting');
});

test('the upload program uses only node built-ins and prints nothing but event lines',()=>{
  const source=readFileSync(new URL('../../packages/dsh-agent-studio/transfer/upload.host.mjs',import.meta.url),'utf8');
  const imports=[...source.matchAll(/from '([^']+)'/g)].map(match=>match[1]);
  assert.ok(imports.length>0 && imports.every(name=>name.startsWith('node:')),imports.join(','));
  assert.equal(/console\.|process\.stderr/.test(source),false);
  assert.equal(lstatSync(new URL('../../packages/dsh-agent-studio/transfer/upload.host.mjs',import.meta.url)).isFile(),true);
});
