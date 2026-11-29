// Polling change observation for remote environments (router/fs-watch.mjs),
// with a fake file system and manual timers: nothing here waits for real time.
import test from 'node:test';
import assert from 'node:assert/strict';
import {withPollingWatch} from '../../packages/dsh-agent-studio/router/fs-watch.mjs';

function fixture() {
  const state=new Map(); // targetKey -> info | undefined
  const calls=[];
  const fs={
    async stat(target) {calls.push(['stat',target.targetKey]);if(state.get(target.targetKey)==='throw') throw new Error('connection lost');return state.get(target.targetKey);},
    async writeText(target,content) {calls.push(['writeText',target.targetKey]);state.set(target.targetKey,{type:'file',version:`v${calls.length}`,size:content.length});},
    async readText() {return 'x';},
    sandboxMode:'workspace-write',
  };
  const timers=[];
  const setTimer=(fn,ms)=>{const timer={fn,ms,cleared:false,unref() {}};timers.push(timer);return timer;};
  const clearTimer=timer=>{if(timer) timer.cleared=true;};
  const live=()=>timers.filter(timer=>!timer.cleared);
  // Fire every pending interval timer once and let the checks settle.
  const tick=async()=>{const pending=live();assert.ok(pending.length>0,'a timer is pending');for(const timer of pending) {timer.cleared=true;timer.fn();}await settle();};
  const settle=async()=>{for(let i=0;i<10;i++) await new Promise(resolve=>setImmediate(resolve));};
  return {state,calls,fs,timers,live,tick,settle,setTimer,clearTimer};
}
const file=(version,size=1)=>({type:'file',version,size});
const directory=version=>({type:'directory',version});

test('a watch reports changes after its baseline, once per change',async()=>{
  const f=fixture(),watched=withPollingWatch(f.fs,{intervalMs:50,setTimer:f.setTimer,clearTimer:f.clearTimer});
  const target={targetKey:'/p/a.txt'};
  f.state.set(target.targetKey,file('v1'));
  const events=[];
  const stop=await watched.watch(target,error=>events.push(error?.message ?? 'changed'),new AbortController().signal);
  assert.deepEqual(events,[],'the baseline is not a change');
  assert.equal(f.live()[0].ms,50);
  await f.tick();
  assert.deepEqual(events,[],'unchanged means silent');
  f.state.set(target.targetKey,file('v2'));
  await f.tick();
  assert.deepEqual(events,['changed']);
  await f.tick();
  assert.deepEqual(events,['changed'],'a change is reported once, not at every tick');
  f.state.set(target.targetKey,file('v2',99));
  await f.tick();
  assert.deepEqual(events,['changed','changed'],'a size change counts even with the same token');
  await stop();
});

test('a directory is watched through its own version, an absent path for its creation',async()=>{
  const f=fixture(),watched=withPollingWatch(f.fs,{setTimer:f.setTimer,clearTimer:f.clearTimer});
  const dir={targetKey:'/p'},later={targetKey:'/p/new.txt'};
  f.state.set(dir.targetKey,directory('d1'));
  const events=[];
  await watched.watch(dir,error=>events.push(['dir',error?.message ?? 'changed']),new AbortController().signal);
  await watched.watch(later,error=>events.push(['later',error?.message ?? 'changed']),new AbortController().signal);
  f.state.set(dir.targetKey,directory('d2'));
  await f.tick();
  assert.deepEqual(events.filter(event=>event[0]==='dir'),[['dir','changed']],'an entry added or removed moves the directory token');
  f.state.set(later.targetKey,file('n1'));
  await f.tick();
  assert.deepEqual(events.filter(event=>event[0]==='later'),[['later','changed']],'the path appearing is a change');
  assert.deepEqual(f.calls.filter(call=>call[1]==='/p').length>=2,true);
  assert.ok(f.calls.every(call=>call[0]==='stat'),'one stat per check, never a listing');
});

test('a mutation through this file system re-checks every watch at once',async()=>{
  const f=fixture(),watched=withPollingWatch(f.fs,{intervalMs:60000,setTimer:f.setTimer,clearTimer:f.clearTimer});
  const target={targetKey:'/p/a.txt'};
  f.state.set(target.targetKey,file('v0'));
  const events=[];
  await watched.watch(target,()=>events.push('changed'),new AbortController().signal);
  await watched.writeText(target,'hello');
  await f.settle();
  assert.deepEqual(events,['changed'],'the agent\'s own write shows up without waiting for the interval');
  assert.equal(f.live().length,1,'and the interval timer is rearmed');
  assert.equal(watched.sandboxMode,'workspace-write','plain properties pass through');
  assert.equal(await watched.readText(target),'x','other methods pass through');
});

test('overlapping triggers never stack checks: at most one running and one more',async()=>{
  const f=fixture();
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const original=f.fs.stat.bind(f.fs);let inFlight=0,maxInFlight=0,checks=0;
  f.fs.stat=async target=>{checks++;inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);if(checks===2) await gate;inFlight--;return original(target);};
  const watched=withPollingWatch(f.fs,{intervalMs:60000,setTimer:f.setTimer,clearTimer:f.clearTimer});
  const target={targetKey:'/p/a.txt'};
  f.state.set(target.targetKey,file('v0'));
  await watched.watch(target,()=>{},new AbortController().signal);
  const writes=[watched.writeText(target,'a'),watched.writeText(target,'b'),watched.writeText(target,'c')];
  await Promise.all(writes);
  await f.settle();
  release();await f.settle();
  assert.equal(maxInFlight,1,'a slow host never gets a second request for the same target');
  assert.ok(checks<=4,`three mutations cost a bounded number of checks (${checks})`);
});

test('a failing check is reported once and ends the watch; aborting stops it quietly',async()=>{
  const f=fixture(),watched=withPollingWatch(f.fs,{setTimer:f.setTimer,clearTimer:f.clearTimer});
  const target={targetKey:'/p/a.txt'};
  f.state.set(target.targetKey,file('v1'));
  const events=[];
  await watched.watch(target,error=>events.push(error?.message ?? 'changed'),new AbortController().signal);
  f.state.set(target.targetKey,'throw');
  await f.tick();
  assert.deepEqual(events,['connection lost']);
  assert.equal(f.live().length,0,'no further polling after a failure');
  // Abort: no more checks, no events.
  const other={targetKey:'/p/b.txt'};
  f.state.set(other.targetKey,file('v1'));
  const controller=new AbortController(),seen=[];
  const stop=await watched.watch(other,()=>seen.push('changed'),controller.signal);
  const before=f.calls.length;
  controller.abort();
  await f.settle();
  f.state.set(other.targetKey,file('v2'));
  await watched.writeText(other,'x').catch(()=>{});
  await f.settle();
  assert.deepEqual(seen,[]);
  assert.equal(f.calls.filter(call=>call[0]==='stat').length,before,'no check ran after the abort');
  await stop();
  // A signal that is already aborted never starts a watch.
  await assert.rejects(watched.watch(other,()=>{},AbortSignal.abort()));
});

test('checks read through the raw file system when one is given, so a cache cannot hide a change',async()=>{
  const f=fixture();
  const stale={async stat() {return file('stale');}};
  const watched=withPollingWatch(stale,{statFs:f.fs,setTimer:f.setTimer,clearTimer:f.clearTimer});
  const target={targetKey:'/p/a.txt'};
  f.state.set(target.targetKey,file('v1'));
  const events=[];
  await watched.watch(target,()=>events.push('changed'),new AbortController().signal);
  f.state.set(target.targetKey,file('v2'));
  await f.tick();
  assert.deepEqual(events,['changed']);
});
