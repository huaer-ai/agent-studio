// Real authenticated DSH/Chromium; inject the browser capabilities missing on LAN HTTP.
// Run-list, attach and bootstrap replies are fixtures; no paid backend or live credentials are needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startDsh} from '../../../scripts/dev/dsh-process.mjs';
import {REPO} from '../../../scripts/dev/test-env.mjs';

const sdk = process.env.AGENT_STUDIO_SDK ?? join(REPO, '.deps/lib/node_modules/@deepseek-ai/dsh');
const modules = process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO, '.deps/ssh/node_modules');
const pw = createRequire(join(process.env.AGENT_STUDIO_PLAYWRIGHT ?? join(REPO, '.deps/browser/node_modules'), 'resolve.cjs'));
let chromium;
try { ({chromium} = pw('playwright')); } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; }
const skip = !chromium || !existsSync(chromium.executablePath()) ? 'requires Playwright Chromium' :
  !existsSync(join(sdk, 'node_modules/@deepseek-ai/dsh-web-app/package.json')) || !existsSync(join(modules,'@deepseek-ai/dsh-ssh/lib/helper.js')) ? 'requires DSH web/SSH packages' : false;

async function panelBrowser(t, locale = 'en-US', env = {}) {
  const root = mkdtempSync(join(tmpdir(), 'as-capabilities-'));
  let dsh;
  t.after(async () => { try { await dsh?.stop(); } finally { rmSync(root, {recursive:true, force:true}); } });
  dsh = await startDsh({root, sdk, modules, env});
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext({locale, viewport:{width:1280, height:800}});
  await ctx.addCookies(dsh.cookie.split('; ').map(pair => {
    const i = pair.indexOf('='); return {name:pair.slice(0,i), value:pair.slice(i+1), url:dsh.origin};
  }));
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  return {dsh, page, pageErrors};
}

const ok = (route, value) => route.fulfill({json:{result:{ok:true,value}}});

test('panel reads, run log operation IDs and copy feedback without secure-context APIs', {skip, timeout:120000}, async t => {
  const {dsh, page, pageErrors} = await panelBrowser(t);
  await page.addInitScript(() => {
    Object.defineProperty(crypto, 'randomUUID', {value:undefined});
    Object.defineProperty(navigator, 'clipboard', {configurable:true, value:undefined});
  });
  const run = {run_id:'cap-test', environment_id:'test', session_id:'cap-test', state:'completed', last_seq:0};
  const envelopeIds = [], opIds = [];
  page.on('request', req => { if (req.url().includes('/agent-studio-rpc/')) envelopeIds.push(req.postDataJSON().rpcId); });
  await page.route('**/agent-studio-rpc/host.list', route => ok(route, [{host_id:'offline', name:'offline', tags:[], state:'ready', transport:'daemon', daemon_online:false}]));
  await page.route('**/agent-studio-rpc/agent.list', route => ok(route, {runs:[run]}));
  await page.route('**/agent-studio-rpc/agent.control', route => {
    const {payload} = route.request().postDataJSON();
    assert.equal(payload.command, 'attach'); opIds.push(payload.op_id);
    return ok(route, {events:[],run});
  });
  await page.goto(dsh.origin, { waitUntil: 'networkidle' });
  const ui = id => page.getByTestId(id);
  // dsh mounts a one-time preview notice asynchronously; auto-wait to dismiss it so its backdrop mask never intercepts clicks (#28).
  await page.getByRole('button', { name: 'Continue' }).click({ timeout: 15000 }).catch(err => {
    if (err?.name !== 'TimeoutError') throw err;
  });
  await page.getByRole('button', { name: 'Hosts', exact: true }).click({ timeout: 15000 });
  await ui('summary').waitFor();
  assert.match(await ui('summary').innerText(), /0 of 1 hosts ready/);
  await ui('steps-hosts').waitFor(); await ui('summary-attention').click();
  assert.equal(await ui('host-open-directory').isDisabled(), true);
  await ui('tab-runs').click(); await ui('run-logs').click();
  await Promise.all([page.waitForResponse(r => r.url().endsWith('/agent.control')), ui('run-log-refresh').click()]);
  assert.equal(opIds.length, 2); assert.ok(opIds.every(x => /^ui-[a-f\d]{32}$/.test(x))); assert.notEqual(opIds[0], opIds[1]);
  assert.ok(envelopeIds.every(x => /^[a-f\d]{32}$/.test(x))); assert.equal(new Set(envelopeIds).size, envelopeIds.length);

  // Use a harmless fixed string, never credentials or a real bootstrap token.
  await page.route('**/agent-studio-rpc/host.bootstrap_token', route => ok(route, {command:'echo panel-test',expires_at:Date.now()+60000}));
  await ui('tab-hosts').click(); await ui('register-host-open').click(); await ui('register-mode-bash').click();
  await ui('host-name').fill('test'); await ui('host-bootstrap-generate').click();
  await ui('bootstrap-copy').click(); await ui('bootstrap-copy-hint').waitFor();
  assert.equal(await ui('bootstrap-copy').innerText(), 'Copy command');
  await page.evaluate(() => Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text => { window.copiedText = text; }}}));
  await ui('bootstrap-copy').click(); await page.getByRole('button',{name:'Copied',exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.copiedText), 'echo panel-test');
  await page.evaluate(() => Object.defineProperty(navigator,'clipboard',{value:{writeText:async () => { throw new DOMException('Denied','NotAllowedError'); }}}));
  await ui('bootstrap-copy').click(); await ui('bootstrap-copy-hint').waitFor();
  assert.equal(await ui('bootstrap-copy').innerText(), 'Copy command');
  assert.deepEqual(pageErrors, [], `unexpected browser pageerror: ${pageErrors.join('; ')}`);
});

