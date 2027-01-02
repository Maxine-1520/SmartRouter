"""claudefans 网关安装/更新器。由管理端经 SSH 以 root 运行，可重复执行（幂等）。

管理端在标准输入首行传入 JSON 参数 install_args，随后传入本脚本。参数如下。
  bundle     已上传的网关程序路径（root 可读）
  sha256     网关程序的 SHA-256，校验通过才安装
  version    期望的网关版本，安装后用健康检查核对
  host       客户端访问网关用的公网地址（管理端 SSH 所连的 IP），按它申请证书、写入凭证
  cloudcli   可选 {username, password}：CloudCLI 网页账户。缺省时依次沿用现有配置、部署时自动创建的账户、Safe Code 网关配置

0.18.0 起网关监听 443（HTTPS）和 80（Let's Encrypt 验证 + 跳转），证书由网关自己向 Let's Encrypt 申请并自动续期；
以普通用户运行，由 systemd 授予绑定这两个低端口的权限。

步骤为核验程序与配置、暂停派发、保存恢复资料、安装、核对运行模式与证书。失败时不自动回滚。
已有的 Key、项目归属全部保留。输出最后一行：CF_RESULT:<json> 或 CF_ERROR:<json>。
"""
import fcntl
import hashlib
import ipaddress
import json
import os
import pwd
import re
import shutil
import stat
import tempfile
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

INSTALL_DIR = Path('/opt/claudefans/gateway')
BUNDLE_NAME = 'claudefans-gateway.mjs'
MANIFEST = Path('/etc/claudefans/gateway.json')
PENDING = MANIFEST.with_name('gateway-upgrade-pending.json')
UNIT = Path('/etc/systemd/system/claudefans-gateway.service')
NODE_CANDIDATES = [Path('/opt/claudefans/node/bin/node'), Path('/opt/safe-code/node/bin/node')]
STATE_DIRS = [Path('/var/lib/claudefans'), Path('/var/lib/safe-code')]
CLOUDCLI_UNITS = ['claudefans-cloudcli', 'safe-code-cloudcli']
CLOUDCLI_UNIT = Path('/etc/systemd/system/safe-code-cloudcli.service')
# systemctl set-property 写的设置文件，优先级高于服务单元
CONTROL_DIR = Path('/etc/systemd/system.control')


class InstallError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def log(message):
    print(time.strftime('%H:%M:%S') + ' ' + message, flush=True)


def run(args, check=True, timeout=60, **kw):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout, **kw)
    if check and p.returncode:
        raise InstallError('command_failed', (p.stderr or p.stdout or '命令失败').strip()[-800:])
    return p


def as_user(user, args, **kw):
    entry = pwd.getpwnam(user)
    env = ['env', '-i', 'HOME=' + entry.pw_dir, 'PATH=/usr/bin:/bin', 'LANG=C.UTF-8']
    return run(['runuser', '-u', user, '--'] + env + args, **kw)


def require(test, message, code='invalid_config'):
    if not test:
        raise InstallError(code, message)


def version_tuple(value):
    require(isinstance(value, str) and re.fullmatch(r'(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}', value),
            '网关版本格式异常，拒绝继续。', 'version_invalid')
    return tuple(map(int, value.split('.')))


def parse_record(data, label):
    def invalid_number(_):
        raise ValueError('invalid JSON number')
    def pairs(items):
        value = dict(items)
        require(len(value) == len(items), f'{label} 含有重复字段。')
        return value
    try:
        obj = json.loads(data, object_pairs_hook=pairs, parse_constant=invalid_number)
    except (ValueError, UnicodeError):
        raise InstallError('invalid_config', f'{label} 无法解析，请先修复。') from None
    require(isinstance(obj, dict), f'{label} 须为 JSON 对象。')
    return obj


