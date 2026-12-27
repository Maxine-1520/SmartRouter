"""Offline gateway upgrade checks. No SSH, login, systemd, firewall or ACME calls."""
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('installer', ROOT / 'vps/gateway/install_gateway.py')
installer = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {'pwd': SimpleNamespace()} if os.name == 'nt' else {}):
    spec.loader.exec_module(installer)


class Upgrade(unittest.TestCase):
    def setUp(self):
        base = ROOT / '.cf-build/tmp'
        base.mkdir(parents=True, exist_ok=True)
        self.root = Path(self.enterContext(TemporaryDirectory(dir=base, prefix='gateway-upgrade-')))
        self.cfg = self.root / '.config/claudefans-gateway/config.json'
        self.cfg.parent.mkdir(parents=True)
        self.state = self.root / 'custom-state'
        self.state.mkdir()
        (self.state / 'key-data').write_bytes(b'preserve')
        self.old = {
            'stateDir': str(self.state), 'workRoot': str(self.root / 'my-projects'),
            'listen': {'host': '127.0.0.1', 'port': 12345},
            'mcpServersByKey': {'fake-id': ['docs']},
            'cloudcli': {'baseUrl': 'http://127.0.0.1:9999', 'username': 'old', 'password': 'test-only', 'timeoutMs': 5500},
        }
        self.cfg.write_text(json.dumps(self.old), encoding='utf8')
        self.target = self.root / 'installed' / installer.BUNDLE_NAME
        self.target.parent.mkdir()
        self.target.write_bytes(b'previous')
        self.bundle = self.root / 'upload.mjs'
        self.bundle.write_bytes(b'new')
        self.options = dict(bundle=str(self.bundle), sha256=sha256(b'new').hexdigest(), host='192.0.2.1', version='0.41.0')
        self.account = SimpleNamespace(pw_name='worker', pw_dir=str(self.root), pw_uid=1000, pw_gid=1000)
        self.unit = self.root / 'gateway.service'
        self.unit.write_bytes(b'previous service')
        self.unit.chmod(0o600)
        self.mode = self.unit.stat().st_mode & 0o777
        self.cloud = self.root / 'cloud.service'
        self.cloud.write_text('[Unit]\nDescription=Safe Code CloudCLI\n[Service]\nExecStart=node --import codex-context.mjs index.js\n[Install]\n')
        self.commands, self.logs, self.retired = [], [], []
        self.enterContext(patch.object(installer.os, 'geteuid', return_value=0, create=True))
        self.enterContext(patch.object(installer.os, 'chown', create=True))
        self.enterContext(patch.multiple(installer, INSTALL_DIR=self.target.parent, UNIT=self.unit,
            MANIFEST=self.root/'manifest.json', STATE_DIRS=[self.state], CONTROL_DIR=self.root/'control',
            CLOUDCLI_UNIT=self.cloud, work_account=lambda: self.account, find_node=lambda: self.root/'node',
            cloudcli_base=lambda: ('safe-code-cloudcli', 'http://127.0.0.1:3001'),
            check_login=lambda _, value: value['password'] == 'test-only', needs_setup=lambda _: False,
            open_firewall=lambda: None, retire_old_port=self.retired.append, stop_legacy=lambda _: None,
            as_user=lambda *a: None, verify_bundle=lambda *a: None, log=self.logs.append,
            run=lambda args, **kw: self.commands.append(args) or SimpleNamespace(returncode=0, stdout=''),
            health=lambda *a: True, wait_certificate=lambda *a: (True, 'test')))

    def test_upgrade_preserves_owner_state_and_service(self):
        self.options['cloudcli'] = {'username': 'replacement', 'password': 'test-only'}
        manifest = installer.install(self.options)
        current = json.loads(self.cfg.read_text(encoding='utf8'))
        for key in ('stateDir', 'workRoot', 'mcpServersByKey'):
            self.assertEqual(current[key], self.old[key])
        self.assertEqual(current['cloudcli'], {**self.old['cloudcli'], 'username': 'replacement', 'baseUrl': 'http://127.0.0.1:3001'})
        self.assertEqual(manifest['version'], '0.41.0')
        self.assertEqual(self.target.read_bytes(), b'new')
        self.assertEqual((self.state / 'key-data').read_bytes(), b'preserve')
        self.assertIn('--import codex-context.mjs', self.cloud.read_text())
        self.assertEqual(self.retired, [12345])
        self.assertNotIn('test-only', '\n'.join(self.logs))

    def test_explicit_bad_credentials_and_corrupt_upload_do_not_replace_working_files(self):
        for args, code in [
            ({'cloudcli': {'username': 'other', 'password': 'invalid'}}, 'cloudcli_login_failed'),
            ({'sha256': 'invalid'}, 'bundle_corrupt'),
        ]:
            with self.assertRaises(installer.InstallError) as err:
                installer.install({**self.options, **args})
            self.assertEqual(err.exception.code, code)
            self.assertEqual(self.target.read_bytes(), b'previous')
            self.assertEqual(json.loads(self.cfg.read_text()), self.old)
        self.assertEqual(self.commands, [])

    def test_failed_health_restores_unit_program_and_config(self):
        before = self.cfg.read_bytes()
        with patch.object(installer, 'health', return_value=False):
            with self.assertRaises(installer.InstallError) as err:
                installer.install(self.options)
        self.assertEqual(err.exception.code, 'health_failed')
        self.assertEqual(self.target.read_bytes(), b'previous')
        self.assertEqual(self.cfg.read_bytes(), before)
        self.assertEqual(self.unit.read_bytes(), b'previous service')
        self.assertEqual(self.unit.stat().st_mode & 0o777, self.mode)
        self.assertEqual(self.retired, [])
        self.assertEqual(self.commands.count(['systemctl','restart','claudefans-gateway']), 2)

    def test_clean_install_uses_provisioned_account(self):
        self.cfg.unlink()
        self.target.unlink()
        self.unit.unlink()
        (self.state/'cloudcli-account.json').write_text(json.dumps({'username':'worker','password':'test-only'}))
        manifest = installer.install(self.options)
        self.assertEqual(manifest['user'], 'worker')
        self.assertEqual(json.loads(self.cfg.read_text())['cloudcli']['username'], 'worker')
        self.assertNotIn('password', json.dumps(manifest))


if __name__ == '__main__':
    unittest.main()