test('#119: first session opens the chosen workspace and an empty model catalog leads to Profiles', {skip, timeout:120000}, async t => {
  const {dsh, page, pageErrors} = await panelBrowser(t, 'en-US', {AGENT_STUDIO_DIAGNOSTICS:'1'});
  // Let dsh bootstrap its local session first; then add a separate empty workspace for Studio.
  await page.goto(dsh.origin, {waitUntil:'networkidle'});
  await page.getByRole('button', {name:'Continue'}).click({timeout:15000});
  const {workspace} = await dsh.rpc('diag.native', {namespace:'workspace', method:'create', args:{request:{path:join(dsh.root, 'tmp')}}});
  assert.deepEqual(workspace.sessionIds, []);
  const host = {host_id:'edge', name:'edge', tags:[], state:'ready', profile_id:null};
  const ws = {host_id:'edge', name:'docs', kind:'host', remote_root:'/srv/docs', workspace_id:'w1',
    dsh_workspace_id:workspace.workspaceId, generation:1, state:'ready', connection:{state:'connected'}};
  await page.route('**/agent-studio-rpc/host.list', r => ok(r, [host]));
  await page.route('**/agent-studio-rpc/host.get', r => ok(r, host));
  await page.route('**/agent-studio-rpc/workspace.list', r => ok(r, [ws]));
  await page.route('**/agent-studio-rpc/workspace.get', r => ok(r, ws));
  const ui = id => page.getByTestId(id);
  await page.getByRole('button', {name:'Hosts', exact:true}).click();
  await ui('workspace').waitFor();
  assert.ok(await ui('steps-session').count(), await ui('agent-studio-panel').innerText());
  assert.equal(await ui('getting-started').locator('[aria-current=step]').getAttribute('data-step'), '3');
  assert.equal(await ui('steps-workspace').inputValue(), ws.workspace_id);
  await ui('steps-session').click();
  await page.setViewportSize({width:390, height:844});
  const setup = ui('studio-model-setup').filter({hasText:'No profile is assigned'});
  await setup.waitFor();
  const dismissBox = await ui('studio-model-dismiss').boundingBox();
  assert.ok(dismissBox.width >= 24 && dismissBox.x + dismissBox.width <= 390);
  await setup.click();
  await ui('profile-model-help').waitFor();
  await ui('tab-workspaces').click(); await ui('workspace').waitFor();
  assert.equal(await ui('getting-started').count(), 0);
  assert.deepEqual(pageErrors, []);
});

