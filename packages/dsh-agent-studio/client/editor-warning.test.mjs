import test from 'node:test';
import assert from 'node:assert/strict';
import { watchEditorGeneration } from './workspaces-tab.mjs';

const settle=()=>new Promise(resolve=>setImmediate(resolve));
function observable(value) {
  const subscribers=new Set();
  return {getSnapshot:()=>value,subscribe:listener=>{subscribers.add(listener);return ()=>subscribers.delete(listener);},
    set:v=>{value=v;for(const sub of subscribers) sub();},count:()=>subscribers.size};
}

test('a mounted file gets a scoped warning after reconcile, without opening, reloading or reading its draft',async()=>{
  const seat={mounted:observable('old'),openTabs:observable([{sessionId:'old',kind:'editor'}])};
  const page=new EventTarget();page.document=new EventTarget();let tick;
  page.setInterval=fn=>{tick=fn;return 4;};page.clearInterval=id=>{assert.equal(id,4);tick=undefined;};
  let action,registered=0,removed=0,lang='zh',req=[],value={changed:false};
  let next;
  const off=watchEditorGeneration({seat,page,isZh:()=>lang==='zh',sidebar:{registerTabAction:a=>{assert.equal(action,undefined);registered++;action=a;return ()=>{removed++;action=undefined;};}},
    call:async(method,{session_id:id})=>{assert.equal(method,'editor.status');req.push(id);if(next){const p=next;next=undefined;return p;}return value;}});
  await settle();assert.deepEqual(req,['old']);assert.equal(action,undefined);
  value={changed:true,bound_generation:1,generation:2};page.dispatchEvent(new Event('focus'));await settle();
  assert.equal(action.label(),'环境已变更 · 请复制草稿');
  const tab={sessionId:'old',tabType:'editor',path:'note.md',isDir:false};
  assert.equal(action.when(tab),true);
  assert.equal(action.when({...tab,tabType:'files'}),true,'#211 merged files+editor tab must also trigger stale warning');
  for(const props of [{sessionId:'local'},{tabType:'terminal'},{path:''},{isDir:true},{tabType:'files',isDir:true},{tabType:'files',path:''}]) assert.equal(action.when({...tab,...props}),false);
  let strip;action.run({...tab,fail:message=>{strip=message;}});
  assert.match(strip,/工作区已变更.*复制草稿.*新会话/);
  assert.doesNotMatch(strip,/世代|1 → 2/);
  lang='en';assert.equal(action.label(),'Environment changed · Copy draft');action.run({...tab,fail:message=>{strip=message;}});
  assert.match(strip,/workspace has changed.*can no longer save.*copy the draft.*new session/);
  assert.doesNotMatch(strip,/generation|1 → 2/i);
  await tick();assert.equal(registered,1,'same generation does not churn the mounted tab');
  let late;next=new Promise(resolve=>late=resolve);void tick();
  value={changed:false};seat.mounted.set('local');seat.openTabs.set([{sessionId:'local',kind:'editor'}]);await settle();
  assert.equal(action,undefined);late({changed:true,generation:5,bound_generation:4});await settle();assert.equal(action,undefined);
  page.document.hidden=true;const count=req.length;await tick();assert.equal(req.length,count);
  seat.openTabs.set([]);page.document.hidden=false;page.dispatchEvent(new Event('focus'));await settle();assert.equal(req.length,count);
  off();assert.equal(tick,undefined);assert.equal(seat.mounted.count()+seat.openTabs.count(),0);assert.equal(removed,1);
});

test('a local seat displaying another session’s file warns only for the content session',async()=>{
  const file={sessionId:'local',kind:'editor',contentId:'dsh-resource://file/session/old%3Asandbox/note.txt'};
  const files={sessionId:'local',kind:'files',contentId:'dsh-resource://page/files'};
  const seat={mounted:observable('local'),openTabs:observable([file,{...file,contentId:file.contentId+'2'},files,{...file,sessionId:'hidden'}])};
  const page=new EventTarget();page.setInterval=()=>1;page.clearInterval=()=>{};
  let action;const requested=[];
  const off=watchEditorGeneration({seat,page,isZh:()=>false,sidebar:{registerTabAction:a=>{action=a;return ()=>{action=undefined;};}},
    call:async(_method,{session_id:id})=>{requested.push(id);return {changed:id==='old:sandbox',generation:2,bound_generation:1};}});
  await settle();assert.deepEqual(requested,['old:sandbox','local']);
  const tab={tabType:'editor',path:'note.txt',isDir:false};
  assert.equal(action.when({...tab,sessionId:'local'}),false);
  assert.equal(action.when({...tab,sessionId:'old:sandbox'}),true);
  seat.openTabs.set([files]);await settle();assert.equal(action,undefined);off();
});
