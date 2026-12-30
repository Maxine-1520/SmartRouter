"""Linux-only offline tests. Every system command, account and kernel quota is fake."""
import importlib.util
import json
import io
import os
import stat
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as Entry
from unittest.mock import mock_open, patch

source = Path(__file__).resolve().parents[1] / 'vps/gateway/execution_service.py'
spec = importlib.util.spec_from_file_location('execution_service', source)
svc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(svc)

ID = '0123456789abcdef'
ARGS = ['--user-id', ID, '--account', 'sr_a', '--gateway-user', 'workspace']
LIMITS = ['--cpu-percent', '125', '--memory-mib', '256', '--disk-mib', '512', '--tasks-max', '200']
ENGINE = ['--verified-engine', 'native', '--codex-bin', '/opt/llm/codex.js']
SDK = '/opt/safe-code/cloudcli/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex'
OWNER = {'account': 'workspace', 'uid': 1000, 'gid': 1000}


class Offline(unittest.TestCase):
    def setUp(self):
        self.patch(svc.subprocess, 'run', side_effect=AssertionError('真实系统命令被禁止'))
        self.patch(svc.ctypes, 'CDLL', side_effect=AssertionError('真实配额调用被禁止'))
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.temp = Path(folder.name)

    def patch(self, obj, name, *args, **kwargs):
        item = patch.object(obj, name, *args, **kwargs)
        self.addCleanup(item.stop)
        return item.start()


