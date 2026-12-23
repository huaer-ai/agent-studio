// v1.8 Tests:
// 1. Live Port Auto-Discovery (/proc/net/tcp + ss), Project Script Manifest Parser, SQLite Saved Scripts & Live Runner
// 2. Full PR Lifecycle Closure (pr.draft on real git repo, pr.create fallback & API+bind, pr.ci_logs, SHA-pinned pr.merge)
// 3. Compact Single-Line CockpitModelPicker, Detected Ports Preview UI, CockpitScriptsDrawer, CockpitPrDrawer v1.8 & 5-asset ESM bundle
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import {
  WorkspaceScriptRunner, discoverWorkspacePorts, loadSavedScripts, parseProcNetTcp,
  parseProjectManifests, parseSsListening, removeWorkspaceScript, saveWorkspaceScript,
} from './workspace-scripts.mjs';
import { createPullRequest, draftPullRequest, fetchPrCiLogs, mergePullRequest, parseForgeRemote } from './pr-delivery.mjs';
import { dispatchV07Rpc } from './v07-rpc.mjs';
import { createCockpitModelPicker } from '../client/cockpit-picker.mjs';
import { createPreviewDrawer } from '../client/preview-ui.mjs';
import { createCockpitScriptsDrawer } from '../client/cockpit-scripts-drawer.mjs';
import { createCockpitPrDrawer } from '../client/cockpit-pr-drawer.mjs';
import { AUTOMATION_TEXT } from '../client/automation-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

const execFileAsync = promisify(execFile);

function makeMiniReact() {
  const hooks = [], effects = [];
  let cursor = 0, comp = null, lastProps = null;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }),
    useState(init) {
      const idx = cursor++;
      if (!(idx in hooks)) hooks[idx] = typeof init === 'function' ? init() : init;
      return [hooks[idx], v => { hooks[idx] = typeof v === 'function' ? v(hooks[idx]) : v; }];
    },
    useRef(init) { const idx = cursor++; if (!(idx in hooks)) hooks[idx] = { current: init }; return hooks[idx]; },
    useEffect(fn, deps) {
      const idx = cursor++, prev = hooks[idx];
      if (!prev || !deps || deps.some((d, i) => d !== prev.deps?.[i])) effects.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
      hooks[idx] = { deps, cleanup: prev?.cleanup };
    },
  };
  const render = (C, props) => {
    comp = C; lastProps = props; cursor = 0; effects.length = 0;
    const tree = C(props);
    for (const ef of effects) { ef.prevCleanup?.(); const c = ef.fn(); hooks[ef.idx] = { deps: ef.deps, cleanup: typeof c === 'function' ? c : null }; }
    return tree;
  };
  return { React, render, rerender: () => render(comp, lastProps), cleanupAll: () => { for (const h of hooks) if (typeof h?.cleanup === 'function') h.cleanup(); } };
}

function findAll(tree, pred, out = []) {
  if (!tree || typeof tree !== 'object') return out;
  if (Array.isArray(tree)) { for (const x of tree) findAll(x, pred, out); return out; }
  if (pred(tree)) out.push(tree);
  if (tree.props?.children) findAll(tree.props.children, pred, out);
  return out;
}
const byTestId = (tree, id) => findAll(tree, n => n.props?.['data-testid'] === id || n.props?.testId === id)[0] ?? null;

function localSubprocess() {
  return {
    spawn({ argv, cwd, stdio, signal }) {
      const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let outBuf = '';
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      child.stdout.on('data', d => { outBuf += d.toString('utf8'); stdout.emit('data', d); });
      child.stderr.on('data', d => { stderr.emit('data', d); });
      const killChild = () => { if (!child.killed && child.exitCode === null) child.kill('SIGKILL'); };
      const onAbort = () => killChild();
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const done = new Promise(resolve => child.on('close', code => {
        signal?.removeEventListener?.('abort', onAbort);
        resolve({ exitCode: code ?? 0 });
      }));
      return {
        stdout, stderr, done,
        collected: stdio?.stdout?.maxBytes ? { stdout: { readFrom: () => ({ text: outBuf }) } } : undefined,
        terminate: killChild,
      };
    },
  };
}