def directory_fd(path):
    # Walk by descriptor instead of following a link inside a writable home directory.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    require(path.is_absolute() and '..' not in path.parts, '路径必须是规范绝对路径。')
    fd = os.open('/', flags)
    try:
        for component in path.parts[1:]:
            child = os.open(component, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def check_owner(st, uid):
    require(st.st_uid in (0, uid) and not st.st_mode & 0o022, '文件或目录归属异常，或允许其他账号写入。')


def read_file(path, uid=0):
    try:
        parent = directory_fd(path.parent)
        try:
            fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        finally:
            os.close(parent)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, 'rb') as src:
        st = os.fstat(fd)
        check_owner(st, uid)
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, '拒绝读取非普通文件或多重硬链接。')
        return src.read()


def atomic_write(path, data, mode, owner=None):
    path = Path(path)
    if not owner:
        path.parent.mkdir(parents=True, exist_ok=True)
    parent = directory_fd(path.parent)
    temp = '.cf-' + os.urandom(16).hex()
    try:
        check_owner(os.fstat(parent), owner.pw_uid if owner else 0)
        fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, 'wb') as out:
                out.write(data if isinstance(data, bytes) else data.encode())
                out.flush()
                if owner:
                    os.fchown(fd, owner.pw_uid, owner.pw_gid)
                os.fchmod(fd, mode)
                os.fsync(fd)
            os.replace(temp, path.name, src_dir_fd=parent, dst_dir_fd=parent)
            os.fsync(parent)
        except BaseException:
            try:
                os.unlink(temp, dir_fd=parent)
            except FileNotFoundError:
                pass
            raise
    finally:
        os.close(parent)


def validate_config(config):
    require(isinstance(config.get('executionOnly', False), bool), 'executionOnly 必须明确设为布尔值。')
    if config.get('cloudcli') is not None:
        require(isinstance(config['cloudcli'], dict), '共享执行配置无效。')
    if config.get('executionOnly'):
        require(config.get('cloudcli') is None, '独立控制配置不能包含共享登录信息，请由管理员先移除。')
    if 'liveTest' in config:
        v = config['liveTest']
        needed = {'instanceId': '[a-f0-9]{32}', 'authId': '[a-f0-9]{16}', 'projectId': '[A-Za-z0-9_-]{1,2048}'}
        require(isinstance(v, dict) and v.keys() == needed.keys() and
                all(isinstance(v[k], str) and re.fullmatch(pattern, v[k]) for k, pattern in needed.items()),
                'liveTest 必须指定合法的专用实例、测试 Key 与项目。')
    if 'rollback' in config:
        v = config['rollback']
        require(isinstance(v, dict) and all(k in ('historyIndex', 'artifactTransfer') and value is False
                for k, value in v.items()), 'rollback 仅允许将 historyIndex 或 artifactTransfer 设为 false。')
    listening = config.get('listen')
    require(isinstance(listening, dict) and isinstance(listening.get('host'), str) and listening['host'],
            '监听配置无效。')
    for port in (listening.get('port'), config.get('httpPort')):
        require(type(port) is int and 1 <= port <= 65535, '网关端口无效。')
    require(config.get('tls', 'acme') in ('acme', 'static'), '证书配置无效。')
    if config.get('tls') != 'static':
        require(listening['port'] != config.get('httpPort'), 'HTTPS 与 HTTP 端口不能相同。')
    if 'acmeDirectory' in config:
        directory = config['acmeDirectory']
        require(isinstance(directory, str) and directory.startswith('https://') and
                urllib.parse.urlsplit(directory).hostname, 'ACME 目录地址无效。')
    origin = urllib.parse.urlsplit(config['publicOrigin']) if isinstance(config['publicOrigin'], str) else None
    require(origin and not re.search(r'[\x00-\x20\\\x7f]', config['publicOrigin']) and
            origin.scheme == 'https' and origin.hostname and origin.port != 0 and
            not (origin.username or origin.password or origin.path or origin.query or origin.fragment),
            '网关公网地址须为 HTTPS 来源。')
    for key in ('workRoot', 'stateDir'):
        path = config.get(key)
        require(isinstance(path, str) and path.startswith('/') and '..' not in Path(path).parts and
                str(Path(path)) == path and path != '/' and not re.search(r'[\x00-\x1f\x7f]', path),
                f'{key} 必须是规范的绝对目录。')


