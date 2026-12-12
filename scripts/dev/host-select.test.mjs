// Choosing a host by tags (FR-15, SC-17): the probe's parsing, the headroom score, and the ranking with its reasons,
// on a real store with the probe replaced by a table, plus the real probe script run on this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../packages/dsh-agent-studio/store.mjs';
import {HostProvider} from '../../packages/dsh-agent-studio/providers/host-provider.mjs';
import {RESOURCES_SCRIPT,headroom,parseResources} from '../../packages/dsh-agent-studio/hosts/ssh-host.mjs';

const full=(cores,load1,total,available)=>({cores,load1,memory_total_kb:total,memory_available_kb:available,disk_free_kb:1e6});

test('the probe output is read as numbers where the host says them and null where it does not',()=>{
  assert.deepEqual(parseResources('cores=8\nload1=0.50\nmemory=16000000 8000000\ndisk_free_kb=12345\n'),{cores:8,load1:0.5,memory_total_kb:16000000,memory_available_kb:8000000,disk_free_kb:12345});
  assert.deepEqual(parseResources('cores=\nload1=\nmemory=\ndisk_free_kb=\n'),{cores:null,load1:null,memory_total_kb:null,memory_available_kb:null,disk_free_kb:null});
  assert.deepEqual(parseResources('cores=0\nload1=-1\nmemory=0 0\n'),{cores:null,load1:null,memory_total_kb:null,memory_available_kb:null,disk_free_kb:null},'zero cores and zero memory are "unknown", not a host with none');
  assert.deepEqual(parseResources('cores=abc\nload1=1;rm -rf /\nmemory=9 x\n').cores,null,'nothing but plain numbers is believed');
  assert.deepEqual(parseResources(''),{cores:null,load1:null,memory_total_kb:null,memory_available_kb:null,disk_free_kb:null});
});

test('headroom: idle cores and available memory, averaged over what is known; unknown when nothing is',()=>{
  assert.deepEqual(headroom(full(4,0,100,100)),{score:1,unknown:false});
  assert.deepEqual(headroom(full(4,4,100,0)),{score:0,unknown:false});
  assert.deepEqual(headroom(full(4,1,100,50)),{score:0.625,unknown:false},'(0.75 + 0.5) / 2');
  assert.deepEqual(headroom(full(4,9,100,200)),{score:0.5,unknown:false},'load above the cores and memory above the total are clamped');
  assert.deepEqual(headroom({cores:4,load1:1,memory_total_kb:null,memory_available_kb:null}),{score:0.75,unknown:false},'one known half is used alone');
  assert.deepEqual(headroom({cores:null,load1:null,memory_total_kb:null,memory_available_kb:null}),{score:0,unknown:true});
});

test('the real probe script, run here, reports numbers this machine can be checked against',()=>{
  const output=execFileSync('sh',['-c',RESOURCES_SCRIPT],{encoding:'utf8'});
  const resources=parseResources(output);
  assert.ok(resources.cores>=1,output);
  assert.ok(resources.load1>=0);
  assert.ok(resources.memory_total_kb>0 && resources.memory_available_kb>0 && resources.memory_available_kb<=resources.memory_total_kb);
  assert.ok(resources.disk_free_kb>0);
  assert.equal(headroom(resources).unknown,false);
});

function fixture(table) {
  const root=mkdtempSync(join(tmpdir(),'agent-studio-select-'));
  const store=new Store(root),principal=store.principal;
  const probed=[];let running=0,peak=0;
  const resources=async(alias)=>{
    probed.push(alias);running++;peak=Math.max(peak,running);
    await new Promise(resolve=>setTimeout(resolve,15));
    running--;
    const answer=table[alias];
    if(answer instanceof Error) throw answer;
    return answer;
  };
  const provider=new HostProvider({store,modules:'/nonexistent',resources,clock:()=>new Date('2026-11-29T12:00:00Z')});
  const add=(name,{tags=[],state='ready',workspaces=0}={})=>{
    const host_id=`host-${name}`;
    store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
      VALUES(?,?,?,'ssh',?,?,?,1,'{}','t','t')`).run(host_id,principal,name,name,JSON.stringify(tags),state);
    for(let i=0;i<workspaces;i++) {
      store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'ready','t','t')`).run(`ws-${name}-${i}`,principal,`w${i}`,host_id,`/r/${i}`,`/a/${name}-${i}`);
    }
    return host_id;
  };
  return {store,principal,provider,add,probed,peak:()=>peak,close:()=>{store.close();rmSync(root,{recursive:true,force:true});}};
}
const code=expected=>error=>error.code===expected;

