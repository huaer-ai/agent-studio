// The real-host check (scripts/real-host-check.mjs), run against the SSH fixture as its stand-in "real host":
// it must pass end to end, leave nothing behind on the host, and write a report that identifies nothing.
// Skips with a reason unless the SDK, the SSH packages and the SSH fixture are available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {REPO} from './test-env.mjs';

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');
function reason() {
  if(!existsSync(join(SDK,'node_modules/@deepseek-ai/dsh-web-app/package.json'))) return `dsh SDK not found at ${SDK}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(join(modules,'@deepseek-ai/dsh-ssh/lib/helper.js'))) return `dsh SSH packages not found in ${modules}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(fixturePath)) return `SSH host fixture not found at ${fixturePath}; run scripts/ci/ssh-host-fixture.sh`;
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8'));
  try {execFileSync(join(fixture.bin,'ssh'),[fixture.hosts[0].alias,'true'],{timeout:10000,stdio:'ignore'});}
  catch {return 'SSH host fixture is not reachable; restart scripts/ci/ssh-host-fixture.sh';}
  return false;
}
const skip=reason();

test('the real-host check passes against a host, leaves nothing on it, and its report identifies nothing',{skip,timeout:300000},()=>{
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8')),alias=fixture.hosts[0].alias;
  const out=mkdtempSync(join(tmpdir(),'agent-studio-rhc-'));
  try {
    const result=spawnSync(process.execPath,[join(REPO,'scripts/real-host-check.mjs'),'--alias',alias,'--node',process.execPath,'--install-root',join(fixture.hosts[0].workspace,'..','check-helper'),
      '--iterations','3','--json',join(out,'report.json')],{encoding:'utf8',timeout:280000,env:{...process.env,PATH:`${fixture.bin}:${process.env.PATH}`,AGENT_STUDIO_SDK:SDK,AGENT_STUDIO_SSH_MODULES:modules}});
    assert.equal(result.status,0,`${result.stdout}\n${result.stderr}`);
    const report=JSON.parse(readFileSync(join(out,'report.json'),'utf8'));
    assert.equal(report.summary.failed,0);assert.ok(report.summary.passed>=14,`${report.summary.passed} checks`);
    for(const name of ['list a directory (native)','search for a file (native)','start a process (routed spawn)','Git status (panel)','upload 1 KiB (plugin RPC)']) {
      assert.ok(report.timings[name]?.p50>=0,`${name} was measured`);
    }
    assert.ok(report.round_trip_ms>0);
    const text=readFileSync(join(out,'report.json'),'utf8')+result.stdout;
    for(const secret of [alias,'check-central-secret',homedir(),'agent-studio-check-']) assert.equal(text.includes(secret),false,`the report and output do not contain ${secret}`);
    assert.deepEqual(readdirSync(homedir()).filter(name=>name.startsWith('.agent-studio-check-')),[],'the scratch directory is gone');
  } finally {rmSync(out,{recursive:true,force:true});}
});