test('#89/#90: a sandbox draft survives a tab change; session entry rechecks the live channel', {skip, timeout:120000}, async t => {
  const {dsh, page, pageErrors} = await panelBrowser(t);
  const ui = id => page.getByTestId(id);
  const host = {host_id:'edge', name:'edge', tags:[], state:'ready', docker_ready:true};
  const ws = {host_id:'edge', name:'docs', kind:'sandbox', remote_root:'/srv/docs', workspace_id:'w1', dsh_workspace_id:'d1',
    generation:1, state:'ready', connection:{state:'connected'}};
  let rows = [], fresh = ws;
  await page.route('**/agent-studio-rpc/host.list', route => ok(route, [host]));
  await page.route('**/agent-studio-rpc/workspace.list', route => ok(route, rows));
  await page.route('**/agent-studio-rpc/workspace.get', route => ok(route, fresh));
  await page.route('**/agent-studio-rpc/workspace.create', route => { rows = [ws]; return ok(route, ws); });
  await page.goto(dsh.origin, {waitUntil:'networkidle'});
  await page.getByRole('button', {name:'Continue'}).click({timeout:15000});
  await page.getByRole('button', {name:'Hosts', exact:true}).click();
  await ui('steps-open').click();
  await ui('workspace-kind').selectOption('sandbox');
  await ui('workspace-root').fill(ws.remote_root); await ui('workspace-name').fill(ws.name);
  assert.equal(await ui('workspace-open').isDisabled(), true);
  await ui('workspace-image').fill('studio:test');
  await ui('tab-profiles').click(); await ui('tab-workspaces').click();
  assert.equal(await ui('workspace-kind').inputValue(), 'sandbox');
  assert.equal(await ui('workspace-image').inputValue(), 'studio:test');
  const [request] = await Promise.all([page.waitForRequest(req => req.url().endsWith('/workspace.create')), ui('workspace-open').click()]);
  assert.deepEqual(request.postDataJSON().payload, {host_id:'edge', kind:'sandbox', root:ws.remote_root, name:'docs', image:'studio:test'});
  await ui('opened-open-session').waitFor();
  const current = ui('getting-started').locator('[aria-current=step]');
  assert.equal(await current.getAttribute('data-step'), '3');
  assert.equal(await current.getByTestId('opened-open-session').count(), 1);
  assert.equal(await ui('steps-session').count(), 0, 'reuse the connected confirmation instead of another session button');
  // The poll still says connected, but the click-time response is authoritative.
  fresh = {...ws, generation:2};
  await ui('opened-open-session').click();
  await ui('error').filter({hasText:'environment-generation-changed'}).waitFor();
  fresh = {...ws, connection:{state:'suspended', code:'daemon-offline'}};
  await ui('workspace-open-session').click();
  await ui('error').filter({hasText:'daemon-offline'}).waitFor();
  assert.equal(await ui('agent-studio-panel').isVisible(), true);
  rows = [fresh];
  await ui('workspace').locator('[data-state=suspended]').waitFor();
  assert.equal(await ui('workspace-open-session').isDisabled(), true);
  assert.equal(await ui('opened-note').count(), 0);
  await ui('add-workspace-open').click();
  assert.equal(await ui('workspace-root').inputValue(), '');
  await ui('add-workspace-close').click();
  await ui('tab-profiles').click(); await ui('tab-workspaces').click();
  assert.equal(await ui('add-workspace').count(), 0);
  assert.deepEqual(pageErrors, []);
});

