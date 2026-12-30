"""Runs through the real Codex tool in a disposable guest, under the worker's cgroup."""
from pathlib import Path
import errno
import os
import pwd
import sys
import tempfile
import time


def require_guest(uid):
    if (not __debug__ or os.getuid() == 0 or uid not in {'a' * 16, 'b' * 16}
            or Path('/sys/class/dmi/id/product_name').read_text().strip() != 'SR-Offline-Test'
            or os.listdir('/sys/class/net') != ['lo']):
        raise SystemExit('Only in the disposable test VM')
    assert pwd.getpwuid(os.getuid()).pw_name == 'sr_' + uid[0]
    group = '/system.slice/smartrouter-worker-' + uid + '.service'
    assert Path('/proc/self/cgroup').read_text().strip() == '0::' + group
    cg = Path('/sys/fs/cgroup' + group)
    assert (cg / 'memory.max').read_text().strip() == str(512 * 1024**2)
    assert (cg / 'memory.swap.max').read_text().strip() == '0'
    assert (cg / 'pids.max').read_text().strip() == '160'
    assert (cg / 'cpu.max').read_text().strip() == ('50000 100000' if uid[0] == 'a' else '125000 100000')
    return cg


def access(uid):
    root = Path('/srv/smartrouter/users') / uid
    other = 'a' if uid[0] == 'b' else 'b'
    cwd = Path.cwd()
    assert cwd.parents[1].samefile(root / 'projects')
    assert Path('/tmp').samefile(root / 'tmp')
    for path in ('/home/control/owner', '/control/state/admin.sock', '/run/smartrouter/' + uid + '.sock',
                 '/srv/smartrouter/users/' + other * 16, '/etc/smartrouter/deployment/registry.json'):
        assert not os.access(path, os.W_OK) and not os.access(path, os.R_OK)
    public = Path('/srv/smartrouter/shared/notice')
    assert public.read_text() == 'admin-published'
    assert not os.access(public.parent, os.W_OK) and not os.access(public, os.W_OK)
    if uid[0] == 'b':
        assert cwd.is_relative_to('/home/control/claudefans-projects')
    assert not any(os.getenv(k) for k in ('OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK', 'CF_TICKET_FILE'))
    Path('test-write').write_text('SR_USER_' + str(os.getuid()))
    print('USER', os.getuid(), cwd)


def resources(cg):
    def throttles():
        return int(dict(line.split() for line in (cg / 'cpu.stat').read_text().splitlines())['nr_throttled'])
    start = throttles()
    end = time.monotonic() + 1.5
    while time.monotonic() < end:
        pass
    assert throttles() > start
    print('THROTTLED', throttles() - start)
    with tempfile.TemporaryFile(dir='.') as file:
        # One MiB beyond this UID's limit on a fresh 512 MiB ext4 filesystem.
        try:
            os.posix_fallocate(file.fileno(), 0, 97 * 1024**2)
        except OSError as exc:
            assert exc.errno == errno.EDQUOT, exc
        else:
            raise AssertionError('UID hard quota not enforced')
    with tempfile.TemporaryFile(dir='.') as file:
        file.write(b'ok')
        file.flush()
        os.fsync(file.fileno())
    print('EDQUOT recovered')


if __name__ == '__main__':
    uid, mode = sys.argv[1:]
    cg = require_guest(uid)
    assert mode in {'resources', 'memory', 'ordinary'}
    access(uid)
    if mode == 'resources':
        resources(cg)
    if mode == 'memory':
        # This test is reached only inside the guest and after checking this exact UID's cgroup limits.
        assert uid == 'a' * 16 and Path('/sys/fs/cgroup/system.slice/memory.events').is_file()
        Path('memory-probe').write_text('started')
        data = bytearray(512 * 1024**2)
        raise AssertionError('worker memory limit not enforced')
    print('SR_PROBE_OK')
