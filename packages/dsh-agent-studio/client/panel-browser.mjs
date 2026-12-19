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

async function dismissPreviewNotice(page, name = 'Continue', timeout = 15000) {
  // dsh mounts its one-time preview notice asynchronously when online; when offline it may not appear (#28).
  await page.getByRole('button', {name, exact:true}).click({timeout}).catch(err => {
    if (err?.name !== 'TimeoutError') throw err;
  });
}

export {dismissPreviewNotice, ok, panelBrowser, skip};
