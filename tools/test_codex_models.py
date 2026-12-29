"""部署端"检查并更新 GPT 模型"（setup_codex_models / upgrade_codex）的流程测试：npm、systemctl、Codex 都用假的。
运行：python3 -I tools/test_codex_models.py"""
import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

module = Path(__file__).resolve().parents[1] / 'vps/agent/agent.py'
spec = importlib.util.spec_from_file_location('agent', module)
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)

PROBE = {'sdk': '0.177.3', 'codex': '0.177.3', 'binary': 'codex-cli 0.177.3'}
MODELS = {'login': True, 'models': [
    {'id': 'gpt-6.2-sol', 'name': 'GPT-6.2-Sol', 'isDefault': False, 'efforts': ['low', 'medium'], 'defaultEffort': 'low'},
    {'id': 'gpt-6.3-astra', 'name': 'GPT-6.3-Astra', 'isDefault': True, 'efforts': ['low', 'medium'], 'defaultEffort': 'low'},
]}


def done(stdout='', code=0):
    return subprocess.CompletedProcess([], code, stdout, '')


class CodexModels(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        folder = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.app = folder / 'cloudcli'
        (self.app / 'node_modules/@cloudcli-ai/cloudcli').mkdir(parents=True)
        (folder / 'node/bin').mkdir(parents=True)
        # 维护模块同时检查 SDK、命令行启动器和平台程序。只在临时目录模拟这三者。
        node = folder / 'node/bin/node'
        node.write_text('#!/bin/sh\n[ -f "$1" ] && [ "$2" = "--version" ] || exit 1\necho "codex-cli 0.177.3"\n')
        node.chmod(0o755)
        launcher = self.app / 'node_modules/@openai/codex/bin/codex.js'
        launcher.parent.mkdir(parents=True)
        launcher.touch()
        stack.enter_context(patch.object(agent, 'CODEX_LAUNCHER', launcher))
        suffix = {'x86_64': 'linux-x64', 'aarch64': 'linux-arm64'}[os.uname().machine]
        self.binary = self.app / f'node_modules/@openai/codex-{suffix}/vendor' / agent.CODEX_TRIPLES[suffix] / 'bin/codex'
        self.binary.parent.mkdir(parents=True)
        self.binary.touch()
        self.state = folder / 'state'
        self.state.mkdir()
        for name, value in [('STATE', self.state), ('CODEX_STATE', self.state / 'codex-models.json'), ('CODEX_BACKUPS', self.state / 'backups'),
                            ('CLOUD_APP', self.app), ('NODE_ROOT', folder / 'node'), ('CODEX_COMMAND', folder / 'codex')]:
            stack.enter_context(patch.object(agent, name, value))
        stack.enter_context(patch.object(agent, 'log', lambda message: self.lines.append(message)))
        self.lines = []
        self.versions = {'@openai/codex': '0.177.3', '@openai/codex-sdk': '0.177.3', '@cloudcli-ai/cloudcli': '1.37.7'}
        stack.enter_context(patch.object(agent, 'package_version', lambda name: self.versions.get(name, '')))
        self.latest = '0.177.3'
        stack.enter_context(patch.object(agent, 'npm_latest', lambda name: {'version': self.latest, 'dependencies': {'@openai/codex': self.latest}}))
        self.restart = stack.enter_context(patch.object(agent, 'restart_cloud'))
        self.written = []

        def work_user(args, stdin=None, timeout=180):
            if args[0] == 'node':
                return done(json.dumps(self.listing))
            self.written.append(json.loads(stdin))
            return done(json.dumps({'added': [], 'updated': [], 'removed': [], 'kept': []}))

        self.listing = MODELS
        stack.enter_context(patch.object(agent, 'as_work_user', work_user))

    def test_up_to_date_only_refreshes_models(self):
        with patch.object(agent, 'codex_probe', return_value=(PROBE, '')), patch.object(agent, 'upgrade_codex') as upgrade:
            agent.setup_codex_models({})
        upgrade.assert_not_called()
        self.restart.assert_not_called()
        # 默认模型排第一个；上次没记录，不删任何模型
        self.assertEqual([m['id'] for m in self.written[0]['models']], ['gpt-6.3-astra', 'gpt-6.2-sol'])
        self.assertEqual(self.written[0]['managed'], [])
        state = json.loads((self.state / 'codex-models.json').read_text())
        self.assertEqual(state['models'], ['gpt-6.3-astra', 'gpt-6.2-sol'])
        self.assertEqual(state['codexVersion'], '0.177.3')

    def test_newer_release_upgrades_then_restarts(self):
        self.latest = '0.178.0'
        with patch.object(agent, 'codex_probe', return_value=(PROBE, '')), patch.object(agent, 'upgrade_codex') as upgrade:
            agent.setup_codex_models({})
        upgrade.assert_called_once()
        self.assertEqual(upgrade.call_args.args[:2], ('0.178.0', '0.178.0'))
        self.restart.assert_called_once()

    def test_same_version_is_repaired_without_restarting_cloudcli(self):
        with patch.object(agent, 'codex_probe', return_value=(None, '平台程序无法运行')), patch.object(agent, 'upgrade_codex') as upgrade:
            agent.setup_codex_models({})
        upgrade.assert_called_once()
        self.restart.assert_not_called()

    def test_missing_platform_requires_install_before_refresh(self):
        self.binary.unlink()
        with patch.object(agent, 'codex_probe', return_value=(None, '缺少 Codex 平台程序')), patch.object(agent, 'upgrade_codex') as upgrade:
            with self.assertRaisesRegex(RuntimeError, '安装 Codex'):
                agent.setup_codex_models({})
        upgrade.assert_not_called()
        self.restart.assert_not_called()
        self.assertEqual(self.written, [])

    def test_not_logged_in_leaves_models_alone(self):
        self.listing = {'login': False}
        with patch.object(agent, 'codex_probe', return_value=(PROBE, '')):
            with self.assertRaisesRegex(RuntimeError, 'codex login'):
                agent.setup_codex_models({})
        self.assertEqual(self.written, [])
        self.assertFalse((self.state / 'codex-models.json').exists())

    def test_upgrade_still_requires_login_before_writing_models(self):
        self.listing = {'login': False}
        self.latest = '0.178.0'
        with patch.object(agent, 'codex_probe', return_value=(PROBE, '')), patch.object(agent, 'upgrade_codex') as upgrade:
            with self.assertRaisesRegex(RuntimeError, 'codex login'):
                agent.setup_codex_models({'deferLogin': True})
        upgrade.assert_called_once()
        self.restart.assert_called_once()
        self.assertEqual(self.written, [])
        self.assertFalse((self.state / 'codex-models.json').exists())

    def test_failed_upgrade_restores_package_files(self):
        original = {'dependencies': {'@cloudcli-ai/cloudcli': '^1.37.7', '@openai/codex-linux-x64': 'npm:@openai/codex@0.156.1-linux-x64'}}
        (self.app / 'package.json').write_text(json.dumps(original))
        (self.app / 'package-lock.json').write_text('{"lock":1}')
        installs = []

        def install(env):
            installs.append(json.loads((self.app / 'package.json').read_text()))
            # 升级那次装的时候 lock 必须已经删掉
            if len(installs) == 1:
                self.assertFalse((self.app / 'package-lock.json').exists())

        with patch.object(agent, 'npm_install', install), patch.object(agent, 'codex_probe', return_value=(None, '缺少 Codex 平台程序')), \
                patch.object(agent.shutil, 'disk_usage', return_value=type('U', (), {'free': 10 * 2**30})()):
            with self.assertRaisesRegex(RuntimeError, 'Codex 升级失败'):
                agent.upgrade_codex('0.178.0', '0.178.0', {})
        self.assertEqual(installs[0]['dependencies'], {'@cloudcli-ai/cloudcli': '1.37.7'})
        self.assertEqual(installs[0]['overrides'], {'@openai/codex': '0.178.0', '@openai/codex-sdk': '0.178.0'})
        self.assertEqual(installs[1], original)  # 第二次是恢复
        self.assertEqual((self.app / 'package-lock.json').read_text(), '{"lock":1}')

    def test_low_disk_refuses_before_touching_files(self):
        (self.app / 'package.json').write_text('{}')
        with patch.object(agent.shutil, 'disk_usage', return_value=type('U', (), {'free': 2**30})()):
            with self.assertRaises(agent.OperationError) as caught:
                agent.upgrade_codex('0.178.0', '0.178.0', {})
        self.assertEqual(caught.exception.code, 'disk_full')
        self.assertEqual((self.app / 'package.json').read_text(), '{}')


if __name__ == '__main__':
    unittest.main()
