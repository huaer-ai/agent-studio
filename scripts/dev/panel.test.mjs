// The management panel in a REAL browser: Chromium opens a real dsh (pinned SDK
// web profile) with the Agent Studio plugin and a real OpenSSH fixture host, and
// a person's whole task is done through the page: register a host, tag it, open
// a directory on it as a workspace, reconnect, and remove both.
// Skips with a reason unless the SDK, the SSH packages, the SSH fixture and a
// Playwright with a Chromium are available (CI installs them; see ci.yml).
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {startDsh} from './dsh-process.mjs';
import {REPO} from './test-env.mjs';

const fixturePath=process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO,'.fixtures/ssh/fixture.json');
const modules=process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO,'.deps/ssh/node_modules');
const SDK=process.env.AGENT_STUDIO_SDK ?? join(REPO,'.deps/lib/node_modules/@deepseek-ai/dsh');

/** Playwright from AGENT_STUDIO_PLAYWRIGHT (a node_modules directory), the repo's .deps/browser, or the environment. */
function loadPlaywright() {
  const bases=[process.env.AGENT_STUDIO_PLAYWRIGHT && join(process.env.AGENT_STUDIO_PLAYWRIGHT,'x.js'),join(REPO,'.deps/browser/node_modules/x.js'),import.meta.url].filter(Boolean);
  for(const base of bases) {
    try {return createRequire(base)('playwright');} catch { /* try the next place */ }
  }
  return undefined;
}
const playwright=loadPlaywright();

function reason() {
  if(!existsSync(join(SDK,'node_modules/@deepseek-ai/dsh-web-app/package.json'))) return `dsh SDK not found at ${SDK}; run scripts/ci/setup-deps.sh`;
  if(!existsSync(join(modules,'@deepseek-ai/dsh-ssh/lib/helper.js'))) return `dsh SSH packages not found in ${modules}; run scripts/ci/setup-deps.sh`;
  if(playwright===undefined) return 'Playwright not found; set AGENT_STUDIO_PLAYWRIGHT to a node_modules directory containing it';
  if(!existsSync(playwright.chromium.executablePath())) return 'Playwright has no Chromium installed; run `playwright install chromium`';
  if(!existsSync(fixturePath)) return `SSH host fixture not found at ${fixturePath}; run scripts/ci/ssh-host-fixture.sh`;
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8'));
  try {execFileSync(join(fixture.bin,'ssh'),[fixture.hosts[0].alias,'true'],{timeout:10000,stdio:'ignore'});}
  catch {return 'SSH host fixture is not reachable; restart scripts/ci/ssh-host-fixture.sh';}
  return false;
}
const skip=reason();
const fixture=skip?undefined:JSON.parse(readFileSync(fixturePath,'utf8'));
if(fixture) process.env.PATH=`${fixture.bin}:${process.env.PATH}`;

const state={};
test.after(async()=>{await state.browser?.close();await state.dsh?.stop();});

