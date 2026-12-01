// The code a failed host script reports: the script's own one-word reason when it gave one, so a host row keeps
// saying why it failed (`node-missing`) instead of only that "the script failed"; ssh's own failures keep theirs.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sshScript,sshFailureCode} from '../../packages/dsh-agent-studio/hosts/ssh-host.mjs';

const directory=mkdtempSync(join(tmpdir(),'agent-studio-ssh-script-'));
test.after(()=>rmSync(directory,{recursive:true,force:true}));
/** A stand-in for `ssh` that ends with the given stderr text and exit status. */
function fakeSsh(name,stderr,status) {
  const file=join(directory,name);
  writeFileSync(file,`#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' ${JSON.stringify(stderr)} >&2\nexit ${status}\n`);
  chmodSync(file,0o755);
  return file;
}
const failure=(stderr,status)=>sshScript('alias','true',{ssh:fakeSsh(`ssh-${status}-${Math.abs([...stderr].reduce((hash,char)=>hash*31+char.charCodeAt(0)|0,7))}`,stderr,status)});

test('a script that ends with one lower-case reason makes that reason the error code',async()=>{
  await assert.rejects(failure('node-missing',3),{code:'node-missing',message:'ssh alias: node-missing'});
  await assert.rejects(failure('npm-missing',4),{code:'npm-missing'});
  await assert.rejects(failure('claude-not-executable',5),{code:'claude-not-executable'});
});

test('anything else keeps the generic code, and ssh\'s own failures keep theirs',async()=>{
  await assert.rejects(failure('Permission denied (publickey).',3),{code:'ssh-script-failed'});
  await assert.rejects(failure('some words, then more',1),{code:'ssh-script-failed'});
  await assert.rejects(failure('x',1),{code:'ssh-script-failed'},'a single word without a hyphen is not taken for a reason');
  await assert.rejects(failure('node-missing',255),{code:'ssh-connect-failed'},'exit 255 is ssh itself, whatever it printed');
});

test('an ssh failure says whether the login was refused, the host key did not match, or the machine was unreachable',async()=>{
  const cases={
    'Permission denied (publickey,password).':'ssh-auth-failed',
    'Too many authentication failures':'ssh-auth-failed',
    'Host key verification failed.':'ssh-host-key-failed',
    'Offending ECDSA key in /root/.ssh/known_hosts:3\nHost key for as-host has changed and you have requested strict checking.':'ssh-host-key-failed',
    'ssh: connect to host 127.0.0.1 port 2222: Connection refused':'ssh-unreachable',
    'ssh: connect to host build.example port 22: Connection timed out':'ssh-unreachable',
    'ssh: Could not resolve hostname nope: Name or service not known':'ssh-unreachable',
    'kex_exchange_identification: read: Connection reset by peer':'ssh-unreachable',
    'something ssh has never said':'ssh-connect-failed',
    '':'ssh-connect-failed',
  };
  for(const [line,code] of Object.entries(cases)) assert.equal(sshFailureCode(line.split('\n').slice(-1)[0]),code,line);
  assert.equal(sshFailureCode(undefined),'ssh-connect-failed');
  // The same through a real child process: exit status 255 plus the line, and the message keeps ssh's own words.
  await assert.rejects(failure('Permission denied (publickey).',255),{code:'ssh-auth-failed',message:'ssh alias: Permission denied (publickey).'});
  await assert.rejects(failure('Host key verification failed.',255),{code:'ssh-host-key-failed'});
  await assert.rejects(failure('ssh: connect to host h port 22: Connection refused',255),{code:'ssh-unreachable'});
});
