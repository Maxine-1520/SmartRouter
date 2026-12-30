#!/usr/bin/env python3
"""Prepare one SmartRouter worker. The default plan has no side effects.

Run as documented in docs/EXECUTION-SERVICE.md, never with client-supplied paths.
The worker and temporary login unit run dedicated checks without root privileges.
"""
import argparse
import ctypes
import fcntl
import grp
import json
import os
import pwd
import re
import stat
import struct
import subprocess
import sys
import termios
import tempfile
from pathlib import Path

ETC = Path('/etc/smartrouter')
REGISTRY = ETC / 'deployment/registry.json'
DATA = Path('/srv/smartrouter')
USERS = DATA / 'users'
SOCKETS = Path('/run/smartrouter')
UNITS = Path('/etc/systemd/system')
CGROUP = Path('/sys/fs/cgroup')
GATEWAY = '/opt/claudefans/gateway/claudefans-gateway.mjs'
NODE = '/opt/safe-code/node/bin/node'
CLOUDCLI = '/opt/safe-code/cloudcli/node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js'
SHARED = 'sr-shared'
SHELL = '/usr/sbin/nologin'
SYSTEM_PATH = '/usr/sbin:/usr/bin:/sbin:/bin'
LIMITS = {'cpuPercent': (1, 65536), 'memoryMiB': (64, 1048576), 'diskMiB': (64, 16777216)}
BINS = {'native': 'codexBin', 'codex': 'codexBin', 'claude': 'claudeBin', 'agy': 'agyBin'}
RESERVED = {'root', 'nobody', 'daemon', 'bin', 'sys', 'sync', 'adm', 'sudo', 'systemd', 'sshd', SHARED}
READ_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def check_id(user_id):
    require(re.fullmatch('[0-9a-f]{16}', user_id), '用户 ID 须为 16 位小写十六进制')


def check_path(path):
    require(re.fullmatch(r'/(usr|opt)(/[a-zA-Z0-9_@.+-]+)+', path)
            and not {'.', '..'}.intersection(path.split('/')), '程序须为 /usr 或 /opt 下规范绝对路径')


def require_sdk_binary(path):
    # The gateway additionally resolves the actual vendor package and compares dev/ino at startup.
    require(any(path.endswith(f'/@openai/codex-linux-{arch}/vendor/{cpu}-unknown-linux-musl/bin/codex')
                for arch, cpu in [('x64', 'x86_64'), ('arm64', 'aarch64')]),
            'CloudCLI Codex 须使用 SDK 安装的 Linux 原生二进制，不能用脚本或其他启动器')


def check_identity_args(args):
    check_id(args.user_id)
    for name in (args.account, args.gateway_user):
        require(re.fullmatch('[a-z][a-z0-9_-]{0,30}', name) and name not in RESERVED, '无效的 Linux 账号')
    require(args.account != args.gateway_user, '执行账号不得与控制网关账号相同')


