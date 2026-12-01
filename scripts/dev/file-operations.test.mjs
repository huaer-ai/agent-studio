// File operations on a host, run by the small program that runs ON the host (transfer/fsops.host.mjs), here against real
// directories with a real node child process: what the Sidebar's file tree and editor do, and that nothing they do can
// leave the workspace, follow a link out of it, replace what exists by accident, or tear a document.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,readlinkSync,rmSync,statSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FileTransfer,LIMITS} from '../../packages/dsh-agent-studio/transfer/file-transfer.mjs';
import {localSubprocess} from './local-subprocess.mjs';

const READ={maxEditable:5*1024*1024,head:4096,lineProbe:64*1024,maxLine:20000};

function workspace() {
  const base=mkdtempSync(join(tmpdir(),'agent-studio-fsops-'));
  const root=join(base,'project'),outside=join(base,'outside');
  mkdirSync(join(root,'src/deep'),{recursive:true});mkdirSync(outside);
  writeFileSync(join(root,'a.txt'),'alpha\nbeta\n');writeFileSync(join(root,'src/b.js'),'let b\n');
  writeFileSync(join(outside,'secret.txt'),'do not leak\n');
  symlinkSync(outside,join(root,'link-out'));
  symlinkSync(join(outside,'secret.txt'),join(root,'secret-link.txt'));
  symlinkSync(join(root,'src'),join(root,'link-in'));
  const transfer=new FileTransfer({fs:null,subprocess:localSubprocess(),root,node:process.execPath,limits:LIMITS});
  const run=(operation,options)=>transfer.operate(operation,options);
  return {base,root,outside,run,clean:()=>rmSync(base,{recursive:true,force:true})};
}
const refused=(promise,code)=>assert.rejects(promise,error=>error.code===code,code);

test('read: text, with size and modification time; a BOM is not part of the text',async()=>{
  const w=workspace();
  try {
    const read=await w.run({op:'read',path:'a.txt',...READ});
    assert.deepEqual([read.kind,read.content,read.size],['text','alpha\nbeta\n',11]);
    assert.equal(read.mtimeMs,statSync(join(w.root,'a.txt')).mtimeMs);
    writeFileSync(join(w.root,'bom.txt'),Buffer.concat([Buffer.from([0xEF,0xBB,0xBF]),Buffer.from('hello')]));
    assert.equal((await w.run({op:'read',path:'bom.txt',...READ})).content,'hello');
    assert.equal((await w.run({op:'read',path:'link-in/b.js',...READ})).content,'let b\n','a link that stays inside is followed');
    writeFileSync(join(w.root,'ünï cödé.txt'),'x');
    assert.equal((await w.run({op:'read',path:'ünï cödé.txt',...READ})).content,'x');
  } finally {w.clean();}
});

test('read: binary, text in another encoding, too big and overlong lines are not edited as text',async()=>{
  const w=workspace();
  try {
    writeFileSync(join(w.root,'bin.dat'),Buffer.from([1,2,0,3]));
    const binary=await w.run({op:'read',path:'bin.dat',...READ});
    assert.deepEqual([binary.kind,binary.size,Buffer.from(binary.head,'base64').length],['binary',4,4]);
    writeFileSync(join(w.root,'latin.txt'),Buffer.from([0x63,0x61,0x66,0xE9]));   // "café" in Latin-1: not valid UTF-8
    assert.equal((await w.run({op:'read',path:'latin.txt',...READ})).kind,'binary','saving it as UTF-8 would damage it');
    const big=await w.run({op:'read',path:'a.txt',...READ,maxEditable:5});
    assert.deepEqual([big.kind,big.reason,big.size],['too-large','size',11]);
    assert.ok(Buffer.from(big.head,'base64').length<=4096 && big.content===undefined,'only a head, never the document');
    writeFileSync(join(w.root,'wide.txt'),`${'x'.repeat(30)}\nok\n`);
    const wide=await w.run({op:'read',path:'wide.txt',...READ,maxLine:20});
    assert.deepEqual([wide.kind,wide.reason],['too-large','line']);
  } finally {w.clean();}
});

