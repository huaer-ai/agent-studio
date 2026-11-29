// Choosing a workspace directory on a host: the one-shot SSH listing behind the
// panel's picker. Pure checks run everywhere; the real-SSH check needs the fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {BROWSE_LIMIT,browseScript,parseBrowse,browseDirectory} from '../../packages/dsh-agent-studio/hosts/ssh-host.mjs';
import {REPO} from './test-env.mjs';

test('the path is quoted into the script, never interpolated bare',()=>{
  const script=browseScript(`/tmp/it's a "path"; rm -rf /`);
  assert.ok(script.includes(`dir='/tmp/it'\\''s a "path"; rm -rf /'`),script);
  assert.ok(browseScript(undefined).includes('dir="$HOME"'),'no path means the host user\'s home');
  assert.ok(!browseScript('/x').includes('.[!.]*'),'hidden folders are opt-in');
  assert.ok(browseScript('/x',{hidden:true}).includes('.[!.]*'));
});

test('a listing is sorted, deduplicated and bounded',()=>{
  const names=Array.from({length:BROWSE_LIMIT+40},(_,index)=>`dir-${String(index).padStart(4,'0')}`);
  const listing=parseBrowse(`path=/a/b\nhome=/home/me\n${['zeta','Alpha','alpha','alpha',...names].map(name=>`dir=${name}`).join('\n')}\nnoise\n`);
  assert.equal(listing.path,'/a/b');
  assert.equal(listing.home,'/home/me');
  assert.equal(listing.entries.length,BROWSE_LIMIT);
  assert.equal(listing.truncated,true);
  const small=parseBrowse('path=/\nhome=/root\ndir=b\ndir=a\ndir=a\n');
  assert.deepEqual(small.entries,['a','b']);
  assert.equal(small.truncated,false);
});

test('invalid paths are refused before anything runs, and host failures keep their meaning',async()=>{
  const ran=[];
  const script=async(alias,program)=>{ran.push(program);return {stdout:'path=/srv\nhome=/root\ndir=app\n',stderr:''};};
  for(const bad of ['relative','~/x','/tmp/a\nb','/tmp/\u0000','/'+'x'.repeat(4100)]) {
    await assert.rejects(browseDirectory('alias',{path:bad},{script}),{code:'invalid-browse-path'});
  }
  assert.deepEqual(ran,[]);
  const listed=await browseDirectory('alias',{path:'/srv'},{script});
  assert.deepEqual([listed.path,listed.parent,listed.entries],['/srv','/',['app']]);
  assert.equal((await browseDirectory('alias',{},{script})).path,'/srv');
  const root=await browseDirectory('alias',{path:'/'},{script:async()=>({stdout:'path=/\nhome=/root\n',stderr:''})});
  assert.equal(root.parent,null,'the root has no parent');
  const failing=message=>async()=>{throw Object.assign(new Error(message),{code:'ssh-script-failed'});};
  await assert.rejects(browseDirectory('alias',{path:'/x'},{script:failing('ssh a: not-a-directory')}),{code:'not-a-directory'});
  await assert.rejects(browseDirectory('alias',{path:'/x'},{script:failing('ssh a: permission-denied')}),{code:'permission-denied'});
  await assert.rejects(browseDirectory('alias',{path:'/x'},{script:failing('ssh a: Connection refused')}),{code:'ssh-script-failed'});
  await assert.rejects(browseDirectory('alias',{path:'/x'},{script:async()=>({stdout:'garbage',stderr:''})}),{code:'browse-failed'});
});

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
function reason() {
  if(!existsSync(fixturePath)) return `SSH host fixture not found at ${fixturePath}; run scripts/ci/ssh-host-fixture.sh`;
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8'));
  try {execFileSync(join(fixture.bin,'ssh'),[fixture.hosts[0].alias,'true'],{timeout:10000,stdio:'ignore'});}
  catch {return 'SSH host fixture is not reachable; restart scripts/ci/ssh-host-fixture.sh';}
  return false;
}
const skip=reason();

test('a real host lists only directories, with awkward names intact',{skip,timeout:60000},async()=>{
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8')),host=fixture.hosts[0];
  process.env.PATH=`${fixture.bin}:${process.env.PATH}`;
  const base=join(host.workspace,'browse-test');
  rmSync(base,{recursive:true,force:true});
  for(const name of ['alpha','Beta','with space',"it's quoted",'$HOME','a;b','.hidden','new\nline']) mkdirSync(join(base,name),{recursive:true});
  writeFileSync(join(base,'file.txt'),'not a directory');
  try {
    const listing=await browseDirectory(host.alias,{path:base});
    assert.equal(listing.path,base);
    assert.deepEqual(listing.entries,['$HOME','a;b','alpha','Beta','it\'s quoted','with space'],'files, hidden folders and names a line protocol cannot carry are left out');
    assert.equal(listing.parent,host.workspace);
    assert.ok((await browseDirectory(host.alias,{path:base,hidden:true})).entries.includes('.hidden'));
    assert.ok((await browseDirectory(host.alias,{})).path.startsWith('/'),'the default is the host user\'s home');
    await assert.rejects(browseDirectory(host.alias,{path:join(base,'file.txt')}),{code:'not-a-directory'});
    await assert.rejects(browseDirectory(host.alias,{path:join(base,'missing')}),{code:'not-a-directory'});
  } finally {rmSync(base,{recursive:true,force:true});}
});
