// The management panel in a REAL browser: Chromium opens a real dsh (pinned SDK
// web profile) with the Agent Studio plugin and a real OpenSSH fixture host, and
// a person's whole task is done through the page: register a host, tag it, open
// a directory on it as a workspace, reconnect, and remove both.
// Skips with a reason unless the SDK, the SSH packages, the SSH fixture and a
// Playwright with a Chromium are available (CI installs them; see ci.yml).
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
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
  await page.getByText('Hosts',{exact:true}).first().click({timeout:15000});
  const panel=page.getByTestId('agent-studio-panel');
  await panel.waitFor({timeout:15000});
  await page.getByText('No hosts yet').waitFor({timeout:10000});

  // Register: the helper is uploaded and verified, then the host reads ready.
  await page.getByTestId('host-name').fill('panel-host');
  await page.getByTestId('host-alias').fill(host.alias);
  await page.getByTestId('host-tags').fill('linux, panel');
  await page.locator('summary').click();
  await page.getByPlaceholder('/usr/bin/node').fill(process.execPath);
  await page.getByPlaceholder('$HOME/.agent-studio/helper').fill(join(host.workspace,'..','helper'));
  await page.getByTestId('host-claude').fill('/bin/sh');
  await page.getByTestId('host-register').click();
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
  const [workspace]=await dsh.rpc('workspace.list',{});
  assert.equal(workspace.remote_root,project);
  assert.deepEqual(workspace.connection,{state:'connected'});
  // dsh's own workspace list knows it, so sessions can start there from the normal UI.
  await page.getByText('panel-project',{exact:true}).first().waitFor({timeout:15000});

  // Reconnect is safe on a connected workspace and ends connected again.
  await workspaceRow.getByTestId('workspace-reconnect').click();
  await workspaceRow.locator('[data-state=connected]').waitFor({timeout:60000});

  // A host that still holds a workspace cannot be removed, and the page says why.
  await hostRow.getByTestId('host-remove').click();
  await page.getByTestId('error').waitFor({timeout:10000});
  assert.match(await page.getByTestId('error').textContent(),/host-has-workspaces/);
  assert.equal((await dsh.rpc('host.list',{})).length,1);

  // Removal in order: the workspace, then the host.
  await workspaceRow.getByTestId('workspace-remove').click();
  await workspaceRow.waitFor({state:'detached',timeout:20000});
  assert.deepEqual(await dsh.rpc('workspace.list',{}),[]);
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
  await page.getByText('Hosts',{exact:true}).first().click({timeout:15000});
  await page.getByTestId('agent-studio-panel').waitFor({timeout:15000});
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
  const layout=await page.getByTestId('agent-studio-panel').evaluate(element=>({scroll:element.scrollWidth,client:element.clientWidth}));
  assert.ok(layout.scroll<=layout.client,`no horizontal scrolling on a phone (${JSON.stringify(layout)})`);
  // A failed registration can simply be removed.
  await row.getByTestId('host-remove').click();
  await row.waitFor({state:'detached',timeout:20000});
  assert.deepEqual(await dsh.rpc('host.list',{}),[]);
});