test('the management panel registers a host and opens a workspace on it, in a real browser',{skip,timeout:600000},async()=>{
  const host=fixture.hosts[0],project=join(host.workspace,'panel-project');
  rmSync(project,{recursive:true,force:true});rmSync(join(host.workspace,'.panel-hidden'),{recursive:true,force:true});
  mkdirSync(project,{recursive:true});writeFileSync(join(project,'a.txt'),'from the panel test\n');
  state.root=mkdtempSync(join(tmpdir(),'agent-studio-panel-'));
  const dsh=state.dsh=await startDsh({root:state.root,sdk:SDK,modules,env:{AGENT_STUDIO_DIAGNOSTICS:'1'}});
  const browser=state.browser=await playwright.chromium.launch();
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  const origin=new URL(dsh.origin);
  await context.addCookies(dsh.cookie.split('; ').map(pair=>{const [name,...rest]=pair.split('=');return {name,value:rest.join('='),domain:origin.hostname,path:'/'};}));
  const page=await context.newPage();
  const problems=[];
  page.on('pageerror',error=>problems.push(error.message));
  page.on('dialog',dialog=>dialog.accept());
  await page.goto(`${dsh.origin}/`,{waitUntil:'networkidle',timeout:60000});
  // dsh shows a one-time preview notice before anything else.
  await page.getByRole('button',{name:'Continue'}).click({timeout:15000}).catch(()=>{});

  // The plugin's entry sits in dsh's own sidebar and opens the panel in the main column.
  await page.getByText('Studio',{exact:true}).first().click({timeout:15000});
  const panel=page.getByTestId('agent-studio-panel');
  await panel.waitFor({timeout:15000});
  // With nothing yet, the first page says what to do in order and offers the first step.
  const steps=page.getByTestId('getting-started');
  await steps.waitFor({timeout:10000});
  assert.equal(await steps.locator('[data-step="1"]').getAttribute('data-state'),'current');
  assert.equal(await steps.locator('[data-step="2"]').getAttribute('data-state'),'todo');
  await steps.getByTestId('steps-register').click();
  await page.getByTestId('host-name').waitFor({timeout:10000});
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset?.testid),'host-name','the first field has the focus');
  assert.equal(await page.getByTestId('register-mode-bash').getAttribute('aria-pressed'),'true','one-liner onboarding is default (Q12=B/#62)');
  await page.getByTestId('register-mode-ssh').click();

  // Register: the helper is uploaded and verified, then the host reads ready.
  // Names are checked as they are typed, and a refused name does not submit.
  await page.getByTestId('host-name').fill('Panel Host');
  await page.getByTestId('host-alias').fill(host.alias);
  assert.equal(await page.getByTestId('host-register').isDisabled(),true,'a name the server would refuse cannot be submitted');
  await page.getByText('lower-case letters, digits and hyphens, up to 63 characters',{exact:false}).waitFor({timeout:5000});
  await page.getByTestId('host-name').fill('panel-host');
  await page.getByTestId('host-alias').fill(host.alias);
  await page.getByTestId('host-tags').fill('linux, panel');
  await page.locator('summary').click();
  await page.getByPlaceholder('/usr/bin/node').fill(process.execPath);
  await page.getByPlaceholder('$HOME/.agent-studio/helper').fill(join(host.workspace,'..','helper'));
  await page.getByTestId('host-claude').fill('/bin/sh');
  await page.getByTestId('host-name').fill('panel-host');
  assert.equal(await page.getByTestId('host-register').isDisabled(),false);
  await page.getByTestId('host-tags').press('Enter'); // Enter submits the form
  await page.getByTestId('registering').waitFor({timeout:10000}).catch(()=>{}); // the wait is explained while the helper is uploaded
  const hostRow=page.locator('[data-testid=host][data-host=panel-host]');
  await hostRow.locator('[data-state=ready]').waitFor({timeout:120000});
  assert.deepEqual((await dsh.rpc('host.list',{})).map(item=>[item.name,item.state,item.tags]),[['panel-host','ready',['linux','panel']]],'the server holds what the page shows');
  assert.equal((await dsh.rpc('host.list',{}))[0].tools.claude,'/bin/sh','the Claude Code path typed in the form is the one the host uses');

  // Tags are editable in place.
  await hostRow.getByTestId('tags-edit').click();
  await hostRow.getByTestId('tags-input').fill('linux, edited');
  await hostRow.getByTestId('tags-save').click();
  await hostRow.locator('[data-testid=tag]',{hasText:'edited'}).waitFor({timeout:10000});
  assert.deepEqual((await dsh.rpc('host.list',{}))[0].tags,['edited','linux']);

  // The next step is offered once a host is ready; its card also opens the form for that very host.
  await page.getByTestId('tab-workspaces').click();
  await page.getByTestId('getting-started').locator('[data-step="1"]').locator('xpath=self::*[@data-state="done"]').waitFor({timeout:10000});
  await page.getByTestId('steps-open').click();
  // Pick the host by tag: the numbers it was chosen by are shown, and the choice fills the form.
  await page.getByTestId('pick-tag').filter({hasText:'linux'}).click();
  const candidate=page.locator('[data-testid=pick-candidate][data-host=panel-host]');
  await candidate.waitFor({timeout:60000});
  assert.match(await candidate.textContent(),/\d+ cores/,'the host\'s resources are shown');
  assert.equal(await candidate.getByTestId('pick-use').isDisabled(),true,'the best candidate is already the chosen host');
  assert.equal(await page.getByTestId('workspace-host').inputValue(),(await dsh.rpc('host.list',{}))[0].host_id);
  // Choose the directory by browsing the host instead of typing its path.
  mkdirSync(join(host.workspace,'.panel-hidden'),{recursive:true});
  await page.getByTestId('workspace-root').fill(host.workspace);
  await page.getByTestId('workspace-browse').click();
  const picker=page.getByTestId('directory-picker');
  await picker.waitFor({timeout:30000});
  await picker.locator('[data-testid=dir-entry][data-name=panel-project]').waitFor({timeout:30000});
  assert.equal(await picker.getByTestId('picker-path').textContent(),host.workspace,'the listing is of the directory that was typed');
  assert.equal(await picker.locator('[data-name=".panel-hidden"]').count(),0,'hidden folders are not listed by default');
  await picker.getByTestId('picker-hidden').check();
  await picker.locator('[data-name=".panel-hidden"]').waitFor({timeout:30000});
  await picker.getByTestId('picker-hidden').uncheck();
  await picker.locator('[data-name=".panel-hidden"]').waitFor({state:'detached',timeout:30000});
  await picker.getByTestId('picker-up').click();
  await page.waitForFunction(expected=>document.querySelector('[data-testid=picker-path]')?.textContent===expected,join(host.workspace,'..'),{timeout:30000});
  await picker.locator('[data-testid=dir-entry][data-name=workspace]').click();
  await picker.locator('[data-testid=dir-entry][data-name=panel-project]').click();
  await page.waitForFunction(expected=>document.querySelector('[data-testid=picker-path]')?.textContent===expected,project,{timeout:30000});
  await picker.getByTestId('picker-use').click();
  await picker.waitFor({state:'detached',timeout:10000});
  assert.equal(await page.getByTestId('workspace-root').inputValue(),project,'the chosen directory fills the form');
  assert.equal(await page.getByTestId('workspace-name').inputValue(),'panel-project','and proposes its name');
  // A path that is not a directory is explained in the picker, not silently ignored.
  await page.getByTestId('workspace-root').fill(join(project,'a.txt'));
  await page.getByTestId('workspace-browse').click();
  await page.getByTestId('picker-error').waitFor({timeout:30000});
  assert.match(await page.getByTestId('picker-error').textContent(),/not-a-directory/);
  await page.getByTestId('picker-close').click();
  await page.getByTestId('workspace-root').fill(project);
  // Open it as a workspace; it connects on its own.
  await page.getByTestId('workspace-open').click();
  const workspaceRow=page.locator('[data-testid=workspace][data-workspace=panel-project]');
  await workspaceRow.locator('[data-state=connected]').waitFor({timeout:60000});
  // The page says how to start a session in it: that happens in dsh's own sidebar.
  assert.match(await page.getByTestId('opened-note').textContent(),/New Session/);
  assert.equal(await workspaceRow.getByTestId('workspace-mode').textContent(),'not isolated','a host workspace is marked as not isolated');
  assert.match(await page.getByTestId('workspaces-hint').textContent(),/right sidebar.*version check/,'the list says where files and Git are, and what bypasses the version check');
  const [workspace]=await dsh.rpc('workspace.list',{});
  assert.equal(workspace.remote_root,project);
  assert.deepEqual(workspace.connection,{state:'connected'});
  // dsh's own workspace list knows it, so sessions can start there from the normal UI.
  await page.getByText('panel-project',{exact:true}).first().waitFor({timeout:15000});

  // Reconnect is safe on a connected workspace and ends connected again.
  await workspaceRow.getByTestId('workspace-menu').click();
  await workspaceRow.getByTestId('workspace-reconnect').click();
  await workspaceRow.locator('[data-state=connected]').waitFor({timeout:60000});

  // A host that still holds a workspace cannot be removed, and the page says why.
  await page.getByTestId('tab-hosts').click();
  await hostRow.getByTestId('host-menu').click();
  await hostRow.getByTestId('host-remove').click();
  await page.getByTestId('error').waitFor({timeout:10000});
  assert.match(await page.getByTestId('error').textContent(),/host-has-workspaces/);
  assert.match(await page.getByTestId('error').textContent(),/still has workspaces/,'the refusal is explained in words, with its code below');
  assert.equal((await dsh.rpc('host.list',{})).length,1);

  // Removal in order: the workspace, then the host.
  await page.getByTestId('tab-workspaces').click();
  await workspaceRow.getByTestId('workspace-menu').click();
  await workspaceRow.getByTestId('workspace-remove').click();
  await workspaceRow.waitFor({state:'detached',timeout:20000});
  assert.deepEqual(await dsh.rpc('workspace.list',{}),[]);
  await page.getByTestId('tab-hosts').click();
  await hostRow.getByTestId('host-menu').click();
  await hostRow.getByTestId('host-remove').click();
  await hostRow.waitFor({state:'detached',timeout:20000});
  assert.deepEqual(await dsh.rpc('host.list',{}),[]);
  assert.deepEqual(problems,[],'the page raised no errors');
});

