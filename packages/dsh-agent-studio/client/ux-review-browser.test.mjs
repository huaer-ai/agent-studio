// Real Chromium + real dsh 0.4: the second "Add workspace" entry in dsh's own workspace header, and the Studio
// terminal moving under "More" once Better Sidebar (which has its own terminal) is installed.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dismissPreviewNotice } from './panel-browser.mjs';
import { startDsh } from '../../../scripts/dev/dsh-process.mjs';
import { REPO } from '../../../scripts/dev/test-env.mjs';

const sdk = process.env.AGENT_STUDIO_SDK ?? join(REPO, '.deps/lib/node_modules/@deepseek-ai/dsh');
const modules = process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO, '.deps/ssh/node_modules');
const sidebar = join(REPO, '.deps/sidebar/node_modules/dsh-better-sidebar/lib/index.js');
const pw = createRequire(join(process.env.AGENT_STUDIO_PLAYWRIGHT ?? join(REPO, '.deps/browser/node_modules'), 'resolve.cjs'));
let chromium;
try { ({ chromium } = pw('playwright')); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const skip = !chromium || !existsSync(chromium.executablePath()) ? 'requires Playwright Chromium'
  : !existsSync(join(sdk, 'lib/bin.js')) || !existsSync(join(modules, '@deepseek-ai/dsh-ssh/lib/helper.js')) || !existsSync(sidebar) ? 'requires DSH web, SSH and Better Sidebar' : false;

test('dsh\'s workspace header offers "new host/sandbox workspace", which opens Studio\'s own form', { skip, timeout: 120000 }, async t => {
  const base = realpathSync(tmpdir()), root = mkdtempSync(join(base, 'as-ux-'));
  let dsh, browser;
  t.after(async () => { try { await browser?.close(); } finally { try { await dsh?.stop(); } finally { rmSync(root, { recursive: true }); } } });
  mkdirSync(join(root, 'cwd'));
  dsh = await startDsh({ root, sdk, modules, env: { AGENT_STUDIO_DIAGNOSTICS: '1' }, extraPlugins: [{ id: 'better-sidebar', name: sidebar, config: {} }] });
  await dsh.rpc('diag.native', { namespace: 'workspace', method: 'create', args: { request: { path: join(root, 'cwd') } } });
  browser = await chromium.launch();
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1500, height: 900 } });
  await context.addCookies(dsh.cookie.split('; ').map(pair => { const i = pair.indexOf('='); return { name: pair.slice(0, i), value: pair.slice(i + 1), url: dsh.origin }; }));
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(dsh.origin, { waitUntil: 'networkidle' });
  await dismissPreviewNotice(page, 'Continue');

  const add = page.getByTestId('studio-add-remote-workspace');
  await add.waitFor({ timeout: 30000 });
  assert.equal(await add.getAttribute('aria-label'), 'New host/sandbox workspace');
  await add.click();
  await page.getByTestId('agent-studio-panel').waitFor({ timeout: 15000 });
  await page.getByTestId('add-workspace').waitFor({ timeout: 15000 });
  assert.deepEqual(errors, []);
});
