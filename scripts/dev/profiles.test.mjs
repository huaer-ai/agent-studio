// Environment profiles (profiles/profile-service.mjs) and how they reach a backend process
// (environmentSubprocess in router/session-router.mjs): a real SQLite store, a credential store that
// behaves like dsh's, and a recording subprocess. No dsh, no SSH.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,StudioError} from '../../packages/dsh-agent-studio/store.mjs';
import {ProfileService,credentialRef,credentialValue,normalizeContent} from '../../packages/dsh-agent-studio/profiles/profile-service.mjs';
import {environmentSubprocess,executablesFromTools} from '../../packages/dsh-agent-studio/router/session-router.mjs';

const SECRET='sk-test-SECRET-value-0123456789';
const code=expected=>error=>error instanceof StudioError && error.code===expected;

/** A credential store with dsh's shape: references in, values only through resolve. */
function credentialStore() {
  const values=new Map();
  return {values,
    async resolve(ref) {return values.has(ref)?{value:values.get(ref),source:'test'}:undefined;},
    async describe(ref) {return {configured:values.has(ref),writable:true,source:values.has(ref)?'test':undefined};},
    async set(ref,value) {values.set(ref,value);},
    async unset(ref) {values.delete(ref);}};
}

function fixture() {
  const root=mkdtempSync(join(tmpdir(),'agent-studio-profiles-'));
  const store=new Store(root),principal=store.principal;
  const credentials=credentialStore();
  let mounted=credentials;
  const service=new ProfileService({store,credentials:()=>mounted});
  const host=name=>{
    const host_id=`host-${name}`;
    store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
      VALUES(?,?,?,'ssh',?,'[]','ready',1,'{}','t','t')`).run(host_id,principal,name,name);
    return host_id;
  };
  return {root,store,principal,service,credentials,host,unmount:()=>{mounted=undefined;},close:()=>{store.close();rmSync(root,{recursive:true,force:true});}};
}
const content=(extra={})=>({backends:{claude:{env:{ANTHROPIC_BASE_URL:'https://models.example.test/v1',ANTHROPIC_MODEL:'team-model'},credentials:{ANTHROPIC_AUTH_TOKEN:'AGENT_STUDIO_CLAUDE_TOKEN'}},
  codex:{env:{OPENAI_BASE_URL:'https://models.example.test/openai'},credentials:{OPENAI_API_KEY:'AGENT_STUDIO_CODEX_KEY'}},...extra}});

test('what a profile may contain: known backends, safe variable names, own-namespace references',()=>{
  assert.deepEqual(normalizeContent({}),{backends:{}});
  assert.deepEqual(normalizeContent({backends:{claude:{}}}),{backends:{}},'an empty backend is dropped');
  const normal=normalizeContent(content());
  assert.deepEqual(Object.keys(normal.backends.claude.env),['ANTHROPIC_BASE_URL','ANTHROPIC_MODEL'],'canonical order');
  const bad=(value,expected)=>assert.throws(()=>normalizeContent(value),code(expected),JSON.stringify(value).slice(0,80));
  bad({backends:{gemini:{env:{A:'1'}}}},'invalid-profile');
  bad({backends:[]},'invalid-profile');
  bad({surprise:1},'unknown-field');
  bad({backends:{claude:{surprise:1}}},'unknown-field');
  for(const name of ['PATH','HOME','LD_PRELOAD','LD_LIBRARY_PATH','DYLD_INSERT_LIBRARIES','NODE_OPTIONS','NODE_TLS_REJECT_UNAUTHORIZED','BASH_ENV','PYTHONPATH','GIT_SSH_COMMAND','SSH_ASKPASS','DSH_SESSION_ID','AGENT_STUDIO_X','IFS']) {
    bad({backends:{claude:{env:{[name]:'x'}}}},'invalid-profile-variable');
    bad({backends:{claude:{credentials:{[name]:'AGENT_STUDIO_OK'}}}},'invalid-profile-variable');
  }
  assert.doesNotThrow(()=>normalizeContent({backends:{claude:{env:{NODE_EXTRA_CA_CERTS:'/etc/ssl/corp.pem',HTTPS_PROXY:'http://proxy.example.test:3128'}}}}),'a private CA and a proxy are legitimate');
  bad({backends:{claude:{env:{'1BAD':'x'}}}},'invalid-profile-variable');
  bad({backends:{claude:{env:{A:'line one\nline two'}}}},'invalid-profile');
  bad({backends:{claude:{env:{A:'x'.repeat(4097)}}}},'invalid-profile');
  bad({backends:{claude:{env:{A:7}}}},'invalid-profile');
  bad({backends:{claude:{env:{A:'1'},credentials:{A:'AGENT_STUDIO_A'}}}},'invalid-profile');
  // A secret typed as a plain value would sit in the database in the clear.
  for(const [variable,value] of [['ANTHROPIC_AUTH_TOKEN','anything'],['OPENAI_API_KEY','x'],['MY_PASSWORD','x'],['client_secret','x'],['AWS_ACCESS_KEY','x'],['SOME_VAR','sk-ant-api03-abcdefghijklmnop'],['SOME_VAR','ghp_abcdefghijklmnopqrstuvwxyz0123'],
    ['SOME_VAR','github_pat_11AAAA'],['SOME_VAR','AKIAABCDEFGHIJKLMNOP'],['SOME_VAR','eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0'],['HTTPS_PROXY','http://user:hunter2@proxy.example.test:3128']]) {
    bad({backends:{claude:{env:{[variable]:value}}}},'secret-in-plain-value');
  }
  for(const [variable,value] of [['ANTHROPIC_BASE_URL','https://models.example.test/v1'],['ANTHROPIC_MODEL','team-model'],['HTTPS_PROXY','http://proxy.example.test:3128'],['OAUTH_REDIRECT','x'],['AUTHORS','x'],['KEYBOARD','x'],['OPENAI_ORG_ID','org-1']]) {
    assert.doesNotThrow(()=>normalizeContent({backends:{claude:{env:{[variable]:value}}}}),`${variable} is fine as a plain value`);
  }
  for(const name of ['GCONV_PATH','LOCPATH','HOSTALIASES','MALLOC_TRACE','SSLKEYLOGFILE']) bad({backends:{claude:{env:{[name]:'x'}}}},'invalid-profile-variable');
  // The package's own configuration is not a credential to hand out, even though it lives in its namespace.
  for(const ref of ['AGENT_STUDIO_ROOT','AGENT_STUDIO_SSH_MODULES','AGENT_STUDIO_DIAGNOSTICS','AGENT_STUDIO_SDK','AGENT_STUDIO_HELPER_CANDIDATE']) {
    bad({backends:{claude:{credentials:{TOKEN:ref}}}},'invalid-credential-ref');
    assert.throws(()=>credentialRef(ref),code('invalid-credential-ref'),ref);
  }
  for(const ref of ['DEEPSEEK_API_KEY','ANTHROPIC_API_KEY','agent_studio_lower','AGENT_STUDIO_','AGENT_STUDIO_a-b','',7]) bad({backends:{claude:{credentials:{TOKEN:ref}}}},'invalid-credential-ref');
  const many=Object.fromEntries(Array.from({length:33},(_,index)=>[`VAR_${index}`,'x']));
  bad({backends:{claude:{env:many}}},'invalid-profile');
  assert.equal(credentialRef('AGENT_STUDIO_CLAUDE_TOKEN'),'AGENT_STUDIO_CLAUDE_TOKEN');
  assert.throws(()=>credentialRef('DEEPSEEK_API_KEY'),code('invalid-credential-ref'));
  assert.equal(credentialValue('abc'),'abc');
  for(const value of ['',7,'a\nb','x'.repeat(16385)]) assert.throws(()=>credentialValue(value),code('invalid-credential-value'));
});

test('profiles are versioned: an update adds a version, the same content again does not, old versions stay readable',()=>{
  const f=fixture();
  try {
    const created=f.service.create(f.principal,{name:'team',content:content()});
    assert.equal(created.version,1);assert.equal(created.current_version,1);
    assert.throws(()=>f.service.create(f.principal,{name:'team',content:content()}),code('profile-exists'));
    const same=f.service.update(f.principal,created.profile_id,{content:content()});
    assert.equal(same.current_version,1,'identical content is not a change');
    assert.equal(same.digest,created.digest);
    const changed=f.service.update(f.principal,created.profile_id,{content:content({codex:{env:{OPENAI_BASE_URL:'https://other.example.test'}}})});
    assert.equal(changed.current_version,2);assert.notEqual(changed.digest,created.digest);
    assert.deepEqual(f.service.versions(f.principal,created.profile_id).map(row=>row.version),[2,1]);
    assert.deepEqual(f.service.get(f.principal,created.profile_id,{version:1}).content,created.content,'version 1 is exactly what it was');
    assert.throws(()=>f.service.get(f.principal,created.profile_id,{version:9}),code('profile-version-not-found'));
    // Declarative: apply by name creates, then adds a version only for a change.
    const applied=f.service.apply(f.principal,{name:'declared',content:content()});
    assert.equal(applied.current_version,1);
    assert.equal(f.service.apply(f.principal,{name:'declared',content:content()}).current_version,1);
    assert.equal(f.service.apply(f.principal,{name:'declared',content:{backends:{}}}).current_version,2);
    assert.deepEqual(f.service.list(f.principal).map(profile=>profile.name),['declared','team']);
    // Renaming into a taken name is refused.
    assert.throws(()=>f.service.update(f.principal,applied.profile_id,{name:'team',content:content()}),code('profile-exists'));
    assert.throws(()=>f.service.create(f.principal,{name:'x'.repeat(101),content:content()}),code('invalid-input'));
    const audited=f.store.db.prepare("SELECT action FROM audit_events WHERE action LIKE 'profile.%' ORDER BY rowid").all().map(row=>row.action);
    assert.deepEqual(audited,['profile.create','profile.update','profile.create','profile.update']);
  } finally {f.close();}
});

test('a host\'s backend variables: plain values and resolved credentials, per backend, only after they are configured',async()=>{
  const f=fixture();
  try {
    const host=f.host('a');
    const profile=f.service.create(f.principal,{name:'team',content:content()});
    assert.deepEqual(f.service.backendEnv(host,'claude'),{},'a host without a profile gets nothing extra');
    await f.service.assign(f.principal,host,profile.profile_id);
    assert.equal(f.service.assigned(host),profile.profile_id);
    // The credential is not configured yet: the spawn stops, naming the reference and nothing else.
    assert.throws(()=>f.service.backendEnv(host,'claude'),error=>error.code==='credential-not-configured' && /AGENT_STUDIO_CLAUDE_TOKEN/.test(error.message) && !/AGENT_STUDIO_CODEX_KEY/.test(error.message));
    const check=await f.service.check(f.principal,profile.profile_id);
    assert.equal(check.ready,false);
    assert.deepEqual(check.credentials.map(entry=>[entry.backend,entry.variable,entry.ref,entry.configured]),
      [['claude','ANTHROPIC_AUTH_TOKEN','AGENT_STUDIO_CLAUDE_TOKEN',false],['codex','OPENAI_API_KEY','AGENT_STUDIO_CODEX_KEY',false]]);
    await f.credentials.set('AGENT_STUDIO_CLAUDE_TOKEN',SECRET);
    await f.service.refreshAll();
    assert.deepEqual(f.service.backendEnv(host,'claude'),{ANTHROPIC_BASE_URL:'https://models.example.test/v1',ANTHROPIC_MODEL:'team-model',ANTHROPIC_AUTH_TOKEN:SECRET});
    assert.throws(()=>f.service.backendEnv(host,'codex'),code('credential-not-configured'),'each backend needs only its own credentials');
    await f.credentials.set('AGENT_STUDIO_CODEX_KEY','sk-codex');
    await f.service.refreshAll();
    assert.deepEqual(f.service.backendEnv(host,'codex'),{OPENAI_BASE_URL:'https://models.example.test/openai',OPENAI_API_KEY:'sk-codex'});
    assert.equal((await f.service.check(f.principal,profile.profile_id)).ready,true);
    // A credential removed again stops the next spawn; a profile update is picked up.
    await f.credentials.unset('AGENT_STUDIO_CLAUDE_TOKEN');await f.service.refreshAll();
    assert.throws(()=>f.service.backendEnv(host,'claude'),code('credential-not-configured'));
    f.service.update(f.principal,profile.profile_id,{content:{backends:{claude:{env:{ANTHROPIC_MODEL:'plain-only'}}}}});await f.service.refreshAll();
    assert.deepEqual(f.service.backendEnv(host,'claude'),{ANTHROPIC_MODEL:'plain-only'});
    assert.deepEqual(f.service.backendEnv(host,'codex'),{},'a backend the profile does not mention gets nothing');
    // No credential store mounted: the profile cannot be satisfied, and says which references.
    f.unmount();await f.service.refreshAll();
    f.service.update(f.principal,profile.profile_id,{content:content()});await f.service.refreshAll();
    assert.throws(()=>f.service.backendEnv(host,'claude'),code('credential-not-configured'));
    assert.equal((await f.service.check(f.principal,profile.profile_id)).provider_available,false);
    // Clearing the assignment, or removing the host, gives the host nothing again.
    await f.service.assign(f.principal,host,null);
    assert.deepEqual(f.service.backendEnv(host,'claude'),{});
    await assert.rejects(f.service.assign(f.principal,'host-missing',profile.profile_id),code('host-not-found'));
  } finally {f.close();}
});

test('a profile in use cannot be removed; an assignment survives only while the host does',async()=>{
  const f=fixture();
  try {
    const host=f.host('a'),profile=f.service.create(f.principal,{name:'team',content:content()});
    await f.service.assign(f.principal,host,profile.profile_id);
    assert.deepEqual(f.service.get(f.principal,profile.profile_id).hosts,[host]);
    assert.throws(()=>f.service.remove(f.principal,profile.profile_id),code('profile-in-use'));
    f.service.dropHost(host);
    assert.equal(f.service.assigned(host),null);
    assert.deepEqual(f.service.remove(f.principal,profile.profile_id),{profile_id:profile.profile_id,removed:true});
    assert.throws(()=>f.service.get(f.principal,profile.profile_id),code('profile-not-found'));
    // The name is free again.
    assert.equal(f.service.create(f.principal,{name:'team',content:content()}).current_version,1);
    // Another principal sees nothing of it.
    assert.throws(()=>f.service.get('someone-else',f.service.list(f.principal)[0].profile_id),code('profile-not-found'));
  } finally {f.close();}
});

test('a credential value is never written to the database, the audit log or any error',async()=>{
  const f=fixture();
  try {
    const host=f.host('a'),profile=f.service.create(f.principal,{name:'team',content:content()});
    await f.credentials.set('AGENT_STUDIO_CLAUDE_TOKEN',SECRET);
    await f.service.assign(f.principal,host,profile.profile_id);
    f.service.backendEnv(host,'claude');
    await f.service.check(f.principal,profile.profile_id);
    f.service.update(f.principal,profile.profile_id,{content:content({codex:{}})});
    const dump=JSON.stringify({profiles:f.service.list(f.principal),versions:f.service.versions(f.principal,profile.profile_id),
      audit:f.store.db.prepare('SELECT * FROM audit_events').all(),check:await f.service.check(f.principal,profile.profile_id)});
    assert.equal(dump.includes(SECRET),false,'not in anything the service returns or audits');
    f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const files=readdirSync(f.root).filter(entry=>entry.includes('.sqlite'));
    assert.ok(files.includes('bindings.sqlite'),'the database file was scanned');
    for(const name of files) assert.equal(readFileSync(join(f.root,name)).includes(SECRET),false,`not in ${name}`);
  } finally {f.close();}
});

test('only the agent CLIs get the variables, only through spawn, and never over what the caller set',()=>{
  const calls=[];
  const base={spawn:spec=>{calls.push(['spawn',spec]);return {};},spawnTerminal:spec=>{calls.push(['terminal',spec]);return {};},other:()=>'untouched'};
  const asked=[];
  const wrapped=environmentSubprocess(base,executablesFromTools({claude:'/home/me/bin/claude',codex:'/home/me/bin/codex'}),name=>{asked.push(name);return {PROFILE_VAR:`for-${name}`,SHARED:'from-profile'};});
  // The CLIs, by whatever path they are launched, get their own backend's variables.
  wrapped.spawn({argv:['/central/shims/claude','--output-format','stream-json'],cwd:'/work',env:{LANG:'C'}});
  wrapped.spawn({argv:['codex','app-server'],cwd:'/work',env:{SHARED:'from-caller'}});
  assert.deepEqual(calls[0][1].argv,['/home/me/bin/claude','--output-format','stream-json']);
  assert.deepEqual(calls[0][1].env,{PROFILE_VAR:'for-claude',SHARED:'from-profile',LANG:'C'});
  assert.deepEqual(calls[1][1].env,{PROFILE_VAR:'for-codex',SHARED:'from-caller'},'what the caller set wins');
  assert.deepEqual(asked,['claude','codex']);
  // Nothing else: a shell, a shell line mentioning a CLI, ripgrep, a terminal of any program.
  calls.length=0;asked.length=0;
  wrapped.spawn({argv:['/bin/bash','-c','claude --help'],cwd:'/work',env:{LANG:'C'}});
  wrapped.spawn({argv:['/bin/sh','-c','env'],cwd:'/work'});
  wrapped.spawn({argv:['rg','--files'],cwd:'/work',env:{}});
  wrapped.spawn({argv:['/central/bin/codexish','x'],cwd:'/work',env:{}});
  wrapped.spawnTerminal({argv:['claude'],cwd:'/work',env:{LANG:'C'}});
  assert.deepEqual(asked,[],'the profile was not even consulted');
  assert.ok(calls.every(([,spec])=>!('PROFILE_VAR' in (spec.env??{}))));
  assert.equal(wrapped.other(),'untouched');
  // A credential that is not set stops the spawn before anything starts.
  const refusing=environmentSubprocess(base,undefined,()=>{throw new StudioError('credential-not-configured','needs AGENT_STUDIO_X');});
  calls.length=0;
  assert.throws(()=>refusing.spawn({argv:['claude'],cwd:'/work',env:{}}),code('credential-not-configured'));
  assert.equal(calls.length,0);
  refusing.spawn({argv:['/bin/ls'],cwd:'/work'});
  assert.equal(calls.length,1,'other programs are unaffected by it');
  // Without a profile mechanism nothing changes.
  const plain=environmentSubprocess(base,undefined,undefined);
  plain.spawn({argv:['claude'],cwd:'/work',env:{A:'1'}});
  assert.deepEqual(calls.at(-1)[1].env,{A:'1'});
});

// ------------------------------------------------------------------------------------ export and import (V-203)

import {DOCUMENT_FORMAT} from '../../packages/dsh-agent-studio/profiles/profile-service.mjs';

test('export is a declarative document: names and contents in order, nothing environment-specific, references but no values',async()=>{
  const f=fixture();
  try {
    f.service.create(f.principal,{name:'zeta',content:{backends:{codex:{env:{OPENAI_BASE_URL:'https://z.example.test'}}}}});
    const team=f.service.create(f.principal,{name:'alpha',content:content()});
    f.service.update(f.principal,team.profile_id,{content:content({codex:{}})}); // a second version: the document carries only the current content
    await f.credentials.set('AGENT_STUDIO_CLAUDE_TOKEN',SECRET);
    const document=f.service.exportDocument(f.principal);
    assert.equal(document.format,DOCUMENT_FORMAT);
    assert.deepEqual(document.profiles.map(entry=>entry.name),['alpha','zeta']);
    assert.deepEqual(Object.keys(document.profiles[0]),['name','content'],'no ids, versions, hosts or times');
    assert.equal(document.profiles[0].content.backends.claude.credentials.ANTHROPIC_AUTH_TOKEN,'AGENT_STUDIO_CLAUDE_TOKEN');
    assert.equal(JSON.stringify(document).includes(SECRET),false,'a reference, never the value');
    assert.deepEqual(f.service.exportDocument(f.principal,{profile_ids:[team.profile_id]}).profiles.map(entry=>entry.name),['alpha']);
    assert.throws(()=>f.service.exportDocument(f.principal,{profile_ids:['profile-nope']}),code('profile-not-found'));
    assert.deepEqual(f.service.exportDocument('someone-else').profiles,[],'another owner has none');
  } finally {f.close();}
});

test('import creates, versions or leaves each profile by name, is idempotent, and a dry run changes nothing',()=>{
  const f=fixture();
  try {
    const existing=f.service.create(f.principal,{name:'keep',content:content()});
    f.service.create(f.principal,{name:'change',content:content()});
    const document={format:DOCUMENT_FORMAT,profiles:[
      {name:'keep',content:content()},
      {name:'change',content:{backends:{claude:{env:{ANTHROPIC_MODEL:'next'}}}}},
      {name:'brand-new',content:content()}]};
    const dry=f.service.import(f.principal,document,{dryRun:true});
    assert.deepEqual(dry.results.map(entry=>[entry.name,entry.action]),[['keep','unchanged'],['change','update'],['brand-new','create']]);
    assert.equal(dry.dry_run,true);
    assert.deepEqual(f.service.list(f.principal).map(profile=>[profile.name,profile.current_version]),[['change',1],['keep',1]],'a dry run changed nothing');
    const applied=f.service.import(f.principal,document);
    assert.equal(applied.dry_run,false);
    assert.deepEqual(applied.results.map(entry=>[entry.name,entry.action,entry.version]),[['keep','unchanged',1],['change','updated',2],['brand-new','created',1]]);
    assert.equal(applied.results[0].profile_id,existing.profile_id,'matched by name, so the profile keeps its identity');
    assert.deepEqual(f.service.list(f.principal).map(profile=>[profile.name,profile.current_version]),[['brand-new',1],['change',2],['keep',1]]);
    assert.equal(f.service.get(f.principal,applied.results[1].profile_id,{version:1}).content.backends.claude.env.ANTHROPIC_BASE_URL,'https://models.example.test/v1','the old version is still there');
    // Again: nothing to do, and nothing written.
    const before=f.store.db.prepare("SELECT COUNT(*) AS n FROM environment_profile_versions").get().n;
    assert.ok(f.service.import(f.principal,document).results.every(entry=>entry.action==='unchanged'));
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM environment_profile_versions").get().n,before);
    const audit=f.store.db.prepare("SELECT outcome,details_json FROM audit_events WHERE action='profile.import' ORDER BY rowid").all().map(row=>JSON.parse(row.details_json));
    assert.deepEqual(audit,[{created:1,updated:1,unchanged:1},{created:0,updated:0,unchanged:3}]);
  } finally {f.close();}
});

test('a document with one bad profile is refused whole, naming it, and nothing before it is applied',()=>{
  const f=fixture();
  try {
    const good={name:'good',content:content()};
    const attempt=(profiles,expected,match)=>assert.throws(()=>f.service.import(f.principal,{format:DOCUMENT_FORMAT,profiles}),error=>error.code===expected && (!match || match.test(error.message)));
    attempt([good,{name:'bad',content:{backends:{claude:{env:{PATH:'/evil'}}}}}],'invalid-profile-variable',/^bad: /);
    attempt([good,{name:'secret',content:{backends:{claude:{env:{MY_TOKEN:'x'}}}}}],'secret-in-plain-value',/^secret: /);
    attempt([good,{name:'good',content:content()}],'duplicate-profile-name');
    attempt([good,{name:'extra',content:content(),surprise:1}],'unknown-field');
    attempt([good,{content:content()}],'missing-field');
    attempt([],'invalid-document');
    attempt(Array.from({length:101},(_,index)=>({name:`p${index}`,content:{backends:{}}})),'invalid-document');
    assert.throws(()=>f.service.import(f.principal,{format:'agent-studio-profiles/9',profiles:[good]}),code('unsupported-document'));
    assert.throws(()=>f.service.import(f.principal,{profiles:[good]}),code('missing-field'));
    assert.throws(()=>f.service.import(f.principal,'not an object'),code('invalid-input'));
    assert.deepEqual(f.service.list(f.principal),[],'nothing was created by any of the refused documents');
    // Room is checked for the whole document: 99 existing plus two new is one too many.
    for(let i=0;i<99;i++) f.service.create(f.principal,{name:`p${i}`,content:{backends:{}}});
    attempt([{name:'x1',content:{backends:{}}},{name:'x2',content:{backends:{}}}],'too-many-profiles');
    assert.equal(f.service.list(f.principal).length,99);
  } finally {f.close();}
});

test('a document exported from one deployment applies to another, and an updated profile tells the hosts using it',async()=>{
  const a=fixture(),b=fixture();
  try {
    a.service.create(a.principal,{name:'team',content:content()});
    a.service.create(a.principal,{name:'other',content:{backends:{codex:{env:{OPENAI_BASE_URL:'https://x.example.test'}}}}});
    const document=a.service.exportDocument(a.principal);
    const changed=[];
    const second=new ProfileService({store:b.store,credentials:()=>b.credentials,onChange:hosts=>changed.push(...hosts)});
    assert.deepEqual(second.import(b.principal,document).results.map(entry=>entry.action),['created','created']);
    assert.deepEqual(second.exportDocument(b.principal),document,'the round trip is exact');
    // A host uses it; importing a changed content must reach that host's snapshot.
    const host=b.host('h');
    await second.assign(b.principal,host,second.list(b.principal).find(profile=>profile.name==='team').profile_id);
    second.import(b.principal,{format:DOCUMENT_FORMAT,profiles:[{name:'team',content:{backends:{claude:{env:{ANTHROPIC_MODEL:'changed'}}}}}]});
    assert.deepEqual(changed,[host]);
    changed.length=0;
    second.import(b.principal,{format:DOCUMENT_FORMAT,profiles:[{name:'team',content:{backends:{claude:{env:{ANTHROPIC_MODEL:'changed'}}}}}]});
    assert.deepEqual(changed,[],'an unchanged profile tells nobody');
  } finally {a.close();b.close();}
});

// ---- the git section: a token for https remotes on listed hosts, for push and pull only

const GIT_TOKEN='ghp_test_SECRET_value_0123456789abcdef';
const gitSection=(extra={})=>({hosts:['github.com','git.example.com:8443'],credentials:{token:'AGENT_STUDIO_GIT_TOKEN'},...extra});

test('the git section: hosts and a reference, nothing else; a pasted token, a wildcard or a scheme are refused',()=>{
  const normal=normalizeContent({git:gitSection()});
  assert.deepEqual(normal,{backends:{},git:{hosts:['git.example.com:8443','github.com'],username:'x-access-token',credentials:{token:'AGENT_STUDIO_GIT_TOKEN'}}});
  assert.equal(normalizeContent({git:gitSection({username:'bot'})}).git.username,'bot');
  assert.deepEqual(normalizeContent(content({})).git,undefined,'a profile without a git section has none');
  const bad=(git,expected)=>assert.throws(()=>normalizeContent({git}),code(expected),JSON.stringify(git).slice(0,90));
  bad({credentials:{token:'AGENT_STUDIO_GIT_TOKEN'}},'missing-field');
  bad({hosts:['github.com']},'missing-field');
  bad({...gitSection(),surprise:1},'unknown-field');
  bad({...gitSection(),credentials:{token:'AGENT_STUDIO_GIT_TOKEN',other:'AGENT_STUDIO_X'}},'unknown-field');
  bad(gitSection({hosts:[]}),'invalid-profile');
  bad(gitSection({hosts:Array.from({length:17},(_,index)=>`h${index}.example.com`)}),'invalid-profile');
  bad(gitSection({hosts:['github.com','github.com']}),'invalid-profile');
  for(const host of ['*.github.com','https://github.com','GitHub.com','a b','x/y','github.com/org','',7,null,'-bad.com','bad-.com']) bad(gitSection({hosts:[host]}),'invalid-profile');
  // The token is never typed here: only a reference in this package's own namespace is accepted.
  for(const ref of [GIT_TOKEN,'ghp_abc','agent_studio_git','GIT_TOKEN','AGENT_STUDIO_','AGENT_STUDIO_ROOT','AGENT_STUDIO_SSH_X','',7]) bad(gitSection({credentials:{token:ref}}),'invalid-credential-ref');
  bad(gitSection({username:''}),'invalid-profile');bad(gitSection({username:'a\nb'}),'invalid-profile');bad(gitSection({username:'ghp_abcdefghijklmnopqrstuvwxyz0123'}),'invalid-profile');
});

test('a host\'s git credentials: the token for the listed hosts once it is set, an error naming the reference until then, nothing without a git section',async()=>{
  const f=fixture();
  try {
    const host=f.host('a'),plain=f.host('b');
    const profile=f.service.create(f.principal,{name:'with-git',content:{backends:{},git:gitSection()}});
    const without=f.service.create(f.principal,{name:'no-git',content:content()});
    assert.deepEqual(f.service.gitCredentials(host),[],'no profile: nothing');
    await f.service.assign(f.principal,plain,without.profile_id);
    assert.deepEqual(f.service.gitCredentials(plain),[],'a profile without a git section: nothing');
    await f.service.assign(f.principal,host,profile.profile_id);
    assert.throws(()=>f.service.gitCredentials(host),error=>error.code==='credential-not-configured' && /AGENT_STUDIO_GIT_TOKEN/.test(error.message) && !error.message.includes(GIT_TOKEN),'it names the reference, never a value');
    const before=await f.service.check(f.principal,profile.profile_id);
    assert.deepEqual(before.credentials,[{backend:'git',variable:'token',ref:'AGENT_STUDIO_GIT_TOKEN',configured:false}]);assert.equal(before.ready,false);
    await f.credentials.set('AGENT_STUDIO_GIT_TOKEN',GIT_TOKEN);
    await f.service.refreshAll();
    assert.deepEqual(f.service.gitCredentials(host),[{host:'git.example.com:8443',username:'x-access-token',token:GIT_TOKEN},{host:'github.com',username:'x-access-token',token:GIT_TOKEN}]);
    assert.equal((await f.service.check(f.principal,profile.profile_id)).ready,true);
    assert.deepEqual(f.service.backendEnv(host,'claude'),{},'the token is for git only: no backend process receives it');
    // Clearing the credential stops the next push or pull, naming the reference.
    await f.credentials.unset('AGENT_STUDIO_GIT_TOKEN');
    await f.service.refreshAll();
    assert.throws(()=>f.service.gitCredentials(host),code('credential-not-configured'));
    // The value is nowhere that is stored or reported.
    await f.credentials.set('AGENT_STUDIO_GIT_TOKEN',GIT_TOKEN);await f.service.refreshAll();f.service.gitCredentials(host);
    const dump=JSON.stringify({profiles:f.service.list(f.principal),versions:f.service.versions(f.principal,profile.profile_id),audit:f.store.db.prepare('SELECT * FROM audit_events').all(),check:await f.service.check(f.principal,profile.profile_id)});
    assert.equal(dump.includes(GIT_TOKEN),false);
    f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    for(const name of readdirSync(f.root).filter(entry=>entry.includes('.sqlite'))) assert.equal(readFileSync(join(f.root,name)).includes(GIT_TOKEN),false,`not in ${name}`);
  } finally {f.close();}
});

test('a profile with a git section exports, imports and versions like any other',async()=>{
  const f=fixture();
  try {
    const profile=f.service.create(f.principal,{name:'with-git',content:{backends:{},git:gitSection()}});
    const document=f.service.exportDocument(f.principal);
    assert.deepEqual(document.profiles[0].content.git,{hosts:['git.example.com:8443','github.com'],username:'x-access-token',credentials:{token:'AGENT_STUDIO_GIT_TOKEN'}});
    assert.equal(JSON.stringify(document).includes('ghp_'),false);
    const changed=f.service.update(f.principal,profile.profile_id,{content:{backends:{},git:gitSection({hosts:['github.com']})}});
    assert.equal(changed.current_version,2,'a different host list is a new version');
    const same=f.service.update(f.principal,profile.profile_id,{content:{backends:{},git:gitSection({hosts:['github.com']})}});
    assert.equal(same.current_version,2,'the same content is not');
  } finally {f.close();}
});
