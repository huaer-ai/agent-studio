// Step 3 end-to-end control-plane & real Go Host Daemon tests:
// - AgentRunCoordinator: dispatchAgentRun (op_id idempotency, real seq streaming), controlAgentRun (attach/input/approve/interrupt)
// - switchSessionModel: T3 Code-style intra-backend live switch, incompatible-backend-protocol refusal, cross-backend fork_required
// - RemoteBackendAdapter: zero-fork ctx.llm.registerAdapter across 4 external backends (claude-code/codex/agy/opencode) + live chunk streaming & AbortSignal
// - Layer 2 Orchestrator `studio_*` tools (zero collision with ds-harness-remote `remote_*`, dsh-tools ToolDefinition contract, unified RPC audit)
// - DaemonDeployer: linux/amd64 + linux/arm64 static binary selection, SHA-256 verification, hot profile.sync without leaking secrets to disk
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentBackend, HostArch, HostState, Store, StudioError } from '../../packages/dsh-agent-studio/store.mjs';
import { ProfileService, BACKEND_PROTOCOLS } from '../../packages/dsh-agent-studio/profiles/profile-service.mjs';
import { AgentRunCoordinator, RunState } from '../../packages/dsh-agent-studio/router/agent-run.mjs';
import { REMOTE_PROVIDERS, RemoteBackendAdapter, installRemoteBackendAdapter } from '../../packages/dsh-agent-studio/router/remote-adapter.mjs';
import { DaemonClient } from '../../packages/dsh-agent-studio/hosts/daemon-client.mjs';
import { DaemonDeployer } from '../../packages/dsh-agent-studio/hosts/daemon-deployer.mjs';
import { createOrchestratorTools, installOrchestratorTools, switchSessionModel, validateBackendModel } from '../../packages/dsh-agent-studio/cli/orchestrator-tools.mjs';
import { REPO } from './test-env.mjs';

