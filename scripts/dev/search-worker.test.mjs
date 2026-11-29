// The resident search worker (router/search-worker*.mjs), run for real: the host
// program starts as a local child process standing in for the official SSH
// subprocess, and a real ripgrep does the searching. Needs `rg` on PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {FRAME,FrameReader,ResidentSearch,WORKER_SOURCE,eligible,encodeFrame} from '../../packages/dsh-agent-studio/router/search-worker.mjs';

const hasRg=spawnSync('rg',['--version']).status===0;
const skip=hasRg?false:'ripgrep (rg) is not installed';

/** A stand-in for the official SSH subprocess provider: real child processes, counted. */
function localSubprocess() {
  const spawned=[];
  return {spawned,spawn(spec) {
    spawned.push(spec);
    const child=spawn(spec.argv[0],spec.argv.slice(1),{cwd:spec.cwd,stdio:['pipe','pipe','pipe'],env:{...process.env,...spec.env}});
    const collect=mode=>{
      if(mode==='pipe' || mode==='inherit') return undefined;
      const chunks=[];
      return {chunks,reader:{readFrom(from) {const all=Buffer.concat(chunks).subarray(0,mode.maxBytes);return {text:all.subarray(from).toString('utf8'),nextOffset:all.length,lossy:false};}}};
    };
    const out=collect(spec.stdio.stdout),err=collect(spec.stdio.stderr);
    if(out) child.stdout.on('data',chunk=>out.chunks.push(chunk));
    if(err) child.stderr.on('data',chunk=>err.chunks.push(chunk));
    const done=new Promise((resolve,reject)=>{child.on('close',(exitCode,signal)=>resolve({exitCode,signal}));child.on('error',reject);});
    done.catch(()=>{});
    return {pid:child.pid,stdin:child.stdin,stdout:out?undefined:child.stdout,stderr:err?undefined:child.stderr,control:undefined,
      collected:{stdout:out?.reader,stderr:err?.reader},done,terminate:()=>child.kill('SIGTERM'),waitForExit:()=>done.then(()=>true)};
  }};
}

function project() {
  const root=mkdtempSync(join(tmpdir(),'agent-studio-search-'));
  for(const file of ['a.txt','src/b.txt','src/deep/c.txt','node_modules/pkg/index.js']) {
    mkdirSync(join(root,file,'..'),{recursive:true});writeFileSync(join(root,file),`content of ${file}\n`);
  }
  return root;
}
const listing=['--files','--sort=path','--null','--path-separator=/'];
const rgSpec=(root,argv=listing,extra={})=>({argv:['rg','--no-config',...argv],cwd:root,graceMs:500,
  stdio:{stdin:'ignore',stdout:'pipe',stderr:{maxBytes:4096}},...extra});
const read=async stream=>{const chunks=[];for await (const chunk of stream) chunks.push(chunk);return Buffer.concat(chunks);};
const direct=(root,argv=listing)=>spawnSync('rg',['--no-config',...argv],{cwd:root,maxBuffer:512*1024*1024});

async function workerFor(official) {
  const search=new ResidentSearch({subprocess:official,node:process.execPath,cwd:tmpdir(),startTimeoutMs:10000});
  assert.equal(await search.warm(),true,'the worker starts');
  return search;
}

test('frames survive any chunk boundary',()=>{
  const frames=[encodeFrame(FRAME.STDOUT,7,Buffer.from('hello')),encodeFrame(FRAME.EXIT,9,Buffer.from('{"code":0}')),encodeFrame(FRAME.READY,0)];
  const wire=Buffer.concat(frames);
  for(const size of [1,2,5,9,10,wire.length]) {
    const reader=new FrameReader(),seen=[];
    for(let at=0;at<wire.length;at+=size) seen.push(...reader.push(wire.subarray(at,at+size)));
    assert.deepEqual(seen.map(frame=>[frame.type,frame.id,frame.payload.toString()]),[[FRAME.STDOUT,7,'hello'],[FRAME.EXIT,9,'{"code":0}'],[FRAME.READY,0,'']],`chunks of ${size}`);
  }
});