class InputsAndUnits(Offline):
    def test_default_plan_has_no_inventory_or_mutations(self):
        self.patch(svc, 'controller', side_effect=AssertionError)
        self.patch(svc, 'write_file', side_effect=AssertionError)
        self.patch(svc, 'root_directory', side_effect=AssertionError)
        plan = svc.execute(svc.options(ARGS))
        self.assertEqual(plan['mode'], 'plan')
        self.assertEqual(plan['engines'], [])
        self.assertEqual(plan['limits'], {})
        self.assertEqual(plan['root'], '/srv/smartrouter/users/' + ID)

    def test_legacy_view_only_binds_the_selected_account_project_root(self):
        args = svc.options(ARGS + ['--preserve-legacy-path'])
        config = svc.worker_config(args, Entry(pw_uid=58001, pw_gid=58001), 58003)
        alias = '/home/workspace/claudefans-projects'
        self.assertEqual(svc.plan(args)['legacyWorkRoot'], alias)
        self.assertEqual(config['legacyWorkRoot'], alias)
        unit = svc.units(args, config)['service']
        self.assertNotIn('ProtectHome=', unit)
        self.assertIn('TemporaryFileSystem=/home:ro,mode=0755,nodev,nosuid', unit)
        self.assertIn('InaccessiblePaths=-/root -/run/user', unit)
        self.assertIn('BindPaths=' + config['root'] + '/projects:' + alias + ':norbind', unit)
        self.assertIn('ReadWritePaths=' + alias, unit)
        self.assertNotIn('BindPaths=/home/', unit)
        self.assertNotIn('legacyWorkRoot', svc.plan(svc.options(ARGS)))
        for invalid in ['/home/other/claudefans-projects', '/srv/other', alias + '/../.config']:
            with self.assertRaises(RuntimeError):
                svc.units(args, {**config, 'legacyWorkRoot': invalid})

    def test_invalid_options(self):
        for extra in (['--user-id', '../destination'], ['--account', 'workspace'], ['--account', 'root'],
                      ['--account', 'sr-shared'], ['--gateway-user', 'a\nUser=root'], ['--cpu-percent', '0'],
                      ['--memory-mib', '63'], ['--disk-mib', '16777217'], ['--tasks-max', '-1'],
                      ['--verified-engine', 'claude'], ['--verified-engine', 'codex'],
                      ['--node', '/home/admin/node'], ['--node', '/opt/%i/node'],
                      ['--node', '/opt/../opt/node'], ['--cloudcli-entry', '/opt/app\nExecStart=/bin/sh']):
            with self.subTest(extra=extra), self.assertRaises(RuntimeError):
                svc.options(ARGS + extra)

    def test_exact_gateway_contract_and_unit_isolation(self):
        args = svc.options(ARGS + LIMITS + ['--verified-engine', 'native', '--verified-engine', 'codex', '--codex-bin', SDK])
        config = svc.worker_config(args, Entry(pw_uid=303, pw_gid=304), 305)
        self.assertEqual(config, {'version': 1, 'userId': ID, 'account': 'sr_a', 'uid': 303, 'gid': 304,
                         'sharedGid': 305, 'root': '/srv/smartrouter/users/' + ID,
                         'socket': '/run/smartrouter/' + ID + '.sock', 'limits': {
                             'cpuPercent': 125, 'memoryMiB': 256, 'diskMiB': 512},
                         'engines': ['codex', 'native'], 'codexBin': SDK,
                         'cloudcliEntry': svc.CLOUDCLI})
        units = svc.units(args, config)
        socket, service = units['socket'], units['service']
        for line in ('ListenStream=' + config['socket'], 'SocketUser=workspace', 'SocketMode=0600',
                     'DirectoryMode=0755', 'Accept=no', 'RemoveOnStop=yes'):
            self.assertIn(line, socket.splitlines())
        self.assertEqual(socket.count('ListenStream='), 1)
        for line in ('KillMode=control-group', 'SendSIGKILL=yes', 'User=sr_a', 'Group=sr_a',
                     'SupplementaryGroups=sr-shared', 'UMask=0077', 'CapabilityBoundingSet=',
                     'AmbientCapabilities=', 'NoNewPrivileges=yes', 'ProtectSystem=strict',
                     'ProtectHome=yes', 'ReadWritePaths=' + config['root'], 'CPUQuota=125%',
                     'MemoryMax=256M', 'MemorySwapMax=0', 'TasksMax=200', 'PrivateDevices=yes',
                     'LimitCORE=0', 'Restart=no'):
            self.assertIn(line, service.splitlines())
        for fragment in ('TemporaryFileSystem=/srv/smartrouter/users:ro', 'BindPaths=' + config['root'],
                         'BindPaths=' + config['root'] + '/tmp:/tmp:norbind', 'ReadWritePaths=/tmp',
                         'InaccessiblePaths=-/var/tmp -/dev/shm -/run/smartrouter',
                         'ExecStartPre=/usr/bin/env -i /usr/bin/python3 -ISB ', '--check-runtime ' + ID,
                         'ExecStart=/usr/bin/env -i HOME=' + config['root'] + '/home ',
                         'TMPDIR=' + config['root'] + '/tmp', 'CODEX_HOME=' + config['root'] + '/home/.codex',
                         svc.NODE + ' ' + svc.GATEWAY + ' worker --config /etc/smartrouter/workers/' + ID + '.json'):
            self.assertIn(fragment, service)
        for forbidden in ('workspace', 'SSH_AUTH_SOCK', 'NODE_OPTIONS', 'EnvironmentFile=', 'PassEnvironment=',
                          'CAP_NET_', 'ExecStartPre=+', '/root/', '/home/admin'):
            self.assertNotIn(forbidden, service)

    def test_compatibility_codex_requires_real_sdk_native_binary(self):
        for path in ['/opt/bin/codex.js', '/opt/bin/codex.mjs', '/opt/bin/codex.cjs', '/opt/bin/codex',
                     SDK.replace('x86_64', 'aarch64'), SDK.replace('/bin/', '/other/')]:
            self.assertEqual(svc.options(ARGS + ['--verified-engine', 'native', '--codex-bin', path]).bins['codexBin'], path)
            with self.assertRaisesRegex(RuntimeError, 'SDK'):
                svc.options(ARGS + ['--verified-engine', 'codex', '--codex-bin', path])
        arm = SDK.replace('x64/', 'arm64/').replace('x86_64', 'aarch64')
        self.assertEqual(svc.options(ARGS + ['--verified-engine', 'codex', '--codex-bin', arm]).bins['codexBin'], arm)

    def test_untrusted_path_component_or_hardlink(self):
        for mode, uid, count in ((stat.S_IFLNK | 0o755, 0, 1), (stat.S_IFDIR | 0o775, 0, 1),
                                 (stat.S_IFDIR | 0o755, 3000, 1), (stat.S_IFREG | 0o755, 0, 2)):
            def lstat(path):
                if str(path) == '/opt/node':
                    return Entry(st_uid=uid, st_mode=mode, st_nlink=count)
                return Entry(st_uid=0, st_mode=stat.S_IFDIR | 0o755, st_nlink=1)
            with patch.object(Path, 'lstat', lstat), self.assertRaises(RuntimeError):
                svc.trusted(Path('/opt/node'), access=5)

    def test_private_directory_rejects_links_and_unknown_owners(self):
        read = self.patch(svc.os, 'open', side_effect=OSError('link'))
        chown = self.patch(svc.os, 'fchown')
        with self.assertRaises(OSError):
            svc.private_dir(10, 'home', 777, 333, False)
        read.assert_called_once_with('home', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=10)
        chown.assert_not_called()
        read.side_effect, read.return_value = None, 42
        self.patch(svc.os, 'fstat', return_value=Entry(st_uid=0, st_gid=0, st_mode=0o700))
        self.patch(svc.os, 'close')
        with self.assertRaises(RuntimeError):
            svc.private_dir(10, 'home', 777, 333, False)
        chown.assert_not_called()

    def test_default_acl_no_other_or_named_access(self):
        self.assertEqual(svc.default_acl(0).hex(), '02000000' '01000700ffffffff' '04000000ffffffff' '20000000ffffffff')
        self.assertEqual(svc.default_acl(5)[14:16], b'\x05\x00')
        self.patch(svc.os, 'open', return_value=39)
        self.patch(svc.os, 'fstat', return_value=Entry(st_uid=22, st_gid=23, st_mode=0o700))
        self.patch(svc.os, 'listxattr', return_value=[])
        self.patch(svc.os, 'close')
        self.patch(svc.os, 'getxattr', return_value=svc.default_acl(5))
        with self.assertRaises(RuntimeError):
            svc.private_dir(10, 'home', 22, 23, False)