test('v1.8 Port Auto-Discovery, Project Script Manifests, Saved Scripts & Live Script Runner', async t => {
  // 1. /proc/net/tcp + ss parsing filters blocked bridge port 18080 (0x46A0) and privileged ports (<1024)
  const fakeProc = [
    '  sl  local_address rem_address   st tx_queue rx_queue',
    '   0: 0100007F:0050 00000000:0000 0A 00000000:00000000', // port 80 (filtered)
    '   1: 0100007F:1435 00000000:0000 0A 00000000:00000000', // port 5173 (kept)
    '   2: 0100007F:46A0 00000000:0000 0A 00000000:00000000', // port 18080 (blocked bridge)
    '   3: 0100007F:0BB8 00000000:0000 01 00000000:00000000', // ESTABLISHED (not LISTEN)
  ].join('\n');
  assert.deepEqual(parseProcNetTcp(fakeProc), [5173]);

  const fakeSs = 'LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("vite",pid=42,fd=18))\nLISTEN 0 128 127.0.0.1:18080 0.0.0.0:* users:(("egress",pid=1,fd=5))\n';
  const ssMap = parseSsListening(fakeSs);
  assert.equal(ssMap.get(5173), 'vite');
  assert.equal(ssMap.has(18080), false);

  // 2. Project manifest parser
  const parsed = parseProjectManifests({
    packageJson: JSON.stringify({ scripts: { dev: 'vite --port 5175', test: 'node --test' } }),
    makefile: 'build:\n\tgo build ./...\n.PHONY: build\n',
    pyproject: '[tool.pytest.ini_options]\n',
  });
  assert.equal(parsed.find(s => s.name === 'dev')?.preview_port, 5175);
  assert.ok(parsed.some(s => s.id === 'make:build'));
  assert.ok(parsed.some(s => s.id === 'py:pytest'));

  // 3. SQLite saved scripts + live runner stdout port sniffing + stop
  const dir = mkdtempSync(join(tmpdir(), 'as-v18-scripts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'studio.db'));
  t.after(() => store.close());
  const saved = saveWorkspaceScript(store, 'ws-1', { name: 'dev-demo', command: 'echo "Ready at http://localhost:18282" && sleep 10', preview_port: null });
  assert.equal(loadSavedScripts(store, 'ws-1').length, 1);

  const runner = new WorkspaceScriptRunner();
  const entry = { root: dir, subprocess: localSubprocess() };
  const run = runner.start(entry, { workspace_id: 'ws-1', script_id: saved.id, name: saved.name, command: saved.command });
  assert.equal(run.state, 'running');
  await new Promise(r => setTimeout(r, 180));
  const cur = runner.get(run.run_id);
  assert.equal(cur.preview_port, 18282, 'runner must sniff listening URL port from stdout');
  assert.match(cur.output, /18282/);
  const stopped = runner.stop(run.run_id);
  assert.equal(stopped.state, 'stopped');

  const rm = removeWorkspaceScript(store, 'ws-1', saved.id);
  assert.equal(rm.removed, true);
  assert.equal(loadSavedScripts(store, 'ws-1').length, 0);

  // 4. discoverWorkspacePorts runs cleanly via entry.subprocess
  const ports = await discoverWorkspacePorts(entry);
  assert.ok(Array.isArray(ports));
});

test('v1.8 Full PR Delivery Closure: pr.draft, pr.create (fallback & API+bind), pr.ci_logs & SHA-pinned pr.merge', async t => {
  assert.deepEqual(parseForgeRemote('git@github.com:org/repo.git'), { provider: 'github', host: 'github.com', repo: 'org/repo' });
  assert.deepEqual(parseForgeRemote('https://gitlab.example.com/team/app.git'), { provider: 'gitlab', host: 'gitlab.example.com', repo: 'team/app' });

  const dir = mkdtempSync(join(tmpdir(), 'as-v18-pr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const g = args => execFileAsync('git', args, { cwd: dir });
  await g(['init', '-q', '-b', 'main']);
  await g(['config', 'user.name', 'Test']);
  await g(['config', 'user.email', 'test@example.com']);
  await g(['remote', 'add', 'origin', 'https://github.com/huaer-ai/agent-studio.git']);
  writeFileSync(join(dir, 'a.txt'), 'v1\n');
  await g(['add', 'a.txt']);
  await g(['commit', '-q', '-m', 'init']);
  await g(['checkout', '-q', '-b', 'feat/v18-demo']);
  writeFileSync(join(dir, 'a.txt'), 'v2\n');
  await g(['add', 'a.txt']);
  await g(['commit', '-q', '-m', 'feat(ui): add scripts & ports']);

  const gitSvc = new GitService({
    root: dir,
    run: async (argv, { cwd, env }) => {
      try {
        const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env } });
        return { exitCode: 0, stdout, stderr, truncated: false };
      } catch (err) {
        return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? ''), truncated: false };
      }
    },
  });

  const draft = await draftPullRequest(gitSvc);
  assert.equal(draft.branch, 'feat/v18-demo');
  assert.equal(draft.base, 'main');
  assert.equal(draft.title, 'feat(ui): add scripts & ports');
  assert.match(draft.compare_url, /github\.com\/huaer-ai\/agent-studio\/compare\/main\.\.\.feat%2Fv18-demo/);

  const wsObj = { workspace_id: 'ws-1', host_id: 'h1', anchor_path: dir, state: 'ready', connection: { state: 'connected' } };
  const workspaces = { get: () => wsObj };
  const git = { for: () => gitSvc };

  // Fallback when no vault token configured (push: false)
  const noTok = await createPullRequest('owner', { workspace_id: 'ws-1', push: false }, {
    workspaces, profiles: null, git, prReactions: null, getCredentialProvider: () => null,
  });
  assert.equal(noTok.created, false);
  assert.equal(noTok.needs_token, true);
  assert.ok(noTok.compare_url);

  // Full API create + auto-bind with mocked fetch
  const boundCalls = [];
  const prReactions = {
    get: () => ({ binding_id: 'prb-1', environment_id: 'ws-1', provider: 'github', host: 'github.com', repo: 'huaer-ai/agent-studio', pr_number: 276, last_head_sha: 'abc12345', ci_state: 'failing', auto_policy: { api_route: 'central_direct' } }),
    bind: async (_p, args) => { boundCalls.push(args); return { binding_id: 'prb-1', pr_number: args.pr_number }; },
    control: async () => ({ synced: true }),
    requester: () => {},
    adapterFactory: () => ({
      fetchPullRequestSnapshot: async () => ({
        head_sha: 'abc12345', ci_state: 'failing', review_state: 'none', mergeable_state: 'clean', checks_in_progress: false,
        failed_checks: [{ source_id: 'c1', name: 'offline', conclusion: 'failure', summary: 'test failed', log_excerpt: 'line1\nERR boom\n' }],
        feedback: [{ event_kind: 'review_comment', actor_login: 'alice', path: 'a.txt', line: 2, body: 'nit' }],
      }),
    }),
  };
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, method: init.method, body: JSON.parse(init.body) });
    if (init.method === 'POST') return { status: 201, text: async () => JSON.stringify({ number: 276, html_url: 'https://github.com/huaer-ai/agent-studio/pull/276', head: { sha: 'abc12345' } }) };
    return { status: 200, text: async () => JSON.stringify({ merged: true, sha: 'merge999', message: 'Pull Request successfully merged' }) };
  };
  const getCredentialProvider = () => ({ resolve: async ref => (ref === 'AGENT_STUDIO_GIT_TOKEN' ? { value: 'ghp_test_secret' } : null) });

  const created = await dispatchV07Rpc('pr.create', { workspace_id: 'ws-1', push: false, title: 'feat: v1.8' }, undefined, 'owner', {
    workspaces, profiles: null, git, prReactions, getCredentialProvider, fetchImpl,
  });
  assert.equal(created.created, true);
  assert.equal(created.pr_number, 276);
  assert.equal(boundCalls.length, 1);

  // CI Logs fetch
  const logs = await fetchPrCiLogs('owner', { binding_id: 'prb-1' }, { workspaces, profiles: null, prReactions });
  assert.equal(logs.failed_checks.length, 1);
  assert.match(logs.failed_checks[0].log_tail, /ERR boom/);

  // Merge guards: reject missing confirm and reject stale SHA, then succeed with exact SHA
  await assert.rejects(() => mergePullRequest('owner', { binding_id: 'prb-1', expected_head_sha: 'abc12345', confirm: false }, { workspaces, profiles: null, prReactions, getCredentialProvider, fetchImpl }), { code: 'confirmation-required' });
  await assert.rejects(() => mergePullRequest('owner', { binding_id: 'prb-1', expected_head_sha: 'stale000', confirm: true }, { workspaces, profiles: null, prReactions, getCredentialProvider, fetchImpl }), { code: 'head-sha-mismatch' });
  const merged = await mergePullRequest('owner', { binding_id: 'prb-1', expected_head_sha: 'abc12345', method: 'squash', confirm: true }, { workspaces, profiles: null, prReactions, getCredentialProvider, fetchImpl });
  assert.equal(merged.merged, true);
  assert.equal(fetchCalls.at(-1).method, 'PUT');
  assert.equal(fetchCalls.at(-1).body.sha, 'abc12345');
  assert.equal(fetchCalls.at(-1).body.merge_method, 'squash');
});