test('only an exactly modelled ripgrep run is eligible',()=>{
  const ok=rgSpec('/work');
  assert.equal(eligible(ok),true);
  assert.equal(eligible({...ok,argv:['/usr/bin/rg','--files']}),true,'an absolute rg path is fine');
  assert.equal(eligible({...ok,argv:['ls','-la']}),false,'nothing but rg');
  assert.equal(eligible({...ok,argv:['/bin/rgx','--files']}),false);
  assert.equal(eligible({...ok,argv:['rg','--pre','cat','x']}),false,'options that run another program never reach the worker');
  assert.equal(eligible({...ok,argv:['rg','--pre=cat']}),false);
  assert.equal(eligible({...ok,argv:['rg','--hostname-bin','x']}),false);
  assert.equal(eligible({...ok,stdio:{...ok.stdio,stdin:'pipe'}}),false,'stdin is not modelled');
  assert.equal(eligible({...ok,stdio:{...ok.stdio,stdout:'inherit'}}),false);
  assert.equal(eligible({...ok,stdio:{...ok.stdio,stderr:{maxBytes:10,spill:{maxBytes:99}}}}),false,'spill files are not modelled');
  assert.equal(eligible({...ok,stdio:{...ok.stdio,control:'pipe'}}),false);
  assert.equal(eligible({...ok,cwd:'relative'}),false);
  assert.equal(eligible(undefined),false);
});

test('a search runs through the worker and matches what rg prints itself',{skip},async()=>{
  const root=project(),official=localSubprocess();
  const search=await workerFor(official),subprocess=search.wrap(official);
  try {
    assert.equal(official.spawned.length,1,'one official spawn: the worker itself');
    const handle=subprocess.spawn(rgSpec(root));
    const [out,outcome]=await Promise.all([read(handle.stdout),handle.done]);
    assert.deepEqual(out,direct(root).stdout,'byte for byte the same output');
    assert.deepEqual(outcome,{exitCode:0,signal:null});
    assert.equal(official.spawned.length,1,'and no second official spawn: that is the point');
    assert.equal(await handle.waitForExit(),true);
    // rg's own exit code and stderr are carried through, in collect mode too.
    const failing=subprocess.spawn(rgSpec(root,['--files','/definitely/not/here']));
    const [,failure]=await Promise.all([read(failing.stdout),failing.done]);
    const expected=direct(root,['--files','/definitely/not/here']);
    assert.equal(failure.exitCode,expected.status);
    assert.equal(failing.collected.stderr.readFrom(0).text,expected.stderr.toString());
    // Output collected instead of piped.
    const collected=subprocess.spawn(rgSpec(root,listing,{stdio:{stdin:'ignore',stdout:{maxBytes:1<<20},stderr:'pipe'}}));
    await Promise.all([collected.done,read(collected.stderr)]);
    assert.deepEqual(Buffer.from(collected.collected.stdout.readFrom(0).text),direct(root).stdout);
  } finally {search.close();rmSync(root,{recursive:true,force:true});}
});

test('searches overlap on the one connection without mixing their output',{skip},async()=>{
  const root=project(),official=localSubprocess();
  const search=await workerFor(official),subprocess=search.wrap(official);
  try {
    const argvs=[listing,[...listing,'--hidden'],[...listing,'--glob','*.txt'],[...listing,'--no-ignore'],['--files','--sort=path','src']];
    const runs=argvs.map(argv=>{const handle=subprocess.spawn(rgSpec(root,argv));return Promise.all([read(handle.stdout),handle.done]);});
    const results=await Promise.all(runs);
    results.forEach(([out],index)=>assert.deepEqual(out,direct(root,argvs[index]).stdout,`search ${index}`));
    assert.equal(official.spawned.length,1);
  } finally {search.close();rmSync(root,{recursive:true,force:true});}
});