class Login(Offline):
    def request(self, engine='codex', action='login', *extra):
        return svc.auth_options(ARGS + ['--engine', engine, '--action', action, *extra])

    def test_auth_plan_is_pure_and_only_official_verbs_are_available(self):
        self.patch(svc, 'trusted', side_effect=AssertionError)
        self.patch(svc, 'controller', side_effect=AssertionError)
        self.patch(svc.os, 'getuid', side_effect=AssertionError)
        for engine, login, status in [('native', 'codex login --device-auth', 'codex login status'),
                                      ('codex', 'codex login --device-auth', 'codex login status'),
                                      ('claude', 'claude auth login', 'claude auth status --text'),
                                      ('agy', 'agy login --no-browser', 'agy login --status')]:
            for verb, command in [('login', login), ('status', status)]:
                result = svc.execute(self.request(engine, verb))
                self.assertEqual(result['mode'], 'auth-plan')
                self.assertEqual(result['command'], command.split())
                self.assertNotIn('Bin', str(result))
        with patch('sys.stderr', new=io.StringIO()):
            for extra in (['--apply'], ['--node', '/usr/bin/sh'], ['--engine', 'shell'], ['--action', 'logout'],
                          ['--run'], ['--with-api-key'], ['--verified-engine', 'native'], ['--', '-c', 'exit']):
                with self.assertRaises(SystemExit):
                    self.request('native', 'login', *extra)

    def test_independent_login_uses_only_trusted_binaries(self):
        self.patch(svc, 'trusted')
        with patch('builtins.open', mock_open(read_data=b'\x7fELF')):
            self.assertEqual(svc.auth_command('codex', 'login', {'codexBin': SDK}), [SDK, 'login', '--device-auth'])
            self.assertEqual(svc.auth_command('native', 'status', {'codexBin': '/opt/bin/codex'}),
                             ['/opt/bin/codex', 'login', 'status'])
        with patch('builtins.open', mock_open(read_data=b'#!/bin/sh')), self.assertRaisesRegex(RuntimeError, '原生'):
            svc.programs({'cloudcliEntry': svc.CLOUDCLI, 'codexBin': SDK, 'engines': ['codex']}, svc.NODE)
        for invalid in (None, '/opt/cli/codex.js', '/usr/bin/bash', '/home/workspace/codex', '/opt/a/../codex'):
            with self.assertRaises(RuntimeError):
                svc.auth_command('native', 'login', {'codexBin': invalid})
        with patch('builtins.open', mock_open(read_data=b'#!/bin/sh')), self.assertRaisesRegex(RuntimeError, '原生'):
            svc.auth_command('agy', 'login', {'agyBin': '/opt/bin/agy'})
        with self.assertRaises(RuntimeError):
            svc.auth_command('native', 'shell')

    def test_transient_unit_inherits_full_isolation_and_never_takes_client_arguments(self):
        args = svc.options(ARGS + LIMITS + ['--codex-bin', SDK])
        config = svc.worker_config(args, Entry(pw_uid=22, pw_gid=23), 24)
        login = svc.auth_unit(args, config, 'native', 'login')
        status = svc.auth_unit(args, config, 'native', 'status')
        self.assertEqual(login[:4], ['/usr/bin/systemd-run', '--quiet', '--wait', '--collect'])
        self.assertIn('--pty', login)
        self.assertNotIn('--pty', status)
        self.assertNotIn('--pipe', login)
        self.assertIn('--property=StandardOutput=null', status)
        self.assertIn('--property=StandardError=null', status)
        self.assertIn('--property=RuntimeMaxSec=600s', login)
        for item in svc.isolation(args, config):
            self.assertIn('--property=' + item, login)
            self.assertIn('--property=' + item, status)
            self.assertIn(item, svc.units(args, config)['service'].splitlines())
        name = svc.service_name(ID)
        self.assertIn('--property=Conflicts=' + name + '.socket ' + name + '.service', login)
        self.assertEqual(login[login.index('--') + 1:], ['/usr/bin/env', '-i', '/usr/bin/python3', '-ISB',
                         '/etc/smartrouter/guards/' + ID + '.py', '--check-login', ID, '200', svc.NODE, 'native', 'login'])
        for arg in ('--shell', '--scope', 'journal', 'SSH_AUTH_SOCK', 'NODE_OPTIONS', 'workspace', SDK):
            self.assertNotIn(arg, str(login))

    def test_unprivileged_login_guard_drops_environment_and_enforces_runtime_checks(self):
        args = svc.options(ARGS + LIMITS + ['--codex-bin', SDK])
        cfg = svc.worker_config(args, Entry(pw_uid=300, pw_gid=301), 302)
        runtime = self.patch(svc, 'runtime_check', return_value=cfg)
        self.patch(svc, 'trusted')
        self.patch(svc.os, 'chdir')
        self.patch(Path, 'mkdir')
        self.patch(Path, 'lstat', return_value=Entry(st_uid=300, st_gid=301, st_mode=stat.S_IFDIR | 0o700))
        self.patch(svc.os, 'isatty', return_value=True)
        self.patch(svc.termios, 'tcgetattr', return_value=[0, 0, 0, 0xffff])
        attrs = self.patch(svc.termios, 'tcsetattr')
        execute = self.patch(svc.os, 'execve')
        status = self.patch(Path, 'read_text', return_value='NoNewPrivs:\t1\nCapEff:\t00\nCapPrm:\t00\nCapBnd:\t00\nCapAmb:\t00')
        with (patch.dict(os.environ, {'HOME': '/home/admin', 'TEST_PRIVATE_ENV': 'forbidden'}),
             patch('builtins.open', mock_open(read_data=b'\x7fELF'))):
            svc.login_guard(ID, 200, svc.NODE, 'codex', 'login')
        runtime.assert_called_once_with(ID, 200, svc.NODE, auth=True)
        self.assertFalse(attrs.call_args.args[2][3] & (svc.termios.ECHO | svc.termios.ECHONL))
        binary, argv, env = execute.call_args.args
        self.assertEqual(binary, SDK)
        self.assertEqual(argv, [SDK, 'login', '--device-auth'])
        self.assertEqual(env['HOME'], cfg['root'] + '/home')
        self.assertEqual(env['CODEX_HOME'], cfg['root'] + '/home/.codex')
        self.assertEqual(env['HISTFILE'], '/dev/null')
        self.assertEqual(env['TMPDIR'], cfg['root'] + '/home/tmp')
        self.assertEqual(env['XDG_RUNTIME_DIR'], cfg['root'] + '/tmp')
        self.assertNotIn('TEST_PRIVATE_ENV', env)
        self.assertNotIn('/home/admin', str(env))
        status.return_value = 'NoNewPrivs:\t0'
        with self.assertRaisesRegex(RuntimeError, '权限'):
            svc.login_guard(ID, 200, svc.NODE, 'codex', 'login')
        self.assertEqual(execute.call_count, 1)


