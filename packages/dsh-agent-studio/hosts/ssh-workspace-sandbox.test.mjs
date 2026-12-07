import assert from 'node:assert/strict';
import test from 'node:test';
import { sshWorkspaceSandbox } from './ssh-workspace-sandbox.mjs';

const ROOT = '/tmp/fixture/project';
const REMOTE = { platform: 'linux', workspace: ROOT };
const POLICY = { mode: 'workspace-write', workspaceRoot: '/tmp/fixture/project-alias' };
const LAUNCHER = '/opt/helper/node_modules/@deepseek-ai/node-addon-system-linux-arm64/bin/landlock-run';
const LANDLOCK = [LAUNCHER, '--ro', '/', '--rw', '/dev/null'];
const BWRAP = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp'];
const PAYLOAD = ['bash', '-c', 'printf %s "$1"', '--', '--rw', '/tmp'];
const landlockPlan = argv => ({
  argv: [...LANDLOCK, '--rw', '/tmp', '--rw', ROOT, '--', ...argv],
  enforcement: 'full',
  denialSignatures: ['permission denied'],
  runnerFailureRules: [{
    allowedExitCodes: [125],
    fatalSignatures: ['landlock-run: '],
    informationalLines: ['landlock-run: partial enforcement (older Landlock ABI)'],
  }],
});
const bwrapPlan = argv => ({
  argv: [...BWRAP, '--bind', ROOT, ROOT, '--', ...argv],
  enforcement: 'full',
  denialSignatures: ['read-only file system'],
  runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
});

function adapter(confine, options = {}) {
  return sshWorkspaceSandbox({ sandbox: { confine }, remote: REMOTE, ...options });
}

const rejectsPlan = { code: 'sandbox-unavailable', message: /refusing to run the command unconfined/ };

test('SSH Landlock drops only the shared temp grant and keeps the canonical project, payload, and classifiers', async () => {
  const signal = new AbortController().signal;
  const plan = landlockPlan(PAYLOAD);
  const sandbox = adapter(async (argv, policy, receivedSignal) => {
    assert.deepEqual(argv, PAYLOAD);
    assert.equal(policy, POLICY);
    assert.equal(receivedSignal, signal);
    return plan;
  });
  const result = await sandbox.confine(PAYLOAD, POLICY, signal);
  assert.deepEqual(result, { ...plan, argv: [...LANDLOCK, '--rw', ROOT, '--', ...PAYLOAD] });
  assert.deepEqual(plan, landlockPlan(PAYLOAD), 'the delegate result is not mutated');
});

test('SSH bubblewrap keeps the private tmpfs and runs PTY argv with the host-resolved runner', async () => {
  const argv = ['bash', '--noprofile', '--norc', '-i'];
  const signal = new AbortController().signal;
  const plan = bwrapPlan(argv);
  const sandbox = adapter(async () => plan, {
    subprocess: { async resolveExecutable(...args) {
      assert.deepEqual(args, ['bwrap', undefined, signal]);
      return '/bin/bwrap';
    } },
    fs: {
      async resolve(path, options) {
        assert.equal(path, '/bin/bwrap');
        assert.equal(options.signal, signal);
        return { targetKey: '/usr/bin/bwrap' };
      },
      processPath: target => target.targetKey,
    },
  });
  assert.deepEqual(await sandbox.confine(argv, POLICY, signal), { ...plan, argv: ['/usr/bin/bwrap', ...plan.argv.slice(1)] });
});

