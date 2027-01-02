"""Offline gateway upgrade tests. Only temporary files and synthetic service replies are used."""
import hashlib
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


def module(name):
    path = Path(__file__).resolve().parents[1] / 'vps/gateway' / (name + '.py')
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


installer = module('install_gateway')
probe = module('gateway_probe')
VERSION = '0.58.0'
LIVE = {'instanceId': '1'*32, 'authId': 'a'*16, 'projectId': 'temporary-1'}


def encoded(value):
    return json.dumps(value).encode()


class Upgrade(unittest.TestCase):
    def patch(self, obj, name, *args, **kwargs):
        item = patch.object(obj, name, *args, **kwargs)
        self.addCleanup(item.stop)
        return item.start()

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = self.root = Path(folder.name)
        self.account = SimpleNamespace(pw_dir=str(root / 'home'), pw_name='workspace', pw_uid=4343, pw_gid=4344)
        for mod in (installer, probe):
            self.patch(mod, 'MANIFEST', root / 'etc/manifest.json')
            self.patch(mod, 'PENDING', root / 'etc/pending.json')
        self.patch(installer, 'INSTALL_DIR', root / 'opt')
        self.patch(installer, 'UNIT', root / 'etc/unit.service')
        self.patch(installer, 'work_account', return_value=self.account)
        self.patch(installer, 'find_node', return_value='/opt/node')
        self.patch(installer, 'log')
        self.patch(installer.os, 'geteuid', return_value=0)
        # DrvFS cannot emulate production Unix ownership. No chown, service calls or credential lookups.
        self.patch(installer, 'check_owner')
        self.patch(installer.os, 'fchown')
        self.patch(installer.os, 'fsync')
        self.patch(installer.subprocess, 'run', side_effect=AssertionError('real command'))
        self.patch(installer.urllib.request, 'urlopen', side_effect=AssertionError('real network'))
        self.patch(installer, 'as_user', side_effect=self.user_command)
        self.patch(installer, 'run', side_effect=self.command)
        self.patch(installer, 'gateway_status', side_effect=self.status)
        self.patch(installer, 'open_firewall')
        self.patch(probe, 'account', return_value=self.account)
        self.patch(probe, 'sh', side_effect=self.probe_command)
        self.shared = [self.patch(installer, name, side_effect=AssertionError(name)) for name in
                       ('cloudcli_base', 'resolve_credentials', 'stop_legacy', 'relax_memory_limits', 'limit_cpu')]
        self.config = root / 'home/.config/claudefans-gateway/config.json'
        self.config.parent.mkdir(parents=True)
        self.config.write_bytes(encoded({'executionOnly': True}))
        self.state = root / 'home/.local/state/claudefans-gateway/state.json'
        self.state.parent.mkdir(parents=True)
        self.target = installer.INSTALL_DIR / installer.BUNDLE_NAME
        self.upload = root / 'upload.mjs'
        self.upload.write_text(VERSION)
        self.params = {'bundle': str(self.upload), 'sha256': hashlib.sha256(self.upload.read_bytes()).hexdigest(),
                       'version': VERSION, 'host': '192.0.2.7'}
        self.active = self.running = self.busy = False
        self.events, self.probes = [], []

    def user_command(self, user, args, **_):
        self.assertEqual(user, 'workspace')
        if args[:2] == ['mkdir', '-p']:
            location = Path(args[-1])
            self.assertTrue(location.is_relative_to(self.root))
            location.mkdir(parents=True, exist_ok=True)
        elif args[-1] == 'version':
            return SimpleNamespace(returncode=0, stdout=Path(args[1]).read_text())
        else:
            self.assertEqual(args[2:], ['init', '--config', str(self.config)])

    def command(self, args, **_):
        if args[0] == 'pgrep':
            return SimpleNamespace(returncode=1)
        self.assertEqual(args[0], 'systemctl')
        self.events.append(args[1])
        if args[1] == 'is-active':
            return SimpleNamespace(returncode=0 if self.active else 3)
        if args[1] == 'show':
            return SimpleNamespace(stdout='active' if self.active else 'inactive')
        if args[1] == 'disable':
            self.active = False
        elif args[1] == 'start':
            self.active = self.running = True
        else:
            self.assertIn(args[1], ['enable', 'daemon-reload'])

    def probe_command(self, args):
        self.probes.append(args[-1])
        return SimpleNamespace(stdout='active' if self.active and args[-1] == installer.SERVICE else '')

    def status(self, *_):
        current = json.loads(self.config.read_bytes())
        return {'version': VERSION, 'active': int(self.busy), 'queued': 0, 'tls': {'state': 'ok'},
                'listen': current.get('listen'), 'executionOnly': current.get('executionOnly', False),
                'rollback': current.get('rollback')}

    def previous(self, version='0.55.0', isolated=True):
        self.target.parent.mkdir(exist_ok=True)
        self.target.write_text(version)
        installer.UNIT.parent.mkdir(exist_ok=True)
        installer.UNIT.write_text('previous unit')
        installer.MANIFEST.write_bytes(encoded({'version': version, 'config': str(self.config),
                    'bundle': str(self.target), 'user': 'workspace', 'home': self.account.pw_dir, 'node': '/opt/node',
                    'installedAt': 1234, 'port': 443, 'origin': 'https://192.0.2.7', 'executionOnly': isolated}))
        self.state.write_bytes(encoded({'version': 1, 'keys': [], 'directory': {'revision': 1, 'users': [{'account': 'a'}]}}))
        self.active = True

    def test_preconfigured_control_gateway_without_shared_login_on_install_and_reinstall(self):
        before = probe.probe()
        self.assertTrue(before['executionOnly'])
        self.assertFalse(before['installed'] or before['cloudcli'])
        for _ in range(2):
            receipt = installer.install(self.params)
            self.assertTrue(receipt['executionOnly'])
            self.assertNotIn('cloudcli', json.loads(self.config.read_bytes()))
            self.assertNotIn('cloudcli', installer.UNIT.read_text())
            self.assertFalse(installer.PENDING.exists())
            view = probe.probe()
            self.assertTrue(view['installed'] and view['active'] and view['executionOnly'])
            self.assertNotIn('blocked', view)
        self.assertFalse(any('cloudcli' in name for name in self.probes))
        self.assertFalse(any(m.called for m in self.shared))
        self.assertEqual(self.events.count('start'), 2)

    def test_upgrade_preserves_configuration_custom_state_and_flags(self):
        self.previous()
        new = self.root / 'home/private'
        new.mkdir()
        state = new / 'state.json'
        self.state.replace(state)
        old = {'executionOnly': True, 'stateDir': str(new), 'workRoot': str(self.root / 'home/projects'),
               'listen': {'host': '127.0.0.1', 'port': 9999}, 'httpPort': 9876, 'publicOrigin': 'https://192.0.2.7:9999',
               'tls': 'static', 'custom': {'preserve': True}, 'liveTest': LIVE, 'rollback': {'historyIndex': False}}
        self.config.write_bytes(encoded(old))
        updated = installer.install(self.params)
        self.assertEqual(updated['port'], 9999)
        self.assertEqual(json.loads(self.config.read_bytes()), old)
        self.assertFalse(self.state.exists())
        installer.open_firewall.assert_not_called()
        backup = next(installer.INSTALL_DIR.glob('.recovery-*'))
        self.assertEqual((backup / 'state.json').read_bytes(), state.read_bytes())
        self.assertEqual((backup / 'config.json').read_bytes(), encoded(old))
        self.assertEqual((backup / installer.BUNDLE_NAME).read_text(), '0.55.0')
        self.assertEqual((backup / 'gateway.service').read_text(), 'previous unit')
        self.assertNotIn('instanceId', json.dumps(probe.probe()))

    def test_ordinary_first_install_preserves_legacy_account_resolution(self):
        self.config.unlink()
        for func in self.shared:
            func.side_effect = None
        installer.cloudcli_base.return_value = ('safe-code-cloudcli', 'http://127.0.0.1:3001')
        installer.resolve_credentials.return_value = {'username': 'fixture', 'password': 'fixture'}
        result = installer.install(self.params)
        self.assertFalse(result['executionOnly'])
        self.assertNotIn('password', str(result))
        self.assertTrue(all(m.called for m in self.shared))
        self.assertEqual(json.loads(self.config.read_bytes())['cloudcli']['username'], 'fixture')
        self.assertIn('safe-code-cloudcli', installer.UNIT.read_text())
        self.assertEqual(self.events, ['daemon-reload', 'start', 'enable'])

    def test_invalid_input_safely_rejected_before_service_interruption(self):
        self.previous()
        for invalid in [{'executionOnly': 'true'}, {'executionOnly': 1}, {'cloudcli': {}},
                        {'rollback': {'historyIndex': True}}, {'rollback': {'other': False}},
                        {'liveTest': {**LIVE, 'instanceId': 'wrong'}}, {'liveTest': {**LIVE, 'authId': 'bad'}},
                        {'liveTest': {**LIVE, 'projectId': '../x'}}, {'liveTest': {**LIVE, 'more': 'bad'}},
                        {'listen': {'host': 'x', 'port': True}}, {'stateDir': '../escape'}]:
            self.config.write_bytes(encoded({'executionOnly': True, **invalid}))
            with self.subTest(invalid=invalid), self.assertRaises(installer.InstallError):
                installer.install(self.params)
        for raw in (b'invalid', b'null', b'{"executionOnly":true,"executionOnly":false}', b'{}'):
            self.config.write_bytes(raw)
            with self.assertRaises(installer.InstallError):
                installer.install(self.params)
        self.config.unlink()
        with self.assertRaises(installer.InstallError):
            installer.install(self.params)
        self.assertFalse(self.events)
        self.assertEqual(self.target.read_text(), '0.55.0')

    def test_mode_race_and_supplied_shared_credentials_fail_closed(self):
        for override in ({'expectedExecutionOnly': False}, {'cloudcli': {'username': 'mock', 'password': 'mock'}}):
            with self.assertRaises(installer.InstallError):
                installer.install(dict(self.params, **override))
        self.assertFalse(self.events)
        self.assertFalse(any(m.called for m in self.shared))

    def test_version_guards_for_existing_data(self):
        for minor, cfg, extra in [
            (40, {}, {'keys': [{'policy': {'nativeOnly': True}}]}),
            (42, {}, {'keys': [{'policy': {'nativeFullAccess': True}}]}),
            (51, {}, {'keys': [{'folderRevisions': {}}]}),
            (52, {}, {'contextPolicy': {'enabled': True}}),
            (53, {}, {'keys': [{'policy': {'artifactDownload': True}}]}),
            (54, {}, {'directory': {'users': []}}),
            (54, {}, {'keys': [{'userId': 'abc'}]}),
            (55, {}, {'directory': {'users': [{'account': 'user'}]}}),
            (55, {'executionOnly': True}, {}),
            (56, {'liveTest': LIVE}, {}),
            (56, {'rollback': {}}, {}),
            (57, {}, {'keys': [{'pinnedProjects': []}]}),
            (57, {}, {'keys': [{'pinRevision': 1}]}),
            (57, {}, {'keys': [{'pendingTitles': {}}]}),
            (58, {}, {'keys': [{'manualOrder': []}]}),
            (56, {'executionOnly': True}, {'migration': {'version': 1, 'users': {}}}),
        ]:
            state = {'version': 1, 'keys': [], **extra}
            installer.compatible(f'0.{minor}.0', cfg, state)
            with self.subTest(minor=minor, fields=extra), self.assertRaises(installer.InstallError):
                installer.compatible(f'0.{minor - 1}.99', cfg, state)
        with self.assertRaises(installer.InstallError):
            installer.compatible(VERSION, {}, {'version': 2, 'keys': []})

    def test_task_records_require_compatible_gateway_without_manifest(self):
        self.state.with_name('tasks.json').write_text('[]')
        with self.assertRaisesRegex(installer.InstallError, '后台任务'):
            installer.install(dict(self.params, version='0.57.0'))
        self.assertFalse(self.events)

    def test_incomplete_migration_blocks_install_and_status(self):
        (self.state.parent / '.migration.json').write_text('{}')
        self.assertIn('迁移', probe.probe()['blocked'])
        with self.assertRaisesRegex(installer.InstallError, '迁移'):
            installer.install(self.params)
        self.assertFalse(self.events)
        with self.assertRaisesRegex(installer.InstallError, '独立控制'):
            installer.compatible(VERSION, {}, {'version': 1, 'keys': [], 'migration': {'version': 1, 'users': {}}})

    def test_reject_downgrade_using_actual_bundle_and_manifest(self):
        self.previous('0.59.0')
        for actual in ('0.55.0', '0.59.0'):
            self.target.write_text(actual)
            with self.assertRaises(installer.InstallError):
                installer.install(self.params)
        installer.MANIFEST.unlink()
        with self.assertRaises(installer.InstallError):
            installer.install(self.params)
        self.target.write_text('0.55.0')
        with self.assertRaisesRegex(installer.InstallError, '声明'):
            installer.install(dict(self.params, version='0.59.0'))
        self.assertFalse(self.events)

    def test_active_queue_never_stopped(self):
        self.previous()
        self.busy = True
        with self.assertRaisesRegex(installer.InstallError, '排空'):
            installer.install(self.params)
        self.assertEqual(self.events, ['is-active'])
        self.assertFalse(installer.PENDING.exists())

    def test_failure_pauses_dispatch_and_does_not_replace_newer_data(self):
        self.previous()
        old = self.state.read_bytes()
        latest = encoded({'version': 1, 'keys': [], 'migration': {'version': 1, 'users': {}}})

        def fail(*_):
            self.state.write_bytes(latest)
            return False
        self.patch(installer, 'health', side_effect=fail)
        with self.assertRaisesRegex(installer.InstallError, '未自动回滚'):
            installer.install(self.params)
        self.assertFalse(self.active)
        self.assertEqual(self.target.read_text(), VERSION)
        self.assertNotIn('enable', self.events)
        self.assertEqual(self.state.read_bytes(), latest)
        receipt = json.loads(installer.PENDING.read_bytes())
        self.assertEqual((Path(receipt['backup']) / 'state.json').read_bytes(), old)
        self.assertTrue(probe.probe()['blocked'])
        with self.assertRaisesRegex(installer.InstallError, '尚未核验'):
            installer.install(self.params)

    def test_failed_disable_still_attempts_stop(self):
        calls = []
        def fail_disable(argv):
            calls.append(argv[1])
            if '--now' in argv:
                raise installer.InstallError('command_failed', 'simulated failure')
            return SimpleNamespace(stdout='inactive')
        installer.run.side_effect = fail_disable
        installer.pause_gateway()
        self.assertEqual(calls, ['disable', 'stop', 'disable', 'show'])

    def test_old_manual_controller_not_taken_over_or_stopped(self):
        installer.run.side_effect = lambda args, **kw: SimpleNamespace(returncode=0)
        with self.assertRaisesRegex(installer.InstallError, '旧手动网关'):
            installer.install(self.params)
        self.assertFalse(self.target.exists() or installer.PENDING.exists())
        self.assertFalse(any(m.called for m in self.shared))

    def test_recheck_configuration_after_stop_before_commit(self):
        self.previous()
        original = installer.pause_gateway
        def pause():
            original()
            self.config.write_bytes(encoded({'executionOnly': True, 'rollback': {'historyIndex': False}}))
        self.patch(installer, 'pause_gateway', side_effect=pause)
        with self.assertRaisesRegex(installer.InstallError, '已变化'):
            installer.install(self.params)
        self.assertFalse(self.active)
        self.assertIn('rollback', json.loads(self.config.read_bytes()))
        self.assertEqual(self.target.read_text(), '0.55.0')

    def test_certificate_failure_keeps_service_stopped(self):
        self.patch(installer, 'wait_certificate', return_value=(False, 'fixture-private-error'))
        with self.assertRaises(installer.InstallError) as caught:
            installer.install(self.params)
        self.assertNotIn('fixture-private-error', str(caught.exception))
        self.assertEqual(caught.exception.code, 'cert_failed')
        self.assertFalse(self.active or installer.MANIFEST.exists())
        self.assertTrue(installer.PENDING.exists())

    def test_health_requires_mode_rollback_and_listener_match(self):
        settings = {'executionOnly': True, 'rollback': {'artifactTransfer': False}, 'listen': {'host': '127.0.0.1', 'port': 443}}
        for override in ({'executionOnly': False}, {'rollback': None}, {'listen': {}}, {'version': '0.55.0'}):
            installer.gateway_status.side_effect = lambda *_: {'version': VERSION, **settings, **override}
            with patch.object(installer.time, 'monotonic', side_effect=[0, 1, 3]), patch.object(installer.time, 'sleep'):
                self.assertFalse(installer.health('a', 'n', 'b', 'c', VERSION, settings, timeout=2))


if __name__ == '__main__':
    unittest.main()