test('read refuses directories, links that lead out and paths that leave the workspace',async()=>{
  const w=workspace();
  try {
    await refused(w.run({op:'read',path:'src',...READ}),'fs-directory');
    await refused(w.run({op:'read',path:'secret-link.txt',...READ}),'outside-workspace');
    await refused(w.run({op:'read',path:'link-out/secret.txt',...READ}),'outside-workspace');
    await refused(w.run({op:'read',path:'../outside/secret.txt',...READ}),'outside-workspace');
    await refused(w.run({op:'read',path:'/etc/passwd',...READ}),'outside-workspace');
    await refused(w.run({op:'read',path:'nope.txt',...READ}),'not-found');
    await refused(w.run({op:'read',path:'',...READ}),'invalid-path');
  } finally {w.clean();}
});

test('readPage: whole lines per page, the end marked, the position past the end empty',async()=>{
  const w=workspace();
  try {
    const lines=Array.from({length:300},(_,index)=>`line ${index} ${'é'.repeat(20)}\n`).join('');
    writeFileSync(join(w.root,'long.log'),lines);
    let offset=0,text='',pages=0;
    for(;;) {
      const page=await w.run({op:'readPage',path:'long.log',offset,pageBytes:4096});
      assert.ok(page.text==='' || page.text.endsWith('\n'),'a page ends at a line break');
      text+=page.text;pages++;offset=page.nextOffset;
      if(page.eof) break;
    }
    assert.equal(text,lines);assert.ok(pages>1);
    assert.equal((await w.run({op:'readPage',path:'long.log',offset:1e9,pageBytes:4096})).eof,true);
    // No break at all: the window ends on a character boundary, never inside one.
    writeFileSync(join(w.root,'one-line.txt'),'é'.repeat(5000));
    const page=await w.run({op:'readPage',path:'one-line.txt',offset:0,pageBytes:4097});
    assert.doesNotMatch(page.text,/�/);
  } finally {w.clean();}
});

test('write replaces atomically, keeps mode, CRLF and BOM, and refuses a stale or vanished baseline',async()=>{
  const w=workspace();
  try {
    const file=join(w.root,'doc.txt');
    writeFileSync(file,'one\r\ntwo\r\n');chmodSync(file,0o640);
    const before=statSync(file).mtimeMs;
    const saved=await w.run({op:'write',path:'doc.txt',expectedMtimeMs:before,maxBytes:1<<20},{input:Buffer.from('one\ntwo\nthree\n')});
    assert.equal(readFileSync(file,'utf8'),'one\r\ntwo\r\nthree\r\n','the file\'s own line ending is kept');
    assert.equal(statSync(file).mode & 0o777,0o640);
    assert.equal(saved.mtimeMs,statSync(file).mtimeMs);
    assert.deepEqual(readdirSync(w.root).filter(name=>name.endsWith('.write')),[],'no temporary file is left');
    // BOM kept.
    writeFileSync(join(w.root,'bom.txt'),Buffer.concat([Buffer.from([0xEF,0xBB,0xBF]),Buffer.from('a')]));
    await w.run({op:'write',path:'bom.txt',maxBytes:1<<20},{input:Buffer.from('b')});
    assert.deepEqual([...readFileSync(join(w.root,'bom.txt')).subarray(0,3)],[0xEF,0xBB,0xBF]);
    // A baseline that is not the file's: the file changed meanwhile, and nothing is written.
    utimesSync(file,new Date(),new Date(Date.now()+5000));
    await refused(w.run({op:'write',path:'doc.txt',expectedMtimeMs:before,maxBytes:1<<20},{input:Buffer.from('stale')}),'fs-conflict');
    assert.equal(readFileSync(file,'utf8'),'one\r\ntwo\r\nthree\r\n');
    // A baseline for a file that is gone is not "nothing to compare": it was removed, and saving would resurrect it.
    rmSync(file);
    await refused(w.run({op:'write',path:'doc.txt',expectedMtimeMs:before,maxBytes:1<<20},{input:Buffer.from('x')}),'fs-conflict');
    assert.equal(existsSync(file),false);
    // No baseline: a new file is created.
    await w.run({op:'write',path:'src/new.txt',maxBytes:1<<20},{input:Buffer.from('fresh\n')});
    assert.equal(readFileSync(join(w.root,'src/new.txt'),'utf8'),'fresh\n');
    // Limits and confinement.
    await refused(w.run({op:'write',path:'big.txt',maxBytes:3},{input:Buffer.from('four')}),'too-large');
    await refused(w.run({op:'write',path:'link-out/x.txt',maxBytes:1<<20},{input:Buffer.from('x')}),'outside-workspace');
    await refused(w.run({op:'write',path:'secret-link.txt',maxBytes:1<<20},{input:Buffer.from('x')}),'outside-workspace');
    assert.equal(readFileSync(join(w.outside,'secret.txt'),'utf8'),'do not leak\n','nothing outside was touched');
    await refused(w.run({op:'write',path:'src',maxBytes:1<<20},{input:Buffer.from('x')}),'not-a-file');
    await refused(w.run({op:'write',path:'no-such-dir/x.txt',maxBytes:1<<20},{input:Buffer.from('x')}),'not-found');
  } finally {w.clean();}
});