test('#138: a late create only closes its own draft after leaving and returning to Workspaces', {skip, timeout:120000}, async t => {
  const {dsh, page, pageErrors} = await panelBrowser(t);
  const ui = id => page.getByTestId(id);
  const hosts = ['east', 'west'].map(name => ({name, host_id:name, tags:[], state:'ready', docker_ready:true}));
  const rows = [], gates = [Promise.withResolvers(), Promise.withResolvers()];
  await page.route('**/agent-studio-rpc/host.list', route => ok(route, hosts));
  await page.route('**/agent-studio-rpc/workspace.list', route => ok(route, rows));
  await page.route('**/agent-studio-rpc/workspace.create', async route => {
    const {payload} = route.request().postDataJSON();
    const i = rows.length;
    await gates[i].promise;
    const ws = {...payload, remote_root:payload.root, workspace_id:`w${i}`, dsh_workspace_id:`d${i}`,
      generation:1, state:'ready', connection:{state:'connected'}};
    rows.push(ws);
    return ok(route, ws);
  });
  await page.goto(dsh.origin, {waitUntil:'networkidle'});
  await page.getByRole('button', {name:'Continue'}).click({timeout:15000});
  await page.getByRole('button', {name:'Hosts', exact:true}).click();
  await ui('steps-open').click();
  const submitAndReturn = async () => {
    const [request] = await Promise.all([page.waitForRequest('**/agent-studio-rpc/workspace.create'), ui('workspace-open').click()]);
    await ui('tab-profiles').click();
    await ui('tab-workspaces').click();
    assert.equal(await ui('workspace-open').isDisabled(), true);
    return request.postDataJSON().payload;
  };
  await ui('workspace-kind').selectOption('sandbox');
  await ui('workspace-root').fill('/srv/a');
  await ui('workspace-image').fill('studio:first');
  assert.deepEqual(await submitAndReturn(), {host_id:'east', kind:'sandbox', root:'/srv/a', name:'a', image:'studio:first'});
  await ui('workspace-host').selectOption('west');
  await ui('workspace-root').fill('/srv/b');
  await ui('workspace-name').fill('second');
  await ui('workspace-image').fill('studio:second');
  gates[0].resolve();
  // Session entry becomes enabled only after the create and its follow-up refresh finish.
  await page.locator('[data-testid="workspace-open-session"]:enabled').waitFor();
  assert.equal(await ui('add-workspace').count(), 1);
  assert.deepEqual(await submitAndReturn(), {host_id:'west', kind:'sandbox', root:'/srv/b', name:'second', image:'studio:second'});
  gates[1].resolve();
  await ui('workspace').nth(1).waitFor();
  await ui('add-workspace').waitFor({state:'detached'});
  assert.deepEqual(pageErrors, []);
});