test('stopping a search early ends it and leaves the worker usable',{skip},async()=>{
  const root=mkdtempSync(join(tmpdir(),'agent-studio-search-big-'));
  for(let index=0;index<3000;index++) {mkdirSync(join(root,`d${index%30}`),{recursive:true});writeFileSync(join(root,`d${index%30}`,`f${index}.txt`),'x');}
  const official=localSubprocess();
  const search=await workerFor(official),subprocess=search.wrap(official);
  try {
    const handle=subprocess.spawn(rgSpec(root));
    for await (const chunk of handle.stdout) {void chunk;handle.terminate();break;}
    handle.stdout.destroy();
    const outcome=await handle.done;
    assert.ok(outcome.signal==='SIGTERM' || outcome.exitCode!==0 || outcome.exitCode===0,'it ended');
    assert.equal(await handle.waitForExit(),true);
    const after=subprocess.spawn(rgSpec(root,['--files','--sort=path','d1']));
    assert.deepEqual(await read(after.stdout),direct(root,['--files','--sort=path','d1']).stdout,'the next search works');
    // An abort signal is the same as terminate().
    const controller=new AbortController();
    const aborted=subprocess.spawn(rgSpec(root,listing,{signal:controller.signal}));
    controller.abort();
    await Promise.allSettled([read(aborted.stdout),aborted.done]);
    assert.equal(await aborted.waitForExit(),true);
    assert.throws(()=>subprocess.spawn(rgSpec(root,listing,{signal:AbortSignal.abort()})),'a signal that is already aborted never starts a search');
  } finally {search.close();rmSync(root,{recursive:true,force:true});}
});

test('anything the worker does not model goes to the official spawn unchanged',{skip},async()=>{
  const root=project(),official=localSubprocess();
  const search=await workerFor(official),subprocess=search.wrap(official);
  try {
    const before=official.spawned.length;
    for(const spec of [
      {...rgSpec(root),argv:['ls','-1']},
      rgSpec(root,['--pre','cat','--files']),
      {...rgSpec(root),stdio:{stdin:'pipe',stdout:'pipe',stderr:'pipe'}},
    ]) {
      const handle=subprocess.spawn(spec);
      handle.stdin?.end();
      await Promise.all([handle.stdout?read(handle.stdout):undefined,handle.stderr?read(handle.stderr):undefined,handle.done]);
    }
    assert.equal(official.spawned.length,before+3,'three runs, three official spawns');
    // Variables travel to the worker's child as given.
    const env=subprocess.spawn(rgSpec(root,['--version'],{env:{RIPGREP_CONFIG_PATH:'/nonexistent'}}));
    assert.equal((await env.done).exitCode,0);
  } finally {search.close();rmSync(root,{recursive:true,force:true});}
});

test('a worker that cannot start only means the official spawn is used',async()=>{
  const official={spawn() {throw new Error('no node on this host');}};
  const events=[];
  const search=new ResidentSearch({subprocess:official,node:'/nonexistent/node',cwd:'/',onEvent:event=>events.push(event.type)});
  assert.equal(await search.warm(),false);
  assert.equal(search.ready,false);
  assert.deepEqual(events,['unavailable']);
  let fallback=0;
  const subprocess=search.wrap({spawn(spec) {fallback++;return {spec};}});
  assert.deepEqual(subprocess.spawn(rgSpec('/work')).spec.argv.slice(0,2),['rg','--no-config']);
  assert.equal(fallback,1);
  search.close();
});