test('the panel shows why a host could not be registered and offers a way forward',{skip,timeout:300000},async()=>{
  const {dsh,browser}=state;
  const context=await browser.newContext({viewport:{width:390,height:844}});
  const origin=new URL(dsh.origin);
  await context.addCookies(dsh.cookie.split('; ').map(pair=>{const [name,...rest]=pair.split('=');return {name,value:rest.join('='),domain:origin.hostname,path:'/'};}));
  const page=await context.newPage();
  page.on('dialog',dialog=>dialog.accept());
  await page.goto(`${dsh.origin}/`,{waitUntil:'networkidle',timeout:60000});
  await page.getByRole('button',{name:'Continue'}).click({timeout:15000}).catch(()=>{});
  // On a phone the sidebar is a drawer behind the top-left toggle.
  await page.mouse.click(26,25);
  await page.getByText('Studio',{exact:true}).first().click({timeout:15000});
  await page.getByTestId('agent-studio-panel').waitFor({timeout:15000});
  await page.getByTestId('tab-hosts').click();
  await page.getByTestId('register-host-open').click();
  await page.getByTestId('register-mode-ssh').click();
  // A host that is reachable but cannot run the helper (no Node at the given path) fails the same way
  // for the same reason on any machine, with no dependency on name resolution or the network.
  const fixtureHost=fixture.hosts[0];
  await page.getByTestId('host-name').fill('broken-host');
  await page.getByTestId('host-alias').fill(fixtureHost.alias);
  await page.locator('summary').click();
  await page.getByPlaceholder('/usr/bin/node').fill('/nonexistent/node');
  await page.getByPlaceholder('$HOME/.agent-studio/helper').fill(join(fixtureHost.workspace,'..','helper'));
  await page.getByTestId('host-register').click();
  await page.getByTestId('error').waitFor({timeout:60000});
  assert.match(await page.getByTestId('error').textContent(),/node-missing/,'the host\'s own reason reaches the page');
  const row=page.locator('[data-testid=host][data-host=broken-host]');
  await row.locator('[data-state=failed]').waitFor({timeout:30000}).catch(async error=>{
    // Say what the page and the server each hold, so a slow or odd environment can be told apart from a bug.
    throw new Error(`${error.message.split('\n')[0]}\npage: ${JSON.stringify(await page.getByTestId('agent-studio-panel').innerText())}\nserver: ${JSON.stringify(await dsh.rpc('host.list',{}))}`);
  });
  // The row says in words what went wrong and what to do; the code stays visible for support.
  assert.match(await row.getByTestId('host-failure').textContent(),/Node\.js was not found/);
  assert.equal(await row.getByTestId('host-error-code').textContent(),'node-missing');
  assert.equal(await row.getByTestId('host-menu').count(),1,'a failed host offers Refresh and a menu, nothing that cannot work');
  const layout=await page.getByTestId('agent-studio-panel').evaluate(element=>({scroll:element.scrollWidth,client:element.clientWidth}));
  assert.ok(layout.scroll<=layout.client,`no horizontal scrolling on a phone (${JSON.stringify(layout)})`);
  // A failed registration can simply be removed.
  await row.getByTestId('host-menu').click();
  await row.getByTestId('host-remove').click();
  await row.waitFor({state:'detached',timeout:20000});
  assert.deepEqual(await dsh.rpc('host.list',{}),[]);
});