test('#123/#124: keyboard users can navigate the panel, recover focus and hear actionable errors', {skip, timeout:120000}, async t => {
  const {dsh, page, pageErrors} = await panelBrowser(t);
  const ui = id => page.getByTestId(id);
  const host = {host_id:'edge', name:'lab', tags:[], state:'ready', docker_ready:true, persistence_mode:'nohup'};
  const ws = {name:'test', workspace_id:'w', host_id:'edge', state:'ready', remote_root:'/project', connection:{state:'connected'}};
  await page.route('**/agent-studio-rpc/host.list', route => ok(route, [host]));
  await page.route('**/agent-studio-rpc/workspace.list', route => ok(route, [ws]));
  const moduleGate = Promise.withResolvers();
  await page.route('**/agent-studio-assets/profiles-tab.mjs', async route => {
    await moduleGate.promise;
    await route.continue();
  });
  const code = 'invalid-environment-root';
  await page.route('**/agent-studio-rpc/workspace.reconcile', route => route.fulfill({json:{result:{ok:false, error:{code, message:code}}}}));
  await page.goto(dsh.origin, {waitUntil:'networkidle'});
  await page.getByRole('button', {name:'Continue', exact:true}).click();
  await page.getByRole('button', {name:'Hosts', exact:true}).click();
  const focused = async id => assert.equal(await ui(id).evaluate(el => el === document.activeElement), true, id);
  const panel = ui('agent-studio-panel');
  try {
    await panel.getByRole('status').filter({hasText:'Loading hosts'}).waitFor({timeout:5000});
    assert.equal(await panel.getAttribute('aria-busy'), 'true');
  } finally { moduleGate.resolve(); }
  await ui('workspace-menu').waitFor();
  assert.equal(await panel.getAttribute('aria-busy'), null);
  assert.equal(await panel.getByRole('tabpanel').count(), 1);
  for (const tab of await panel.getByRole('tab').all()) {
    assert.ok(await tab.evaluate(el => document.getElementById(el.getAttribute('aria-controls'))?.getAttribute('aria-labelledby') === el.id));
  }
  await ui('tab-workspaces').press('ArrowRight');
  await focused('tab-hosts');
  assert.equal(await panel.getByRole('tabpanel').getByTestId('host').count(), 1);
  assert.match(await ui('host-persistence-label').innerText(), /no automatic restart/i);
  assert.equal(await ui('host-persistence').isVisible(), false);
  await ui('host').locator('summary').press('Enter');
  assert.equal(await ui('host-persistence').innerText(), 'nohup');
  await ui('tab-hosts').press('Home');
  await focused('tab-workspaces');
  await ui('workspace-menu').press('Enter');
  await ui('workspace-reconnect').waitFor();
  await focused('workspace-reconnect');
  for (const [key, target] of [['ArrowUp','workspace-remove'],['ArrowDown','workspace-reconnect'],['End','workspace-remove'],['Home','workspace-reconnect'],['Escape','workspace-menu']]) {
    await page.keyboard.press(key);
    await focused(target);
  }
  await page.keyboard.press('ArrowUp');
  await focused('workspace-remove');
  await page.keyboard.press('Tab');
  assert.equal(await panel.getByRole('menu').count(), 0);
  await ui('workspace-reconcile').click();
  await ui('error').waitFor();
  const error = await ui('error').textContent();
  assert.equal(error.split(code).length, 2);
  assert.match(error, /absolute path/i);
  for (const [tab, form] of [['workspaces','add-workspace'], ['hosts','register-host'], ['profiles','new-profile']]) {
    await ui(`tab-${tab}`).click();
    await ui(`${form}-open`).press('Enter');
    await ui(`${form}-close`).waitFor();
    if (tab === 'hosts') {
      await ui('host-name').fill('Invalid Name');
      assert.equal(await ui('host-name').getAttribute('aria-invalid'), 'true');
      assert.match(await ui('host-name').evaluate(el => document.getElementById(el.getAttribute('aria-describedby')).textContent), /lower-case/i);
      await ui('host-name').fill('correct');
      assert.notEqual(await ui('host-name').getAttribute('aria-invalid'), 'true');
    }
    if (tab === 'profiles') {
      await ui('new-profile-content').fill('{');
      assert.equal(await ui('new-profile-content').getAttribute('aria-invalid'), 'true');
      assert.equal(await ui('new-profile-content').evaluate(el => document.getElementById(el.getAttribute('aria-describedby')).textContent), await ui('new-profile-json-error').textContent());
    }
    await ui(`${form}-close`).press('Enter');
    await focused(`${form}-open`);
  }
  assert.deepEqual(pageErrors, []);
});

test('#121: destructive confirmations identify the exact target and credential scope before dispatch', {skip, timeout:120000}, async t => {
  const {dsh, page, pageErrors} = await panelBrowser(t, 'zh-CN');
  const ref = 'AGENT_STUDIO_TEST_KEY';
  const hosts = ['edge', 'other'].map(name => ({name, host_id:name, tags:[], state:'ready', daemon_online:false, profile_id:`p-${name}`}));
  const profiles = hosts.map(host => ({name:`team-${host.name}`, profile_id:host.profile_id, hosts:[host.host_id]}));
  const ws = {name:'app', workspace_id:'w-1', host_id:'edge', remote_root:'/srv/项目/app', state:'ready'};
  const calls = [], prompts = [];
  let accept = false;
  page.on('dialog', async dialog => {
    prompts.push(dialog.message());
    if (accept) await dialog.accept(); else await dialog.dismiss();
  });
  for (const [method, result] of Object.entries({
    'host.list':hosts, 'workspace.list':[ws], 'profile.list':profiles,
    'profile.check':{credentials:[{ref, configured:true}]},
  })) await page.route(`**/agent-studio-rpc/${method}`, route => ok(route, result));
  await page.route(/\/agent-studio-rpc\/(credential\.unset|(?:host|workspace|profile)\.remove)$/, route => {
    const {method, payload} = route.request().postDataJSON();
    calls.push({method, payload});
    return ok(route, {});
  });
  await page.goto(dsh.origin, {waitUntil:'networkidle'});
  await page.getByRole('button', {name:'继续', exact:true}).click();
  await page.getByRole('button', {name:'主机', exact:true}).click();
  const ui = id => page.getByTestId(id).first();
  const dismiss = async (menu, action, expected) => {
    if (menu) await ui(menu).click();
    await ui(action).click();
    assert.equal(prompts.length, 1, action);
    const message = prompts.pop();
    for (const value of expected) assert.ok(message.includes(value), `${action}: ${message}`);
    assert.ok(!message.includes('unsaved-input'));
    assert.deepEqual(calls, []);
  };
  await dismiss('workspace-menu', 'workspace-remove', ['app', 'edge:/srv/项目/app', '文件']);
  await ui('tab-hosts').click();
  await dismiss('host-menu', 'host-remove', ['edge']);
  await dismiss('host-menu', 'host-retire-offline', ['edge', '1 个工作区']);
  await ui('tab-profiles').click();
  await dismiss('profile-menu', 'profile-remove', ['team-edge']);
  await ui('credential-input').fill('unsaved-input');
  await dismiss(null, 'credential-remove', ['team-edge', ref, '2 台主机', '所有']);
  assert.equal(await ui('credential-input').inputValue(), 'unsaved-input');
  accept = true;
  await Promise.all([page.waitForResponse('**/agent-studio-rpc/credential.unset'), ui('credential-remove').click()]);
  assert.deepEqual(calls, [{method:'credential.unset', payload:{ref}}]);
  assert.deepEqual(pageErrors, []);
});