test('the host with the most room to spare is chosen, with the numbers and the record that SC-17 asks for (E16)',async()=>{
  const f=fixture({busy:full(8,7,100,10),roomy:full(8,1,100,90),mid:full(8,4,100,50),unsure:{cores:null,load1:null,memory_total_kb:null,memory_available_kb:null,disk_free_kb:null},'cpu-only':full(2,0,100,100)});
  try {
    for(const name of ['busy','roomy','mid','unsure']) f.add(name,{tags:['gpu','linux']});
    f.add('cpu-only',{tags:['linux']});
    const result=await f.provider.rank(f.principal,{tags:['gpu']});
    assert.deepEqual(result.candidates.map(entry=>entry.name),['roomy','mid','busy','unsure'],'known headroom first, best first; unknown last');
    assert.equal(result.chosen,'host-roomy');
    assert.equal(result.taken_at,'2026-11-29T12:00:00.000Z');
    assert.deepEqual(result.candidates[0].resources,full(8,1,100,90));
    assert.equal(result.candidates[0].score,0.888);assert.equal(result.candidates[3].unknown,true);
    assert.deepEqual(f.probed.sort(),['busy','mid','roomy','unsure'],'only hosts carrying the tag were asked');
    // Every tag must be carried.
    assert.deepEqual((await f.provider.rank(f.principal,{tags:['gpu','linux']})).candidates.length,4);
    assert.deepEqual((await f.provider.rank(f.principal,{tags:['gpu','arm']})).reason,'no-host-with-tags');
    assert.equal((await f.provider.rank(f.principal,{})).candidates.length,5,'no tag means any ready host');
    await assert.rejects(f.provider.rank(f.principal,{tags:['Bad Tag']}),code('invalid-host-tag'));
  } finally {f.close();}
});

test('ties go to the host carrying fewer workspaces, then to the name; probing is parallel but bounded',async()=>{
  const same=full(4,2,100,50);
  const f=fixture({a:same,b:same,c:same,d:same,e:same,f:same});
  try {
    f.add('c',{workspaces:2});f.add('a',{workspaces:2});f.add('b',{workspaces:0});f.add('d',{workspaces:2});f.add('e',{workspaces:5});f.add('f',{workspaces:0});
    const result=await f.provider.rank(f.principal,{concurrency:3});
    assert.deepEqual(result.candidates.map(entry=>`${entry.name}:${entry.workspaces}`),['b:0','f:0','a:2','c:2','d:2','e:5']);
    assert.ok(f.peak()>1 && f.peak()<=3,`probed ${f.peak()} at a time`);
  } finally {f.close();}
});

test('a host that is not ready or does not answer is left out and the reasons are given when nothing qualifies',async()=>{
  const down=Object.assign(new Error('ssh: connect timed out'),{code:'ETIMEDOUT'});
  const f=fixture({up:full(4,0,100,100),away:down,gone:down});
  try {
    f.add('up',{tags:['gpu']});f.add('away',{tags:['gpu']});f.add('failed-one',{tags:['gpu'],state:'failed'});
    const result=await f.provider.rank(f.principal,{tags:['gpu']});
    assert.equal(result.chosen,'host-up');
    assert.deepEqual(result.excluded.map(entry=>[entry.name,entry.reason,entry.detail]).sort(),[['away','unreachable','ETIMEDOUT'],['failed-one','not-ready','failed']]);
    f.store.db.prepare("UPDATE hosts SET tags_json='[]' WHERE host_id='host-up'").run();
    const none=await f.provider.rank(f.principal,{tags:['gpu']});
    assert.equal(none.chosen,null);assert.equal(none.reason,'all-unreachable');assert.equal(none.candidates.length,0);
    f.store.db.prepare("UPDATE hosts SET state='failed' WHERE host_id='host-away'").run();
    assert.equal((await f.provider.rank(f.principal,{tags:['gpu']})).reason,'no-ready-host');
    assert.equal((await f.provider.rank('someone-else',{tags:['gpu']})).reason,'no-host-with-tags','another owner sees nothing of these hosts');
  } finally {f.close();}
});