def compatible(version, config, state, previous=None):
    target = version_tuple(version)
    if previous:
        require(target >= version_tuple(previous), '拒绝直接安装比当前低的版本。请先执行兼容性与恢复核验。', 'downgrade')
    minimum = 0
    if state is not None:
        require(type(state.get('version')) is int and state['version'] == 1 and isinstance(state.get('keys'), list),
                '未知的网关状态版本或 Key 列表，拒绝安装。')
        if 'contextPolicy' in state:
            require(isinstance(state['contextPolicy'], dict) and isinstance(state['contextPolicy'].get('enabled'), bool),
                    '上下文策略无效。')
            minimum = max(minimum, 52)
        if 'directory' in state:
            directory = state['directory']
            require(isinstance(directory, dict) and isinstance(directory.get('users'), list) and
                    all(isinstance(u, dict) for u in directory['users']), '用户目录无效。')
            minimum = max(minimum, 54)
            if any(u.get('account') or u.get('limits') for u in directory['users']):
                minimum = max(minimum, 55)
        if 'retiredAuthIds' in state:
            minimum = max(minimum, 54)
        for key in state['keys']:
            require(isinstance(key, dict) and isinstance(key.get('policy', {}), dict), 'Key 数据无效。')
            policy = key.get('policy', {})
            if 'providers' in key:
                minimum = max(minimum, 31)
            if policy:
                minimum = max(minimum, 40)
            if 'nativeFullAccess' in policy:
                minimum = max(minimum, 42)
            if 'guidanceTemplate' in key or 'sessionTemplates' in key:
                minimum = max(minimum, 43)
            if 'projectSkills' in policy:
                minimum = max(minimum, 49)
            if 'folderRevision' in key or 'folderRevisions' in key:
                minimum = max(minimum, 51)
            if any(name.startswith('artifact') for name in policy):
                minimum = max(minimum, 53)
            if 'userId' in key or 'skillReview' in key or {'publicSkills', 'personalSkills'} & policy.keys():
                minimum = max(minimum, 54)
            if {'pinnedProjects', 'pinRevision', 'pendingTitles'} & key.keys():
                minimum = max(minimum, 57)
            if 'manualOrder' in key:
                minimum = max(minimum, 58)
            if 'executionRevision' in key:
                minimum = max(minimum, 55)
        if 'migration' in state:
            require(config.get('executionOnly') is True, '迁移后的网关必须保持独立控制模式。')
            migration = state['migration']
            require(isinstance(migration, dict) and migration.get('version') == 1 and
                    isinstance(migration.get('users'), dict), '迁移标记版本无效。')
            minimum = max(minimum, 56)
    if config.get('executionOnly'):
        minimum = max(minimum, 55)
    if 'liveTest' in config or 'rollback' in config:
        minimum = max(minimum, 56)
    require(target >= (0, minimum, 0), '现有配置或状态需要网关 0.%d.0 或更高版本。' % minimum,
            'version_incompatible')


def work_account():
    for state in STATE_DIRS:
        try:
            username = json.loads((state / 'account.json').read_text())['username']
            entry = pwd.getpwnam(username)
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if entry.pw_uid != 0:
            return entry
    raise InstallError('work_account_missing', '尚未部署工作用户，请先创建工作用户。')


def find_node():
    for node in NODE_CANDIDATES:
        if node.is_file():
            version = run([str(node), '-v'], check=False).stdout.strip()
            try:
                major = int(version.lstrip('v').split('.')[0])
            except ValueError:
                continue
            if major >= 20:
                return node
    raise InstallError('node_missing', '服务器上没有可用的 Node.js（需要 20 以上）。')


def cloudcli_base():
    for unit in CLOUDCLI_UNITS:
        if run(['systemctl', 'is-active', '--quiet', unit], check=False).returncode == 0:
            env = run(['systemctl', 'show', unit, '-p', 'Environment', '--value'], check=False).stdout
            port = next((item.split('=', 1)[1] for item in env.split() if item.startswith('SERVER_PORT=')), '3001')
            return unit, 'http://127.0.0.1:' + port
    raise InstallError('cloudcli_inactive', 'CloudCLI 没有运行。请先在部署模块中安装或修复 CloudCLI。')


