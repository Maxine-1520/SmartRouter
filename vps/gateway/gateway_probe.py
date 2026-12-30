"""网关安装状态与执行模式。仅反馈公开清单字段，配置文件本身不传出服务器。"""
import json
import os
import pwd
import stat
import subprocess
from pathlib import Path

MANIFEST = Path('/etc/claudefans/gateway.json')
PENDING = MANIFEST.with_name('gateway-upgrade-pending.json')
STATE_DIRS = [Path('/var/lib/claudefans'), Path('/var/lib/safe-code')]


def sh(args):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None


def active(unit):
    r = sh(['systemctl', 'is-active', unit])
    return bool(r) and r.stdout.strip() == 'active'


def record(path):
    if not os.path.lexists(path):
        return None
    if path.resolve() != path or not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError()
    def unique(items):
        obj = dict(items)
        if len(obj) != len(items):
            raise ValueError()
        return obj
    with path.open('rb') as stream:
        data = json.load(stream, object_pairs_hook=unique)
    if not isinstance(data, dict):
        raise ValueError()
    return data


def account():
    for state in STATE_DIRS:
        try:
            ref = record(state / 'account.json')
            if ref:
                user = pwd.getpwnam(ref['username'])
                if user.pw_uid:
                    return user
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return None


def probe():
    result = {'installed': False, 'active': False, 'legacy': False, 'cloudcli': False, 'executionOnly': False}
    if os.path.lexists(PENDING):
        return {**result, 'blocked': '上次网关更新未完成。请按升级手册核对服务器上的恢复记录。'}
    try:
        manifest = record(MANIFEST)
        user = account()
        if manifest is not None:
            result['installed'] = True
            if not user:
                user = pwd.getpwnam(manifest['user'])
            fields = ('version', 'user', 'home', 'node', 'bundle', 'config', 'port', 'origin', 'installedAt')
            result['manifest'] = {name: manifest[name] for name in fields}
            if (not user.pw_uid or user.pw_name != manifest['user'] or not isinstance(manifest['version'], str)
                    or not isinstance(manifest.get('executionOnly', False), bool)):
                raise ValueError()
        if user:
            path = Path(user.pw_dir) / '.config/claudefans-gateway/config.json'
            config = record(path)
            mode = (config or {}).get('executionOnly', False)
            if not isinstance(mode, bool) or (mode and config.get('cloudcli') is not None):
                raise ValueError()
            result['executionOnly'] = mode
            state_dir = Path((config or {}).get('stateDir', Path(user.pw_dir) / '.local/state/claudefans-gateway'))
            if not state_dir.is_absolute():
                raise ValueError()
            if os.path.lexists(state_dir / '.migration.json'):
                return {**result, 'blocked': '离线迁移尚未完成，请先核对迁移记录。'}
            if manifest is not None:
                if config is None or manifest['config'] != str(path) or (manifest.get('executionOnly') and not mode):
                    raise ValueError()
                result['manifest']['executionOnly'] = manifest.get('executionOnly', False)
        if manifest is not None:
            result['active'] = active('claudefans-gateway')
        else:
            r = sh(['pgrep', '-f', 'claudefans-gateway.mjs serve'])
            result['legacy'] = bool(r) and bool(r.stdout.strip())
            if result['legacy'] and result['executionOnly']:
                return {**result, 'blocked': '检测到旧手动实例，请先排空并停止，再安装独立控制网关。'}
        if not result['executionOnly']:
            result['cloudcli'] = active('safe-code-cloudcli') or active('claudefans-cloudcli')
    except (OSError, ValueError, TypeError, KeyError, RuntimeError):
        result.pop('manifest', None)
        result['blocked'] = '网关配置、工作账户或安装清单异常，请先在服务器核对。'
    return result


if __name__ == '__main__':
    print(json.dumps(probe()))