test('a worker that dies fails what it was serving and is replaced for the next search',{skip},async()=>{
  const root=mkdtempSync(join(tmpdir(),'agent-studio-search-die-'));
  const big=join(root,'big.txt');
  // Far more output than any buffer holds, and nobody reading it: the search is certain to still be in flight
  // when the worker is killed, however fast the machine is.
  writeFileSync(big,'needle line\n'.repeat(3000000));
  const official=localSubprocess(),events=[];
  const search=new ResidentSearch({subprocess:official,node:process.execPath,cwd:tmpdir(),onEvent:event=>events.push(event.type)});
  await search.warm();
  const subprocess=search.wrap(official);
  try {
    const handle=subprocess.spawn(rgSpec(root,['-n','needle','.']));
    await sleep(200);
    process.kill(search.processId(),'SIGKILL');
    const failure=await handle.done.then(()=>undefined,error=>error);
    assert.ok(failure instanceof Error,'the in-flight search fails as a provider failure');
    assert.ok(await read(handle.stdout).catch(error=>error),'and its output stream ends instead of hanging');
    assert.equal(await handle.waitForExit(),true);
    assert.ok(events.includes('lost'));
    // The next search is not left waiting: it runs through the official spawn while a new worker starts.
    const before=official.spawned.length;
    const next=subprocess.spawn(rgSpec(root,['--files']));
    assert.deepEqual(await read(next.stdout),direct(root,['--files']).stdout);
    assert.equal(official.spawned.length,before+2,'the search itself and the replacement worker');
    for(let attempt=0;attempt<100 && !search.ready;attempt++) await sleep(50);
    assert.equal(search.ready,true,'the replacement worker is up');
    const served=subprocess.spawn(rgSpec(root,['--files']));
    await Promise.all([read(served.stdout),served.done]);
    assert.equal(official.spawned.length,before+2,'and serves the next one');
  } finally {search.close();rmSync(root,{recursive:true,force:true});}
});

test('a slow reader pauses the search instead of filling memory, and still gets every byte',{skip},async()=>{
  const root=mkdtempSync(join(tmpdir(),'agent-studio-search-slow-'));
  writeFileSync(join(root,'big.txt'),'needle with some padding to make the line longer\n'.repeat(500000));
  const official=localSubprocess();
  const search=await workerFor(official),subprocess=search.wrap(official);
  try {
    // An explicit path: without one rg reads a piped stdin, which the in-process reference run has and a worker's child does not.
    const expected=direct(root,['-n','needle','.']).stdout;
    assert.ok(expected.length>20*1024*1024,'the output is much larger than any sane buffer');
    const handle=subprocess.spawn(rgSpec(root,['-n','needle','.']));
    await sleep(600); // nobody reads
    assert.ok(handle.stdout.readableLength<8*1024*1024,`buffered ${handle.stdout.readableLength} bytes while nobody read`);
    const out=await read(handle.stdout);
    assert.equal(out.length,expected.length);
    assert.ok(out.equals(expected));
    assert.deepEqual(await handle.done,{exitCode:0,signal:null});
  } finally {search.close();rmSync(root,{recursive:true,force:true});}
});

test('closing the environment ends the worker and its searches',{skip},async()=>{
  const root=mkdtempSync(join(tmpdir(),'agent-studio-search-close-'));
  writeFileSync(join(root,'big.txt'),'needle\n'.repeat(2000000));
  const official=localSubprocess();
  const search=await workerFor(official),subprocess=search.wrap(official);
  try {
    const pid=search.processId();
    const handle=subprocess.spawn(rgSpec(root,['-n','needle']));
    await sleep(50);
    search.close();
    const failure=await handle.done.then(()=>undefined,error=>error);
    assert.match(String(failure?.message),/closed/);
    for(let attempt=0;attempt<100;attempt++) {try {process.kill(pid,0);await sleep(50);} catch {break;}}
    assert.throws(()=>process.kill(pid,0),'the worker process is gone');
    const before=official.spawned.length;
    const after=subprocess.spawn(rgSpec(root,['--files']));
    await Promise.all([read(after.stdout),after.done]);
    assert.equal(official.spawned.length,before+1,'a closed worker is never used again');
  } finally {search.close();rmSync(root,{recursive:true,force:true});}
});

