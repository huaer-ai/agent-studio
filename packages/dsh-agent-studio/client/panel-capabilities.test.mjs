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

test('panel reads, run log operation IDs and copy feedback without secure-context APIs', {skip, timeout:120000}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'as-capabilities-'));
  let dsh;
  t.after(async () => { try { await dsh?.stop(); } finally { rmSync(root, {recursive:true, force:true}); } });
  dsh = await startDsh({root, sdk, modules});
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext({locale:'en-US', viewport:{width:1280, height:800}});
  await ctx.addCookies(dsh.cookie.split('; ').map(pair => {
    const i = pair.indexOf('='); return {name:pair.slice(0,i), value:pair.slice(i+1), url:dsh.origin};
  }));
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(crypto, 'randomUUID', {value:undefined});
    Object.defineProperty(navigator, 'clipboard', {configurable:true, value:undefined});
  });
  const run = {run_id:'cap-test', environment_id:'test', session_id:'cap-test', state:'completed', last_seq:0};
  const ok = (route, value) => route.fulfill({json:{result:{ok:true,value}}});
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