test('#155/#156: stale approvals disappear, failed reads retry and only acknowledged input clears its draft', {skip, timeout:120000}, async t => {
  const {dsh, page, pageErrors} = await panelBrowser(t);
  const entry = {run_id:'runner', session_id:'s', environment_id:'orders', state:'running', pending_approval_id:'A'};
  const ui = id => page.getByTestId(`run-${id}`);
  const sends = [], release = Promise.withResolvers();
  let lookups = 0;
  await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', {value:undefined}));
  await page.route('**/agent-studio-rpc/agent.list', route => ok(route, {runs:[entry]}));
  await page.route('**/agent-studio-rpc/agent.control', async route => {
    const {payload} = route.request().postDataJSON();
    if (payload.command === 'attach') {
      if (entry.pending_approval_id === 'B' && !lookups++) return route.abort();
      if (!entry.pending_approval_id) return route.abort();
      const data = entry.pending_approval_id === 'A' ? {approval_id:'A', tool:'Bash', cmd:'node --test'} :
        {approval_id:'B', request:{tool_name:'Read', input:{file_path:'src/receipt.js'}}};
      return ok(route, {events:[{kind:'approval_request', data}]});
    }
    if (payload.command === 'approve') {
      assert.equal(payload.approval_id, entry.pending_approval_id);
      assert.equal(payload.decision, 'deny');
      entry.pending_approval_id = payload.approval_id === 'A' ? 'B' : null;
      return ok(route, {applied:true});
    }
    assert.equal(payload.command, 'input'); sends.push(payload);
    if (sends.length === 1) return route.abort();
    if (sends.length === 2) await release.promise;
    return ok(route, {accepted:sends.length !== 3});
  });
  await page.goto(dsh.origin, {waitUntil:'networkidle'});
  await page.getByRole('button', {name:'Continue', exact:true}).click();
  await page.getByRole('button', {name:'Hosts', exact:true}).click();
  await page.getByTestId('tab-runs').click();
  await ui('approval-summary').filter({hasText:'node --test'}).waitFor();
  await ui('deny').click(); await ui('approval-error').waitFor();
  assert.doesNotMatch(await ui('approval').innerText(), /Bash|node --test/);
  assert.equal(await ui('approve').isDisabled(), true);
  await ui('approval-refresh').click();
  await ui('approval-summary').filter({hasText:'src/receipt.js'}).waitFor();
  assert.equal(await ui('approve').isEnabled(), true);
  await ui('deny').click(); await ui('approval').waitFor({state:'hidden'});
  await ui('logs').click(); await ui('log-error').waitFor();
  assert.equal(await ui('log-refresh').isEnabled(), true);
  const input = ui('input-text'), send = ui('input-send');
  await input.fill('check totals'); await send.click();
  await ui('action-error').filter({hasText:'unconfirmed'}).waitFor();
  assert.equal(await input.inputValue(), 'check totals');
  await send.click(); await input.fill('build'); release.resolve();
  await page.locator('[data-testid="run-input-send"]:enabled').waitFor();
  assert.equal(await input.inputValue(), 'build');
  assert.match(sends[0].op_id, /^ui-[a-f0-9]{32}$/);
  assert.deepEqual(sends[1], sends[0]);
  await send.click(); await ui('action-error').filter({hasText:'did not accept'}).waitFor();
  assert.equal(await input.inputValue(), 'build');
  await send.click(); await page.waitForFunction(() => document.querySelector('[data-testid="run-input-text"]').value === '');
  assert.equal(new Set(sends.map(s => s.op_id)).size, 3);
  assert.deepEqual(sends.map(s => s.text), ['check totals\n', 'check totals\n', 'build\n', 'build\n']);
  assert.deepEqual(pageErrors, []);
});

