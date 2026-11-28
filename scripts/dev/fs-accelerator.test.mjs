import test from 'node:test';
import assert from 'node:assert/strict';
import {accelerateFs} from '../../packages/dsh-agent-studio/router/fs-accelerator.mjs';

function fakeFs(files) {
  const calls=[];
  const fs={
    calls,
    async resolve(path,options={}) {calls.push('resolve');const full=path.startsWith('/')?path:`${options.cwd}/${path}`;return {targetKey:full,displayPath:full};},
    async stat(target) {calls.push('stat');const entry=files[target.targetKey];return entry===undefined?undefined:entry.dir?{type:'directory',version:'d'}:{type:'file',size:entry.text.length,version:entry.version};},
    async lstat(path,options={}) {calls.push('lstat');const full=path.startsWith('/')?path:`${options.cwd}/${path}`;const entry=files[full];return entry===undefined?undefined:entry.dir?{type:'directory',version:'d'}:{type:entry.link?'symlink':'file',size:entry.text.length,version:entry.version};},
    async readText(target) {calls.push('readText');const entry=files[target.targetKey];if(entry.text.length>8) throw Object.assign(new Error('big'),{code:'FS_TOO_LARGE'});return entry.text;},
    async streamText(target) {calls.push('streamText');const text=files[target.targetKey].text;return (async function*(){yield text;})();},
    async writeText(target,text) {calls.push('writeText');files[target.targetKey]={text,version:String(Number(files[target.targetKey]?.version ?? 0)+1)};return {version:files[target.targetKey].version};},
  };
  return fs;
}
const collect=async stream=>{let out='';for await (const chunk of stream) out+=chunk;return out;};

test('repeated resolutions and directory checks are answered locally within their TTL',async()=>{
  let now=0;const base=fakeFs({'/w':{dir:true},'/w/a':{text:'hi',version:'1'}});
  const fs=accelerateFs(base,{clock:()=>now});
  for(let index=0;index<3;index++) {await fs.resolve('/w');await fs.lstat('/w');await fs.resolve('a',{cwd:'/w'});}
  assert.deepEqual(base.calls,['resolve','lstat','resolve']);
  now=5000;await fs.resolve('/w');
  assert.equal(base.calls.filter(call=>call==='resolve').length,3,'expired entries are fetched again');
});

test('file metadata is never served from cache',async()=>{
  const base=fakeFs({'/w/a':{text:'hi',version:'1'}}),fs=accelerateFs(base);
  const target=await fs.resolve('/w/a');
  await fs.stat(target);await fs.stat(target);
  assert.equal(base.calls.filter(call=>call==='stat').length,2);
});

test('a small file read after a fresh stat is one readText; large or unknown files stream',async()=>{
  const base=fakeFs({'/w/a':{text:'hi',version:'1'},'/w/big':{text:'0123456789abc',version:'1'},'/w/c':{text:'c',version:'1'}}),fs=accelerateFs(base);
  const small=await fs.resolve('/w/a');await fs.stat(small);
  assert.equal(await collect(await fs.streamText(small)),'hi');
  assert.ok(!base.calls.includes('streamText'));
  const big=await fs.resolve('/w/big');await fs.stat(big);
  assert.equal(await collect(await fs.streamText(big)),'0123456789abc','provider refusal falls back to the stream');
  const unknown=await fs.resolve('/w/c');
  await fs.streamText(unknown);
  assert.equal(base.calls.filter(call=>call==='streamText').length,2,'no fresh stat, no shortcut');
  assert.equal(fs.accelerationStats.smallReads,1);
});

test('any mutation drops every cache',async()=>{
  const base=fakeFs({'/w':{dir:true},'/w/a':{text:'hi',version:'1'}}),fs=accelerateFs(base);
  await fs.resolve('/w');await fs.lstat('/w');
  await fs.writeText(await fs.resolve('/w/a'),'new');
  await fs.resolve('/w');await fs.lstat('/w');
  assert.deepEqual(base.calls,['resolve','lstat','resolve','writeText','resolve','lstat']);
});

test('failed resolutions are not cached',async()=>{
  let fail=true;const base={async resolve(){if(fail) throw new Error('transient');return {targetKey:'/w'};}};
  const fs=accelerateFs(base);
  await assert.rejects(fs.resolve('/w'));fail=false;
  assert.equal((await fs.resolve('/w')).targetKey,'/w');
});

test('a regular-file lstat answers only the immediately following stat of the same target',async()=>{
  let now=0;const base=fakeFs({'/w/a':{text:'hi',version:'1'},'/w/l':{text:'x',version:'1',link:true}}),fs=accelerateFs(base,{clock:()=>now});
  const target=await fs.resolve('a',{cwd:'/w'});
  await fs.lstat('a',{cwd:'/w'});
  assert.equal((await fs.stat(target)).version,'1');
  assert.deepEqual(base.calls,['resolve','lstat'],'coalesced: no second metadata round trip');
  await fs.stat(target);
  assert.deepEqual(base.calls,['resolve','lstat','stat'],'the seed is single-use');
  await fs.lstat('a',{cwd:'/w'});now+=500;await fs.stat(target);
  assert.equal(base.calls.at(-1),'stat','an expired seed is not used');
  const link=await fs.resolve('l',{cwd:'/w'});await fs.lstat('l',{cwd:'/w'});await fs.stat(link);
  assert.equal(base.calls.at(-1),'stat','symlinks always ask the provider');
});

test('past the TTL a cached entry is served at once and refreshed once in the background',async()=>{
  let now=0;const base=fakeFs({'/w':{dir:true}}),fs=accelerateFs(base,{clock:()=>now,resolveTtlMs:1000,directoryTtlMs:1000,maxStaleMs:10000});
  await fs.resolve('/w');await fs.lstat('/w');
  now=2000;
  await fs.resolve('/w');await fs.lstat('/w');await fs.resolve('/w');await fs.lstat('/w');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(base.calls,['resolve','lstat','resolve','lstat'],'one background refresh each, callers never waited');
  now=20000;await fs.lstat('/w');
  assert.equal(base.calls.length,5,'beyond maxStale the caller waits for the provider');
});

test('a mutation during a background refresh keeps the refreshed value out',async()=>{
  let now=0,release;const files={'/w':{dir:true},'/w/a':{text:'x',version:'1'}};
  const base=fakeFs(files);const slow=base.lstat.bind(base);
  const fs=accelerateFs(base,{clock:()=>now,directoryTtlMs:1000});
  await fs.lstat('/w');now=2000;
  base.lstat=(...args)=>new Promise(resolve=>{release=()=>resolve(slow(...args));});
  await fs.lstat('/w');
  await fs.writeText(await fs.resolve('/w/a'),'y');
  release();await new Promise(resolve=>setImmediate(resolve));
  base.lstat=slow;await fs.lstat('/w');
  assert.equal(base.calls.filter(call=>call==='lstat').length,3,'invalidated entry is fetched again, not resurrected');
});
