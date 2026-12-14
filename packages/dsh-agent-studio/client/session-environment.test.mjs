// Real dsh session selection and browser UI; simulate a Studio target with an empty model catalog.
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

test('#107: conversation dock tracks an outage, recovers, and clears the old target when selecting a local workspace', {skip, timeout:120000}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'as-session-target-'));
  let dsh, browser;
  t.after(async () => {
    try { await browser?.close(); } finally {
      try { await dsh?.stop(); } finally { rmSync(root, {recursive:true, force:true}); }
    }
  });
  dsh = await startDsh({root, sdk, modules, env:{AGENT_STUDIO_DIAGNOSTICS:'1'}});
  const register = dir => dsh.rpc('diag.native', {
    namespace:'workspace', method:'create', args:{request:{path:join(root, dir)}},
  });
  const {workspace} = await register('cwd');
  browser = await chromium.launch();
  const ctx = await browser.newContext({locale:'en-US', viewport:{width:1280, height:800}});
  await ctx.addCookies(dsh.cookie.split('; ').map(pair => {
    const i = pair.indexOf('='); return {name:pair.slice(0,i), value:pair.slice(i+1), url:dsh.origin};
  }));
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // #119 uses the same dock. Its empty-catalog guidance must remain independently usable.
  const fixture = (method, value) => page.route(`**/agent-studio-rpc/${method}`, route => route.fulfill({json:{result:{ok:true, value}}}));
  await fixture('workspace.list', [{dsh_workspace_id:workspace.workspaceId, host_id:'builder'}]);
  await fixture('host.get', {profile_id:'empty'});
  await fixture('profile.get', {content:{model_config:{providers:{}}}});
  await fixture('profile.check', {compatible:true});
  const setup = page.getByTestId('studio-model-setup').filter({hasText:'no compatible external models'});
  const dock = page.getByTestId('session-environment');
  let id, switching = false, offline = false, networkError = false;
  const endpoint = '/agent-studio-rpc/session.environment.status';
  // Simulate only the first workspace's status. dsh can automatically open
  // another blank session there at startup. The second workspace uses real RPC.
  await page.route(`**${endpoint}`, route => {
    const {session_id} = route.request().postDataJSON().payload;
    if (switching && session_id !== id) return route.continue();
    id = session_id;
    if (networkError) return route.abort();
    const value = {name:'receipts', host:'builder', kind:'sandbox', connected:!offline, offline};
    return route.fulfill({json:{result:{ok:true, value}}});
  });
  await page.goto(dsh.origin, {waitUntil:'networkidle'});
  await page.getByRole('button', {name:'Continue', exact:true}).click({timeout:15000}).catch(error => {
    if (error.name !== 'TimeoutError') throw error;
  });
  const startIn = async name => {
    await page.getByText(name, {exact:true}).first().hover();
    await page.getByRole('button', {name:`New session in ${name}`, exact:true}).click();
  };
  await startIn('cwd');
  const connected = dock.getByText('Connected', {exact:true});
  await connected.waitFor();
  assert.match(await dock.innerText(), /Sandbox · builder \/ receipts/);
  offline = true;
  await dock.getByText('Host offline', {exact:true}).waitFor();
  await setup.waitFor();
  await page.getByTestId('studio-model-dismiss').click();
  await setup.waitFor({state:'detached'});
  assert.match(await dock.innerText(), /may still be running/);
  networkError = true;
  await dock.getByText('Connection unknown', {exact:true}).waitFor();
  assert.equal(await connected.count(), 0);
  offline = networkError = false;
  await connected.waitFor();
  await register('home');
  switching = true;
  const [switched] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().postDataJSON().payload.session_id !== id),
    startIn('home'),
  ]);
  assert.deepEqual((await switched.json()).result, {ok:true, value:null});
  await dock.waitFor({state:'detached'});
  assert.deepEqual(errors, []);
});
