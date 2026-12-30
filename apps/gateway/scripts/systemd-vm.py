#!/usr/bin/env python3
"""Build a disposable Ubuntu 22.04 initramfs and run the local worker test."""
import os
import re
import shutil
import signal
import stat
import subprocess as sp
import sys
import tarfile
import tempfile
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
BASE = SCRIPTS.parents[2]
TOOLS = BASE / '.cf-local/toolchains/sr-linux'
CACHE = BASE / '.cf-local/toolchains/sr-system-test'
WORK = BASE / '.cf-local/tmp'
GATEWAY = BASE / 'apps/gateway/dist/claudefans-gateway.mjs'


INIT = '''#!/bin/sh
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
/bin/busybox --install -s /bin
mount -t devtmpfs devtmpfs /dev
exec </dev/console >/dev/console 2>&1
mount -t proc proc /proc
mount -t sysfs sysfs /sys
test "$(cat /sys/class/dmi/id/product_name)" = SR-Offline-Test
chmod 0755 /
mount -t tmpfs -o mode=0755,nodev,nosuid tmpfs /run
mkdir -p /dev/pts /dev/shm
mount -t devpts devpts /dev/pts
mount -t tmpfs -o mode=1777 tmpfs /dev/shm
insmod /lib/virtio_blk.ko
insmod /lib/quota_tree.ko
insmod /lib/quota_v2.ko
for device in /dev/vda /dev/vdb /dev/vdc; do
    tries=0
    while [ ! -b "$device" ]; do
        tries=$((tries+1))
        test "$tries" -le 50
        sleep .1
    done
done
mount -t ext4 -o usrquota,nodev,nosuid /dev/vdc /srv/smartrouter
grep ' /srv/smartrouter ' /proc/self/mountinfo
ip link set lo up
echo SR_BOOT_SYSTEMD
exec /lib/systemd/systemd --system --unit=sr-test.service --log-target=console
'''


class Archive:
    """Uncompressed newc initramfs. Store ownership in the image only."""

    def __init__(self, output):
        self.output = output
        self.names = set()

    def put(self, name, data=b'', mode=0o644, *, major=0, minor=0):
        name = name.strip('/')
        if not name or name in self.names:
            return
        if '/' in name:
            self.directory(name.rsplit('/', 1)[0])
        self.names.add(name)
        if isinstance(data, str):
            data = data.encode()
        if mode < 0o10000:
            mode |= stat.S_IFREG
        encoded = name.encode() + b'\0'
        fields = (len(self.names), mode, 0, 0, 1, 0, len(data), 0, 0, major, minor, len(encoded), 0)
        self.output.write(b'070701' + b''.join(('%08x' % value).encode() for value in fields) + encoded)
        self.output.write(b'\0' * (-self.output.tell() % 4))
        self.output.write(data)
        self.output.write(b'\0' * (-self.output.tell() % 4))

    def directory(self, name, mode=0o755):
        self.put(name, mode=stat.S_IFDIR | mode)

    def add(self, path, name=None, mode=0o644):
        path = Path(path)
        self.put(name or str(path), path.read_bytes(), mode)

    def binary(self, path, name=None):
        self.add(path, name, 0o755)
        links = sp.check_output(['/usr/bin/ldd', str(path)], encoding='utf8', env={'PATH': '/usr/bin:/bin', 'LANG': 'C'})
        if 'not found' in links:
            raise RuntimeError(links)
        for dependency in re.findall(r' (/\S+)\s+\(0x', links):
            self.add(dependency, mode=0o755)


