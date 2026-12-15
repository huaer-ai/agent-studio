import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { panelBrowser, skip } from './panel-browser.mjs';
import { watchSidebarResize } from './sidebar-resize.mjs';

test('#114: only distinct tabs in the same dock pane are realigned; disposal cancels queued work', () => {
  const page = new EventTarget();
  const observed = new Set(), scrolled = [];
  let report, frame;
  page.ResizeObserver = class {
    constructor(callback) { report = callback; }
    observe(list) { observed.add(list); }
    disconnect() { observed.clear(); }
  };
  page.requestAnimationFrame = callback => { frame = callback; return 1; };
  page.cancelAnimationFrame = () => { frame = undefined; };
  const tab = (paneId, tabId) => ({ target: { host: 'dock', paneId, tabId }, scrollIntoView: () => scrolled.push(tabId) });
  const list = (selected, other) => {
    const row = { querySelector: selector => selector.includes('"true"') ? selected : other };
    selected.parentElement = row;
    return row;
  };
  const current = tab('right', 'editor');
  const dock = list(current, tab('right', 'files'));
  const strip = { ...dock, parentElement: dock };
  current.parentElement = { parentElement: strip };
  page.getComputedStyle = element => ({ overflowX: element === strip ? 'auto' : 'visible' });
  const nested = list(tab('right', 'editor'), tab('right', 'editor'));
  const unrelated = list({}, {});
  const split = list(tab('left', 'notes'), tab('right', 'files'));
  page.document = { querySelectorAll: () => [dock, nested, unrelated, split] };
  page.innerWidth = 1360;
  const stop = watchSidebarResize({ mounted: { getSnapshot: () => 'session' }, focusedTarget: element => element.target }, page);
  const resize = width => { page.innerWidth = width; page.dispatchEvent(new Event('resize')); };
  resize(390);
  frame();
  assert.deepEqual([...observed], [strip]);
  const layout = width => report([{ target: strip, contentRect: { width } }]);
  layout(390);
  layout(390);
  layout(0);
  layout(760);
  current.target = undefined;
  layout(600);
  assert.deepEqual(scrolled, ['editor', 'editor']);
  resize(1360);
  stop();
  resize(760);
  assert.equal(frame, undefined);
  assert.equal(observed.size, 0);
});

async function measureTab(tab) {
  const strip = tab.closest('[data-dockkit-strip-tabs]');
  let last, stable = 0;
  for (let frame = 0; frame < 240 && stable < 12; frame++) {
    await new Promise(requestAnimationFrame);
    const geometry = [strip.clientWidth, strip.scrollLeft, tab.getBoundingClientRect().left].join(':');
    stable = geometry === last ? stable + 1 : 0;
    last = geometry;
  }
  if (stable < 12 || !tab.isConnected) throw new Error('Active tab did not settle');
  const box = tab.getBoundingClientRect();
  const left = Math.ceil(box.left), right = Math.floor(box.right);
  let hits = 0;
  for (let pixel = left; pixel < right; pixel++) {
    if (tab.contains(document.elementFromPoint(pixel + 0.5, box.top + box.height / 2))) hits++;
  }
  return { hits, width: right - left, scroll: strip.scrollLeft };
}

test('#114: resizing keeps the selected document clickable without undoing manual scroll', { skip, timeout: 120000 }, async context => {
  const { dsh, page, pageErrors } = await panelBrowser(context, 'en-US', { AGENT_STUDIO_DIAGNOSTICS: '1' });
  const path = join(dsh.root, 'cwd');
  const files = ['overview.txt', '需求说明.txt', 'design-notes.txt', '项目交接记录.txt', 'release-notes.txt', 'active-file.txt'];
  for (const name of files) writeFileSync(join(path, name), `Document: ${name}\n`);
  await dsh.rpc('diag.native', { namespace: 'workspace', method: 'create', args: { request: { path } } });
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.goto(dsh.origin, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByText('cwd', { exact: true }).first().click();
  await page.getByText('New Session', { exact: true }).last().click();
  await page.getByRole('button', { name: 'Open right sidebar' }).click();
  await page.getByText('Workspace files', { exact: true }).first().click();
  const selected = page.getByRole('tab', { selected: true });
  for (const [index, name] of files.entries()) {
    if (index) await page.getByRole('tab', { name: /Files/ }).first().click();
    await page.getByText(name, { exact: true }).first().click();
    await selected.filter({ hasText: name }).waitFor();
  }
  const active = selected.filter({ hasText: files.at(-1) });
  for (const width of [1360, 390, 1360, 760, 390]) {
    await page.setViewportSize({ width, height: 860 });
    const result = await active.evaluate(measureTab);
    assert.ok(result.width > 0 && result.hits === result.width, `${width}px viewport: ${result.hits}/${result.width}px clickable`);
  }
  await active.evaluate(tab => tab.closest('[data-dockkit-strip-tabs]').scrollTo({ left: 0, behavior: 'instant' }));
  await page.setViewportSize({ width: 390, height: 800 });
  assert.equal((await active.evaluate(measureTab)).scroll, 0);
  assert.deepEqual(pageErrors, []);
});
