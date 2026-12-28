// RC2 web profile, real session panel, local no-network adapter. Only the
// managed folder responses are simulated; the local folder uses the actual RPC.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { dismissPreviewNotice } from './panel-browser.mjs';
import { startDsh } from '../../../scripts/dev/dsh-process.mjs';
import { REPO } from '../../../scripts/dev/test-env.mjs';

const sdk = process.env.AGENT_STUDIO_SDK ?? join(REPO, '.deps/lib/node_modules/@deepseek-ai/dsh');
const modules = process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO, '.deps/ssh/node_modules');
const pw = createRequire(join(process.env.AGENT_STUDIO_PLAYWRIGHT ?? join(REPO, '.deps/browser/node_modules'), 'resolve.cjs'));
let chromium;
try { ({ chromium } = pw('playwright')); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const skip = !chromium || !existsSync(chromium.executablePath()) ? 'requires Playwright Chromium' :
  !existsSync(join(sdk, 'lib/bin.js')) || !existsSync(join(modules, '@deepseek-ai/dsh-ssh/lib/helper.js')) ? 'requires DSH web and SSH' : false;

test('#151: one RC2 project row follows the session without exposing a managed path through local actions', {skip, timeout: 120000}, async t => {
  const base = realpathSync(tmpdir()), root = mkdtempSync(join(base, 'as-folder-'));
  let dsh, browser;
  t.after(async () => {
    try { await browser?.close(); } finally {
      try { await dsh?.stop(); } finally {
        assert.equal(dirname(root), base);
        assert.equal(realpathSync(root), root);
        rmSync(root, {recursive: true});
      }
    }
  });
  dsh = await startDsh({root, sdk, modules, env: { AGENT_STUDIO_DIAGNOSTICS: '1' },
    extraPlugins: [{ id: 'coding-fixture', name: join(REPO, 'daemon/sandbox/coding-model.mjs'), config: {} }] });
  const native = (namespace, method, request) => dsh.rpc('diag.native', {namespace, method, args: {request}});
  const {workspace} = await native('workspace', 'create', {path: join(root, 'cwd')});
  const sessions = new Map();
  for (const title of ['First invoice', 'Second invoice', 'Local notes']) {
    const {sessionId} = await native('session', 'create', {workspaceId: workspace.workspaceId});
    sessions.set(title, sessionId);
    await native('session', 'selectModel', {sessionId, provider: 'coding-fixture', model: 'receipt'});
    await native('session', 'prompt', {sessionId, requestId: crypto.randomUUID(), mode: 'queue', content: [{type: 'text', text: 'hello'}]});
    await native('session', 'rename', {sessionId, title});
  }
  browser = await chromium.launch();
  const context = await browser.newContext({locale: 'en-US', viewport: {width: 1500, height: 900}});
  await context.addCookies(dsh.cookie.split('; ').map(pair => {
    const i = pair.indexOf('='); return {name: pair.slice(0, i), value: pair.slice(i + 1), url: dsh.origin};
  }));
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let offline = false, removed = false;
  await page.route('**/agent-studio-rpc/session.folder.get', route => {
    const {session_id} = route.request().postDataJSON().payload;
    const name = session_id === sessions.get('First invoice') ? 'receipts' : session_id === sessions.get('Second invoice') ? 'orders' : null;
    if (!name) return route.continue();
    if (offline) return route.abort();
    const value = removed ? {removed: true} : {name, kind: 'sandbox', host: 'builder', path: '/workspace'};
    return route.fulfill({json: {result: {ok: true, value}}});
  });
  await page.goto(dsh.origin, {waitUntil: 'networkidle'});
  await dismissPreviewNotice(page, 'Continue');
  const row = page.locator('[data-session-panel-project]');
  const open = async title => {
    await page.getByText(title, {exact: true}).first().click();
    const toggle = page.locator('[data-session-panel-toggle]:visible');
    await toggle.waitFor();
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  };
  await open('First invoice');
  await row.getByText('Sandbox · builder / receipts', {exact: true}).waitFor();
  assert.equal(await row.count(), 1);
  assert.equal(await row.getByRole('button').count(), 0);
  assert.equal(await page.locator('[data-session-panel-environment]').count(), 0);
  assert.ok(!(await row.innerText()).includes(root));
  await open('Second invoice');
  await row.getByText('Sandbox · builder / orders', {exact: true}).waitFor();
  assert.equal(await page.locator('[data-session-panel-environment]').count(), 0);
  assert.doesNotMatch(await row.innerText(), /receipts/);
  await row.getByText('/workspace', {exact: true}).waitFor();
  await page.setViewportSize({width: 390, height: 844});
  await page.locator('[data-session-panel-toggle][aria-expanded="false"]').click();
  await row.getByText('Sandbox · builder / orders', {exact: true}).waitFor();
  const box = await row.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 391);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width: 1500, height: 900});
  await row.getByText('/workspace', {exact: true}).waitFor();
  offline = true;
  await row.getByText('Folder unavailable', {exact: true}).waitFor();
  assert.doesNotMatch(await row.innerText(), /orders|workspace/);
  offline = false;
  await row.getByText('/workspace', {exact: true}).waitFor();
  removed = true;
  await row.getByText('Workspace removed', {exact: true}).waitFor();
  assert.doesNotMatch(await row.innerText(), /orders|\/workspace/);
  await open('Local notes');
  await row.getByText('cwd', {exact: true}).waitFor();
  await page.locator('[data-session-panel-environment]').waitFor();
  await row.hover();
  await row.getByRole('button', {name: 'Main folder actions'}).click();
  await page.getByRole('menu').waitFor();
  assert.deepEqual(errors, []);
});
