import os
from pathlib import Path
import select
import signal
import sys


def stop_fixture_daemon(base):
    if not base.name.startswith('go-daemon-') or base.is_symlink() or base.stat().st_uid != os.getuid():
        raise RuntimeError(f'unexpected fixture directory: {base}')
    state = base / 'state'
    binary = base / 'bin' / 'agent-studio-daemon'
    sock = state / 'daemon.sock'
    try:
        pid = int((state / 'daemon.pid').read_text().strip())
    except FileNotFoundError:
        if any((state / name).exists() for name in ('daemon.sock', 'daemon.log', '.start.lock')):
            raise RuntimeError(f'missing daemon PID; keeping {base}')
        return
    if pid <= 1:
        raise ValueError(f'invalid fixture PID: {pid}')
    try:
        handle = os.pidfd_open(pid)
    except ProcessLookupError:
        if sock.exists():
            raise RuntimeError(f'stale PID with an existing socket; keeping {base}')
        return
    try:
        exited = select.poll()
        exited.register(handle, select.POLLIN)
        if exited.poll(0):
            return
        proc = Path('/proc') / str(pid)
        argv = [binary, '--state-dir', state, '--listen-uds', sock]
        expected = b'\0'.join(map(os.fsencode, argv)) + b'\0'
        if (proc.stat().st_uid != os.getuid() or not (proc / 'exe').samefile(binary)
                or (proc / 'cmdline').read_bytes() != expected):
            raise RuntimeError(f'PID {pid} does not belong to {base}; refusing to stop it')
        signal.pidfd_send_signal(handle, signal.SIGTERM)
        if not exited.poll(5000):
            raise TimeoutError(f'PID {pid} did not exit; keeping {base}')
    finally:
        os.close(handle)


if __name__ == '__main__':
    if sys.argv[1] == '--check':
        self_fd = os.pidfd_open(os.getpid())
        try:
            signal.pidfd_send_signal(self_fd, 0)
        finally:
            os.close(self_fd)
    else:
        stop_fixture_daemon(Path(sys.argv[1]))