def check_login(base, creds):
    body = json.dumps({'username': creds['username'], 'password': creds['password']}).encode()
    request = urllib.request.Request(base + '/api/auth/login', data=body, headers={'content-type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return bool(json.loads(response.read()).get('token'))
    except Exception:
        return False


def resolve_credentials(base, account, provided, existing):
    """CloudCLI 网页账户：本次填写 > 现有 claudefans 配置 > 部署时自动创建的账户 > Safe Code 网关配置。逐个实际登录验证。"""
    candidates = []
    if provided:
        candidates.append(('本次填写', provided))
    if existing:
        candidates.append(('现有配置', existing))
    # 部署模块安装 CloudCLI 时自动创建的网页账户（SmartRouter 1.11 起；只有 root 可读）
    for state in STATE_DIRS:
        try:
            saved = json.loads((state / 'cloudcli-account.json').read_text())
        except (OSError, ValueError):
            continue
        if isinstance(saved, dict) and saved.get('username') and saved.get('password'):
            candidates.append(('部署时自动创建的账户', {'username': saved['username'], 'password': saved['password']}))
    legacy = Path(account.pw_dir) / '.config/safe-code/cloudcli-gateway.json'
    try:
        q = json.loads(legacy.read_text()).get('desktopQuestions') or {}
        if q.get('username') and q.get('password'):
            candidates.append(('Safe Code 网关配置', {'username': q['username'], 'password': q['password']}))
    except (OSError, ValueError, AttributeError):
        pass
    for source, creds in candidates:
        if check_login(base, creds):
            log('CloudCLI 网页账户验证通过（来源：' + source + '）。')
            return {'username': creds['username'], 'password': creds['password']}
        if source == '本次填写':
            raise InstallError('cloudcli_login_failed', '填写的 CloudCLI 网页账户无法登录，请检查用户名和密码。')
    if needs_setup(base):
        raise InstallError('cloudcli_credentials_required', 'CloudCLI 还没有网页账户。请在部署模块重新运行“安装 CloudCLI”（会自动创建账户），再回来安装网关。')
    raise InstallError('cloudcli_credentials_required', '需要 CloudCLI 网页账户的用户名和密码，网关用它代为操作 CloudCLI。')


def needs_setup(base):
    try:
        with urllib.request.urlopen(base + '/api/auth/status', timeout=10) as response:
            return bool(json.loads(response.read()).get('needsSetup'))
    except Exception:
        return False


HTTPS_PORT = 443
HTTP_PORT = 80


def gateway_status(user, node, bundle, config):
    """经管理通道（本机 Unix 套接字）读取网关状态；网关没起来时返回 None。"""
    p = as_user(user, [str(node), str(bundle), 'admin', '--config', str(config), '{"op":"status"}'], check=False, timeout=40)
    try:
        return json.loads(p.stdout.strip().splitlines()[-1]).get('value')
    except (ValueError, IndexError, AttributeError):
        return None


def health(user, node, bundle, config, expected, settings, timeout=30):
    deadline = time.monotonic() + timeout
    last = ''
    while time.monotonic() < deadline:
        status = gateway_status(user, node, bundle, config)
        if isinstance(status, dict) and status.get('version') == expected:
            if version_tuple(expected) < (0, 56, 0) or (
                    status.get('executionOnly') is settings.get('executionOnly', False)
                    and status.get('rollback') == settings.get('rollback') and status.get('listen') == settings['listen']):
                return True
            last = '运行模式、监听配置或回退开关未生效'
        else:
            last = '版本不符或管理通道没有响应'
        time.sleep(1)
    log('健康检查未通过：' + last)
    return False


def wait_certificate(user, node, bundle, config, timeout=240):
    """等网关向 Let's Encrypt 申请到证书。返回 (成功, 说明)。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        tls = (gateway_status(user, node, bundle, config) or {}).get('tls') or {}
        if tls.get('state') == 'ok':
            return True, tls.get('notAfter', '')
        if tls.get('state') == 'error':
            return False, tls.get('error') or '未知原因'
        time.sleep(2)
    return False, '等待超时'


def unit_text(user, home, node, config, isolated=False):
    return '\n'.join([
        '[Unit]',
        'Description=claudefans gateway',
        'After=network-online.target' if isolated else 'After=network-online.target safe-code-cloudcli.service claudefans-cloudcli.service',
        'Wants=network-online.target',
        '',
        '[Service]',
        'Type=simple',
        'User=' + user,
        'WorkingDirectory=' + home,
        'Environment=HOME=' + home,
        'ExecStart=%s %s serve --config %s' % (node, INSTALL_DIR / BUNDLE_NAME, config),
        # 以普通用户运行，只授予绑定 80/443 这两个低端口的权限
        'AmbientCapabilities=CAP_NET_BIND_SERVICE',
        'CapabilityBoundingSet=CAP_NET_BIND_SERVICE',
        'Restart=always',
        'RestartSec=2',
        'NoNewPrivileges=true',
        'PrivateTmp=true',
        'ProtectSystem=strict',
        'ReadWritePaths=' + home,
        # 不设 MemoryMax：agy 由网关直接启动，它和它跑的命令都算在网关名下，设了上限（原来 768M）长对话会中途被杀。
        # 整机内存不足时只结束被选中的进程（优先 agy，见 agy.ts 的 preferOomKill），不连带停掉网关
        'OOMPolicy=continue',
        '',
        '[Install]',
        'WantedBy=multi-user.target',
        '',
    ])


def relax_memory_limits():
    """网关 0.33.0 起：去掉 CloudCLI 服务的内存硬上限，内存不足时只结束被选中的进程，不再连带停掉整个服务。

    只改部署模块生成的 CloudCLI 单元（Description 为 Safe Code CloudCLI）：MemoryMax 行换成 OOMPolicy=continue，
    结果与部署脚本新版生成的文字一致，以后重新"安装 CloudCLI"不会因文字不同而重启。
    同时删掉手动 systemctl set-property 留下的内存上限（CloudCLI 和网关的）。
    只需 daemon-reload（安装流程随后就会执行），新设置立即作用于正在运行的 CloudCLI，不重启、不中断对话。
    """
    try:
        if CLOUDCLI_UNIT.is_file() and not CLOUDCLI_UNIT.is_symlink():
            text = CLOUDCLI_UNIT.read_text()
            if 'Description=Safe Code CloudCLI\n' in text:
                lines = text.split('\n')
                has_policy = any(l.startswith('OOMPolicy=') for l in lines)
                out = []
                for l in lines:
                    if l.startswith('MemoryMax='):
                        if not has_policy:
                            out.append('OOMPolicy=continue')
                            has_policy = True
                        continue
                    if l == '[Install]' and not has_policy:
                        out.append('OOMPolicy=continue')
                        has_policy = True
                    out.append(l)
                updated = '\n'.join(out)
                if updated != text:
                    atomic_write(CLOUDCLI_UNIT, updated, 0o644)
                    log('CloudCLI 服务已去掉内存硬上限，内存不足时不再连带中断所有对话。')
    except OSError as e:
        log('CloudCLI 服务的内存设置未能更新（%s），不影响网关安装。' % e)
    for unit in ['safe-code-cloudcli', 'claudefans-gateway']:
        drop = CONTROL_DIR / (unit + '.service.d') / '50-MemoryMax.conf'
        try:
            if drop.is_file() and not drop.is_symlink():
                drop.unlink()
                log('已移除 %s 之前手动设置的内存上限。' % unit)
        except OSError as e:
            log('%s 手动设置的内存上限未能移除（%s）。' % (unit, e))


def limit_cpu(unit_name):
    """网关 0.44.0 起：限制 CloudCLI 和网关（AI 及其脚本都在这两个服务里）的 CPU，AI 跑重活时 SSH 仍能登录。

    - CPUQuota：各自最多用全部核的 75%；
    - CPUWeight：CPU 不够分时 CloudCLI 只占默认服务（ssh 等）的一半。
    set-property 立即作用于正在运行的服务，不重启、不中断对话；设置单独存放，重新安装 CloudCLI 不会丢。
    """
    quota = 'CPUQuota=%d%%' % ((os.cpu_count() or 1) * 75)
    for unit, extra in ((unit_name, ['CPUWeight=50']), ('claudefans-gateway', [])):
        try:
            r = run(['systemctl', 'set-property', unit, quota] + extra, check=False)
            error = r.stderr.strip() if r.returncode else ''
        except (OSError, subprocess.SubprocessError) as e:
            error = str(e)
        if error:
            log('%s 的 CPU 上限未能设置（%s），不影响网关安装。' % (unit, error))
        else:
            log('%s 最多使用全部 CPU 的 75%%。' % unit)


def stop_legacy(user):
    """停掉开发阶段在 tmux 里手动运行的网关（同一端口），由 systemd 接管。"""
    if run(['runuser', '-u', user, '--', 'tmux', '-L', 'claudefans', 'has-session'], check=False).returncode == 0:
        log('停止手动运行的旧网关实例…')
        run(['runuser', '-u', user, '--', 'tmux', '-L', 'claudefans', 'kill-server'], check=False)
        time.sleep(1)


def open_firewall(http, https):
    if shutil.which('ufw') and 'Status: active' in run(['ufw', 'status'], check=False).stdout:
        for port in (http, https):
            run(['ufw', 'allow', '%d/tcp' % port], check=False)
        log('已在 UFW 防火墙放行 TCP %d、%d。' % (http, https))


SERVICE = 'claudefans-gateway'


def pause_gateway():
    try:
        run(['systemctl', 'disable', '--now', SERVICE])
    except (InstallError, subprocess.TimeoutExpired):
        # A failed disable operation must not suppress an independent stop attempt.
        run(['systemctl', 'stop', SERVICE])
        run(['systemctl', 'disable', SERVICE])
    active = run(['systemctl', 'show', SERVICE, '--property=ActiveState', '--value']).stdout.strip()
    require(active in ('inactive', 'failed'), '未确认网关停止，请立即检查服务。', 'stop_failed')


def version_of(user, node, executable):
    result = as_user(user, [str(node), str(executable), 'version'], check=False)
    require(not result.returncode, '无法读取程序实际版本。', 'version_invalid')
    version = result.stdout.strip()
    version_tuple(version)
    return version


def install(options):
    require(os.geteuid() == 0, '安装网关需要 root 或免密 sudo。', 'root_required')
    bundle = Path(options['bundle'])
    data = read_file(bundle)
    if re.fullmatch('/tmp/claudefans-gateway-upload-[a-f0-9]{32}[.]mjs', str(bundle)):
        bundle.unlink(missing_ok=True)
    require(data and hashlib.sha256(data).hexdigest() == options['sha256'],
            '网关程序上传不完整（校验和不符），请重试。', 'bundle_corrupt')
    version = options['version']
    version_tuple(version)
    host = str(options['host'])
    require(ipaddress.ip_address(host).version == 4, '网关地址必须是 IPv4。', 'invalid_argument')
    INSTALL_DIR.mkdir(parents=True, exist_ok=True)
    lock = directory_fd(INSTALL_DIR)
    try:
        check_owner(os.fstat(lock), 0)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InstallError('gateway_busy', '已有网关安装正在进行。') from None
        os.fchmod(lock, 0o755)
        require(read_file(PENDING) is None, '上一轮安装尚未核验。请按升级手册检查恢复记录。', 'recovery_pending')
        return install_locked(options, host, version, data)
    finally:
        os.close(lock)


def install_locked(options, host, version, data):
    account = work_account()
    user, home, uid = account.pw_name, account.pw_dir, account.pw_uid
    node = find_node()
    config_path = Path(home) / '.config/claudefans-gateway/config.json'
    target = INSTALL_DIR / BUNDLE_NAME
    previous = read_file(target)
    old_unit = read_file(UNIT)
    old_manifest = read_file(MANIFEST)
    old_config = read_file(config_path, uid)
    manifest = parse_record(old_manifest, '安装清单') if old_manifest is not None else {}
    if old_manifest is not None:
        version_tuple(manifest.get('version'))
        require(manifest.get('user') == user and manifest.get('config') == str(config_path)
                and manifest.get('bundle') == str(target) and isinstance(manifest.get('executionOnly', False), bool),
                '既有清单的安装路径、模式或工作账号不匹配。')
        require(previous and old_unit and old_config, '既有安装不完整，请先核对程序、单元与配置备份。')
    require(old_config is not None or (previous is None and old_unit is None), '已有网关缺少配置，请先人工核对。')
    existing = parse_record(old_config, '网关配置') if old_config is not None else {}
    config = {'listen': {'host': '0.0.0.0', 'port': HTTPS_PORT}, 'httpPort': HTTP_PORT,
              'stateDir': str(Path(home) / '.local/state/claudefans-gateway'),
              'workRoot': str(Path(home) / 'claudefans-projects'), 'publicOrigin': 'https://' + host, **existing}
    validate_config(config)
    isolated = config.get('executionOnly', False)
    require(options.get('expectedExecutionOnly', isolated) is isolated, '执行模式在检查后发生了变化，请重新检查。')
    require(not manifest.get('executionOnly') or isolated, '独立控制模式不能通过重新安装切回共享执行。')
    require(not isolated or options.get('cloudcli') is None, '独立控制模式不接受共享登录信息。')
    state_path = Path(config['stateDir']) / 'state.json'

    def read_state():
        require(read_file(state_path.parent / '.migration.json', uid) is None,
                '离线迁移尚未完成，请先核对迁移记录。', 'recovery_pending')
        if version_tuple(version) < (0, 58, 0):
            require(read_file(state_path.parent / 'tasks.json', uid) is None,
                    '已有后台任务记录，需要网关 0.58.0 或更高版本。', 'version_incompatible')
        saved = read_file(state_path, uid)
        state = parse_record(saved, '网关状态') if saved is not None else None
        compatible(version, config, state, manifest.get('version'))
        return saved

    read_state()
    if previous is not None:
        compatible(version, config, None, version_of(user, node, target))
    candidate = INSTALL_DIR / ('.candidate-' + os.urandom(12).hex() + '.mjs')
    atomic_write(candidate, data, 0o644)
    try:
        require(version_of(user, node, candidate) == version, '上传程序版本与声明不一致。', 'version_invalid')
    finally:
        candidate.unlink(missing_ok=True)
    if isolated and not old_unit:
        legacy = run(['pgrep', '-f', 'claudefans-gateway.mjs serve'], check=False)
        require(legacy.returncode == 1, '请先确认旧手动网关已排空并停止，再安装独立控制网关。')
    activity = run(['systemctl', 'is-active', '--quiet', SERVICE], check=False).returncode if old_unit else 3
    require(activity in (0, 3), '无法确认旧服务运行状态，未进行安装。', 'gateway_busy')
    if activity == 0:
        status = gateway_status(user, node, target, config_path)
        require(isinstance(status, dict) and status.get('active') == status.get('queued') == 0,
                '网关仍有运行或排队任务，或状态无法确认。请先停派并排空。', 'gateway_busy')
        require(not status.get('executionOnly') or isolated, '正在运行的独立控制网关不得切回共享模式。')
        if status.get('version'):
            compatible(version, config, None, status['version'])
    if isolated:
        log('独立控制模式，跳过共享执行和登录检查。')
    else:
        unit_name, base = cloudcli_base()
        creds = resolve_credentials(base, account, options.get('cloudcli'), existing.get('cloudcli'))
        config['cloudcli'] = {'baseUrl': base, **creds}

    # A private, per-attempt snapshot. Never swap a previous bundle underneath newer state.
    backup = Path(tempfile.mkdtemp(prefix='.recovery-', dir=INSTALL_DIR))
    for name, content in [(BUNDLE_NAME, previous), ('gateway.service', old_unit),
                          ('gateway.json', old_manifest), ('config.json', old_config)]:
        if content is not None:
            atomic_write(backup / name, content, 0o600)
    receipt = {'from': manifest.get('version'), 'to': version, 'executionOnly': isolated,
               'backup': str(backup), 'stateDir': config['stateDir'], 'config': str(config_path),
               'candidateSha256': options['sha256'], 'startedAt': int(time.time())}
    atomic_write(backup / 'upgrade.json', json.dumps(receipt, indent=2), 0o600)
    atomic_write(PENDING, json.dumps(receipt, indent=2), 0o600)
    try:
        if old_unit:
            pause_gateway()
        if not isolated:
            stop_legacy(user)
        require(read_file(config_path, uid) == old_config, '升级期间配置已变化，未覆盖现有文件。')
        saved = read_state()  # Re-check the final state after the last old writer stopped.
        if saved is not None:
            atomic_write(backup / 'state.json', saved, 0o600)
        for folder in (config_path.parent, Path(config['stateDir']), Path(config['workRoot'])):
            as_user(user, ['mkdir', '-p', str(folder)])
        atomic_write(target, data, 0o644)
        atomic_write(config_path, json.dumps(config, indent=2, ensure_ascii=False), 0o600, account)
        as_user(user, [str(node), str(target), 'init', '--config', str(config_path)])
        if not isolated:
            relax_memory_limits()
        atomic_write(UNIT, unit_text(user, home, node, config_path, isolated), 0o644)
        run(['systemctl', 'daemon-reload'])
        run(['systemctl', 'start', SERVICE])
        if config.get('tls') != 'static' and config['listen']['host'] not in ('localhost', '127.0.0.1', '::1'):
            open_firewall(config['httpPort'], config['listen']['port'])
        require(health(user, node, target, config_path, version, config), '网关版本、模式或管理通道未通过核验。', 'health_failed')
        if not isolated:
            limit_cpu(unit_name)
        ok, _ = wait_certificate(user, node, target, config_path)
        require(ok, '证书检查失败，请核对证书配置和防火墙。', 'cert_failed')
        require(read_file(config_path, uid) == json.dumps(config, indent=2, ensure_ascii=False).encode(),
                '安装过程中配置已变更，请核对最新配置。')
        read_state()
        installed = {'version': version, 'user': user, 'home': home, 'node': str(node), 'bundle': str(target),
                     'config': str(config_path), 'port': config['listen']['port'], 'origin': config['publicOrigin'],
                     'installedAt': int(time.time()), 'executionOnly': isolated}
        run(['systemctl', 'enable', SERVICE])
        atomic_write(MANIFEST, json.dumps(installed, indent=2), 0o644)
        PENDING.unlink()
    except BaseException as error:
        try:
            if UNIT.exists():
                pause_gateway()
            stopped = '网关已停止派发。'
        except Exception:
            stopped = '无法确认网关已停，请立即手动停止并核验。'
        reason = str(error) if isinstance(error, InstallError) and error.code != 'command_failed' else '安装步骤失败。'
        raise InstallError(getattr(error, 'code', 'upgrade_failed'),
                           f'{stopped}{reason}未自动回滚。请核对恢复目录 {backup}') from None
    log('网关已运行，恢复资料仅保存在服务器 root 专用目录。')
    return installed


if __name__ == '__main__':
    try:
        result = install(json.loads(globals()['install_args']))
        print('CF_RESULT:' + json.dumps(result, ensure_ascii=False), flush=True)
    except InstallError as error:
        print('CF_ERROR:' + json.dumps({'code': error.code, 'message': str(error)}, ensure_ascii=False), flush=True)
        sys.exit(1)
    except Exception as error:  # 意外错误也给出结构化结果，避免管理端只看到退出码
        print('CF_ERROR:' + json.dumps({'code': 'unexpected', 'message': '安装器未完成，请在服务器核对文件权限及恢复记录。' + type(error).__name__}, ensure_ascii=False), flush=True)
        sys.exit(1)