test('SSH workspace-write rejects incomplete or unrecognized plans rather than returning executable argv', async t => {
  const valid = landlockPlan(PAYLOAD);
  for (const [name, plan] of [
    ['missing plan', undefined],
    ['partial enforcement', { ...valid, enforcement: 'partial' }],
    ['unwrapped payload', { ...valid, argv: PAYLOAD }],
    ['unknown launcher', { ...valid, argv: ['/usr/bin/landlock-run', ...valid.argv.slice(1)] }],
    ['relative launcher', { ...valid, argv: [LAUNCHER.slice(1), ...valid.argv.slice(1)] }],
    ['project-local launcher', { ...valid, argv: [ROOT + LAUNCHER, ...valid.argv.slice(1)] }],
    ['changed canonical project', { ...valid, argv: valid.argv.map(arg => arg === ROOT ? '/tmp/other' : arg) }],
    ['additional host grant', { ...valid, argv: [...valid.argv.slice(0, 9), '--rw', '/home', ...valid.argv.slice(9)] }],
    ['missing payload delimiter', { ...valid, argv: [...valid.argv.slice(0, 9), ...PAYLOAD] }],
    ['changed payload', { ...valid, argv: [...valid.argv.slice(0, -1), '/home'] }],
    ['bubblewrap with shared temp', { ...bwrapPlan(PAYLOAD), argv: [...BWRAP.slice(0, -2), '--bind', '/tmp', '/tmp', '--bind', ROOT, ROOT, '--', ...PAYLOAD] }],
  ]) {
    await t.test(name, async () => {
      await assert.rejects(adapter(async () => plan).confine(PAYLOAD, POLICY), rejectsPlan);
    });
  }
});

test('SSH workspace-write does not accept a payload changed by the delegate', async () => {
  const sandbox = adapter(async argv => {
    argv[2] = 'printf changed';
    return landlockPlan(argv);
  });
  await assert.rejects(sandbox.confine(PAYLOAD, POLICY), rejectsPlan);
  assert.equal(PAYLOAD[2], 'printf %s "$1"');
});

test('SSH workspace-write refuses unsupported requests without querying the runner', async () => {
  const unexpected = () => assert.fail('must not delegate this policy');
  for (const remote of [{ ...REMOTE, platform: 'darwin' }, { ...REMOTE, workspace: '/' }, { ...REMOTE, workspace: '/tmp' }]) {
    await assert.rejects(adapter(unexpected, { remote }).confine(PAYLOAD, POLICY), rejectsPlan);
  }
  await assert.rejects(adapter(unexpected).confine(PAYLOAD, { ...POLICY, additionalWritableRoots: ['/etc'] }), rejectsPlan);
});

test('SSH workspace-write refuses a bubblewrap runner resolved into the project', async () => {
  const sandbox = adapter(async () => bwrapPlan(PAYLOAD), {
    subprocess: { resolveExecutable: async () => '/bin/bwrap' },
    fs: { resolve: async () => `${ROOT}/bwrap`, processPath: path => path },
  });
  await assert.rejects(sandbox.confine(PAYLOAD, POLICY), rejectsPlan);
});

test('SSH workspace-write preserves the underlying error as cause and the caller SDK error as the refusal', async () => {
  const failure = new Error('no remote backend');
  const refusal = new Error('refusing to run unconfined');
  const sandbox = adapter(async () => { throw failure; }, {
    unavailable(detail) {
      assert.match(detail, /SSH host could not prepare/);
      return refusal;
    },
  });
  await assert.rejects(sandbox.confine(PAYLOAD, POLICY), error => error === refusal && error.cause === failure);
});

test('SSH workspace-write preserves cancellation before and during preparation', async () => {
  const reason = new Error('cancelled');
  const controller = new AbortController();
  const sandbox = adapter(async () => {
    controller.abort(reason);
    return landlockPlan(PAYLOAD);
  });
  await assert.rejects(sandbox.confine(PAYLOAD, POLICY, controller.signal), error => error === reason);
  await assert.rejects(adapter(() => assert.fail('already aborted')).confine(PAYLOAD, POLICY, controller.signal), error => error === reason);
});

test('SSH confinement does not change other modes', async () => {
  for (const mode of ['read-only', 'danger-full-access']) {
    const policy = { ...POLICY, mode };
    const signal = new AbortController().signal;
    const plan = { ...landlockPlan(PAYLOAD), enforcement: 'partial' };
    const sandbox = adapter(async (...args) => {
      assert.deepEqual(args, [PAYLOAD, policy, signal]);
      return plan;
    }, { remote: { ...REMOTE, platform: 'darwin' } });
    assert.equal(await sandbox.confine(PAYLOAD, policy, signal), plan);
  }
});