const hostArchKey = process.arch === 'arm64' ? 'arm64' : 'amd64';
const DIST_DIR = join(REPO, 'daemon/dist');
const DAEMON_BIN = join(DIST_DIR, `agent-studio-daemon-linux-${hostArchKey}`);
const code = expected => error => error instanceof StudioError && error.code === expected;

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'agent-studio-step3-'));
  const store = new Store(root);
  const secrets = new Map([
    ['AGENT_STUDIO_CLAUDE', 'sk-ant-SECRET-STEP3-NEVER-DISK'],
    ['AGENT_STUDIO_OPENAI', 'sk-openai-SECRET-STEP3-NEVER-DISK'],
  ]);
  const credProvider = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'test' } : undefined; },
    async describe(ref) { return { configured: secrets.has(ref), writable: true }; },
  };
  const profiles = new ProfileService({ store, credentials: () => credProvider });
  const insertHost = (id, arch = HostArch.arm64) => {
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,arch,tools_json,created_at,updated_at)
       VALUES(?,?,?,'ssh',?,'["sandbox"]',?,1,?,'{}','t','t')`,
    ).run(id, store.principal, id, id, HostState.ready, arch);
    return id;
  };
  return { root, store, principal: store.principal, profiles, secrets, insertHost, close: () => { store.close(); rmSync(root, { recursive: true, force: true }); } };
}

const multiProtocolProfile = {
  backends: {},
  egress_rules: [
    { match: '127.0.0.1', action: 'direct' },
    { match: '*', action: 'deny' },
  ],
  model_config: {
    providers: {
      anth: { api: 'anthropic-messages', baseURL: 'https://llm.corp/anthropic', apiKeyRef: 'AGENT_STUDIO_CLAUDE', models: ['claude-sonnet-4-6', 'claude-opus-4-6'] },
      oai: { api: 'openai-responses', baseURL: 'https://llm.corp/openai', apiKeyRef: 'AGENT_STUDIO_OPENAI', models: ['gpt-5-codex'] },
    },
    backend_bindings: {
      'claude-code': { provider: 'anth', model: 'claude-sonnet-4-6' },
      codex: { provider: 'oai', model: 'gpt-5-codex' },
      agy: { provider: 'oai', model: 'gpt-5-codex' },
      opencode: { provider: 'anth', model: 'claude-sonnet-4-6' },
    },
  },
  plugins: [
    { name: 'gh-plugin', backend: 'claude-code', source_kind: 'github', repo: 'org/plugin', ref: 'v1' },
    { name: 'gl-self', backend: 'opencode', source_kind: 'gitlab', host: 'gitlab.corp.internal:8443', repo: 'g/sub/p', ref: 'main' },
  ],
};

test('DaemonDeployer selects linux/amd64 and linux/arm64 static binaries and verifies SHA-256 (N3)', {
  skip: !existsSync(DAEMON_BIN) ? 'Go daemon binaries not built' : false,
}, () => {
  const f = makeFixture();
  try {
    const deployer = new DaemonDeployer({ store: f.store, profiles: f.profiles, distDir: DIST_DIR });
    const amd = deployer.artifactForArch(HostArch.amd64);
    const arm = deployer.artifactForArch(HostArch.arm64);
    assert.match(amd.sha256, /^[0-9a-f]{64}$/);
    assert.match(arm.sha256, /^[0-9a-f]{64}$/);
    assert.notEqual(amd.sha256, arm.sha256, 'amd64 and arm64 binaries are distinct architectures');
    assert.throws(() => deployer.artifactForArch('darwin/arm64'), code('unsupported-host-arch'));
  } finally { f.close(); }
});

test('Layer 2 studio_* orchestrator tools obey dsh-tools contract and have zero collision with remote_* (E15)', async () => {
  const calls = [];
  const registered = [];
  const fakeCtx = {
    tools: {
      register(def) {
        registered.push(def);
        return () => {};
      },
    },
  };
  const installed = installOrchestratorTools(fakeCtx, {
    invoke: async (method, payload) => {
      calls.push([method, payload]);
      return { ok: true, method };
    },
  });
  assert.ok(installed.names.length >= 12);
  for (const def of registered) {
    assert.ok(def.name.startsWith('studio_'), `tool must use studio_ prefix: ${def.name}`);
    assert.ok(!def.name.startsWith('remote_'), `must never collide with ds-harness-remote: ${def.name}`);
    assert.equal(def.parameters.type, 'object');
    assert.equal(def.parameters.additionalProperties, false);
    assert.equal(typeof def.output?.render, 'function');
    assert.equal(def.output.schema.type, 'object');
  }
  const dispatchTool = createOrchestratorTools({ invoke: async (m, p) => { calls.push([m, p]); return { run_id: 'r1' }; } })
    .find(t => t.name === 'studio_agent_dispatch');
  const out = await dispatchTool.execute({ op_id: 'op-1', environment_id: 'w1', session_id: 's1', backend: 'opencode', model: 'claude-sonnet-4-6' });
  assert.deepEqual(out, { run_id: 'r1' });
  assert.equal(calls.at(-1)[0], 'agent.dispatch');
  assert.equal(calls.at(-1)[1]._via, 'orchestrator');
  assert.equal(dispatchTool.output.render({}, out)[0].type, 'text');
  installed.dispose();
});

test('Real Go Daemon + AgentRunCoordinator + switchSessionModel + RemoteBackendAdapter + DaemonDeployer.syncHostProfile (E10, E13, E15, E18)', {
  skip: !existsSync(DAEMON_BIN) ? `Go daemon binary missing at ${DAEMON_BIN}` : false,
  timeout: 30000,
}, async () => {
  const f = makeFixture();
  const daemonState = join(f.root, 'daemon');
  const rpcSock = join(daemonState, 'rpc.sock');
  const daemonProc = spawn(DAEMON_BIN, ['--state-dir', daemonState, '--listen-uds', rpcSock], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    for (let i = 0; i < 60 && !existsSync(rpcSock); i++) await sleep(50);
    assert.ok(existsSync(rpcSock));

    const hostId = f.insertHost('h-sandbox', hostArchKey === 'arm64' ? HostArch.arm64 : HostArch.amd64);
    const prof = f.profiles.create(f.principal, { name: 'enterprise', content: multiProtocolProfile });
    await f.profiles.assign(f.principal, hostId, prof.profile_id);

    const deployer = new DaemonDeployer({
      store: f.store,
      profiles: f.profiles,
      distDir: DIST_DIR,
      connectFn: () => DaemonClient.connectUDS(rpcSock),
    });
    const client = await deployer.ensureConnected(hostId);
    const syncRes = await deployer.syncHostProfile(hostId);
    assert.equal(syncRes.synced, true);
    assert.equal(syncRes.plugins_synced, 2);
    const manifest = readFileSync(join(syncRes.managed_dir, 'manifest.json'), 'utf8');
    assert.equal(manifest.includes('sk-ant-SECRET-STEP3-NEVER-DISK'), false, 'zero plaintext secret on host disk');

    const coordinator = new AgentRunCoordinator({
      store: f.store,
      checkModel: (content, backend, model) => validateBackendModel(content, backend, model),
      resolveEnv: async () => ({
        daemon: client,
        workdir: f.root,
        profileContent: multiProtocolProfile,
      }),
    });

    // 1. Protocol compatibility check rejects mismatched model/backend immediately.
    await assert.rejects(
      coordinator.dispatchAgentRun(f.principal, {
        op_id: 'op-bad-proto',
        environment_id: 'ws-1',
        session_id: 'sess-1',
        backend: AgentBackend.claudeCode,
        model: 'gpt-5-codex',
      }),
      code('incompatible-backend-protocol'),
    );

    // 2. Dispatch a real interactive process on Go Daemon + test op_id idempotency.
    const script = [
      'echo \'{"event":"native_session","session_id":"claude-native-s3"}\'',
      'echo \'{"event":"approval_request","approval_id":"ap-s3","tool":"bash"}\'',
      'while IFS= read -r line; do echo "echo:$line"; case "$line" in *"set_model"*) rid=$(printf "%s" "$line" | sed -n \'s/.*"request_id":"\\([^"]*\\)".*/\\1/p\'); printf \'{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\\n\' "$rid";; *BYE*) exit 0;; esac; done',
    ].join('\n');
    const run1 = await coordinator.dispatchAgentRun(f.principal, {
      op_id: 'op-dispatch-1',
      environment_id: 'ws-1',
      session_id: 'sess-1',
      backend: AgentBackend.claudeCode,
      model: 'claude-sonnet-4-6',
      argv: ['/bin/sh', '-c', script],
    });
    const run1Retry = await coordinator.dispatchAgentRun(f.principal, {
      op_id: 'op-dispatch-1',
      environment_id: 'ws-1',
      session_id: 'sess-1',
      backend: AgentBackend.claudeCode,
      model: 'claude-sonnet-4-6',
      argv: ['/bin/sh', '-c', script],
    });
    assert.equal(run1Retry.run_id, run1.run_id, 'op_id deduplicates dispatchAgentRun');
    await sleep(120);

    // 3. controlAgentRun: attach replays seq > 0 + native_session + approval_request; approve is idempotent by op_id.
    const attached = await coordinator.controlAgentRun(f.principal, { op_id: 'ctl-attach', run_id: run1.run_id, command: 'attach', last_seq: 0 });
    assert.equal(attached.run.native_session_id, 'claude-native-s3');
    assert.equal(attached.run.pending_approval_id, 'ap-s3');

    const ap = await coordinator.controlAgentRun(f.principal, { op_id: 'ctl-ap-1', run_id: run1.run_id, command: 'approve', approval_id: 'ap-s3', decision: 'allow' });
    assert.equal(ap.applied, true);
    const apRetry = await coordinator.controlAgentRun(f.principal, { op_id: 'ctl-ap-1', run_id: run1.run_id, command: 'approve', approval_id: 'ap-s3', decision: 'allow' });
    assert.equal(apRetry.decision, 'allow', 'same op_id + same payload is idempotent');
    await assert.rejects(
      coordinator.controlAgentRun(f.principal, { op_id: 'ctl-ap-1', run_id: run1.run_id, command: 'approve', approval_id: 'ap-s3', decision: 'deny' }),
      code('idempotency-key-conflict'),
    );
    const apDup = await coordinator.controlAgentRun(f.principal, { op_id: 'ctl-ap-2', run_id: run1.run_id, command: 'approve', approval_id: 'ap-s3', decision: 'deny' });
    assert.equal(apDup.decision, 'allow', 'daemon keeps first decision idempotently across distinct op_id');
    assert.equal(apDup.applied, false);

    // 4. switchSessionModel: intra-backend live switch updates model; incompatible protocol rejected; cross-backend returns fork_required.
    const sw = await switchSessionModel(f.principal, {
      session_id: 'sess-1',
      backend: AgentBackend.claudeCode,
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
    }, { coordinator, store: f.store, profileForSession: () => multiProtocolProfile });
    assert.equal(sw.mode, 'switched');
    assert.equal(sw.reasoning_effort, undefined);
    assert.equal(sw.unapplied_reasoning_effort, 'high');
    assert.equal(coordinator.get(f.principal, run1.run_id).model, 'claude-opus-4-6');
    assert.equal(coordinator.get(f.principal, run1.run_id).reasoning_effort, undefined);
    assert.equal(coordinator.get(f.principal, run1.run_id).unapplied_reasoning_effort, 'high');

    await assert.rejects(
      switchSessionModel(f.principal, {
        session_id: 'sess-1',
        backend: AgentBackend.claudeCode,
        model: 'gpt-5-codex',
      }, { coordinator, store: f.store, profileForSession: () => multiProtocolProfile }),
      code('incompatible-backend-protocol'),
    );

    const forked = await switchSessionModel(f.principal, {
      session_id: 'sess-1',
      backend: AgentBackend.opencode,
      model: 'claude-sonnet-4-6',
    }, { coordinator, store: f.store, profileForSession: () => multiProtocolProfile });
    assert.equal(forked.mode, 'fork_required');
    assert.equal(forked.previous_backend, AgentBackend.claudeCode);

    // Interrupt run1 cleanly -> RunState.interrupted.
    const interrupted = await coordinator.controlAgentRun(f.principal, { op_id: 'ctl-stop-1', run_id: run1.run_id, command: 'interrupt' });
    assert.equal(interrupted.run.state, RunState.interrupted);

    // 5. RemoteBackendAdapter: zero-fork ctx.llm.registerAdapter lists protocol-filtered models and streams live chunks!
    const registeredAdapters = [];
    const reg = installRemoteBackendAdapter({
      llm: {
        registerAdapter(providers, adapter) {
          registeredAdapters.push({ providers, adapter });
          return { dispose() {} };
        },
      },
    }, {
      coordinator,
      principal: f.principal,
      modelsForBackend: backend => {
        const allowed = BACKEND_PROTOCOLS[backend] ?? [];
        const out = [];
        for (const [route, spec] of Object.entries(multiProtocolProfile.model_config.providers)) {
          if (!allowed.includes(spec.api)) continue;
          for (const id of spec.models) out.push({ id, name: `${route}/${id}` });
        }
        return out;
      },
      resolveSessionEnv: () => ({
        environment_id: 'ws-1',
        argv: ['/bin/sh', '-c', 'read -r p; echo "reply:$p"'],
      }),
    });
    assert.deepEqual(registeredAdapters[0].providers, [...REMOTE_PROVIDERS]);
    const claudeModels = await reg.adapter.listModels('studio:claude-code');
    assert.deepEqual(claudeModels.map(m => m.id), ['claude-sonnet-4-6', 'claude-opus-4-6']);
    const codexModels = await reg.adapter.listModels('studio:codex');
    assert.deepEqual(codexModels.map(m => m.id), ['gpt-5-codex']);
    const opencodeModels = await reg.adapter.listModels('studio:opencode');
    assert.equal(opencodeModels.length, 3, 'opencode supports both anthropic & openai protocols');

    const chunks = [];
    for await (const chunk of reg.adapter.stream({
      provider: 'studio:opencode',
      model: 'claude-sonnet-4-6',
      sessionId: 'sess-stream',
      messages: [{ role: 'user', content: 'hello-sandbox' }],
    })) {
      chunks.push(chunk);
    }
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text.includes('reply:hello-sandbox')));
    assert.equal(chunks.at(-1).type, 'finish');
    assert.equal(chunks.at(-1).finishReason, 'stop');

    reg.dispose();
    deployer.dispose();
  } finally {
    daemonProc.kill('SIGTERM');
    await new Promise(resolve => daemonProc.once('exit', resolve));
    f.close();
  }
});
