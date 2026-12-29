import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sshScript } from './ssh-host.mjs';

// A real child closing fd 0 is important: execFile's callback alone cannot
// observe the separate error emitted by its stdin Socket.
test('#100: early SSH exit rejects only that probe, even with a pending input write', async t => {
  const base = realpathSync(tmpdir());
  const dir = mkdtempDisposableSync(join(base, 'as-ssh-stdin-'));
  t.after(() => {
    assert.equal(dirname(dir.path), base);
    assert.equal(realpathSync(dir.path), dir.path);
    dir.remove();
  });
  const ssh = join(dir.path, 'ssh');
  writeFileSync(ssh, `#!/bin/sh
alias=""
seen_dd=0
for arg in "$@"; do
  if [ "$seen_dd" = 1 ]; then alias="$arg"; break; fi
  if [ "$arg" = "--" ]; then seen_dd=1; fi
done
case "$alias" in
  healthy) read -r probe; printf '%s' "$probe"; exit 0 ;;
esac
exec 0<&-
case "$alias" in
  offline) echo 'connect: Connection refused' >&2; exit 255 ;;
  denied) echo 'Permission denied (publickey)' >&2; exit 255 ;;
  truncated) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const script = 'x'.repeat(4 * 1024 * 1024);
  const run = alias => sshScript(alias, script, { ssh, timeoutMs: 5000 });
  await assert.rejects(run('offline'), { code: 'ssh-unreachable', exitCode: 255 });
  await assert.rejects(run('denied'), { code: 'ssh-auth-failed', exitCode: 255 });
  await assert.rejects(run('truncated'), { code: 'ssh-script-failed' });
  assert.deepEqual(await sshScript('healthy', 'ready\n', { ssh }), { stdout: 'ready', stderr: '' });
});