test('the Profiles section: create a profile, give a host the profile, set and clear a credential, edit and remove, all in the page',{skip,timeout:600000},async()=>{
  const {dsh,browser}=state,host=fixture.hosts[0];
  const SECRET='sk-panel-SECRET-0123456789';
  const registered=await dsh.rpc('host.register',{name:'profile-host',alias:host.alias,node:process.execPath,install_root:join(host.workspace,'..','helper')});
  const context=await browser.newContext({viewport:{width:1280,height:1300}});
  const origin=new URL(dsh.origin);
  await context.addCookies(dsh.cookie.split('; ').map(pair=>{const [name,...rest]=pair.split('=');return {name,value:rest.join('='),domain:origin.hostname,path:'/'};}));
  const page=await context.newPage();
  const problems=[];
  page.on('pageerror',error=>problems.push(error.message));
  page.on('dialog',dialog=>dialog.accept());
  try {
    await page.goto(`${dsh.origin}/`,{waitUntil:'networkidle',timeout:60000});
    await page.getByRole('button',{name:'Continue'}).click({timeout:15000}).catch(()=>{});
    await page.getByText('Studio',{exact:true}).first().click({timeout:15000});
    const tab=name=>page.getByTestId(`tab-${name}`).click();
    await tab('hosts');
    await page.locator('[data-testid=host][data-host=profile-host]').waitFor({timeout:30000});

    // Create from the template (it references AGENT_STUDIO_CLAUDE_TOKEN).
    await tab('profiles');
    await page.getByTestId('new-profile-open').click();
    await page.getByTestId('profile-name').fill('team-endpoint');
    await page.getByTestId('profile-create').click();
    const profile=page.locator('[data-testid=profile][data-profile=team-endpoint]');
    await profile.waitFor({timeout:30000});
    const credential=profile.locator('[data-testid=credential-row][data-ref=AGENT_STUDIO_CLAUDE_TOKEN]');
    await credential.waitFor({timeout:30000});
    assert.equal(await credential.getByTestId('credential-state').getAttribute('data-configured'),'false');
    const [created]=await dsh.rpc('profile.list',{});
    assert.equal(created.name,'team-endpoint');assert.ok(created.digest);

    // Give the host the profile.
    await tab('hosts');
    await page.locator('[data-testid=host][data-host=profile-host]').getByTestId('host-profile').selectOption({label:'team-endpoint'});
    await expectEventually(async()=>(await dsh.rpc('host.get',{host_id:registered.host_id})).profile_id===created.profile_id,'the host holds the profile');
    // A host whose profile lacks a credential says so on its own card, and the card leads to where it is set.
    const warning=page.locator('[data-testid=host][data-host=profile-host]').getByTestId('host-profile-warning');
    await warning.waitFor({timeout:30000});
    assert.match(await warning.textContent(),/team-endpoint.*1 credential/);
    await warning.getByTestId('host-set-credentials').click();
    await profile.getByText('profile-host',{exact:false}).first().waitFor({timeout:30000});

    // A credential value goes in once and is never shown again.
    await credential.getByTestId('credential-input').fill(SECRET);
    await credential.getByTestId('credential-save').click();
    await credential.locator('[data-testid=credential-state][data-configured=true]').waitFor({timeout:30000});
    assert.equal(await credential.getByTestId('credential-input').inputValue(),'','the field is emptied');
    assert.equal((await page.content()).includes(SECRET),false,'the value is nowhere in the page');
    assert.deepEqual(await dsh.rpc('credential.describe',{refs:['AGENT_STUDIO_CLAUDE_TOKEN']}),{AGENT_STUDIO_CLAUDE_TOKEN:{configured:true,writable:true}});
    assert.equal((await dsh.rpc('profile.check',{profile_id:created.profile_id})).ready,true);
    await tab('hosts');
    await warning.waitFor({state:'detached',timeout:30000});
    await tab('profiles');

    // Editing updates in place (Q9=A); a refused edit is explained and changes nothing.
    const beforeDigest=await profile.getByTestId('profile-digest').textContent();
    await profile.getByTestId('profile-edit').click();
    const content=JSON.parse(await profile.getByTestId('profile-content').inputValue());
    content.backends.claude.env.ANTHROPIC_MODEL='panel-model';
    await profile.getByTestId('profile-content').fill(JSON.stringify(content));
    await profile.getByTestId('profile-save').click();
    await expectEventually(async()=>(await profile.getByTestId('profile-digest').textContent())!==beforeDigest,'the profile digest updated');
    const updated=await dsh.rpc('profile.get',{profile_id:created.profile_id});
    assert.equal(updated.content.backends.claude.env.ANTHROPIC_MODEL,'panel-model');
    await profile.getByTestId('profile-edit').click();
    content.backends.claude.env.PATH='/tmp/evil';
    await profile.getByTestId('profile-content').fill(JSON.stringify(content));
    await profile.getByTestId('profile-save').click();
    await page.getByTestId('error').waitFor({timeout:30000});
    assert.match(await page.getByTestId('error').textContent(),/invalid-profile-variable/);
    assert.equal((await dsh.rpc('profile.get',{profile_id:created.profile_id})).digest,updated.digest,'nothing changed');
    await profile.getByTestId('profile-content').fill('{ not json');
    await profile.getByTestId('profile-json-error').waitFor({timeout:10000});
    assert.equal(await profile.getByTestId('profile-save').isDisabled(),true,'content that is not JSON cannot be saved');
    await profile.getByTestId('profile-edit').click(); // cancel editing

    // Clearing the credential, a profile in use cannot be removed, then it can.
    await credential.getByTestId('credential-remove').click();
    await credential.locator('[data-testid=credential-state][data-configured=false]').waitFor({timeout:30000});
    await profile.getByTestId('profile-menu').click();
    await profile.getByTestId('profile-remove').click();
    await page.getByTestId('error').filter({hasText:/profile-in-use/}).waitFor({timeout:30000});
    await tab('hosts');
    await page.locator('[data-testid=host][data-host=profile-host]').getByTestId('host-profile').selectOption({label:'(none)'});
    await expectEventually(async()=>(await dsh.rpc('host.get',{host_id:registered.host_id})).profile_id===null,'the host holds no profile');
    await tab('profiles');
    await profile.getByTestId('profile-menu').click();
    await profile.getByTestId('profile-remove').click();
    await profile.waitFor({state:'detached',timeout:30000});
    assert.deepEqual(await dsh.rpc('profile.list',{}),[]);
    assert.deepEqual(problems,[],'the page raised no errors');
  } finally {
    await context.close();
    await dsh.rpc('host.remove',{host_id:registered.host_id}).catch(()=>{});
    for(const entry of await dsh.rpc('profile.list',{})) await dsh.rpc('profile.remove',{profile_id:entry.profile_id}).catch(()=>{});
    await dsh.rpc('credential.unset',{ref:'AGENT_STUDIO_CLAUDE_TOKEN'}).catch(()=>{});
  }
});