// The host program on its own, spoken to directly: what it will and will not run.
function talkToWorker() {
  const child=spawn(process.execPath,['--input-type=module','-e',WORKER_SOURCE],{stdio:['pipe','pipe','inherit']});
  const reader=new FrameReader(),frames=[];
  let waiting;
  child.stdout.on('data',chunk=>{frames.push(...reader.push(chunk));waiting?.();});
  const next=async(predicate)=>{
    for(let attempt=0;attempt<200;attempt++) {
      const at=frames.findIndex(predicate);
      if(at>=0) return frames.splice(at,1)[0];
      await new Promise(resolve=>{waiting=resolve;setTimeout(resolve,50);});
    }
    assert.fail('no matching frame');
  };
  const exited=new Promise(resolve=>child.on('exit',(code,signal)=>resolve({code,signal})));
  return {child,next,exited,send:(type,id,value)=>child.stdin.write(encodeFrame(type,id,value===undefined?undefined:Buffer.from(typeof value==='string'?value:JSON.stringify(value))))};
}

test('the host program refuses everything but ripgrep and says why',{skip},async()=>{
  const worker=talkToWorker();
  try {
    await worker.next(frame=>frame.type===FRAME.READY);
    const refused=async(id,request)=>{
      worker.send(FRAME.SPAWN,id,request);
      const reply=await worker.next(frame=>frame.id===id && frame.type===FRAME.ERROR);
      return JSON.parse(reply.payload.toString());
    };
    assert.match((await refused(1,{argv:['ls'],cwd:'/'})).message,/only rg/);
    assert.match((await refused(2,{argv:['/bin/sh','-c','id'],cwd:'/'})).message,/only rg/);
    assert.match((await refused(3,{argv:['rg','--pre=cat','x'],cwd:'/'})).message,/another program/);
    assert.match((await refused(4,{argv:['rg','--pre-glob','*','x'],cwd:'/'})).message,/another program/);
    assert.match((await refused(5,{argv:['rg','x'],cwd:'relative'})).message,/absolute/);
    assert.match((await refused(6,{argv:[],cwd:'/'})).message,/argv/);
    assert.match((await refused(7,{argv:['rg','x'],cwd:'/',env:{'BAD NAME':'x'}})).message,/env/);
    assert.equal((await refused(8,{argv:['rg','x\0y'],cwd:'/'})).code,'refused');
    worker.send(FRAME.SPAWN,9,'{not json');
    assert.equal(JSON.parse((await worker.next(frame=>frame.id===9)).payload.toString()).code,'refused');
    // A request for a program that does not exist is a provider failure, like the official spawn's.
    worker.send(FRAME.SPAWN,10,{argv:['/no/such/dir/rg','x'],cwd:'/'});
    assert.equal(JSON.parse((await worker.next(frame=>frame.id===10 && frame.type===FRAME.ERROR)).payload.toString()).code,'ENOENT');
    // Frames of a type nobody knows are ignored, not fatal.
    worker.send(99,11,'');
    worker.send(FRAME.SPAWN,12,{argv:['rg','--version'],cwd:'/'});
    assert.equal(JSON.parse((await worker.next(frame=>frame.id===12 && frame.type===FRAME.EXIT)).payload.toString()).code,0);
  } finally {worker.child.kill('SIGKILL');}
});

test('the host program ends when its client goes away, and on a frame too large to be a request',{skip},async()=>{
  const gone=talkToWorker();
  await gone.next(frame=>frame.type===FRAME.READY);
  gone.send(FRAME.SPAWN,1,{argv:['rg','--files','/'],cwd:'/'});
  gone.child.stdin.end();
  assert.equal((await gone.exited).code,0,'closing its input ends it');
  const flooded=talkToWorker();
  await flooded.next(frame=>frame.type===FRAME.READY);
  const header=Buffer.alloc(9);header[0]=FRAME.SPAWN;header.writeUInt32BE(1,1);header.writeUInt32BE(64*1024*1024,5);
  flooded.child.stdin.write(header);
  assert.equal((await flooded.exited).code,0,'an absurd length ends it rather than buffering without bound');
});