class Resources(Offline):
    def test_runtime_guard_rejects_wrong_uid_or_cgroup_before_execution(self):
        args = svc.options(ARGS + LIMITS)
        config = svc.worker_config(args, Entry(pw_uid=33, pw_gid=44), 55)
        self.patch(svc, 'trusted')
        self.patch(svc, 'directories')
        self.patch(svc, 'programs')
        self.patch(svc.os, 'getresuid', return_value=(33,) * 3)
        self.patch(svc.os, 'getresgid', return_value=(44,) * 3)
        groups = self.patch(svc.os, 'getgroups', return_value=[44, 55])
        self.patch(Path, 'read_bytes', return_value=svc.json_data(config))
        cg = self.patch(Path, 'read_text', return_value='0::/system.slice/' + svc.service_name(ID) + '.service\n')
        check = self.patch(svc, 'cgroup_limits')
        disk = self.patch(svc, 'disk_limit')
        svc.runtime_check(ID, 200, svc.NODE)
        check.assert_called_once_with(svc.CGROUP / 'system.slice' / (svc.service_name(ID) + '.service'),
                                      args.limits, 200)
        disk.assert_called_once_with(config)
        groups.return_value = [44, 55, 27]
        with self.assertRaises(RuntimeError):
            svc.runtime_check(ID, 200, svc.NODE)
        groups.return_value = [44, 55]
        cg.return_value = '0::/system.slice/claudefans-gateway.service'
        with self.assertRaises(RuntimeError):
            svc.runtime_check(ID, 200, svc.NODE)
        self.assertEqual(check.call_count, 1)

    def test_cgroup_effective_values(self):
        values = {'cpu.max': '125000 100000', 'memory.max': str(256 * 1024**2),
                  'memory.swap.max': '0', 'pids.max': '200'}
        limits = svc.options(ARGS + LIMITS).limits
        for key, value in values.items():
            (self.temp / key).write_text(value)
        svc.cgroup_limits(self.temp, limits, 200)
        for key, actual in values.items():
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                (self.temp / key).write_text('max 100000' if key == 'cpu.max' else 'max')
                svc.cgroup_limits(self.temp, limits, 200)
            (self.temp / key).write_text(actual)

    def test_user_quota_requires_known_enforcing_mount(self):
        mount = '80 40 8:1 / / rw - ext4 /dev/sda1 rw,usrquota'
        device = os.makedev(8, 1)
        svc.quota_mount(device, mount)
        for wrong in ('usrquota_disabled', 'grpquota', 'quota', 'noquota'):
            with self.assertRaises(RuntimeError):
                svc.quota_mount(device, mount.replace('usrquota', wrong))
        with self.assertRaises(RuntimeError):
            svc.quota_mount(device, mount.replace('ext4', 'xfs'))
        with self.assertRaises(RuntimeError):
            svc.quota_mount(os.makedev(8, 2), mount)

    def test_disk_quota_readback_and_intentional_removal(self):
        config = {'uid': 42, 'root': str(self.temp), 'limits': {'diskMiB': 256}}
        self.patch(svc, 'quota_mount')
        self.patch(Path, 'read_text', return_value='mock mount')
        quota = self.patch(svc, 'quota')
        before = svc.Dqblk(hard=512 * 1024, valid=63)
        after = svc.Dqblk(hard=256 * 1024, valid=63)
        quota.side_effect = [before, None, after]
        svc.disk_limit(config, previous=512, change=True)
        self.assertEqual(quota.call_args_list[1].args[1:], (42, 256 * 1024))
        quota.side_effect = [before, None, before]
        with self.assertRaisesRegex(RuntimeError, '回读'):
            svc.disk_limit(config, previous=512, change=True)
        for issue in (svc.Dqblk(hard=14, valid=63), svc.Dqblk(space=300 * 1024**2, valid=63),
                      svc.Dqblk(soft=256, valid=63), svc.Dqblk(valid=0)):
            quota.reset_mock()
            quota.side_effect = [issue]
            with self.assertRaises(RuntimeError):
                svc.disk_limit(config, change=True)
            self.assertEqual(quota.call_count, 1)
        config['limits'] = {}
        quota.side_effect = [after, None, svc.Dqblk(valid=63)]
        svc.disk_limit(config, previous=256, change=True)
        self.assertEqual(quota.call_args_list[-2].args[1:], (42, 0))