def image(out):
    a = Archive(out)
    for directory in ('proc', 'sys', 'dev', 'run', 'etc/systemd/system', 'usr/bin', 'usr/sbin', 'srv/smartrouter', 'var/log',
                      'var/lib/systemd', 'var/cache', 'home/control', 'etc/default', 'opt', 'mnt', 'root'):
        a.directory(directory)
    a.directory('tmp', 0o1777)
    a.directory('var/tmp', 0o1777)
    a.put('dev/console', mode=stat.S_IFCHR | 0o600, major=5, minor=1)
    a.put('dev/null', mode=stat.S_IFCHR | 0o666, major=1, minor=3)
    a.put('var/run', '/run', stat.S_IFLNK | 0o777)
    a.put('bin/sh', 'busybox', stat.S_IFLNK | 0o777)
    a.add(CACHE / 'busybox', 'bin/busybox', 0o755)
    for name in ('quota_tree', 'quota_v2', 'virtio_blk'):
        a.add(CACHE / (name + '.ko'), 'lib/' + name + '.ko')
    for path in ('/lib64/ld-linux-x86-64.so.2', '/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2'):
        a.add(path, mode=0o755)
    # Copy trusted distro binaries and libraries only. No host HOME or /etc files.
    for cmd in ('/lib/systemd/systemd', '/lib/systemd/systemd-journald', '/usr/bin/journalctl', '/usr/bin/systemctl',
                '/usr/bin/systemd-analyze', '/usr/bin/systemd-run', '/usr/sbin/groupadd', '/usr/sbin/useradd',
                '/usr/sbin/nologin', '/usr/bin/passwd', '/usr/bin/env', '/usr/bin/python3',
                '/usr/bin/tar', '/usr/bin/openssl'):
        a.binary(cmd)
    for path in Path('/usr/lib/python3.10').rglob('*.py'):
        if not path.is_symlink():
            a.add(path)
    for path in Path('/usr/lib/python3.10/lib-dynload').glob('*.so'):
        a.binary(path)
    for path in Path('/usr/lib/locale/C.utf8').rglob('*'):
        if path.is_file() and not path.is_symlink():
            a.add(path)
    a.add('/lib/x86_64-linux-gnu/libnss_files.so.2')
    a.put('etc/hostname', 'sr-guest\n')
    a.put('etc/hosts', '127.0.0.1 localhost sr-guest\n')
    a.put('etc/os-release', 'NAME=Ubuntu\nID=ubuntu\nVERSION_ID=22.04\nPRETTY_NAME="SmartRouter disposable service test"\n')
    a.put('etc/machine-id', '')
    a.put('etc/nsswitch.conf', 'passwd: files\ngroup: files\nshadow: files\nhosts: files\n')
    a.put('etc/passwd', 'root:x:0:0:root:/root:/bin/sh\n'
                       'control:x:1000:1000:Controller:/home/control:/bin/sh\n'
                       'nobody:x:65534:65534:nobody:/:/usr/sbin/nologin\n')
    a.put('etc/group', 'root:x:0:\ncontrol:x:1000:\nnogroup:x:65534:\ntty:x:5:\nsystemd-journal:x:190:\n')
    a.put('etc/shadow', 'root:!:1::::::\ncontrol:!:1::::::\n', 0o600)
    a.put('etc/gshadow', 'root:!::\ncontrol:!::\n', 0o600)
    a.put('etc/login.defs', 'UID_MIN 1000\nGID_MIN 1000\n'
                           'SYS_UID_MIN 500\nSYS_GID_MIN 500\nSYS_UID_MAX 999\nSYS_GID_MAX 999\n')
    a.put('etc/default/useradd', 'GROUP=65534\nHOME=/home\nSHELL=/bin/sh\n')
    a.put('etc/systemd/journald.conf', '[Journal]\nStorage=volatile\nRuntimeMaxUse=8M\nForwardToConsole=yes\n')
    for target in ['basic', 'sysinit', 'sockets', 'multi-user', 'local-fs', 'shutdown', 'paths', 'timers', 'slices', 'swap']:
        a.put('etc/systemd/system/' + target + '.target', '[Unit]\nDescription=Test ' + target + '\nDefaultDependencies=no\n')
    a.put('etc/systemd/system/systemd-journald.socket', '''[Unit]
DefaultDependencies=no
[Socket]
ListenStream=/run/systemd/journal/stdout
ListenDatagram=/run/systemd/journal/socket
PassCredentials=yes
PassSecurity=yes
SocketMode=0666
''')
    a.put('etc/systemd/system/systemd-journald.service', '''[Unit]
DefaultDependencies=no
Requires=systemd-journald.socket
After=systemd-journald.socket
[Service]
ExecStart=/lib/systemd/systemd-journald
StandardOutput=null
StandardError=tty
''')
    a.put('etc/systemd/system/claudefans-gateway.service', '''[Service]
User=control
Group=control
WorkingDirectory=/control
Environment=HOME=/home/control
Environment=PATH=/opt:/usr/bin:/bin
ExecStart=/opt/node /opt/claudefans/gateway/claudefans-gateway.mjs serve --config /control/config.json
''')
    a.put('etc/systemd/system/sr-test.service', '''[Unit]
Requires=basic.target systemd-journald.service
After=systemd-journald.service
[Service]
Type=oneshot
StandardOutput=tty
StandardError=tty
TimeoutStartSec=300
ExecStart=/usr/bin/python3 -ISBu /opt/guest.py
ExecStopPost=/bin/busybox reboot -f
''')
    a.add(BASE / 'vps/gateway/execution_service.py', 'opt/deploy.py')
    a.add(SCRIPTS / 'systemd-guest.py', 'opt/guest.py')
    a.add(GATEWAY, 'opt/claudefans/gateway/claudefans-gateway.mjs')
    a.binary(TOOLS / 'node/bin/node', 'opt/node')
    a.binary('/bin/bash')
    a.add('/lib/x86_64-linux-gnu/libutil.so.1', mode=0o755)
    a.put('etc/ssl/openssl.cnf', '')
    a.add(SCRIPTS / 'systemd-probe.py', 'opt/probe.py')
    a.add(SCRIPTS / 'systemd-test.cjs', 'opt/systemd-test.cjs')
    a.add(SCRIPTS / 'linux-execution.cjs', 'opt/test.cjs')
    a.put('init', INIT, 0o755)
    a.put('TRAILER!!!')
    out.write(b'\0' * (-out.tell() % 512))


