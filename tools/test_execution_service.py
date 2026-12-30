"""Linux-only offline tests. Every system command, account and kernel quota is fake."""
import importlib.util
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as Entry
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / 'vps/gateway/execution_service.py'
spec = importlib.util.spec_from_file_location('execution_service', source)
svc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(svc)

ID = '0123456789abcdef'
ARGS = ['--user-id', ID, '--account', 'sr_a', '--gateway-user', 'workspace']
LIMITS = ['--cpu-percent', '125', '--memory-mib', '256', '--disk-mib', '512', '--tasks-max', '200']
ENGINE = ['--verified-engine', 'native', '--codex-bin', '/opt/llm/codex.js']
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
        args = svc.options(ARGS + LIMITS + ENGINE + ['--verified-engine', 'codex'])
        config = svc.worker_config(args, Entry(pw_uid=303, pw_gid=304), 305)
        self.assertEqual(config, {'version': 1, 'userId': ID, 'account': 'sr_a', 'uid': 303, 'gid': 304,
                         'sharedGid': 305, 'root': '/srv/smartrouter/users/' + ID,
                         'socket': '/run/smartrouter/' + ID + '.sock', 'limits': {
                             'cpuPercent': 125, 'memoryMiB': 256, 'diskMiB': 512},
                         'engines': ['codex', 'native'], 'codexBin': '/opt/llm/codex.js',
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
            return f'LoadState=loaded\nActiveState=inactive\nFragmentPath={path}\nDropInPaths={self.override}'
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
