import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandboxEditorGuard, resolveSidebarSession } from './editor-guard.mjs';
import { installSidebarBridge } from './bridge.mjs';

const sandbox={workspace_id:'ws',kind:'sandbox',anchor_path:'/anchor',remote_root:'/workspace',generation:1};
const current=(ws=sandbox,sessionId='old')=>({sessionId,workspace:ws,anchor:ws.anchor_path,cwd:ws.anchor_path});
const destroyed={...sandbox,generation:2,error_code:'container-destroyed-externally',connection:{state:'suspended'}};
const changed=error=>error.status===409 && error.code==='environment-generation-changed';
const openDb=(file=':memory:')=>{
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS deployment(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  return {db,principal:'owner'};
};

test('native session cwd, not the panel selection, determines editor scope (owner scoped)',()=>{
  let principal;
  const locals=new Map([['file',{header:{cwd:'/elsewhere'}}],['local',{header:{cwd:'/local'}}]]);
  const deps={ctx:{sessions:{get:id=>locals.get(id)},workingDirectory:{get:s=>s===locals.get('file')?'/anchor/subdir':undefined}},
    workspaces:{byAnchor:(p,anchor)=>{principal=p;assert.equal(anchor,'/anchor');return p==='owner'?sandbox:undefined;}},router:{locate:p=>p==='/anchor/subdir'?{anchor:'/anchor'}:undefined}};
  assert.deepEqual(resolveSidebarSession(deps,'owner','file'),{sessionId:'file',cwd:'/anchor/subdir',anchor:'/anchor',workspace:sandbox});
  assert.equal(principal,'owner');
  assert.deepEqual(resolveSidebarSession(deps,'other','file').workspace,{anchor_path:'/anchor',host_id:null,state:'removed'});
  assert.equal(resolveSidebarSession(deps,'owner','local'),undefined);
  assert.equal(resolveSidebarSession(deps,'owner','missing'),undefined);
});

test('the binding survives a server restart; only a fresh session can adopt the new generation',t=>{
  const dir=mkdtempSync(join(tmpdir(),'sc15-editor-'));
  const file=join(dir,'test.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let store=openDb(file),guard=createSandboxEditorGuard(store);
  guard.bindRead(current());store.db.close();store=openDb(file);t.after(()=>store.db.close());guard=createSandboxEditorGuard(store);
  const recovered={...sandbox,generation:2};
  for (const ws of [destroyed,recovered]) {
    const old=current(ws);
    assert.deepEqual(guard.status(old),{changed:true,bound_generation:1,generation:2});
    assert.throws(()=>guard.checkWrite(old,old),changed);
    assert.throws(()=>guard.bindRead(old),changed);
  }
  const fresh=current(recovered,'new');
  assert.throws(()=>guard.checkWrite(fresh,fresh),changed,'unversioned raw write cannot adopt a restored generation');
  guard.bindRead(fresh);guard.checkWrite(fresh,fresh);
  guard.checkWrite(current(),current());
  assert.equal(guard.status(current({...sandbox,connection:{state:'suspended',code:'daemon-unavailable'}})).changed,false);
  assert.deepEqual(guard.status(current({...sandbox,kind:'host',error_code:'container-destroyed-externally'})),{changed:false});
  assert.deepEqual(guard.status(undefined),{changed:false});
});

test('native read binds; stale raw save is 409 even if generation changes while the draft uploads',async t=>{
  const store=openDb();t.after(()=>store.db.close());
  const guard=createSandboxEditorGuard(store);
  let ws=sandbox,saved=0,fallback=0,consumed=0;
  const exact=new Map(),webServer={exact,register:r=>{exact.set(r.path,r);return ()=>exact.delete(r.path);}};
  webServer.register({kind:'exact',path:'/sidebar/write',handler:(_req,res)=>{fallback++;res.writeHead(200);res.end('{}');}});
  t.after(installSidebarBridge({webServer,admit:r=>!r.denied,session:id=>id==='old'?current(ws,id):undefined,editorGuard:guard,
    git:()=>({}),files:()=>({operate:args=>{if(args.op==='write'){saved++;assert.equal(args.expectedMtimeMs,7);}return {mtimeMs:9};}})}));
  const request=async(path,url,payload,{beforeBody,denied}={})=>{
    const res={writeHead(n){this.status=n;},end(s){this.body=JSON.parse(s);}};
    await exact.get(path).handler({method:'POST',url,headers:{},denied,async *[Symbol.asyncIterator](){consumed++;beforeBody?.();yield payload;}},res);
    return res;
  };
  const path='/sidebar/write',url=path+'?sessionId=old&path=/workspace/file.txt&expectedMtimeMs=7';
  const read='/sidebar/api/fs.read';
  assert.equal((await request(read,read,JSON.stringify({sessionId:'old',path:'/workspace/file.txt'}))).status,200);
  assert.deepEqual(guard.status(current()),{changed:false,bound_generation:1,generation:1});
  assert.equal((await request(path,url,'saved')).status,200);assert.equal(saved,1);
  const mid=await request(path,url,'still in editor',{beforeBody:()=>{ws=destroyed;}});
  assert.equal(mid.status,409);assert.equal(mid.body.error.code,'environment-generation-changed');
  const was=consumed;
  const stale=await request(path,url,'do not consume');assert.equal(stale.status,409);assert.equal(stale.body.error.code,'environment-generation-changed');
  assert.equal((await request(path,url,'',{denied:true})).status,403);assert.equal(consumed,was);
  assert.equal(saved,1);assert.equal(fallback,0);
  assert.equal((await request(path,url.replace('sessionId=old','sessionId=local'),'local')).status,200);assert.equal(fallback,1);
});