def prepare():
    if (not __debug__ or os.geteuid() == 0 or os.uname().machine != 'x86_64'
            or any(path.resolve() != path for path in (CACHE, TOOLS, WORK))):
        raise SystemExit('Use an ordinary Linux x86_64 user and project-local storage.')
    if not os.access('/dev/kvm', os.R_OK | os.W_OK):
        raise SystemExit('KVM is required. Run as an ordinary build user with access to /dev/kvm.')
    kernels = list(CACHE.glob('vmlinuz-*-generic'))
    if len(kernels) != 1:
        raise SystemExit('Expected one generic kernel. See docs/SYSTEMD-LAB.md.')
    kernel = kernels[0]
    for path in (kernel, CACHE / 'busybox', CACHE / 'quota_tree.ko', CACHE / 'quota_v2.ko',
                 CACHE / 'virtio_blk.ko', GATEWAY, TOOLS / 'linux-cloud.tar', TOOLS / 'node/bin/node',
                 TOOLS / 'bin/codex', TOOLS / 'bin/rg', TOOLS / 'bin/bwrap', Path('/usr/sbin/mke2fs')):
        if not path.is_file() or not path.stat().st_size or path.is_symlink():
            raise SystemExit(f'Missing or invalid test input {path}')
    if not Path('/usr/lib/python3.10/lib-dynload').is_dir():
        raise SystemExit('Expected an Ubuntu 22.04 build host with Python 3.10.')
    WORK.mkdir(exist_ok=True, parents=True)
    if (CACHE / 'qemu-system-x86_64').is_file():
        # Optional unpacked Ubuntu packages, e.g. for a build host without system QEMU.
        qemu = [CACHE / 'qemu-system-x86_64', '-L', CACHE]
    else:
        command = shutil.which('qemu-system-x86_64', path='/usr/bin:/bin')
        if not command:
            raise SystemExit('Missing qemu-system-x86_64')
        qemu = [command]
    return kernel, qemu


def native_media(output):
    # Keep the CLI's companion binaries in the layout expected by the pinned package.
    with tarfile.open(output, 'x') as archive:
        for name, rel in [('codex', 'bin/codex'), ('rg', 'codex-path/rg'), ('bwrap', 'codex-resources/bwrap')]:
            path = TOOLS / 'bin' / name
            entry = tarfile.TarInfo(rel)
            entry.size = path.stat().st_size
            entry.mode = 0o755
            with path.open('rb') as source:
                archive.addfile(entry, source)


def drive(path, readonly):
    flags = 'readonly=on' if readonly else 'cache=writeback'
    return 'if=virtio,format=raw,' + flags + ',file=' + str(path).replace(',', ',,')


def supervise(args, env):
    def timeout(*_):
        raise TimeoutError('Test VM timed out')

    passed = False
    with sp.Popen(args, env=env, stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.STDOUT) as vm:
        signal.signal(signal.SIGALRM, timeout)
        signal.alarm(320)
        try:
            for line in vm.stdout:
                value = line.decode('utf8', 'replace').strip()
                print(value, flush=True)
                passed |= value == 'SR_VM_ALL_PASSED'
            vm.wait(timeout=10)
        finally:
            signal.alarm(0)
            if vm.poll() is None:
                vm.kill()
    if vm.returncode or not passed:
        raise SystemExit('VM failed or shut down without confirming the test result')


def boot():
    kernel, qemu = prepare()
    with tempfile.TemporaryDirectory(prefix='sr-vm-', dir=WORK) as directory:
        tmp = Path(directory)
        env = dict(PATH='/usr/sbin:/usr/bin:/sbin:/bin', LANG='C.UTF-8', HOME=directory, TMPDIR=directory)
        if len(qemu) > 1:
            env['LD_LIBRARY_PATH'] = str(CACHE)
        print('VM', kernel.name, sp.check_output([*qemu, '-version'], env=env, text=True).splitlines()[0], flush=True)
        if sys.argv[1:] == ['--check']:
            print('PASS systemd VM prerequisites (no boot)')
            return
        if sys.argv[1:]:
            raise SystemExit('Usage: systemd-vm.py [--check]')
        data = tmp / 'data.img'
        with data.open('xb') as out:
            out.truncate(512 * 1024**2)
        sp.run(['/usr/sbin/mke2fs', '-F', '-q', '-t', 'ext4', '-O', 'quota', '-E', 'quotatype=usr', '-m', '0', data],
               check=True, env=env)
        initrd = tmp / 'root.cpio'
        with initrd.open('xb') as out:
            image(out)
        native = tmp / 'native.tar'
        native_media(native)
        supervise([
            *qemu, '-nodefaults', '-no-user-config', '-no-reboot',
            '-machine', 'pc,accel=kvm', '-cpu', 'host', '-smp', '2', '-m', '4096',
            '-nic', 'none', '-display', 'none', '-monitor', 'none', '-serial', 'stdio',
            '-smbios', 'type=1,product=SR-Offline-Test',
            '-sandbox', 'on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny',
            '-kernel', kernel, '-initrd', initrd,
            '-append', 'console=ttyS0 loglevel=4 panic=1 rdinit=/init systemd.unified_cgroup_hierarchy=1',
            '-drive', drive(TOOLS / 'linux-cloud.tar', True),
            '-drive', drive(native, True),
            '-drive', drive(data, False),
        ], env)


if __name__ == '__main__':
    boot()