def options(argv):
    parser = argparse.ArgumentParser(description='默认仅打印执行服务部署计划', allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--apply', action='store_true', help='以 root 创建专属账号并启用 socket')
    mode.add_argument('--verify', action='store_true', help='只读核对已安装配置、权限、配额及 socket')
    parser.add_argument('--preserve-legacy-path', action='store_true',
                        help='仅首次登记指定，在服务私有视图中保留旧工作路径，升级时须明确沿用')
    parser.add_argument('--replace', action='store_true', help='确认停服并用完整参数重设现有配置')
    parser.add_argument('--user-id', required=True)
    parser.add_argument('--account', required=True)
    parser.add_argument('--gateway-user', required=True)
    parser.add_argument('--node', default=NODE)
    parser.add_argument('--cloudcli-entry', default=CLOUDCLI)
    parser.add_argument('--verified-engine', action='append', default=[], choices=tuple(BINS),
                        help='仅对已独立登录并验证的引擎重复指定，默认全部关闭')
    for engine in ('codex', 'claude', 'agy'):
        parser.add_argument('--' + engine + '-bin', dest=engine + 'Bin')
    for option, key in zip(('cpu-percent', 'memory-mib', 'disk-mib'), LIMITS):
        parser.add_argument('--' + option, type=int, dest=key)
    parser.add_argument('--tasks-max', type=int, default=512)
    args = parser.parse_args(argv)
    check_identity_args(args)
    args.layout = {'legacyWorkRoot': f'/home/{args.gateway_user}/claudefans-projects'} if args.preserve_legacy_path else {}
    args.limits = {key: vars(args)[key] for key in LIMITS if vars(args)[key] is not None}
    for key, value in args.limits.items():
        low, high = LIMITS[key]
        require(low <= value <= high, f'{key} 超出范围 {low} 至 {high}')
    require(16 <= args.tasks_max <= 1048576, 'TasksMax 须为 16 至 1048576')
    args.engines = sorted(set(args.verified_engine))
    args.bins = {key: vars(args)[key] for key in sorted(set(BINS.values())) if vars(args)[key]}
    for engine in args.engines:
        require(BINS[engine] in args.bins, f'{engine} 尚未指定 {BINS[engine]}')
    if 'codex' in args.engines:
        require_sdk_binary(args.bins['codexBin'])
    for path in [args.node, args.cloudcli_entry, *args.bins.values()]:
        check_path(path)
    return args


def plan(args):
    return {'mode': 'plan', 'userId': args.user_id, 'account': args.account,
            'gatewayUser': args.gateway_user, 'group': SHARED, 'root': str(USERS / args.user_id),
            'socket': str(SOCKETS / (args.user_id + '.sock')), 'node': args.node,
            'cloudcliEntry': args.cloudcli_entry, 'engines': args.engines, **args.bins,
            'limits': args.limits, 'tasksMax': args.tasks_max, **args.layout,
            'notice': '仅预览完整目标配置，未访问系统。--replace 将停服，未列出的引擎和资源限制会被移除。'}


def worker_config(args, user, shared_gid):
    return {'version': 1, 'userId': args.user_id, 'account': args.account,
            'uid': user.pw_uid, 'gid': user.pw_gid, 'sharedGid': shared_gid,
            'root': str(USERS / args.user_id), 'socket': str(SOCKETS / (args.user_id + '.sock')),
            'limits': args.limits, 'engines': args.engines, 'cloudcliEntry': args.cloudcli_entry, **args.bins, **args.layout}


def service_name(user_id):
    return 'smartrouter-worker-' + user_id


def worker_environment(account, root, node):
    home, tmp = root + '/home', root + '/tmp'
    return {'HOME': home, 'USER': account, 'LOGNAME': account,
           'PATH': str(Path(node).parent) + ':/usr/bin:/bin',
           'LANG': 'C.UTF-8', 'TMPDIR': tmp, 'TMP': tmp, 'TEMP': tmp,
           'CODEX_HOME': home + '/.codex', 'XDG_RUNTIME_DIR': tmp,
           'XDG_CACHE_HOME': home + '/.cache', 'XDG_CONFIG_HOME': home + '/.config',
           'XDG_DATA_HOME': home + '/.local/share', 'XDG_STATE_HOME': home + '/.local/state'}


def isolation(args, config):
    root, limits = config['root'], config['limits']
    tmp = root + '/tmp'
    service = [
        'Type=exec', 'User=' + args.account, 'Group=' + args.account, 'SupplementaryGroups=' + SHARED,
        'WorkingDirectory=' + root, 'UMask=0077', 'NoNewPrivileges=yes',
        'CapabilityBoundingSet=', 'AmbientCapabilities=', 'ProtectSystem=strict', 'ProtectHome=yes',
        'PrivateDevices=yes', 'PrivateIPC=yes', 'ProtectProc=invisible', 'ProtectKernelTunables=yes',
        'ProtectKernelModules=yes', 'ProtectKernelLogs=yes', 'ProtectControlGroups=yes',
        'ProtectClock=yes', 'ProtectHostname=yes', 'RestrictRealtime=yes', 'RestrictSUIDSGID=yes',
        'LockPersonality=yes', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK',
        'TemporaryFileSystem=' + str(USERS) + ':ro,mode=0711,nodev,nosuid',
        'BindPaths=' + root + ':' + root + ':norbind', 'ReadWritePaths=' + root,
        'BindPaths=' + tmp + ':/tmp:norbind', 'ReadWritePaths=/tmp',
        'InaccessiblePaths=-/var/tmp -/dev/shm -/run/smartrouter -/run/dbus -/run/systemd/private',
        'InaccessiblePaths=-/etc/claudefans -/var/lib/claudefans -/var/lib/safe-code -/mnt/safe-code',
        'LimitCORE=0', 'KillMode=control-group',
        'TimeoutStopSec=20s', 'SendSIGKILL=yes', 'Restart=no', 'OOMPolicy=kill',
        'TasksMax=' + str(args.tasks_max),
    ]
    if config.get('legacyWorkRoot'):
        # Mount only this UID's storage at the historical path in a blank /home.
        alias = config['legacyWorkRoot']
        require(alias == f'/home/{args.gateway_user}/claudefans-projects', '旧项目根无效')
        # systemd 249 uses mode 1777 for ProtectHome=tmpfs even on a read-only mount.
        # Keep parent modes verifiable and hide all three home locations explicitly.
        service[service.index('ProtectHome=yes')] = 'TemporaryFileSystem=/home:ro,mode=0755,nodev,nosuid'
        service.append('InaccessiblePaths=-/root -/run/user')
        service += [f'BindPaths={root}/projects:{alias}:norbind', 'ReadWritePaths=' + alias]
    if 'cpuPercent' in limits:
        service += [f"CPUQuota={limits['cpuPercent']}%", 'CPUQuotaPeriodSec=100ms']
    if 'memoryMiB' in limits:
        service += [f"MemoryMax={limits['memoryMiB']}M", 'MemorySwapMax=0']
    return service


def units(args, config):
    uid = args.user_id
    name = service_name(uid)
    env = worker_environment(args.account, config['root'], args.node)
    command = ['/usr/bin/env', '-i', *(k + '=' + v for k, v in env.items()),
               args.node, GATEWAY, 'worker', '--config', f'{ETC}/workers/{uid}.json']
    socket = [
        '[Unit]', 'Description=SmartRouter worker socket ' + uid, '', '[Socket]',
        'ListenStream=' + config['socket'], 'SocketUser=' + args.gateway_user,
        'SocketMode=0600', 'DirectoryMode=0755', 'Accept=no', 'RemoveOnStop=yes',
        'Service=' + name + '.service', '', '[Install]', 'WantedBy=sockets.target', '',
    ]
    service = [
        '[Unit]', 'Description=SmartRouter worker ' + uid, 'Requires=' + name + '.socket',
        'After=' + name + '.socket', 'PartOf=' + name + '.socket', '', '[Service]',
        *isolation(args, config),
        'StandardInput=null', 'StandardOutput=null', 'StandardError=journal',
        'LogRateLimitIntervalSec=30s', 'LogRateLimitBurst=40',
    ]
    # The guard runs as the worker without privileges. env execs Node in place, preserving fd 3.
    service += [f'ExecStartPre=/usr/bin/env -i /usr/bin/python3 -ISB {ETC}/guards/{uid}.py '
                f'--check-runtime {uid} {args.tasks_max} {args.node}', 'ExecStart=' + ' '.join(command), '']
    return {'socket': '\n'.join(socket), 'service': '\n'.join(service)}


def trusted(path, *, directory=False, mode=None, access=0):
    """Every component must be root-owned and immutable to all non-root users."""
    for item in [*reversed(path.parents), path]:
        st = item.lstat()
        is_dir = directory or item != path
        require((stat.S_ISDIR if is_dir else stat.S_ISREG)(st.st_mode) and
                st.st_uid == 0 and not st.st_mode & 0o022, f'不可信的文件、目录或符号链接 {item}')
        if access:
            wanted = 1 if is_dir else access
            require(st.st_mode & wanted == wanted, f'执行账号缺少访问权限 {item}')
    if not directory:
        require(st.st_nlink == 1, f'不允许多重硬链接 {path}')
    if mode is not None:
        require(stat.S_IMODE(st.st_mode) == mode, f'权限不匹配 {path}')


def exists(path):
    # Treat dangling symlinks as occupied, even for the first enrollment.
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


def root_directory(path, mode, create):
    trusted(path.parent, directory=True)
    if create and not exists(path):
        path.mkdir(mode=mode)
        path.chmod(mode)
    trusted(path, directory=True, mode=mode)


def write_file(path, data, mode=0o644):
    trusted(path.parent, directory=True)
    if exists(path):
        trusted(path, mode=mode)
    fd, tmp = tempfile.mkstemp(prefix='.sr-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data)
            out.flush()
            os.fchmod(fd, mode)
            os.fsync(fd)
        os.replace(tmp, path)
        parent = os.open(path.parent, READ_DIR)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        Path(tmp).unlink(missing_ok=True)


def json_data(value):
    return (json.dumps(value, indent=2, sort_keys=True) + '\n').encode()


def trusted_binary(path):
    trusted(Path(path), access=5)
    with open(path, 'rb') as source:
        require(source.read(4) == b'\x7fELF', '须使用 Linux 原生二进制')


def programs(config, node):
    paths = {'node': node, 'gateway': GATEWAY, 'cloudcliEntry': config['cloudcliEntry']}
    for key in set(BINS.values()):
        if key in config:
            paths[key] = config[key]
    for key, path in paths.items():
        check_path(path)
        if key == 'codexBin' and 'codex' in config.get('engines', []):
            require_sdk_binary(path)
            trusted_binary(path)
            continue
        script = key in {'gateway', 'cloudcliEntry'} or (
            key == 'codexBin' and path.endswith(('.js', '.mjs', '.cjs')))
        trusted(Path(path), access=4 if script else 5)


# Linux uapi/linux/posix_acl_xattr.h and posix_acl.h. No named users, groups or ACL mask.
def default_acl(group_mode):
    return struct.pack('<I', 2) + b''.join(
        struct.pack('<HHI', tag, bits, 0xffffffff) for tag, bits in ((1, 7), (4, group_mode), (32, 0)))


def private_dir(parent, name, uid, gid, create, *, shared=False):
    mode = 0o2750 if shared else 0o700
    acl = default_acl(5 if shared else 0)
    new = False
    if create:
        try:
            os.mkdir(name, mode=0o700, dir_fd=parent)
            new = True
        except FileExistsError:
            pass
    fd = os.open(name, READ_DIR, dir_fd=parent)
    try:
        if new:
            require(os.fstat(fd).st_uid == 0, '目录在初始化期间被替换')
            if 'system.posix_acl_access' in os.listxattr(fd):
                os.removexattr(fd, 'system.posix_acl_access')
            os.setxattr(fd, 'system.posix_acl_default', acl)
            os.fchown(fd, uid, gid)
            os.fchmod(fd, mode)
        st = os.fstat(fd)
        require((st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)) == (uid, gid, mode)
                and 'system.posix_acl_access' not in os.listxattr(fd)
                and os.getxattr(fd, 'system.posix_acl_default') == acl,
                f'{name} 所有者、权限或默认 ACL 不符合要求')
        return fd
    except BaseException:
        os.close(fd)
        raise


def directories(config, create):
    uid, gid = config['uid'], config['gid']
    base = os.open(DATA, READ_DIR)
    try:
        os.close(private_dir(base, 'shared', 0, config['sharedGid'], create, shared=True))
    finally:
        os.close(base)
    parent = os.open(USERS, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        root = private_dir(parent, config['userId'], uid, gid, create)
    finally:
        os.close(parent)
    try:
        # No recursion through a writable tree. Each child is pinned with O_NOFOLLOW.
        for name in ('home', 'projects', 'state', 'tmp'):
            child = private_dir(root, name, uid, gid, create)
            try:
                require(os.fstat(child).st_dev == os.fstat(root).st_dev, '用户目录不得跨文件系统')
            finally:
                os.close(child)
    finally:
        os.close(root)


# Linux >=5.14 x86_64: quotactl_fd(2), uapi/linux/quota.h. The directory fd pins the
# exact filesystem. Change only block limits, preserving inode, grace and usage fields.
class Dqblk(ctypes.Structure):
    _fields_ = [(key, ctypes.c_uint64) for key in
                ('hard', 'soft', 'space', 'ihard', 'isoft', 'inodes', 'btime', 'itime')] + [
                    ('valid', ctypes.c_uint32)]


def quota(fd, uid, limit=None):
    require(os.uname().machine == 'x86_64' and ctypes.sizeof(ctypes.c_void_p) == 8,
            '仅在 Linux x86_64 上支持磁盘硬配额')
    block = Dqblk()
    if limit is not None:
        block.hard, block.valid = limit, 1  # QIF_BLIMITS
    op = 0x800007 if limit is None else 0x800008
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.syscall(443, fd, ctypes.c_uint(op << 8), uid, ctypes.byref(block)) != 0:
        raise OSError(ctypes.get_errno(), '无法读取或设置 UID 配额，请检查内核和文件系统')
    return block


def quota_mount(device, mounts):
    number = f'{os.major(device)}:{os.minor(device)}'
    for line in mounts.splitlines():
        left, right = line.split(' - ', 1)
        fs, _, opts = right.split()[:3]
        if left.split()[2] == number and fs == 'ext4' and 'usrquota' in opts.split(','):
            return
    raise RuntimeError('数据所在文件系统须为启用 usrquota 并强制限额的 ext4')


def disk_limit(config, *, previous=None, change=False):
    mib = config['limits'].get('diskMiB')
    if mib is None and previous is None:
        return
    fd = os.open(config['root'], READ_DIR)
    try:
        quota_mount(os.fstat(fd).st_dev, Path('/proc/self/mountinfo').read_text())
        target, old = (mib or 0) * 1024, (previous or 0) * 1024
        current = quota(fd, config['uid'])
        require(current.valid & 3 == 3 and current.soft == 0, '无法核对硬配额或存在外部软配额')
        require(not target or current.space <= target * 1024, '实际磁盘占用已超过目标限制')
        if change and current.hard != target:
            require(current.hard == old, '现有硬配额来源不明，拒绝覆盖')
            quota(fd, config['uid'], target)
            current = quota(fd, config['uid'])
        require(current.valid & 3 == 3 and current.hard == target and current.soft == 0,
                'UID 磁盘硬配额回读校验失败')
    finally:
        os.close(fd)


def cgroup_limits(directory, limits, tasks):
    def read(name):
        return (directory / name).read_text().strip()
    require(read('pids.max') == str(tasks), 'TasksMax 未生效')
    if 'cpuPercent' in limits:
        cap, period = read('cpu.max').split()
        require(cap != 'max' and int(period) > 0 and int(cap) * 100 == int(period) * limits['cpuPercent'],
                'CPUQuota 未生效')
    if 'memoryMiB' in limits:
        require(read('memory.max') == str(limits['memoryMiB'] * 1024**2) and read('memory.swap.max') == '0',
                'MemoryMax 或 MemorySwapMax 未生效')


def runtime_check(user_id, tasks, node, *, auth=False):
    check_id(user_id)
    path = ETC / 'workers' / (user_id + '.json')
    trusted(path, mode=0o644)
    config = json.loads(path.read_bytes())
    uid, gid, shared_gid = config['uid'], config['gid'], config['sharedGid']
    require(config['userId'] == user_id and config['root'] == str(USERS / user_id)
            and min(uid, gid, shared_gid) > 0 and shared_gid != gid
            and os.getresuid() == (uid,) * 3 and os.getresgid() == (gid,) * 3
            and set(os.getgroups()) | {gid} == {gid, shared_gid}, '运行身份与登记不符')
    programs(config, node)
    directories(config, False)
    if 'legacyWorkRoot' in config:
        alias = Path(config['legacyWorkRoot'])
        require(alias.resolve(strict=True) == alias and alias.samefile(Path(config['root']) / 'projects'),
                '旧项目路径必须实际指向专属项目挂载')
    cgroup = Path('/proc/self/cgroup').read_text().strip()
    unit = auth_name(user_id) if auth else service_name(user_id)
    require(cgroup.startswith('0::/') and cgroup.endswith('/' + unit + '.service'),
            '执行服务须运行在专属 cgroup v2 中')
    cgroup_limits(CGROUP / cgroup[4:], config['limits'], tasks)
    disk_limit(config)
    return config


def run(*args, missing_ok=False):
    result = subprocess.run(args, check=False, capture_output=True, text=True, timeout=90, cwd='/',
                            stdin=subprocess.DEVNULL, env={'PATH': SYSTEM_PATH, 'LC_ALL': 'C'})
    if result.returncode and not (missing_ok and result.returncode == 4 and 'LoadState=not-found' in result.stdout):
        raise RuntimeError(f'{args[0]} {args[1]} 失败，退出码 {result.returncode}')
    return result.stdout.strip()


def lookup(getter, name):
    try:
        return getter(name)
    except KeyError:
        return None


def controller(args):
    control = lookup(pwd.getpwnam, args.gateway_user)
    require(control and control.pw_uid > 0 and control.pw_gid > 0 and
            re.fullmatch('/home/[A-Za-z0-9_-]+', control.pw_dir), '控制网关须使用 /home 下的普通账号')
    if getattr(args, 'preserve_legacy_path', False):
        require(control.pw_dir == '/home/' + args.gateway_user, '控制用户 HOME 与旧项目根不匹配')
    actual = run('systemctl', 'show', 'claudefans-gateway.service', '--property=User', '--value')
    require(actual == args.gateway_user, '控制网关服务账号与指定值不符')
    return {'account': control.pw_name, 'uid': control.pw_uid, 'gid': control.pw_gid}


def check_account(registry, row, root):
    name = row['account']
    user, private = lookup(pwd.getpwnam, name), lookup(grp.getgrnam, name)
    shared = lookup(grp.getgrnam, SHARED)
    require(user and private and shared and shared.gr_gid == registry['sharedGid'] and
            user.pw_uid == row['uid'] and user.pw_gid == private.gr_gid == row['gid'] and
            user.pw_dir == str(root / 'home') and user.pw_shell == SHELL, '账号、组或 UID 与原登记不符')
    require(min(user.pw_uid, private.gr_gid, shared.gr_gid) > 0 and
            user.pw_uid != registry['gateway']['uid'] and
            len({private.gr_gid, shared.gr_gid, registry['gateway']['gid']}) == 3, '执行服务身份冲突')
    members = {u['account'] for u in registry['users'].values()}
    require(set(private.gr_mem) <= {name} and set(shared.gr_mem) == members and
            set(os.getgrouplist(name, private.gr_gid)) == {private.gr_gid, shared.gr_gid}, '组成员或额外权限异常')
    for entry in pwd.getpwall():
        if entry.pw_uid == user.pw_uid or entry.pw_gid in {private.gr_gid, shared.gr_gid}:
            require(entry.pw_name == name, '发现重复 UID 或非私有主组')
    for entry in grp.getgrall():
        if entry.gr_gid in {private.gr_gid, shared.gr_gid}:
            require(entry.gr_name in {name, SHARED}, '发现重复 GID')
    status = run('passwd', '--status', name).split()
    require(status[:2] == [name, 'L'], '执行账号密码未锁定')
    return user


def enroll(args, owner, artifacts):
    if exists(REGISTRY):
        trusted(REGISTRY, mode=0o600)
        registry = json.loads(REGISTRY.read_bytes())
        require(registry['version'] == 1 and registry['gateway'] == owner, '控制账号或登记版本已变化')
        require(grp.getgrnam(SHARED).gr_gid == registry['sharedGid'], '公共组登记不符')
    else:
        require(not lookup(grp.getgrnam, SHARED), '拒绝接管既有公共组')
        registry = {'version': 1, 'gateway': owner, 'users': {}}
    entries = registry['users']
    row = entries.get(args.user_id)
    root = USERS / args.user_id
    if row is not None:
        require(row['account'] == args.account, '用户已绑定其他 Linux 账号，不得重绑')
        require(row.get('legacyWorkRoot') == args.layout.get('legacyWorkRoot'), '已登记用户不得改变项目根，请核对原部署参数')
    else:
        require(args.apply, '用户尚未登记')
        require(not args.engines, '首次登记必须保持所有引擎关闭，完成独立登录验证后再开放')
        for other_id, other in entries.items():
            check_id(other_id)
            check_account(registry, other, USERS / other_id)
        require(all(v['account'] != args.account for v in entries.values()), '账号已被其他用户登记')
        require(not lookup(pwd.getpwnam, args.account) and not lookup(grp.getgrnam, args.account),
                '不接管任何既有账号或同名组')
        require(not any(exists(item) for item in [root, SOCKETS / (args.user_id + '.sock'), *artifacts]),
                '存在未登记的目录、配置或单元')
        for suffix in ('socket', 'service'):
            unit_status(service_name(args.user_id) + '.' + suffix, absent=True)
        if 'sharedGid' not in registry:
            require(not exists(DATA / 'shared'), '不接管既有共享目录')
            run('groupadd', '--system', SHARED)
            registry['sharedGid'] = grp.getgrnam(SHARED).gr_gid
            write_file(REGISTRY, json_data(registry), 0o600)
        run('groupadd', '--system', args.account)
        run('useradd', '--system', '--no-create-home', '--no-log-init', '--shell', SHELL,
            '--no-user-group', '--home-dir', str(root / 'home'), '--gid', args.account, '--groups', SHARED, args.account)
        user = pwd.getpwnam(args.account)
        row = {'account': args.account, 'uid': user.pw_uid, 'gid': user.pw_gid, **args.layout}
        require(all(v['uid'] != user.pw_uid and v['gid'] != user.pw_gid for v in entries.values()),
                '新账号命中旧用户登记，不得复用')
        entries[args.user_id] = row
        write_file(REGISTRY, json_data(registry), 0o600)
    user = check_account(registry, row, root)
    return registry, worker_config(args, user, registry['sharedGid'])


def unit_status(name, absent=False):
    status = run('systemctl', 'show', name, '--property=LoadState,ActiveState,FragmentPath,DropInPaths',
                 missing_ok=absent)
    props = dict(line.split('=', 1) for line in status.splitlines())
    require(not props.get('DropInPaths'), '不允许额外的 systemd 覆盖配置')
    if absent:
        require(props.get('LoadState') == 'not-found' and not props.get('FragmentPath'), '拒绝接管既有单元')
    else:
        require(props.get('LoadState') == 'loaded' and props.get('FragmentPath') == str(UNITS / name),
                'systemd 单元来源不符或加载失败')
    return props.get('ActiveState')


def stop_worker(name):
    # Disable boot activation first. Do not modify accounts, files or limits under a running worker.
    run('systemctl', 'disable', '--now', name + '.socket')
    run('systemctl', 'stop', name + '.service')
    for suffix in ('socket', 'service'):
        require(unit_status(name + '.' + suffix) in {'inactive', 'failed'}, '无法确认执行单元已停止')


def verify_socket(name, config, owner):
    require(unit_status(name + '.socket') == 'active' and
            run('systemctl', 'is-enabled', name + '.socket') == 'enabled', '执行服务 socket 未启用')
    unit_status(name + '.service')
    path = Path(config['socket'])
    trusted(path.parent, directory=True, mode=0o755)
    st = path.lstat()
    require(stat.S_ISSOCK(st.st_mode) and st.st_uid == owner['uid'] and stat.S_IMODE(st.st_mode) == 0o600,
            '控制 socket 权限或归属不符')


# Only documented one-shot authentication verbs. No shell, arbitrary arguments, API keys or tokens.
AUTH = {
    'native': ('codex', ('login', '--device-auth'), ('login', 'status')),
    'codex': ('codex', ('login', '--device-auth'), ('login', 'status')),
    'claude': ('claude', ('auth', 'login'), ('auth', 'status', '--text')),
    'agy': ('agy', ('login', '--no-browser'), ('login', '--status')),
}


def auth_name(user_id):
    return 'smartrouter-login-' + user_id


def auth_options(argv):
    parser = argparse.ArgumentParser(description='默认只预览独立登录或状态检查', allow_abbrev=False)
    parser.add_argument('--user-id', required=True)
    parser.add_argument('--account', required=True)
    parser.add_argument('--gateway-user', required=True)
    parser.add_argument('--engine', required=True, choices=tuple(AUTH))
    parser.add_argument('--action', required=True, choices=('login', 'status'))
    parser.add_argument('--run-auth', action='store_true', help='确认已在管理端停用此用户，停服并执行所选单次操作')
    args = parser.parse_args(argv)
    check_identity_args(args)
    return args


def auth_command(engine, action, config=None):
    require(engine in AUTH and action in ('login', 'status'), '登录动作无效')
    program, login, status = AUTH[engine]
    path = program
    if config is not None:
        path = config.get(BINS[engine])
        require(path and Path(path).name == program, f'请先配置 root 维护的 {program} 独立二进制')
        check_path(path)
        if engine == 'codex':
            require_sdk_binary(path)
        trusted_binary(path)
    return [path, *(login if action == 'login' else status)]


def auth_deployment(request):
    # No caller-controlled roots, binaries or extra CLI arguments. Reconstruct the full
    # target from root-owned files and verify it against the same deployment code.
    path = ETC / 'workers' / (request.user_id + '.json')
    trusted(REGISTRY, mode=0o600)
    row = json.loads(REGISTRY.read_bytes())['users'].get(request.user_id)
    require(row and row['account'] == request.account, '用户尚未登记或账号不符')
    require('node' in row and 'tasksMax' in row, '请先用当前脚本更新部署，再尝试独立登录')
    trusted(path, mode=0o644)
    config = json.loads(path.read_bytes())
    argv = ['--verify', '--user-id', request.user_id, '--account', request.account,
            '--gateway-user', request.gateway_user, '--node', row['node'], '--tasks-max', str(row['tasksMax']),
            '--cloudcli-entry', config['cloudcliEntry']]
    if 'legacyWorkRoot' in row:
        argv.append('--preserve-legacy-path')
    for name in ('codex', 'claude', 'agy'):
        if name + 'Bin' in config:
            argv.extend(['--' + name + '-bin', config[name + 'Bin']])
    for engine in config['engines']:
        argv.extend(['--verified-engine', engine])
    for option, key in zip(('cpu-percent', 'memory-mib', 'disk-mib'), LIMITS):
        if key in row['limits']:
            argv.extend(['--' + option, str(row['limits'][key])])
    return options(argv)


def auth_unit(args, config, engine, action):
    name = service_name(args.user_id)
    conflicts = name + '.socket ' + name + '.service'
    settings = [*isolation(args, config), 'Conflicts=' + conflicts, 'Before=' + conflicts, 'RuntimeMaxSec=600s']
    if action == 'status':
        settings.extend(['StandardInput=null', 'StandardOutput=null', 'StandardError=null'])
    return ['/usr/bin/systemd-run', '--quiet', '--wait', '--collect', '--unit=' + auth_name(args.user_id),
            *(['--pty'] if action == 'login' else []), *('--property=' + prop for prop in settings),
            '--', '/usr/bin/env', '-i', '/usr/bin/python3', '-ISB', f'{ETC}/guards/{args.user_id}.py',
            '--check-login', args.user_id, str(args.tasks_max), args.node, engine, action]


def require_paused(name, config):
    for suffix in ('socket', 'service'):
        require(unit_status(name + '.' + suffix) == 'inactive', '必须先完全停止用户服务和 socket')
    enabled = run('systemctl', 'show', name + '.socket', '--property=UnitFileState', '--value')
    require(enabled == 'disabled' and not exists(Path(config['socket'])), '用户派发仍可能被激活，拒绝登录')


def run_auth(args, config, owner, request):
    name = service_name(args.user_id)
    login = auth_name(args.user_id) + '.service'
    auth_command(request.engine, request.action, config)
    unit_status(login, absent=True)
    interactive = request.action == 'login'
    if interactive:
        require(all(os.isatty(n) for n in range(3)), '请在独占、无录制的终端执行登录，禁止管道或重定向')
    if unit_status(name + '.socket') == 'active':
        verify_socket(name, config, owner)
        stop_worker(name)
    require_paused(name, config)
    io = {} if interactive else dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        result = subprocess.run(auth_unit(args, config, request.engine, request.action),
                                cwd='/', timeout=650, close_fds=True, check=False, **io,
                                env={'PATH': SYSTEM_PATH, 'LANG': 'C.UTF-8', 'TERM': 'dumb'})
    except (KeyboardInterrupt, subprocess.TimeoutExpired):
        # Even if the relay vanishes, RuntimeMaxSec and KillMode terminate the full unit.
        if run('systemctl', 'show', login, '--property=Transient', '--value') == 'yes':
            run('systemctl', 'stop', login)
        raise RuntimeError('独立登录已中断，请核对单元已停止') from None
    require_paused(name, config)
    require(result.returncode == 0, '登录或状态检查未通过，请保持引擎关闭。用户服务未自动恢复。')
    return 'login-completed' if interactive else 'signed-in'


def auth_environment(config, node):
    env = worker_environment(config['account'], config['root'], node)
    # Mirror userEnvironment() in the gateway. The first login can precede worker activation.
    home = env['HOME']
    tmp = home + '/tmp'
    Path(tmp).mkdir(mode=0o700, exist_ok=True)
    st = Path(tmp).lstat()
    require(stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o700 and
            (st.st_uid, st.st_gid) == (config['uid'], config['gid']), '用户临时目录不安全')
    env.update({'USERPROFILE': home, 'TMPDIR': tmp, 'TEMP': tmp, 'TMP': tmp,
                'APPDATA': home + '/AppData/Roaming', 'LOCALAPPDATA': home + '/AppData/Local',
                'TERM': 'dumb', 'NO_COLOR': '1', 'HISTFILE': '/dev/null', 'BROWSER': '/usr/bin/false'})
    return env


def login_guard(user_id, tasks, node, engine, action):
    # Invoked by systemd in the target UID and mount namespace. Verify live kernel
    # settings before passing the independent terminal to the root-maintained CLI.
    config = runtime_check(user_id, tasks, node, auth=True)
    status = Path('/proc/self/status').read_text()
    require(re.search(r'^NoNewPrivs:\s+1$', status, re.M) and
            all(re.search('^' + field + r':\s+0+$', status, re.M)
                for field in ('CapEff', 'CapPrm', 'CapBnd', 'CapAmb')), '独立登录进程权限异常')
    command = auth_command(engine, action, config)
    if action == 'login':
        require(all(os.isatty(n) for n in range(3)), '缺少隔离终端')
        attrs = termios.tcgetattr(0)
        attrs[3] &= ~(termios.ECHO | termios.ECHONL)
        termios.tcsetattr(0, termios.TCSANOW, attrs)
    env = auth_environment(config, node)
    os.chdir('/')  # Do not load project-specific login settings.
    os.execve(command[0], command, env)


def deploy(args, owner, *, auth=None):
    uid = args.user_id
    name = service_name(uid)
    paths = [ETC / 'workers' / (uid + '.json'), ETC / 'guards' / (uid + '.py'),
             UNITS / (name + '.service'), UNITS / (name + '.socket')]
    programs({'cloudcliEntry': args.cloudcli_entry, 'engines': args.engines, **args.bins}, args.node)
    require({'cpu', 'memory', 'pids'} <= set((CGROUP / 'cgroup.controllers').read_text().split()),
            '需要包含 cpu、memory 和 pids 的 cgroup v2')
    registry, config = enroll(args, owner, paths)
    row = registry['users'][uid]
    texts = units(args, config)
    blobs = [json_data(config), Path(__file__).read_bytes(), texts['service'].encode(), texts['socket'].encode()]
    current = []
    for path in paths:
        if exists(path):
            trusted(path, mode=0o644)
            current.append(path.read_bytes())
        else:
            current.append(None)
    existing = 'limits' in row or any(value is not None for value in current)
    settings = {'limits': config['limits'], 'node': args.node, 'tasksMax': args.tasks_max}
    same = current == blobs and all(row.get(k) == value for k, value in settings.items())
    if args.verify or (same and not args.replace):
        require(same, '已安装配置与完整目标参数不符')
        directories(config, False)
        disk_limit(config)
        if auth is not None:
            return run_auth(args, config, owner, auth)
        verify_socket(name, config, owner)
        return 'verified'
    require(not existing or args.replace, '修改现有配置须带 --replace，停机并重设所有引擎和限制')
    if existing:
        for path in paths[2:]:
            if exists(path):
                unit_status(path.name)
        stop_worker(name)
    directories(config, True)
    disk_limit(config, previous=row.get('limits', {}).get('diskMiB'), change=True)
    # Record the verified quota even if a later step fails, so a retry can safely reconcile it.
    for path, blob in zip(paths, blobs):
        write_file(path, blob)
    row.update(settings)
    write_file(REGISTRY, json_data(registry), 0o600)
    run('systemd-analyze', 'verify', '--man=no', str(paths[2]), str(paths[3]))
    run('systemctl', 'daemon-reload')
    for path in paths[2:]:
        unit_status(path.name)
    try:
        run('systemctl', 'enable', '--now', name + '.socket')
        verify_socket(name, config, owner)
    except BaseException:
        stop_worker(name)
        raise
    return 'installed'


def execute(args):
    auth = args if hasattr(args, 'run_auth') else None
    if auth is not None and not auth.run_auth:
        return {'mode': 'auth-plan', 'userId': auth.user_id, 'account': auth.account,
                'engine': auth.engine, 'action': auth.action, 'command': auth_command(auth.engine, auth.action),
                'notice': '未读取主机或凭据。请先在管理端停用用户。--run-auth 会停服，完成后不会自动恢复或授权引擎。'}
    if auth is None and not (args.apply or args.verify):
        return plan(args)
    apply = auth is None and args.apply
    require(sys.platform == 'linux' and os.geteuid() == 0, '应用或核验须在目标 Linux 上由 root 执行')
    owner = controller(args)
    if apply:
        os.umask(0o077)
    root_directory(ETC, 0o755, apply)
    lock = os.open(ETC, READ_DIR)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        trusted(UNITS, directory=True)
        for path, mode in [(REGISTRY.parent, 0o700), (ETC / 'workers', 0o755), (ETC / 'guards', 0o755),
                           (DATA, 0o755), (USERS, 0o711), (SOCKETS, 0o755)]:
            root_directory(path, mode, apply)
        if auth is not None:
            result = deploy(auth_deployment(auth), owner, auth=auth)
            return {'userId': auth.user_id, 'engine': auth.engine, 'status': result,
                    'notice': '用户服务维持停用。请独立核验登录、权限和订阅范围，再按完整配置恢复部署。'}
        return {'userId': args.user_id, 'status': deploy(args, owner),
                'notice': '仅确认部署和 socket。实际 cgroup 于启动前校验，引擎须另行验收。'}
    finally:
        os.close(lock)


def main(argv):
    if len(argv) == 4 and argv[0] == '--check-runtime':
        runtime_check(argv[1], int(argv[2]), argv[3])
        return
    if len(argv) == 6 and argv[0] == '--check-login':
        login_guard(argv[1], int(argv[2]), argv[3], argv[4], argv[5])
        return
    request = auth_options(argv[1:]) if argv[:1] == ['auth'] else options(argv)
    print(json.dumps(execute(request), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (RuntimeError, OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError) as error:
        sys.exit('执行服务检查失败，禁止回退到管理账号。' + str(error))
