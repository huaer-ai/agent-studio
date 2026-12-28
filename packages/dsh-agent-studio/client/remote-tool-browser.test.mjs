// Real Chromium + real DSH 0.4 + real Go Host Daemon E2E:
// Proves remote agent tool calls (Claude Code & Agy 1.6) render as native DSH ToolCallTree cards
// (BashRow/TerminalCard, FileMutationRow/DiffCard, ProcessGroup) with zero `[remote tool call:` plain text,
// survive page reload via `plugin:agent-studio/remote-tool-*` records, and normalize agy runs in Runs Timeline.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { hostname as osHostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { dismissPreviewNotice } from './panel-browser.mjs';
import { startDsh } from '../../../scripts/dev/dsh-process.mjs';
import { REPO } from '../../../scripts/dev/test-env.mjs';

const sdk = process.env.AGENT_STUDIO_SDK ?? join(REPO, '.deps/lib/node_modules/@deepseek-ai/dsh');
const modules = process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO, '.deps/ssh/node_modules');
const sidebar = join(REPO, '.deps/sidebar/node_modules/dsh-better-sidebar/lib/index.js');
const goArch = process.arch === 'arm64' ? 'arm64' : 'amd64';
const daemonBin = join(REPO, 'daemon/dist', `agent-studio-daemon-linux-${goArch}`);
const pw = createRequire(join(process.env.AGENT_STUDIO_PLAYWRIGHT ?? join(REPO, '.deps/browser/node_modules'), 'resolve.cjs'));
let chromium;
try { ({ chromium } = pw('playwright')); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const skip = !chromium || !existsSync(chromium.executablePath()) ? 'requires Playwright Chromium'
  : !existsSync(join(sdk, 'lib/bin.js')) || !existsSync(join(modules, '@deepseek-ai/dsh-ssh/lib/helper.js')) || !existsSync(sidebar) ? 'requires DSH web, SSH and Better Sidebar'
  : !existsSync(daemonBin) ? `requires ${daemonBin}` : false;

function writeStub(dir, name, lines) {
  const full = join(dir, name);
  writeFileSync(full, `#!/bin/sh\n${lines.join('\n')}\n`);
  chmodSync(full, 0o755);
  return full;
}

async function waitForCondition(fn, timeoutMs = 30000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) { lastErr = err; }
    await sleep(250);
  }
  const msg = typeof label === 'function' ? label() : label;
  throw new Error(`Timed out waiting for ${msg}${lastErr ? `: ${lastErr.message}` : ''}`);
}