test('profiles as a document in the page: export downloads a file, import previews first and applies only on request',{skip,timeout:600000},async()=>{
  const {dsh,browser}=state;
  const content=model=>({backends:{claude:{env:{ANTHROPIC_MODEL:model},credentials:{ANTHROPIC_AUTH_TOKEN:'AGENT_STUDIO_CLAUDE_TOKEN'}}}});
  const first=await dsh.rpc('profile.create',{name:'doc-one',content:content('one')});
  await dsh.rpc('profile.create',{name:'doc-two',content:content('two')});
  const context=await browser.newContext({viewport:{width:1280,height:1300},acceptDownloads:true});
  const origin=new URL(dsh.origin);
  await context.addCookies(dsh.cookie.split('; ').map(pair=>{const [name,...rest]=pair.split('=');return {name,value:rest.join('='),domain:origin.hostname,path:'/'};}));
  const page=await context.newPage();
  const problems=[];
  page.on('pageerror',error=>problems.push(error.message));
  try {
    await page.goto(`${dsh.origin}/`,{waitUntil:'networkidle',timeout:60000});
    await page.getByRole('button',{name:'Continue'}).click({timeout:15000}).catch(()=>{});
    await page.getByText('Studio',{exact:true}).first().click({timeout:15000});
    await page.getByTestId('tab-profiles').click();
    await page.locator('[data-testid=profile][data-profile=doc-one]').waitFor({timeout:30000});

    // Export: a real download holding the profiles' names and contents.
    const [download]=await Promise.all([page.waitForEvent('download',{timeout:30000}),page.getByTestId('profile-export').click()]);
    assert.equal(download.suggestedFilename(),'agent-studio-profiles.json');
    const document=JSON.parse(readFileSync(await download.path(),'utf8'));
    assert.equal(document.format,'agent-studio-profiles/1');
    assert.deepEqual(document.profiles.map(entry=>entry.name),['doc-one','doc-two']);

    // Import: change one, leave one, add one. The page says what would happen and has changed nothing yet.
    document.profiles[0].content.backends.claude.env.ANTHROPIC_MODEL='one-changed';
    document.profiles.push({name:'doc-three',content:content('three')});
    await page.getByTestId('profile-import-file').setInputFiles({name:'profiles.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(document))});
    const plan=page.getByTestId('profile-import-plan');
    await plan.waitFor({timeout:30000});
    const rows=await plan.locator('[data-testid=profile-import-row]').evaluateAll(nodes=>nodes.map(node=>[node.dataset.name,node.dataset.action]));
    assert.deepEqual(rows,[['doc-one','update'],['doc-two','unchanged'],['doc-three','create']]);
    assert.equal((await dsh.rpc('profile.list',{})).length,2,'the preview created nothing');
    // Cancel leaves everything as it was; applying does the plan.
    await plan.getByTestId('profile-import-cancel').click();
    await plan.waitFor({state:'detached'});
    await page.getByTestId('profile-import-file').setInputFiles({name:'profiles.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(document))});
    await plan.waitFor({timeout:30000});
    await plan.getByTestId('profile-import-apply').click();
    await page.locator('[data-testid=profile][data-profile=doc-three]').waitFor({timeout:30000});
    assert.deepEqual((await dsh.rpc('profile.list',{})).map(profile=>profile.name),['doc-one','doc-three','doc-two']);
    assert.equal((await dsh.rpc('profile.get',{profile_id:first.profile_id})).content.backends.claude.env.ANTHROPIC_MODEL,'one-changed');

    // A file with nothing to do says so and cannot be applied; a file that is not a document is explained.
    await page.getByTestId('profile-import-file').setInputFiles({name:'profiles.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(document))});
    await plan.waitFor({timeout:30000});
    assert.equal(await plan.getByTestId('profile-import-apply').isDisabled(),true);
    await plan.getByTestId('profile-import-cancel').click();
    document.profiles[0].content.backends.claude.env.PATH='/evil';
    await page.getByTestId('profile-import-file').setInputFiles({name:'profiles.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(document))});
    await page.getByTestId('error').filter({hasText:/invalid-profile-variable/}).waitFor({timeout:30000});
    assert.equal(await plan.count(),0,'a refused document shows no plan');
    assert.deepEqual(problems,[],'the page raised no errors');
  } finally {
    await context.close();
    for(const entry of await dsh.rpc('profile.list',{})) await dsh.rpc('profile.remove',{profile_id:entry.profile_id}).catch(()=>{});
  }
});

test('scenario shortcuts: a host card opens the form for that host, workspaces filter by host, a lost server connection is shown and clears, an unreachable host is explained',{skip,timeout:600000},async()=>{
  const {dsh,browser}=state,[first,second]=fixture.hosts;
  const root=mkdtempSync(join(tmpdir(),'agent-studio-panel-scenarios-'));
  mkdirSync(join(root,'one'));mkdirSync(join(root,'two'));
  const a=await dsh.rpc('host.register',{name:'filter-a',alias:first.alias,tags:['alpha'],node:process.execPath,install_root:join(first.workspace,'..','helper')});
  const b=await dsh.rpc('host.register',{name:'filter-b',alias:second.alias,tags:['beta'],node:process.execPath,install_root:join(second.workspace,'..','helper')});
  await dsh.rpc('workspace.create',{host_id:a.host_id,root:join(root,'one'),name:'ws-one'});
  await dsh.rpc('workspace.create',{host_id:b.host_id,root:join(root,'two'),name:'ws-two'});
  // A name that cannot be resolved fails fast and says what kind of failure it was.
  await assert.rejects(dsh.rpc('host.register',{name:'unreachable',alias:'no-such-host.invalid'}),{code:'agent-studio/ssh-unreachable'});
  const context=await browser.newContext({viewport:{width:1280,height:1000}});
  const origin=new URL(dsh.origin);
  await context.addCookies(dsh.cookie.split('; ').map(pair=>{const [name,...rest]=pair.split('=');return {name,value:rest.join('='),domain:origin.hostname,path:'/'};}));
  const page=await context.newPage();
  const problems=[];
  page.on('pageerror',error=>problems.push(error.message));
  try {
    await page.goto(`${dsh.origin}/`,{waitUntil:'networkidle',timeout:60000});
    await page.getByRole('button',{name:'Continue'}).click({timeout:15000}).catch(()=>{});
    await page.getByText('Studio',{exact:true}).first().click({timeout:15000});
    const one=page.locator('[data-testid=workspace][data-workspace=ws-one]'),two=page.locator('[data-testid=workspace][data-workspace=ws-two]');
    await one.waitFor({timeout:60000});await two.waitFor({timeout:60000});

    // With workspaces on more than one host, they can be filtered by host.
    const filter=page.getByTestId('workspace-host-filter');
    await filter.selectOption({label:'filter-b'});
    await one.waitFor({state:'detached',timeout:10000});
    assert.equal(await two.count(),1);
    await filter.selectOption({label:'All hosts'});
    await one.waitFor({timeout:10000});

    // From a host's card, open a directory on that very host.
    await page.getByTestId('tab-hosts').click();
    await page.locator('[data-testid=host][data-host=filter-b]').getByTestId('host-open-directory').click();
    await page.getByTestId('add-workspace').waitFor({timeout:10000});
    assert.equal(await page.getByTestId('workspace-host').inputValue(),b.host_id,'the form is for the host whose card was used');
    assert.equal(await page.evaluate(()=>document.activeElement?.dataset?.testid),'workspace-root','and the path field has the focus');
    // An empty form cannot be submitted; a path that is not a workspace name's business is not guessed.
    assert.equal(await page.getByTestId('workspace-open').isDisabled(),true);

    // An unreachable machine is explained in words, with the reason's code.
    await page.getByTestId('tab-hosts').click();
    const bad=page.locator('[data-testid=host][data-host=unreachable]');
    await bad.getByTestId('host-failure').waitFor({timeout:30000});
    assert.match(await bad.getByTestId('host-failure').textContent(),/could not reach this machine/);
    assert.equal(await bad.getByTestId('host-error-code').textContent(),'ssh-unreachable');

    // Losing the dsh server is said once, in words, and clears by itself when the server answers again.
    await page.route('**/agent-studio-rpc/host.list',route=>route.abort());
    await page.getByTestId('error').waitFor({timeout:15000});
    assert.match(await page.getByTestId('error').textContent(),/Cannot reach the dsh server/);
    await page.unroute('**/agent-studio-rpc/host.list');
    await page.getByTestId('error').waitFor({state:'detached',timeout:15000});
    assert.deepEqual(problems,[],'the page raised no errors');
  } finally {
    await context.close();
    for(const workspace of await dsh.rpc('workspace.list',{})) await dsh.rpc('workspace.remove',{workspace_id:workspace.workspace_id}).catch(()=>{});
    for(const entry of await dsh.rpc('host.list',{})) await dsh.rpc('host.remove',{host_id:entry.host_id}).catch(()=>{});
    rmSync(root,{recursive:true,force:true});
  }
});

test('a host that goes away: the workspace says why and offers Reconnect, and it works again once the host is back',{skip,timeout:600000},async()=>{
  const {dsh,browser}=state,host=fixture.hosts[0];
  const root=mkdtempSync(join(tmpdir(),'agent-studio-panel-outage-'));
  const registered=await dsh.rpc('host.register',{name:'outage-host',alias:host.alias,node:process.execPath,install_root:join(host.workspace,'..','helper')});
  await dsh.rpc('workspace.create',{host_id:registered.host_id,root,name:'outage-ui'});
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  const origin=new URL(dsh.origin);
  await context.addCookies(dsh.cookie.split('; ').map(pair=>{const [name,...rest]=pair.split('=');return {name,value:rest.join('='),domain:origin.hostname,path:'/'};}));
  const page=await context.newPage();
  const problems=[];
  page.on('pageerror',error=>problems.push(error.message));
  const restore=()=>execFileSync('bash',[join(REPO,'scripts/ci/ssh-host-fixture.sh'),'start',String(fixture.hosts.length)],{stdio:'ignore'});
  try {
    await page.goto(`${dsh.origin}/`,{waitUntil:'networkidle',timeout:60000});
    await page.getByRole('button',{name:'Continue'}).click({timeout:15000}).catch(()=>{});
    await page.getByText('Studio',{exact:true}).first().click({timeout:15000});
    const row=page.locator('[data-testid=workspace][data-workspace=outage-ui]');
    await row.locator('[data-state=connected]').waitFor({timeout:60000});
    assert.equal(await row.getByTestId('workspace-note').count(),0,'a healthy workspace has no warning');

    // The host's sshd goes away, established connections included.
    for(const entry of fixture.hosts) {
      const pidFile=join(entry.workspace,'..','sshd.pid');
      try {execFileSync('pkill',['-P',readFileSync(pidFile,'utf8').trim()],{stdio:'ignore'});} catch { /* no connection to drop */ }
    }
    execFileSync('bash',[join(REPO,'scripts/ci/ssh-host-fixture.sh'),'stop'],{stdio:'ignore'});
    await row.locator('[data-state=suspended]').waitFor({timeout:90000});
    // What happened and what it means are both said; Reconnect is the main button, and the summary counts it.
    const note=await row.getByTestId('workspace-note').textContent();
    assert.match(note,/could not reach this machine/);
    assert.match(note,/Press Reconnect/);
    assert.equal(await row.getByTestId('workspace-reconnect').count(),1,'Reconnect is a button of its own, not hidden in the menu');
    await page.getByTestId('summary-attention').waitFor({timeout:10000});

    restore();
    await row.getByTestId('workspace-reconnect').click();
    await row.locator('[data-state=connected]').waitFor({timeout:90000});
    await row.getByTestId('workspace-note').waitFor({state:'detached',timeout:10000});
    assert.deepEqual(problems,[],'the page raised no errors');
  } finally {
    await context.close();
    restore();
    for(const workspace of await dsh.rpc('workspace.list',{})) await dsh.rpc('workspace.remove',{workspace_id:workspace.workspace_id}).catch(()=>{});
    await dsh.rpc('host.remove',{host_id:registered.host_id}).catch(()=>{});
    rmSync(root,{recursive:true,force:true});
  }
});

async function expectEventually(check,message,timeoutMs=30000) {
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline) {if(await check()) return;await new Promise(resolve=>setTimeout(resolve,100));}
  assert.fail(message);
}