test('rename, mkdir and createFile: one name, never over something that exists, never out of the workspace',async()=>{
  const w=workspace();
  try {
    assert.deepEqual(await w.run({op:'rename',path:'a.txt',name:'renamed.txt'}),{path:'renamed.txt'});
    assert.deepEqual(await w.run({op:'rename',path:'src/b.js',name:'c.js'}),{path:'src/c.js'});
    assert.equal(readFileSync(join(w.root,'src/c.js'),'utf8'),'let b\n');
    await refused(w.run({op:'rename',path:'renamed.txt',name:'src'}),'fs-conflict');
    for(const name of ['a/b','..','.','','x\ny','a\0b']) await refused(w.run({op:'rename',path:'renamed.txt',name}),'invalid-name');
    await refused(w.run({op:'rename',path:'',name:'x'}),'invalid-path');
    await refused(w.run({op:'rename',path:'../outside/secret.txt',name:'x'}),'outside-workspace');
    await refused(w.run({op:'rename',path:'link-out/secret.txt',name:'x'}),'outside-workspace');
    // A link row is renamed as the link, and its target is not touched.
    assert.deepEqual(await w.run({op:'rename',path:'link-out',name:'link-away'}),{path:'link-away'});
    assert.equal(readlinkSync(join(w.root,'link-away')),w.outside);
    assert.equal(readFileSync(join(w.outside,'secret.txt'),'utf8'),'do not leak\n');
    assert.deepEqual(await w.run({op:'mkdir',path:'src',name:'made'}),{path:'src/made'});
    assert.ok(statSync(join(w.root,'src/made')).isDirectory());
    assert.deepEqual(await w.run({op:'mkdir',path:'',name:'top'}),{path:'top'});
    await refused(w.run({op:'mkdir',path:'src',name:'made'}),'fs-conflict');
    await refused(w.run({op:'mkdir',path:'link-away',name:'x'}),'outside-workspace');
    await refused(w.run({op:'mkdir',path:'renamed.txt',name:'x'}),'not-a-directory');
    assert.deepEqual(await w.run({op:'createFile',path:'src',name:'empty.txt'}),{path:'src/empty.txt'});
    assert.equal(statSync(join(w.root,'src/empty.txt')).size,0);
    writeFileSync(join(w.root,'src/keep.txt'),'keep');
    await refused(w.run({op:'createFile',path:'src',name:'keep.txt'}),'fs-conflict');
    assert.equal(readFileSync(join(w.root,'src/keep.txt'),'utf8'),'keep','an existing file is never truncated');
  } finally {w.clean();}
});