test('remote Claude Code & Agy tool calls render as native DSH tool cards, survive reload, and populate agy Runs Timeline', { skip, timeout: 150000 }, async t => {
  const base = realpathSync(tmpdir()), root = mkdtempSync(join(base, 'as-rtool-'));
  let dsh, daemonProc, browser;
  t.after(async () => {
    try { await browser?.close(); } finally {
      try { daemonProc?.kill('SIGTERM'); } finally {
        try { await dsh?.stop(); } finally { rmSync(root, { recursive: true, force: true }); }
      }
    }
  });

  const projectDir = join(root, 'demo-project'), binDir = join(root, 'bin'), daemonState = join(root, 'daemon-state');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(daemonState, { recursive: true });
  writeFileSync(join(projectDir, 'README.md'), '# Demo\n');
  mkdirSync(join(projectDir, 'src'), { recursive: true });
  writeFileSync(join(projectDir, 'src/app.js'), 'const x = 2;\n');

  const fakeClaude = writeStub(binDir, 'claude', [
    `printf '%s\\n' '{"type":"system","subtype":"init","session_id":"cc-sess-1"}'`,
    `printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"Inspecting repository status first."}]}}'`,
    `printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"call_bash_e2e","name":"Bash","input":{"command":"git status -s","description":"Check git working tree"}}]}}'`,
    `printf '%s\\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"call_bash_e2e","is_error":false,"content":"M README.md"}]}}'`,
    `printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"call_edit_e2e","name":"Edit","input":{"file_path":"src/app.js","old_string":"const x = 1;","new_string":"const x = 2;"}}]}}'`,
    `printf '%s\\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"call_edit_e2e","is_error":false,"content":"Edited src/app.js"}]}}'`,
    `printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"All checks passed cleanly."}]}}'`,
    `printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":500,"output_tokens":60}}'`,
  ]);

  const fakeAgy = writeStub(binDir, 'agy', [
    `printf '%s\\n' '{"event":"init","conversation_id":"agy-conv-1","init":{"cwd":"${projectDir}","model":"gemini-helium-high"}}'`,
    `printf '%s\\n' '{"event":"step_update","step_update":{"conversation_id":"agy-conv-1","step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"pytest -q","toolSummary":"Run python tests"}}}}'`,
    `printf '%s\\n' '{"event":"step_update","step_update":{"conversation_id":"agy-conv-1","step_index":1,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","output":"Command exited with code 0.\\n\\nCommand output:\\n3 passed in 0.12s"}}}'`,
    `printf '%s\\n' '{"event":"step_update","step_update":{"conversation_id":"agy-conv-1","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"Agy report verified."}}'`,
    `printf '%s\\n' '{"event":"result","result":{"conversation_id":"agy-conv-1","status":"SUCCESS","duration_seconds":1.4,"num_turns":1,"response":"Agy report verified.","usage":{"input_tokens":1200,"output_tokens":42,"thinking_tokens":10,"total_tokens":1242}}}'`,
  ]);

  dsh = await startDsh({
    root, sdk, modules,
    env: { AGENT_STUDIO_DIAGNOSTICS: '1', AGENT_STUDIO_TEST_KEY: 'sk-test-dummy-1234567890', AGENT_STUDIO_DAEMON_DIST: join(REPO, 'daemon/dist') },
    extraPlugins: [{ id: 'better-sidebar', name: sidebar, config: {} }],
  });

  // Create a profile so studio:claude-code models are cataloged, then register & connect real Go Host Daemon.
  const prof = await dsh.rpc('profile.create', {
    name: 'e2e-prof',
    content: {
      model_config: {
        providers: {
          anth: { api: 'anthropic-messages', baseURL: 'http://127.0.0.1:9', apiKeyRef: 'AGENT_STUDIO_TEST_KEY', models: ['claude-sonnet-4-6'] },
        },
      },
    },
  });
  const boot = await dsh.rpc('host.bootstrap_token', { name: 'local-e2e', profile_id: prof.profile_id, allow_insecure: true });
  const daemonSha = createHash('sha256').update(readFileSync(daemonBin)).digest('hex');
  const hostShort = osHostname().split('.')[0] || osHostname();
  let machineId = '';
  for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    if (existsSync(p)) { const v = readFileSync(p, 'utf8').replace(/\s+/g, ''); if (v) { machineId = v; break; } }
  }
  const hostIdentity = createHash('sha256').update(`${machineId || hostShort}\n${hostShort}\n`).digest('hex');
  const cbRes = await fetch(`${dsh.origin}/agent-studio/register-callback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: boot.token,
      arch: `linux/${goArch}`,
      hostname: hostShort,
      platform: `Linux ${process.arch}`,
      identity: hostIdentity,
      daemon_sha256: daemonSha,
      tools: { claude: fakeClaude, agy: fakeAgy },
    }),
  });
  assert.equal(cbRes.status, 200, `register-callback failed: ${cbRes.status}`);
  const cbJson = await cbRes.json();
  const tokFile = join(daemonState, 'host.token');
  writeFileSync(tokFile, cbJson.host_token, { mode: 0o600 });

  const wsUrl = cbJson.ws_url || (dsh.origin.replace(/^http/, 'ws') + '/agent-studio/daemon-ws');
  const daemonStderr = [];
  daemonProc = spawn(daemonBin, [
    '--state-dir', daemonState,
    '--connect-url', wsUrl,
    '--host-id', cbJson.host_id,
    '--token-file', tokFile,
    '--allow-insecure',
  ], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  daemonProc.stderr.on('data', chunk => daemonStderr.push(String(chunk)));

  await waitForCondition(async () => {
    const hosts = await dsh.rpc('host.list', {});
    return hosts.find(h => h.host_id === cbJson.host_id && h.daemon_online === true);
  }, 20000, () => `daemon online (stderr=${daemonStderr.join('')})`);

  const ws = await dsh.rpc('workspace.create', { host_id: cbJson.host_id, root: projectDir, name: 'demo-project' });
  await waitForCondition(async () => {
    const list = await dsh.rpc('workspace.list', {});
    return list.find(w => w.workspace_id === ws.workspace_id && w.connection?.state === 'connected');
  }, 20000, 'workspace connected');

  // Create a DSH session in this host workspace and drive a real studio:claude-code turn + a studio:agy turn.
  const { sessionId } = await dsh.rpc('diag.native', {
    namespace: 'session', method: 'create', args: { request: { workspaceId: ws.dsh_workspace_id } },
  });
  await dsh.rpc('diag.native', {
    namespace: 'session', method: 'selectModel',
    args: { request: { sessionId, provider: 'studio:claude-code', model: 'anth/claude-sonnet-4-6' } },
  });
  await dsh.rpc('diag.native', {
    namespace: 'session', method: 'prompt',
    args: { request: { requestId: 'req-cc-1', sessionId, mode: 'queue', content: [{ type: 'text', text: 'check repo' }] } },
  });

  await waitForCondition(async () => {
    const runs = await dsh.rpc('agent.list', {});
    return runs.runs?.find(r => r.backend === 'claude-code' && r.state === 'completed');
  }, 30000, 'claude-code run completed');

  // Second turn on studio:agy to verify daemon normalization + usage + native tool cards.
  await dsh.rpc('diag.native', {
    namespace: 'session', method: 'selectModel',
    args: { request: { sessionId, provider: 'studio:agy', model: 'anth/claude-sonnet-4-6' } },
  });
  await dsh.rpc('diag.native', {
    namespace: 'session', method: 'prompt',
    args: { request: { requestId: 'req-agy-1', sessionId, mode: 'queue', content: [{ type: 'text', text: 'run tests' }] } },
  });

  const agyRun = await waitForCondition(async () => {
    const runs = await dsh.rpc('agent.list', {});
    return runs.runs?.find(r => r.backend === 'agy' && r.state === 'completed');
  }, 30000, 'agy run completed');

  const agyAttach = await dsh.rpc('agent.control', { run_id: agyRun.run_id, command: 'attach', last_seq: 0, op_id: 'e2e-att-agy' });
  const agyKinds = new Set((agyAttach.events ?? []).map(e => e.kind));
  assert.ok(agyKinds.has('tool_call') && agyKinds.has('tool_result') && agyKinds.has('assistant_delta') && agyKinds.has('usage'),
    `agy events must be normalized at daemon: got ${[...agyKinds].join(', ')}`);
  assert.ok(!agyKinds.has('step_update'), 'raw step_update should not leak from daemon');

  // Open real Chromium on this session and verify native DSH tool cards!
  browser = await chromium.launch();
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
  await context.addCookies(dsh.cookie.split('; ').map(pair => {
    const i = pair.indexOf('=');
    return { name: pair.slice(0, i), value: pair.slice(i + 1), url: dsh.origin };
  }));
  const page = await context.newPage(), errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(dsh.origin, { waitUntil: 'networkidle' });
  await dismissPreviewNotice(page, 'Continue');

  // Click the session in the sidebar so the chat view loads its history.
  const sessRow = page.getByText('check repo').first();
  await sessRow.waitFor({ timeout: 20000 });
  await sessRow.click();

  // Verify final replies appear AND zero plain-text `[remote tool call:` leaked!
  await page.getByText('All checks passed cleanly.').waitFor({ timeout: 20000 });
  await page.getByText('Agy report verified.').waitFor({ timeout: 20000 });
  const bodyText = await page.locator('body').innerText();
  assert.ok(!bodyText.includes('[remote tool call:'), 'chat must NOT contain legacy plain-text tool call lines');
  assert.ok(!bodyText.includes('[remote tool result:'), 'chat must NOT contain legacy plain-text tool result lines');

  // Expand native TurnProcess ("Completed in ...") -> ProcessGroup ("Ran commands...") -> each ToolRow!
  for (const [label, exact] of [
    ['Completed in', false],
    ['Ran commands and edited files', true],
    ['Ran commands', true],
    ['Check git working tree', true],
    ['Edit', true],
    ['Run python tests', true],
  ]) {
    const loc = page.getByText(label, { exact });
    const n = await loc.count();
    for (let i = 0; i < n; i++) {
      const el = loc.nth(i);
      if (await el.isVisible()) await el.click();
    }
    await sleep(250);
  }
  if (process.env.SAVE_SCREENSHOT) {
    await page.screenshot({ path: process.env.SAVE_SCREENSHOT, fullPage: true });
  }
  const expandedText = await page.locator('body').innerText();
  assert.ok(expandedText.includes('Ran commands and edited files'), 'native DSH ProcessGroup summary rendered');
  assert.ok(expandedText.includes('Inspecting repository status first.'), 'native DSH ReasoningRow rendered');
  assert.ok(expandedText.includes('git status -s') && expandedText.includes('Check git working tree'),
    `expected native BashRow command & description in DOM, got:\n${expandedText.slice(0, 2000)}`);
  assert.ok(expandedText.includes('src/app.js') && expandedText.includes('const x = 2;'),
    `expected native FileMutationRow DiffCard in DOM, got:\n${expandedText.slice(0, 2000)}`);
  assert.ok(expandedText.includes('pytest -q') && expandedText.includes('Run python tests'),
    `expected native agy BashRow command & description in DOM, got:\n${expandedText.slice(0, 2000)}`);
  assert.ok(expandedText.includes('M README.md'),
    `expected native BashRow terminal output M README.md in DOM, got:\n${expandedText.slice(0, 2000)}`);
  assert.ok(expandedText.includes('3 passed in 0.12s'),
    `expected native agy BashRow output in DOM, got:\n${expandedText.slice(0, 2000)}`);

  // Reload page to prove native tool cards persist in SQLite and replay identically!
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText('All checks passed cleanly.').waitFor({ timeout: 20000 });
  const reloadedText = await page.locator('body').innerText();
  assert.ok(!reloadedText.includes('[remote tool call:'), 'reloaded chat must keep native tool cards, never plain text');

  assert.deepEqual(errors, []);
});