test('v1.8 UI: Compact Picker, Detected Ports Preview, Scripts Drawer, PR Closure UI & 5-asset ESM bundle', async () => {
  // 1. Compact CockpitModelPicker hides redundant model/permission string in trigger (moves to title tooltip)
  const pkHost = makeMiniReact();
  const Picker = createCockpitModelPicker({ React: pkHost.React, call: async () => ({}), Button: p => pkHost.React.createElement('button', p, p.label) });
  const pkTree = pkHost.render(Picker, {
    t: AUTOMATION_TEXT.en, sessionId: 's1', compact: true,
    rich: { session_policy: { backend: 'codex', model: 'deepseek-v4.1-flash', permission_mode: 'read_only' }, code_agents: [{ id: 'codex', name: 'Codex', icon: '◎', ready: true, models: [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }] }] },
  });
  const trig = byTestId(pkTree, 'cockpit-model-picker-toggle');
  assert.equal(trig.props.children, '◎ Codex ▾');
  assert.match(trig.props.title, /DeepSeek V4\.1 Flash/);
  pkHost.cleanupAll();

  // 2. PreviewDrawer detected listening port chips auto-embed on 1 click
  const pvHost = makeMiniReact();
  const pvOpened = [];
  const Preview = createPreviewDrawer({
    React: pvHost.React,
    Button: p => pvHost.React.createElement('button', { 'data-testid': p.testId, onClick: p.onClick }, p.label),
    Problem: () => null,
    call: async (m, p) => {
      if (m === 'preview.list') return [];
      if (m === 'workspace.ports') return { ports: [{ port: 5173, process: 'vite' }] };
      if (m === 'preview.open') { pvOpened.push(p.port); return { preview_id: 'pv-auto', target_port: p.port, mode: 'csp_sandbox', url: '/__agent-studio-preview/pv-auto/' }; }
      return {};
    },
  });
  pvHost.render(Preview, { t: AUTOMATION_TEXT.en, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });
  await new Promise(r => setTimeout(r, 15));
  let pvTree = pvHost.rerender();
  await byTestId(pvTree, 'preview-detected-5173').props.onClick();
  pvTree = pvHost.rerender();
  assert.deepEqual(pvOpened, [5173]);
  assert.ok(byTestId(pvTree, 'preview-embed-frame'), '1-click detected port chip must auto-open and embed preview');
  pvHost.cleanupAll();

  // 3. CockpitScriptsDrawer runs script and jumps to preview port
  const scHost = makeMiniReact();
  const previewJumps = [];
  const Scripts = createCockpitScriptsDrawer({
    React: scHost.React,
    Button: p => scHost.React.createElement('button', { 'data-testid': p.testId, onClick: p.onClick }, p.label),
    Problem: () => null,
    call: async m => {
      if (m === 'workspace.scripts.list') return { scripts: [{ id: 'pkg:dev', name: 'dev', command: 'npm run dev', source: 'package.json', preview_port: 5173 }], runs: [] };
      if (m === 'workspace.scripts.run') return { run_id: 'srun-1', script_id: 'pkg:dev', name: 'dev', state: 'running', preview_port: 5173, output: 'VITE ready :5173' };
      return {};
    },
  });
  scHost.render(Scripts, { t: AUTOMATION_TEXT.en, workspace: { workspace_id: 'ws-1' }, onOpenPreviewPort: p => previewJumps.push(p), onClose: () => {} });
  await new Promise(r => setTimeout(r, 15));
  let scTree = scHost.rerender();
  await byTestId(scTree, 'script-run-pkg:dev').props.onClick();
  scTree = scHost.rerender();
  assert.match(byTestId(scTree, 'script-log-output').props.children, /VITE ready/);
  byTestId(scTree, 'script-open-preview').props.onClick();
  assert.deepEqual(previewJumps, [5173]);
  scHost.cleanupAll();

  // 4. CockpitPrDrawer CI Logs + Merge controls
  const prHost = makeMiniReact();
  const prCalls = [];
  const Pr = createCockpitPrDrawer({
    React: prHost.React,
    Button: p => prHost.React.createElement('button', { 'data-testid': p.testId, onClick: p.onClick }, p.label),
    Problem: () => null,
    call: async (m, p) => {
      prCalls.push([m, p]);
      if (m === 'pr.list') return [{ binding_id: 'prb-1', pr_number: 276, repo: 'org/repo', branch: 'feat/x', state: 'ready_to_merge', ci_state: 'failing', last_head_sha: 'abc123' }];
      if (m === 'pr.events') return [];
      if (m === 'pr.ci_logs') return { ci_state: 'failing', failed_checks: [{ source_id: 'c1', name: 'ci', conclusion: 'failure', log_tail: 'AssertionError: boom' }] };
      if (m === 'pr.merge') return { merged: true };
      return {};
    },
  });
  prHost.render(Pr, { t: AUTOMATION_TEXT.en, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });
  await new Promise(r => setTimeout(r, 15));
  let prTree = prHost.rerender();
  await byTestId(prTree, 'cockpit-pr-ci-logs').props.onClick();
  prTree = prHost.rerender();
  assert.match(byTestId(prTree, 'cockpit-pr-log-tail').props.children, /AssertionError/);
  byTestId(prTree, 'cockpit-pr-merge').props.onClick();
  prTree = prHost.rerender();
  await byTestId(prTree, 'cockpit-pr-merge-confirm').props.onClick();
  assert.ok(prCalls.some(([m, p]) => m === 'pr.merge' && p.expected_head_sha === 'abc123' && p.confirm === true));
  prHost.cleanupAll();

  // 5. EN/ZH parity & 5-asset ESM syntax check
  assert.deepEqual(Object.keys(AUTOMATION_TEXT.en).sort(), Object.keys(AUTOMATION_TEXT.zh).sort());
  const handlers = new Map();
  installClientAssets({
    webServer: { register({ path, handler }) { handlers.set(path, handler); return () => {}; } },
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
  });
  const tmpDir = mkdtempSync(join(tmpdir(), 'as-v18-bundle-'));
  try {
    for (const name of ['workspaces-tab.mjs', 'hosts-tab.mjs', 'profiles-tab.mjs', 'i18n.mjs', 'styles.css']) {
      let body = '';
      handlers.get(`/agent-studio-assets/${name}`)({ method: 'GET', url: `/agent-studio-assets/${name}`, headers: {} }, {
        statusCode: 0, setHeader() {}, end(b) { body = String(b ?? ''); },
      });
      if (name.endsWith('.mjs')) {
        const f = join(tmpDir, name);
        writeFileSync(f, body);
        await execFileAsync(process.execPath, ['--check', f]);
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