test('remove: files, folders with everything in them, links as links; never the workspace itself or anything outside',async()=>{
  const w=workspace();
  try {
    assert.deepEqual(await w.run({op:'remove',path:'a.txt'}),{path:'a.txt'});
    assert.equal(existsSync(join(w.root,'a.txt')),false);
    await w.run({op:'remove',path:'src'});
    assert.equal(existsSync(join(w.root,'src')),false);
    // The link into the removed folder dangles; removing it removes the link.
    await w.run({op:'remove',path:'link-in'});
    assert.equal(lstatSync(join(w.root,'link-out')).isSymbolicLink(),true);
    await w.run({op:'remove',path:'link-out'});
    assert.equal(existsSync(join(w.root,'link-out')),false);
    assert.equal(readFileSync(join(w.outside,'secret.txt'),'utf8'),'do not leak\n','removing a link to a directory does not touch the directory');
    await refused(w.run({op:'remove',path:''}),'invalid-path');
    await refused(w.run({op:'remove',path:'.'}),'invalid-path');
    await refused(w.run({op:'remove',path:'../outside'}),'outside-workspace');
    await refused(w.run({op:'remove',path:'nope'}),'not-found');
    assert.ok(existsSync(w.root) && existsSync(w.outside));
  } finally {w.clean();}
});

test('search: names, paths, excluded names, folders marked, and a budget that says it was cut',async()=>{
  const w=workspace();
  try {
    mkdirSync(join(w.root,'node_modules/pkg'),{recursive:true});writeFileSync(join(w.root,'node_modules/pkg/Readme.md'),'x');
    writeFileSync(join(w.root,'src/deep/readme.txt'),'x');writeFileSync(join(w.root,'README.md'),'x');
    const base={op:'search',maxMatches:200,maxVisited:100000};
    const found=await w.run({...base,query:'readme'});
    assert.deepEqual(found.matches.sort(),['README.md','node_modules/pkg/Readme.md','src/deep/readme.txt']);
    assert.equal(found.truncated,false);
    const excluded=await w.run({...base,query:'readme',exclude:{names:['^node_modules$'],paths:[]}});
    assert.deepEqual(excluded.matches.sort(),['README.md','src/deep/readme.txt'],'an excluded folder is not walked either');
    const folders=await w.run({...base,query:'deep'});
    assert.deepEqual([folders.matches,folders.dirs],[['src/deep'],['src/deep']]);
    assert.deepEqual((await w.run({...base,query:'src/deep/'})).matches,['src/deep/readme.txt'],'a query with a slash matches by path');
    assert.equal((await w.run({...base,query:'readme',maxMatches:1})).truncated,true);
    assert.equal((await w.run({...base,query:'readme',maxVisited:3})).truncated,true);
    assert.deepEqual((await w.run({...base,query:'secret'})).matches,['secret-link.txt'],'a link is a name; its target is not walked');
    await refused(w.run({...base,query:''}),'bad-request');
  } finally {w.clean();}
});

test('a malformed request and a missing workspace are refused plainly',async()=>{
  const w=workspace();
  try {
    await refused(w.run({op:'format-the-disk',path:'a'}),'bad-request');
    const gone=new FileTransfer({fs:null,subprocess:localSubprocess(),root:join(w.base,'gone'),node:process.execPath,limits:LIMITS});
    await assert.rejects(gone.operate({op:'read',path:'a',...READ}),'a workspace directory that is not there is an error, not an empty answer');
    const noNode=new FileTransfer({fs:null,subprocess:localSubprocess(),root:w.root,limits:LIMITS});
    await refused(noNode.operate({op:'read',path:'a.txt',...READ}),'fs-unavailable');
  } finally {w.clean();}
});