class Deployment(Offline):
    def setUp(self):
        super().setUp()
        for key, value in {'ETC': 'etc', 'REGISTRY': 'etc/deployment/registry.json',
                           'UNITS': 'units', 'SOCKETS': 'run', 'DATA': 'data',
                           'USERS': 'data/users', 'CGROUP': 'cgroups'}.items():
            self.patch(svc, key, self.temp / value)
        for path in [svc.REGISTRY.parent, svc.ETC / 'workers', svc.ETC / 'guards',
                     svc.UNITS, svc.USERS, svc.SOCKETS, svc.CGROUP]:
            path.mkdir(parents=True)
        (svc.CGROUP / 'cgroup.controllers').write_text('cpu memory pids')
        self.patch(svc, 'programs')
        self.patch(svc, 'trusted')
        self.patch(svc, 'directories')
        self.patch(svc, 'verify_socket')
        self.disk = self.patch(svc, 'disk_limit', side_effect=lambda *a, **k: self.events.append('quota'))
        self.events, self.users, self.groups = [], {}, {}
        self.patch(svc.pwd, 'getpwnam', side_effect=self.users.__getitem__)
        self.patch(svc.pwd, 'getpwall', side_effect=lambda: list(self.users.values()))
        self.patch(svc.grp, 'getgrnam', side_effect=self.groups.__getitem__)
        self.patch(svc.grp, 'getgrall', side_effect=lambda: list(self.groups.values()))
        self.patch(svc.os, 'getgrouplist', side_effect=lambda n, gid: [gid, 300])
        self.patch(svc, 'run', side_effect=self.command)
        self.config = svc.ETC / 'workers' / (ID + '.json')
        self.override = ''
        self.activation_failure = False
        self.socket_active, self.socket_disabled = False, True

    def command(self, *argv, **kwargs):
        self.events.append(' '.join(argv[:2]))
        if argv[0] == 'groupadd':
            name = argv[-1]
            self.groups[name] = Entry(gr_name=name, gr_gid=300 + len(self.groups), gr_mem=[])
        elif argv[0] == 'useradd':
            name = argv[-1]
            self.users[name] = Entry(pw_name=name, pw_uid=500 + len(self.users),
                                     pw_gid=self.groups[name].gr_gid, pw_dir=argv[argv.index('--home-dir') + 1],
                                     pw_shell=argv[argv.index('--shell') + 1])
            self.assertIn('--no-create-home', argv)
            self.assertIn('--system', argv)
            self.assertEqual(argv[argv.index('--groups') + 1], svc.SHARED)
            self.groups[svc.SHARED].gr_mem.append(name)
        elif argv[0] == 'passwd':
            return argv[-1] + ' L x y'
        elif argv[:2] == ('systemctl', 'show'):
            path = svc.UNITS / argv[2]
            if not path.exists():
                return 'LoadState=not-found'
            if '--property=UnitFileState' in argv:
                return 'disabled' if self.socket_disabled else 'enabled'
            state = 'active' if self.socket_active and path.suffix == '.socket' else 'inactive'
            return f'LoadState=loaded\nActiveState={state}\nFragmentPath={path}\nDropInPaths={self.override}'
        elif argv[:2] == ('systemctl', 'disable'):
            self.socket_active, self.socket_disabled = False, True
        elif argv[:2] == ('systemctl', 'enable') and self.activation_failure:
            raise RuntimeError('activation failed')
        elif argv[0] not in ('systemctl', 'systemd-analyze'):
            raise AssertionError(argv)
        return ''

    def deploy(self, *extra):
        args = svc.options(ARGS + ['--apply', *extra])
        return svc.deploy(args, OWNER)

    def test_verify_replay_and_explicit_update_stop_before_resources(self):
        self.assertEqual(self.deploy(*LIMITS), 'installed')
        self.assertEqual(json.loads(self.config.read_text())['engines'], [])
        self.events.clear()
        self.assertEqual(self.deploy(*LIMITS), 'verified')
        self.assertEqual(svc.deploy(svc.options(ARGS + ['--verify', *LIMITS]), OWNER), 'verified')
        with self.assertRaisesRegex(RuntimeError, 'replace'):
            self.deploy(*ENGINE)
        with self.assertRaisesRegex(RuntimeError, '不符'):
            svc.deploy(svc.options(ARGS + ['--verify']), OWNER)
        self.assertTrue(set(self.events) <= {'passwd --status', 'quota'})
        self.events.clear()
        self.assertEqual(self.deploy('--replace', *ENGINE), 'installed')
        order = ['systemctl disable', 'systemctl stop', 'quota', 'systemd-analyze verify',
                 'systemctl daemon-reload', 'systemctl enable']
        self.assertEqual([event for event in self.events if event in order], order)
        self.assertEqual(self.disk.call_args.kwargs, {'previous': 512, 'change': True})
        self.assertEqual(json.loads(self.config.read_text())['engines'], ['native'])

    def test_do_not_adopt_accounts_groups_units_or_directories(self):
        for name, obj in [('sr_a', self.users), ('sr_a', self.groups), (svc.SHARED, self.groups)]:
            obj[name] = object()
            with self.assertRaises(RuntimeError):
                self.deploy()
            obj.clear()
        for path in [self.config, svc.USERS / ID, svc.UNITS / (svc.service_name(ID) + '.socket')]:
            path.touch()
            with self.assertRaises(RuntimeError):
                self.deploy()
            path.unlink()
        with self.assertRaisesRegex(RuntimeError, '首次'):
            self.deploy(*ENGINE)
        self.assertEqual(self.events, [])

    def test_refuse_group_uid_shell_or_gateway_drift(self):
        self.deploy()
        self.events.clear()
        for entry, prop, unsafe in [(self.users['sr_a'], 'pw_uid', 1000), (self.users['sr_a'], 'pw_shell', '/bin/bash'),
                                    (self.groups['sr_a'], 'gr_mem', ['workspace']),
                                    (self.groups[svc.SHARED], 'gr_mem', ['workspace', 'sr_a'])]:
            with patch.object(entry, prop, unsafe), self.assertRaises(RuntimeError):
                self.deploy('--replace')
        with patch.object(svc.os, 'getgrouplist', return_value=[301, 300, 27]), self.assertRaises(RuntimeError):
            self.deploy('--replace')
        with self.assertRaises(RuntimeError):
            svc.deploy(svc.options(ARGS + ['--apply']), dict(OWNER, uid=99))
        with self.assertRaises(RuntimeError):
            self.deploy('--account', 'sr_b')
        with self.assertRaises(RuntimeError):
            self.deploy('--user-id', 'f' * 16)
        self.assertNotIn('systemctl enable', self.events)
        self.assertNotIn('systemctl stop', self.events)

    def prepare_auth(self, action='status'):
        self.deploy(*LIMITS, '--codex-bin', SDK)
        self.events.clear()
        self.patch(svc, 'controller', return_value=OWNER)
        self.patch(svc.os, 'geteuid', return_value=0)
        self.patch(svc, 'auth_command', return_value=[SDK, 'login', 'status'])
        svc.subprocess.run.side_effect = lambda *a, **k: self.events.append('auth') or Entry(returncode=0)
        return svc.auth_options(ARGS + ['--engine', 'codex', '--action', action, '--run-auth'])

    def test_auth_requires_current_registered_installation_and_repeated_verification(self):
        request = self.prepare_auth()
        registry = json.loads(svc.REGISTRY.read_bytes())
        row = registry['users'][ID]
        self.assertEqual((row['node'], row['tasksMax']), (svc.NODE, 200))
        saved = self.config.read_bytes()
        for field, value in [('tasksMax', 37), ('node', '/opt/alt/node'), ('account', 'new')]:
            changed = dict(row, **{field: value})
            svc.REGISTRY.write_bytes(svc.json_data(dict(registry, users={ID: changed})))
            with self.assertRaises(RuntimeError):
                svc.execute(request)
        svc.REGISTRY.write_bytes(svc.json_data(registry))
        self.config.write_bytes(saved + b'\n')
        with self.assertRaises(RuntimeError):
            svc.execute(request)
        self.config.write_bytes(saved)
        guard = svc.ETC / 'guards' / (ID + '.py')
        guard.write_text('# outdated guard')
        with self.assertRaises(RuntimeError):
            svc.execute(request)
        self.assertNotIn('auth', self.events)
        self.assertNotIn('systemctl disable', self.events)

    def test_old_registration_must_upgrade_explicitly(self):
        request = self.prepare_auth()
        registry = json.loads(svc.REGISTRY.read_bytes())
        registry['users'][ID].pop('tasksMax')
        registry['users'][ID].pop('node')
        svc.REGISTRY.write_bytes(svc.json_data(registry))
        with self.assertRaisesRegex(RuntimeError, '更新部署'):
            svc.execute(request)
        with self.assertRaisesRegex(RuntimeError, 'replace'):
            self.deploy(*LIMITS, '--codex-bin', SDK)
        self.assertEqual(self.deploy(*LIMITS, '--codex-bin', SDK, '--replace'), 'installed')
        self.assertEqual(svc.auth_deployment(request).tasks_max, 200)
        self.assertNotIn('auth', self.events)

    def test_auth_disables_active_socket_and_never_changes_engine_authorizations(self):
        request = self.prepare_auth()
        self.socket_active = True
        original = self.config.read_bytes()
        before = svc.REGISTRY.read_bytes()
        for _ in range(2):
            self.assertEqual(svc.execute(request)['status'], 'signed-in')
            self.assertEqual(self.config.read_bytes(), original)
            self.assertEqual(svc.REGISTRY.read_bytes(), before)
            self.assertEqual(json.loads(original)['engines'], [])
            self.assertFalse(self.socket_active)
        self.assertEqual(self.events.count('systemctl disable'), 1)
        self.assertLess(self.events.index('systemctl stop'), self.events.index('auth'))
        self.assertNotIn('systemctl enable', self.events)
        opts = svc.subprocess.run.call_args.kwargs
        for fd in ('stdin', 'stdout', 'stderr'):
            self.assertEqual(opts[fd], svc.subprocess.DEVNULL)
        self.assertEqual(set(opts['env']), {'PATH', 'LANG', 'TERM'})
        self.assertTrue(opts['close_fds'])
        self.assertNotIn('shell', opts)

    def test_auth_refuses_pipes_or_socket_that_can_be_reactivated(self):
        request = self.prepare_auth('login')
        tty = self.patch(svc.os, 'isatty', return_value=False)
        with self.assertRaisesRegex(RuntimeError, '终端'):
            svc.execute(request)
        tty.return_value = True
        self.socket_disabled = False
        with self.assertRaisesRegex(RuntimeError, '激活'):
            svc.execute(request)
        self.socket_disabled = True
        (svc.SOCKETS / (ID + '.sock')).touch()
        with self.assertRaisesRegex(RuntimeError, '激活'):
            svc.execute(request)
        self.assertNotIn('auth', self.events)

    def test_login_failure_never_restarts_worker(self):
        request = self.prepare_auth('login')
        self.socket_active = True
        self.patch(svc.os, 'isatty', return_value=True)
        svc.subprocess.run.side_effect = lambda *a, **k: Entry(returncode=1)
        with self.assertRaisesRegex(RuntimeError, '未通过'):
            svc.execute(request)
        self.assertFalse(self.socket_active)
        self.assertNotIn('systemctl enable', self.events)
        self.assertEqual(json.loads(self.config.read_bytes())['engines'], [])

    def test_two_accounts_share_only_supplementary_group(self):
        self.deploy()
        self.deploy('--user-id', 'f' * 16, '--account', 'sr_b')
        self.assertEqual(self.deploy(), 'verified')
        self.assertEqual(self.groups[svc.SHARED].gr_mem, ['sr_a', 'sr_b'])
        self.assertNotEqual(self.users['sr_a'].pw_uid, self.users['sr_b'].pw_uid)
        self.assertNotEqual(self.users['sr_a'].pw_gid, self.users['sr_b'].pw_gid)

    def test_quota_failure_and_activation_error_keep_socket_stopped(self):
        self.deploy()
        self.events.clear()
        self.disk.side_effect = RuntimeError('quota failed')
        with self.assertRaisesRegex(RuntimeError, 'quota failed'):
            self.deploy('--replace', *LIMITS)
        self.assertIn('systemctl stop', self.events)
        self.assertNotIn('systemctl enable', self.events)
        self.disk.side_effect = None
        self.activation_failure = True
        with self.assertRaisesRegex(RuntimeError, 'activation failed'):
            self.deploy('--replace', *LIMITS)
        self.assertGreater(self.events.index('systemctl enable'), self.events.index('systemctl stop'))
        self.assertIn('systemctl stop', self.events[self.events.index('systemctl enable'):])

    def test_overridden_unit_blocked_before_enable(self):
        self.override = '/etc/systemd/system/override.conf'
        with self.assertRaisesRegex(RuntimeError, '覆盖'):
            self.deploy()
        self.assertNotIn('systemctl enable', self.events)


if __name__ == '__main__':
    unittest.main()