test('#113: a wrapped sandbox menu stays inside the panel on resize', {skip, timeout:120000}, async t => {
  const {dsh, page, pageErrors} = await panelBrowser(t, 'zh-CN');
  const host = {host_id:'edge', name:'coding-fixture', tags:[], state:'ready', docker_ready:true};
  const ws = {host_id:'edge', name:'receipts', kind:'sandbox', remote_root:'/srv/projects/receipts/billing',
    workspace_id:'w1', dsh_workspace_id:'d1', container_id:'a'.repeat(64), state:'ready', connection:{state:'connected'}};
  await page.route('**/agent-studio-rpc/host.list', route => ok(route, [host]));
  await page.route('**/agent-studio-rpc/workspace.list', route => ok(route, [ws]));
  await page.goto(dsh.origin, {waitUntil:'networkidle'});
  await page.getByRole('button', {name:'继续', exact:true}).click();
  await page.getByRole('button', {name:'主机', exact:true}).click();
  const menu = page.getByTestId('workspace-menu');
  const remove = page.getByTestId('workspace-remove');
  for (const width of [390, 320, 1280]) {
    await page.setViewportSize({width, height:844});
    await menu.click();
    await remove.waitFor();
    // A popup can be clipped on the left without increasing document.scrollWidth.
    const panel = await page.getByTestId('agent-studio-panel').boundingBox();
    const box = await page.getByRole('menu').boundingBox();
    assert.ok(box.x >= panel.x && box.x + box.width <= panel.x + panel.width,
      `menu outside panel at ${width}px: x=${box.x}, width=${box.width}`);
    await page.keyboard.press('Escape');
    await remove.waitFor({state:'hidden'});
  }

  // #145: DSH can give the panel less room than the browser viewport. Leave
  // room for the first action only: focusing it won't reveal the second one.
  const panel = page.getByTestId('agent-studio-panel');
  const trigger = await menu.boundingBox();
  const height = trigger.y + trigger.height - (await panel.boundingBox()).y + 42;
  await panel.evaluate((el, h) => { el.style.height = `${h}px`; }, height);
  await menu.click();
  const popup = page.getByRole('menu');
  const box = await popup.boundingBox();
  assert.ok(box.y >= (await panel.boundingBox()).y && box.y + box.height <= trigger.y,
    `#145: expected the whole menu above the trigger, got ${box.y}…${box.y + box.height} at y=${trigger.y}`);
  assert.equal((await menu.boundingBox()).y, trigger.y, 'opening the menu should not scroll the panel');
  await panel.evaluate(el => el.style.removeProperty('height'));
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="workspace-menu"]');
    const list = document.getElementById(button.getAttribute('aria-controls'));
    return list.getBoundingClientRect().top >= button.getBoundingClientRect().bottom;
  });
  await page.keyboard.press('End');
  assert.ok(await remove.evaluate(el => el === document.activeElement));
  await page.keyboard.press('Escape');
  assert.ok(await menu.evaluate(el => el === document.activeElement));
  assert.deepEqual(pageErrors, []);
});
