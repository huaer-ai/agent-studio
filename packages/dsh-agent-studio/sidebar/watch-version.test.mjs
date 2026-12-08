import test from 'node:test';
import assert from 'node:assert/strict';
import {FileTransfer} from '../transfer/file-transfer.mjs';
import {createPollingWatcher} from './raw-routes.mjs';

test('the live tree uses the file version from listDir to notice equal-length changes without per-entry stats',async()=>{
  let version='v1',outsideVersion='private1',stats=0,lists=0,tick;
  const fs={resolve:async()=>'/project',contains:(root,target)=>root===target || target.startsWith(root+'/'),
    stat:async()=>{stats++;return {type:'directory'};},
    listDir:async()=>{lists++;return [
      {name:'f',target:'/project/f',type:'file',size:3,version},
      {name:'outside-link',target:'/outside',type:'file',size:9,version:outsideVersion},
    ];}};
  const transfer=new FileTransfer({fs,root:'/project'});
  const changed=[];
  const watcher=createPollingWatcher({list:path=>transfer.list(path),push:dir=>changed.push(dir),
    setTimer:fn=>{tick=fn;return 1;},clearTimer:()=>{}});
  try {
    assert.deepEqual((await transfer.list('')).entries,[{name:'f',type:'file',size:3,version:'v1'},{name:'outside-link',type:'other'}]);
    watcher.add('tree-root','');await tick();await tick();assert.deepEqual(changed,[]);
    outsideVersion='private2';await tick();assert.deepEqual(changed,[]);
    version='v2';await tick();await tick();assert.deepEqual(changed,['tree-root']);
    assert.equal(stats,lists,'one directory stat per fallback list, never one per child');
  } finally {watcher.close();}
});

test('an expanded sandbox folder notices an equal-size rewrite with one workspace list per poll',async()=>{
  const root='/host/project',dir=`${root}/src`,requests=[],notices=[];
  let version='v1',tick;
  const daemon={fsWorkspaceList:async request=>{
    requests.push(request);
    return {truncated:false,entries:[{name:'f.txt',type:'file',size:3,version},{name:'sibling',type:'file',size:1,version:'stable'}]};
  }};
  const transfer=new FileTransfer({fs:{daemon,sandboxMode:'workspace-write'},daemon,root:'/workspace',hostRoot:root});
  const watcher=createPollingWatcher({list:relative=>transfer.list(relative),push:key=>notices.push(key),
    setTimer:fn=>{tick=fn;return 1;},clearTimer:()=>{}});
  try {
    watcher.add(dir,'src');await tick();assert.deepEqual(notices,[]);
    version='v2';await tick();assert.deepEqual(notices,[dir]);
    await tick();assert.deepEqual(notices,[dir]);
    assert.equal(requests.length,3);
    for(const request of requests) assert.deepEqual([request.root,request.path,request.strictRoot],[root,'src',true]);
  } finally {watcher.close();}
});
