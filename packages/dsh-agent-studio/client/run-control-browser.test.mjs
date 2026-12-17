import test from 'node:test';
import assert from 'node:assert/strict';
import { ok, panelBrowser, skip } from './panel-browser.mjs';

async function openRuns(t, entry, control) {
  const { dsh, page, pageErrors } = await panelBrowser(t, 'zh-CN');
  await page.route('**/agent-studio-rpc/agent.list', route => ok(route, { runs: [entry] }));
  await page.route('**/agent-studio-rpc/agent.control', route => control(route, route.request().postDataJSON().payload));
  await page.goto(dsh.origin, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await page.getByRole('button', { name: '主机', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('tab-runs').click();
  return { page, pageErrors, ui: id => page.getByTestId(`run-${id}`) };
}

test('#162: expand a long command before approval, then review the next write separately', { skip, timeout: 120000 }, async t => {
  const entry = { run_id: 'r', state: 'running', pending_approval_id: 'long-command' };
  const command = `printf 'a  b'\n${'文件'.repeat(160)}\nprintf '尾部 <end>'`;
  const content = '一\n  二\n三\n四\n五\n六\n';
  const approvals = [];
  const { pageErrors, ui } = await openRuns(t, entry, (route, payload) => {
    const approval_id = entry.pending_approval_id;
    if (payload.command === 'attach') {
      const request = approval_id === 'long-command' ? { tool_name: 'Bash', input: { command } } :
        { tool_name: 'Write', input: { file_path: 'README.md', content } };
      return ok(route, { events: [{ kind: 'approval_request', data: { approval_id, request } }] });
    }
    approvals.push([payload.command, payload.approval_id, payload.decision]);
    entry.pending_approval_id = approval_id === 'long-command' ? 'write-file' : null;
    return ok(route, { applied: true });
  });
  await ui('approval-truncated').filter({ hasText: '内容已截断' }).waitFor();
  assert.equal(await ui('approve').isDisabled(), true);
  assert.equal(await ui('deny').isEnabled(), true);
  assert.doesNotMatch(await ui('approval').innerText(), /尾部|long-command/);
  await ui('approval-expand').click();
  assert.equal(await ui('approval-summary').textContent(), command);
  assert.equal(await ui('approval-summary').evaluate(el => getComputedStyle(el).whiteSpace), 'pre-wrap');
  assert.ok(await ui('approval').evaluate(el => el.scrollWidth <= el.clientWidth));
  await ui('approval-expand').click();
  assert.equal(await ui('approve').isDisabled(), true);
  await ui('approval-expand').click();
  await ui('approve').click();
  await ui('approval-after').waitFor();
  assert.match(await ui('approval').innerText(), /新内容（6 行）/);
  assert.match(await ui('approval-after').textContent(), /^一\n  二\n三/);
  assert.equal(await ui('approve').isDisabled(), true);
  await ui('approval-expand').click();
  assert.equal(await ui('approval-after').textContent(), content);
  await ui('deny').click();
  await ui('approval').waitFor({ state: 'hidden' });
  assert.deepEqual(approvals, [['approve', 'long-command', 'allow'], ['approve', 'write-file', 'deny']]);
  assert.deepEqual(pageErrors, []);
});

test('#167: review ACP, Codex and MultiEdit separately; missing or clipped details cannot be approved', { skip, timeout: 120000 }, async t => {
  const entry = { run_id: 'r', state: 'running', pending_approval_id: 'acp' };
  const requests = {
    acp: { method: 'session/request_permission', tool: 'edit', rawInput: { path: 'main.js', text: 'new' },
      changes: [{ path: 'main.js', oldText: 'before', newText: 'after' }] },
    codex: { method: 'item/fileChange/requestApproval', grantRoot: '/work', cwd: '/work/sub',
      changes: [{ path: 'README.md', diff: '-old\n+new' }] },
    multi: { request: { tool_name: 'MultiEdit', input: { file_path: 'file.txt', edits: [
      { old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd', replace_all: true },
    ] } } },
    missing: { method: 'item/fileChange/requestApproval' },
    clipped: { method: 'session/request_permission', details_truncated: true, preview: '部分内容' },
  };
  const decisions = [];
  const { ui, pageErrors } = await openRuns(t, entry, (route, payload) => {
    const approval_id = entry.pending_approval_id;
    if (payload.command === 'attach') return ok(route, { events: [{ kind: 'approval_request', data: { approval_id, ...requests[approval_id] } }] });
    decisions.push([payload.approval_id, payload.decision]);
    entry.pending_approval_id = Object.keys(requests)[decisions.length] ?? null;
    return ok(route, { applied: true });
  });
  assert.match(await ui('approval-rawInput').innerText(), /main.js/);
  assert.equal(await ui('approve').isDisabled(), true);
  await ui('approval-expand').click();
  assert.match(await ui('approval-changes').textContent(), /- before\n\+ after/);
  await ui('approve').click();
  assert.equal(await ui('approval-grantRoot').innerText(), '/work');
  assert.equal(await ui('approval-cwd').innerText(), '/work/sub');
  await ui('approval-expand').click();
  assert.match(await ui('approval-changes').textContent(), /README.md.*-old\n\+new/s);
  await ui('approve').click();
  await ui('approval-summary').filter({ hasText: 'file.txt' }).waitFor();
  await ui('approval-expand').click();
  assert.match(await ui('approval-changes').textContent(), /- a\n\+ b.*replace_all.*- c\n\+ d/s);
  await ui('deny').click();
  await ui('approval-status').filter({ hasText: '未提供操作详情' }).waitFor();
  assert.equal(await ui('approve').count(), 0);
  await ui('deny').click();
  await ui('approval-incomplete').waitFor();
  assert.equal(await ui('approve').count(), 0);
  await ui('deny').click();
  await ui('approval').waitFor({ state: 'hidden' });
  assert.deepEqual(decisions, [['acp', 'allow'], ['codex', 'allow'], ['multi', 'deny'], ['missing', 'deny'], ['clipped', 'deny']]);
  assert.deepEqual(pageErrors, []);
});

test('#161: an unknown result survives a log check and resends only on explicit confirmation', { skip, timeout: 120000 }, async t => {
  const entry = { run_id: 'r', state: 'running' };
  const sends = [];
  const { page, pageErrors, ui } = await openRuns(t, entry, (route, payload) => {
    if (payload.command === 'attach') return ok(route, { events: [{ seq: 1, kind: 'stdout', data: { text: '等待输入' } }] });
    sends.push(payload);
    if (sends.length === 1) return route.fulfill({ json: { result: {
      ok: false, error: { code: 'agent-studio/control-result-unknown' },
    } } });
    return ok(route, { accepted: true });
  });
  await ui('input-text').fill('请继续');
  await ui('input-send').click();
  await ui('input-delivery').filter({ hasText: '可能导致重复执行' }).waitFor();
  assert.equal(await ui('input-text').inputValue(), '请继续');
  assert.equal(await ui('input-send').count(), 0);
  await ui('logs').click();
  await ui('log-output').filter({ hasText: '等待输入' }).waitFor();
  assert.equal(sends.length, 1);
  await page.getByRole('button', { name: '确认未送达，作为新输入发送' }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="run-input-text"]').value === '');
  assert.equal(await ui('input-resend').count(), 0);
  assert.equal(sends.length, 2);
  assert.notEqual(sends[0].op_id, sends[1].op_id);
  assert.equal(sends[1].text, '请继续\n');
  assert.deepEqual(sends[1], { ...sends[0], op_id: sends[1].op_id });
  assert.deepEqual(pageErrors, []);
});

test('#168/#179: editing and sending B preserves unconfirmed notice of A until explicitly dismissed, and distinguishes two unconfirmed inputs', { skip, timeout: 120000 }, async t => {
  const startedA = Promise.withResolvers(), releaseA = Promise.withResolvers();
  const startedB = Promise.withResolvers(), releaseB = Promise.withResolvers();
  const sends = [];
  const { page, ui, pageErrors } = await openRuns(t, { run_id: 'r', state: 'running' }, async (route, payload) => {
    if (payload.command === 'attach') return ok(route, { events: [{ seq: 1, kind: 'stdout', data: { text: '收到第一条' } }] });
    sends.push(payload);
    if (sends.length === 1) {
      startedA.resolve();
      await releaseA.promise;
      return route.fulfill({ json: { result: { ok: false, error: { code: 'agent-studio/control-result-unknown' } } } });
    }
    if (sends.length === 2) {
      startedB.resolve();
      await releaseB.promise;
      return ok(route, { accepted: true });
    }
    if (sends.length === 3) {
      return ok(route, { accepted: false });
    }
    return route.fulfill({ json: { result: { ok: false, error: { code: 'agent-studio/control-result-unknown' } } } });
  });
  await ui('input-text').fill('第一条');
  await ui('input-send').click();
  await startedA.promise;
  await ui('input-text').fill('第二条');
  releaseA.resolve();
  await page.locator('[data-testid="run-input-send"]:enabled').waitFor();
  assert.equal(await ui('input-delivery').count(), 1);
  assert.match(await ui('input-delivery').innerText(), /上一条.*未确认/);
  assert.match(await ui('input-delivery').innerText(), /第一条/);
  assert.equal(await ui('action-error').count(), 0);
  assert.equal(await ui('input-resend').count(), 0);
  assert.equal(await ui('input-text').inputValue(), '第二条');
  await ui('input-text').fill('修改第二条');
  await ui('input-send').click();
  await startedB.promise;
  // #179: sending B must NOT clear A's unconfirmed notice or Logs shortcut BEFORE B receives any receipt.
  assert.equal(await ui('input-delivery').count(), 1);
  assert.match(await ui('input-delivery').innerText(), /第一条/);
  assert.equal(await ui('input-logs').count(), 1);
  releaseB.resolve();
  await page.waitForFunction(() => document.querySelector('[data-testid="run-input-text"]').value === '');
  // #179: B succeeding (accepted: true) still does NOT confirm or clear A.
  assert.equal(await ui('input-delivery').count(), 1);
  assert.match(await ui('input-delivery').innerText(), /第一条/);
  // #179: B being rejected (accepted: false) also preserves A.
  await ui('input-text').fill('第三条');
  await ui('input-send').click();
  await ui('action-error').waitFor();
  assert.equal(await ui('input-delivery').count(), 1);
  assert.match(await ui('input-delivery').innerText(), /第一条/);
  // #179: if a later send is ALSO unconfirmed, BOTH notices stay visible and distinguishable.
  await ui('input-text').fill('第四条');
  await ui('input-send').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="run-input-delivery"]').length === 2);
  const texts = await ui('input-delivery').allInnerTexts();
  assert.ok(texts.some(txt => txt.includes('第一条')));
  assert.ok(texts.some(txt => txt.includes('第四条')));
  // Logs shortcut on A opens logs without clearing A; explicit Dismiss clears ONLY A.
  await ui('input-logs').first().click();
  await ui('log-output').filter({ hasText: '收到第一条' }).waitFor();
  assert.equal(await ui('input-delivery').count(), 2);
  await ui('input-dismiss').click();
  assert.equal(await ui('input-delivery').count(), 1);
  assert.match(await ui('input-delivery').innerText(), /第四条/);
  assert.deepEqual(sends.map(send => send.text), ['第一条\n', '修改第二条\n', '第三条\n', '第四条\n']);
  assert.equal(new Set(sends.map(send => send.op_id)).size, 4);
  assert.deepEqual(pageErrors, []);
});
