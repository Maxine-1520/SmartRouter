"""部署端"检查并更新 GPT 模型"（setup_codex_models / upgrade_codex）的流程测试：npm、systemctl、Codex 都用假的。
运行：python3 -I tools/test_codex_models.py"""
import importlib.util
import os
import sys
from types import SimpleNamespace
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

module = Path(__file__).resolve().parents[1] / 'vps/agent/agent.py'
spec = importlib.util.spec_from_file_location('agent', module)
agent = importlib.util.module_from_spec(spec)
# The exercised code is portable. Unix-only deployment calls are never invoked.
with patch.dict(sys.modules, {'fcntl': SimpleNamespace(), 'pwd': SimpleNamespace()} if os.name == 'nt' else {}):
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
        workspace=module.parents[2]
        folder = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='.cf-codex-test-',dir=workspace)))
        self.app = folder / 'cloudcli'
        (self.app / 'node_modules/@cloudcli-ai/cloudcli').mkdir(parents=True)
        (folder / 'node/bin').mkdir(parents=True)
        (folder / 'node/bin/node').write_text('')
        self.state = folder / 'state'
        self.state.mkdir()
        for name, value in [('STATE', self.state), ('CODEX_STATE', self.state / 'codex-models.json'), ('CODEX_BACKUPS', self.state / 'backups'),
                            ('CLOUD_APP', self.app), ('NODE_ROOT', folder / 'node'), ('CODEX_COMMAND', folder / 'codex')]:
            self.enterContext(patch.object(agent, name, value))
        self.enterContext(patch.object(agent, 'log', lambda message: self.lines.append(message)))
        self.lines = []
        self.enterContext(patch.object(agent, 'codex_launcher', return_value=('codex-cli 0.177.3', '')))
        self.enterContext(patch.object(agent, 'codex_installed', return_value=True))
        self.versions = {'@openai/codex': '0.177.3', '@openai/codex-sdk': '0.177.3', '@cloudcli-ai/cloudcli': '1.37.7'}
        self.enterContext(patch.object(agent, 'package_version', lambda name: self.versions.get(name, '')))
        self.enterContext(patch.object(agent, 'CODEX_ADAPTER_VERSION', '0.177.3'))
        self.restart = self.enterContext(patch.object(agent, 'restart_cloud'))
        self.written = []

        def work_user(args, stdin=None, timeout=180):
            if args[0] == 'node':
                return done(json.dumps(self.listing))
            self.written.append(json.loads(stdin))
            return done(json.dumps({'added': [], 'updated': [], 'removed': [], 'kept': []}))

        self.listing = MODELS
        self.enterContext(patch.object(agent, 'as_work_user', work_user))

    def test_background_job_copies_both_scripts(self):
        with patch.object(agent, 'run') as run:
            job = agent.start_job({'op': 'cloud', 'options': {'fullInstall': True}})
        path = agent.STATE / 'jobs' / job['jobId']
        for name in ('agent.py', 'network.py', 'codex-context.mjs', 'codex-turn.mjs'):
            self.assertEqual((path/name).read_bytes(), (module.parent/name).read_bytes())
        request = json.loads((path/'request.json').read_text())
        self.assertEqual(request, {'op': 'cloud', 'options': {'fullInstall': True}, 'background': False, 'jobId': job['jobId']})
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0][0], 'systemd-run')
        self.assertEqual(run.call_args.args[0][-2:], [str(path/'agent.py'), str(path/'request.json')])

    def test_codex_update_aligns_direct_dependencies_and_rejects_custom_or_newer_versions(self):
        path = self.app / 'package.json'
        target = '0.180.0'
        name, sdk = '@openai/codex', '@openai/codex-sdk'
        path.write_text(json.dumps({'dependencies': {name: '^0.177.3', sdk: '0.175.0', 'other': '1.0.0'}}))
        manifest = agent.codex_package_json(target, target)
        self.assertEqual(manifest['dependencies'], {name: target, sdk: target, 'other': '1.0.0'})
        self.assertEqual(manifest['overrides'], {name: target, sdk: target})
        for section, before in [('dependencies', 'file:../local'), ('overrides', {'other': '1.0.0'}),
                                ('dependencies', '0.181.0'), ('overrides', '~0.190.1')]:
            original = {section: {name: before}}
            path.write_text(json.dumps(original))
            with self.assertRaisesRegex(RuntimeError, '自定义或更新'):
                agent.codex_package_json(target, target)
            self.assertEqual(json.loads(path.read_text()), original)

    def test_first_cloud_install_pins_compatible_versions_and_keeps_user_options(self):
        agent.CODEX_ADAPTER_VERSION = '0.180.0'
        self.versions.clear()
        expected = {'@openai/codex': '0.180.0', '@openai/codex-sdk': '0.180.0'}
        self.assertEqual(agent.cloud_codex_dependencies(), {'overrides': expected})
        path = self.app/'package.json'
        path.write_text(json.dumps({'name':'mine', 'overrides':{'@openai/codex':'0.185.1', 'other':'1.2.3'}}))
        self.versions['@openai/codex-sdk'] = '0.185.1'
        self.assertEqual(agent.cloud_codex_dependencies(), {'name':'mine', 'overrides':{
            '@openai/codex':'0.185.1', '@openai/codex-sdk':'0.185.1', 'other':'1.2.3'}})

    def test_healthy_old_pair_updates_without_touching_models(self):
        agent.CODEX_ADAPTER_VERSION='0.180.0'
        for cli,sdk,change in [
            ('0.177.3','0.177.3',True), ('0.180.0','0.178.0',True),
            ('0.180.0','0.180.0',False), ('0.181.0','0.177.3',False),
        ]:
            with self.subTest(cli=cli,sdk=sdk):
                self.versions.update({'@openai/codex':cli,'@openai/codex-sdk':sdk})
                self.restart.reset_mock()
                with patch.object(agent,'active',return_value=True), patch.object(agent,'codex_probe',return_value=(dict(PROBE),'')), \
                        patch.object(agent,'upgrade_codex') as upgrade:
                    agent.setup_codex({})
                if change:
                    upgrade.assert_called_once()
                    self.assertEqual(upgrade.call_args.args[:2],('0.180.0','0.180.0'))
                    self.restart.assert_called_once()
                else:
                    upgrade.assert_not_called()
                    self.restart.assert_not_called()
                self.assertEqual(self.written,[])

    def component_fixture(self):
        cli=self.app/'node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js'
        cli.parent.mkdir(parents=True)
        cli.touch()
        (self.app/'node_modules/@vscode/ripgrep-linux-x64').mkdir(parents=True)
        unit=self.state/'safe-code-cloudcli.service'
        cmd='ExecStart='+str(agent.NODE_ROOT/'bin/node')+' '+str(cli)
        unit.write_text('[Service]\nUser=worker\nEnvironment=MY_OPTION=1\nMemoryMax=2G\n'+cmd+'\n')
        commands=[]
        self.enterContext(patch.multiple(agent,
            account=lambda:{'username':'worker'},cloud_architecture=lambda:'x64',active=lambda _:True,
            Path=lambda p: self.state/Path(p).name if str(p).startswith('/etc/systemd/') else Path(p),
            run=lambda args,*a,**kw:commands.append(args) or done(),
            apt=lambda *_:self.fail('unexpected system package change'),
            stream=lambda *_:self.fail('unexpected package install'),
            setup_git_identity=lambda:self.fail('unexpected Git change'),
            setup_cloud_account=lambda *_:self.fail('unexpected account change'),
            setup_cloud_onboarding=lambda *_:self.fail('unexpected database change')))
        ready=self.enterContext(patch.object(agent,'wait_cloud_ready',return_value={'needsSetup':False}))
        return unit,cmd,commands,ready

    def test_component_update_preserves_systemd_overrides_without_provisioning(self):
        unit,cmd,commands,_=self.component_fixture()
        original=unit.read_text()
        agent.setup_cloud({})
        self.assertEqual(unit.read_text(),original.replace(cmd,agent.cloud_start_command()))
        self.assertTrue(agent.codex_adapter_current())
        agent.setup_cloud({})
        self.assertEqual(commands.count(['systemctl','restart','safe-code-cloudcli']),1)
        self.assertNotIn(['systemctl','enable','--now','safe-code-cloudcli'],commands)
        turn=self.app/'codex-turn.mjs'
        self.assertTrue(turn.is_file())
        turn.write_text('older turn adapter')
        self.assertFalse(agent.codex_adapter_current())
        agent.setup_cloud({})
        self.assertTrue(agent.codex_adapter_current())
        self.assertEqual(commands.count(['systemctl','restart','safe-code-cloudcli']),2)

    def test_component_update_recovers_service_and_previous_script_on_failed_health_check(self):
        unit,_,commands,ready=self.component_fixture()
        original=unit.read_bytes()
        adapter=self.app/'codex-context.mjs'
        adapter.write_text('previous')
        ready.side_effect=[RuntimeError('not ready'),{'needsSetup':False}]
        with self.assertRaisesRegex(RuntimeError,'已恢复原服务'):
            agent.setup_cloud({})
        self.assertEqual(unit.read_bytes(),original)
        self.assertEqual(adapter.read_text(),'previous')
        self.assertFalse((self.app/'codex-turn.mjs').exists())
        self.assertEqual(commands.count(['systemctl','restart','safe-code-cloudcli']),2)

    def test_component_update_requires_explicit_reinstall_for_modified_service_or_missing_node(self):
        unit,cmd,commands,_=self.component_fixture()
        original=unit.read_text()
        for custom in [original.replace(cmd,'ExecStart=/custom'),original.replace('worker','other'),original+cmd+'\n']:
            unit.write_text(custom)
            with self.assertRaisesRegex(RuntimeError,'完整重装'):
                agent.setup_cloud({'fullInstall':'true'})
            self.assertEqual(unit.read_text(),custom)
        unit.write_text(original)
        with patch.object(agent,'cloud_node_ready',return_value=False):
            with self.assertRaisesRegex(RuntimeError,'完整重装'):
                agent.setup_cloud({})
        self.assertFalse((self.app/'codex-context.mjs').exists())
        self.assertFalse(any(c[0]=='systemctl' for c in commands))

    def test_first_cloud_install_and_explicit_reinstall(self):
        seen=[]
        def install(args,*unused):
            self.assertIn('--omit=optional',args)
            self.assertIn('@cloudcli-ai/cloudcli@1.37.7',args)
            package=json.loads((self.app/'package.json').read_text())
            self.assertEqual(package['overrides'],{'@openai/codex':'0.180.0','@openai/codex-sdk':'0.180.0'})
            self.versions.update({'@cloudcli-ai/cloudcli':'1.37.7','@openai/codex':'0.180.0','@openai/codex-sdk':'0.180.0'})
            cli=self.app/'node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js'
            cli.parent.mkdir(parents=True,exist_ok=True)
            cli.touch()
            (self.app/'node_modules/@vscode/ripgrep-linux-x64').mkdir(parents=True,exist_ok=True)
            seen.append('npm')
        self.versions.clear()
        agent.CODEX_ADAPTER_VERSION='0.180.0'
        unit=self.state/'safe-code-cloudcli.service'
        hooks=dict(account=lambda:{'username':'worker'},home=lambda:self.state,cloud_architecture=lambda:'x64',
            Path=lambda p:self.state/Path(p).name if str(p).startswith('/etc/systemd/') else Path(p),
            apt=lambda *_:None,setup_git_identity=lambda:None,user_write=lambda *a:None,secure_root_directory=lambda *a:None,
            cloud_node_ready=lambda *_:True,setup_cloud_account=lambda *_:None,setup_cloud_onboarding=lambda *_:None,
            wait_cloud_ready=lambda:{'needsSetup':False},stream=install,run=lambda args,*a,**kw:done(),
            codex_installed=lambda:False,active=lambda *_:unit.exists())
        with patch.multiple(agent,**hooks):
            agent.setup_cloud({})
            self.assertTrue(agent.codex_adapter_current())
            unit.write_text('[Service]\nUser=worker\nExecStart=/custom\n')
            agent.setup_cloud({'fullInstall':True})
            self.assertTrue(agent.codex_adapter_current())
        self.assertEqual(seen,['npm','npm'])

    def test_newer_manual_version_is_preserved_and_model_refresh_still_runs(self):
        self.versions.update({'@openai/codex':'0.181.0','@openai/codex-sdk':'0.181.0'})
        with patch.object(agent, 'codex_probe', return_value=(PROBE, '')), patch.object(agent, 'upgrade_codex') as upgrade:
            self.assertEqual(agent.codex_target_versions(), ('0.181.0','0.181.0'))
            agent.setup_codex_models({})
        upgrade.assert_not_called()
        self.restart.assert_not_called()
        self.assertEqual(len(self.written),1)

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
        agent.CODEX_ADAPTER_VERSION = '0.178.0'
        with patch.object(agent, 'codex_probe', return_value=(PROBE, '')), patch.object(agent, 'upgrade_codex') as upgrade:
            agent.setup_codex_models({})
        upgrade.assert_called_once()
        self.assertEqual(upgrade.call_args.args[:2], ('0.178.0', '0.178.0'))
        self.restart.assert_called_once()

    def test_broken_install_is_reinstalled(self):
        with patch.object(agent, 'codex_probe', return_value=(None, '缺少 Codex 平台程序')), patch.object(agent, 'upgrade_codex') as upgrade:
            agent.setup_codex_models({})
        upgrade.assert_called_once()
        self.restart.assert_called_once()

    def test_not_logged_in_leaves_models_alone(self):
        self.listing = {'login': False}
        with patch.object(agent, 'codex_probe', return_value=(PROBE, '')):
            with self.assertRaisesRegex(RuntimeError, 'codex login'):
                agent.setup_codex_models({})
        self.assertEqual(self.written, [])
        self.assertFalse((self.state / 'codex-models.json').exists())

    def test_not_logged_in_during_full_deploy_is_not_a_failure(self):
        self.listing = {'login': False}
        agent.CODEX_ADAPTER_VERSION = '0.178.0'
        with patch.object(agent, 'codex_probe', return_value=(PROBE, '')), patch.object(agent, 'upgrade_codex') as upgrade:
            agent.setup_codex_models({'deferLogin': True})
        upgrade.assert_called_once()
        self.assertEqual(self.written, [])
        self.assertFalse((self.state / 'codex-models.json').exists())
        self.assertTrue(any('codex login' in line for line in self.lines))

    def test_first_install_uses_sdk_override_even_when_upstream_had_a_binary(self):
        with patch.object(agent, 'codex_installed', return_value=False), patch.object(agent, 'codex_probe', return_value=(PROBE, '')), \
                patch.object(agent, 'upgrade_codex') as upgrade:
            agent.setup_codex({})
        upgrade.assert_called_once()
        self.assertIn('codex.js', agent.CODEX_COMMAND.read_text(encoding='utf8'))

    def test_deployment_waits_for_the_database_and_respects_existing_credentials(self):
        responses = [OSError('service starting'), (503, {}), (200, {'needsSetup': False})]
        with patch.object(agent, 'cloud_request', side_effect=responses) as request, patch.object(agent, 'active', return_value=True), \
                patch.object(agent.time, 'sleep') as wait:
            status = agent.wait_cloud_ready()
            self.assertIsNone(agent.setup_cloud_account(status))
        self.assertEqual(wait.call_count, 2)
        self.assertEqual(request.call_count, 3)

    def test_unavailable_cloud_does_not_initialize_accounts(self):
        with patch.object(agent, 'cloud_request', return_value=(503, {})), patch.object(agent.time, 'sleep'), \
                patch.object(agent, 'write') as write:
            with self.assertRaisesRegex(RuntimeError, 'CloudCLI'):
                agent.setup_cloud_account()
            write.assert_not_called()

    def test_linux_packages_match_machine(self):
        for machine, expected in [('x86_64', 'x64'), ('aarch64', 'arm64')]:
            with patch.object(agent.os, 'uname', return_value=SimpleNamespace(machine=machine), create=True):
                self.assertEqual(agent.cloud_architecture(), expected)
        with patch.object(agent.os, 'uname', return_value=SimpleNamespace(machine='unsupported'), create=True):
            with self.assertRaisesRegex(RuntimeError, '不支持'):
                agent.cloud_architecture()

    def test_reinstall_preserves_account_and_requires_confirmation_for_replacement(self):
        existing = {'username':'existing-user','password':'stored-fixture','hostname':'original-host'}
        with patch.object(agent, 'read_config', return_value=existing), patch.object(agent, 'run', return_value=done()) as run:
            agent.setup_account({'username':'', 'password':'', 'hostname':''})
            self.assertEqual(json.loads((self.state/'account.json').read_text()), existing)
            self.assertEqual([c.args[0][0] for c in run.call_args_list], ['id','hostnamectl'])
            for supplied in [None,'different-user']:
                with self.assertRaisesRegex(RuntimeError, '确认'):
                    agent.setup_account({'username':'workspace','replaceUsername':supplied})
            self.assertFalse(any(c.args[0][0] in {'useradd','systemctl'} for c in run.call_args_list))
            with patch.object(agent, 'Path', return_value=self.state/'empty-mounts'), patch.object(agent.pwd,'getpwnam',return_value=SimpleNamespace(pw_uid=999),create=True), \
                    patch.object(agent,'run',side_effect=lambda args,*a,**k:done(code=1 if args[0]=='pgrep' else 0)):
                with self.assertRaisesRegex(RuntimeError, '拒绝覆盖'):
                    agent.setup_account({'username':'workspace','replaceUsername':'existing-user'})

    def test_cloud_upgrade_restarts_active_service_only_when_necessary(self):
        # Mock every remote operation, including the unit and drop-in paths.
        dist = self.app/'node_modules/@cloudcli-ai/cloudcli/dist-server/server'
        dist.mkdir(parents=True)
        (dist/'index.js').touch()
        (self.app/'node_modules/@vscode/ripgrep-linux-x64').mkdir(parents=True)
        installed = []
        commands = []

        def system_path(value):
            self.assertTrue(value.startswith('/etc/systemd/'))
            return self.state / Path(value).name

        def stream(args,*unused):
            installed.append(args)
            self.versions['@cloudcli-ai/cloudcli'] = agent.CLOUD_VERSION

        hooks = {'Path':system_path,'account':lambda:{'username':'test-user'},
                 'home':lambda:self.state,'cloud_architecture':lambda:'x64',
                 'secure_root_directory':lambda *a:None,'apt':lambda *a:None,
                 'setup_git_identity':lambda:None,'user_write':lambda *a:None,
                 'setup_cloud_account':lambda status:None,'setup_cloud_onboarding':lambda options:None,
                 'wait_cloud_ready':lambda:{'needsSetup':False}, 'stream':stream,
                 'run':lambda cmd,*args,**kwargs:commands.append(cmd) or done(),
                 'write':lambda path,content,*args:path.write_text(content,encoding='utf-8')}
        with patch.multiple(agent,**hooks), patch.object(agent,'active',return_value=False) as active:
            agent.setup_cloud({})
            self.assertFalse(any('restart' in c for c in commands))
            self.assertEqual(installed,[])
            unit = (self.state/'safe-code-cloudcli.service').read_text(encoding='utf-8')
            adapter = self.app/'codex-context.mjs'
            self.assertIn('--import ' + str(adapter) + ' ', unit)
            self.assertNotIn('NODE_OPTIONS=--import', unit)
            self.assertEqual(adapter.read_text(encoding='utf-8'), agent.CONTEXT_SCRIPT.read_text(encoding='utf-8'))
            self.assertTrue(agent.codex_adapter_current())
            active.return_value=True
            self.versions['@cloudcli-ai/cloudcli']='1.35.0'
            self.assertTrue(agent.cloud_update_available())
            agent.setup_cloud({})
            self.assertEqual(len(installed),1)
            self.assertIn('--include=optional',installed[0])
            self.assertEqual(commands.count(['systemctl','restart','safe-code-cloudcli']),1)
            agent.setup_cloud({})
            self.versions['@cloudcli-ai/cloudcli']='1.99.0'
            agent.setup_cloud({})
            self.assertFalse(agent.cloud_update_available())
            self.assertEqual(len(installed),1)
            self.assertEqual(commands.count(['systemctl','restart','safe-code-cloudcli']),1)

            adapter.write_text('stale')
            self.assertFalse(agent.codex_adapter_current())
            agent.setup_cloud({})
            self.assertTrue(agent.codex_adapter_current())
            self.assertEqual(commands.count(['systemctl','restart','safe-code-cloudcli']),2)
            (self.state/'safe-code-cloudcli.service').write_text('ExecStart=node cli.js')
            self.assertFalse(agent.codex_adapter_current())

    def test_incomplete_or_duplicate_model_data_is_not_written(self):
        for data in [[{'id':'gpt-a'}, {'id':'gpt-a'}], [{'id':'valid'}, {}], ['malformed']]:
            self.listing={'login':True,'models':data}
            with patch.object(agent,'codex_probe',return_value=(PROBE,'')), self.assertRaisesRegex(RuntimeError,'未修改'):
                agent.setup_codex_models({})
            self.assertEqual(self.written,[])

    def test_model_refresh_respects_custom_entries_and_existing_sessions(self):
        import sqlite3
        from contextlib import closing
        root=self.state/'fixture'
        db=root/'.local/state/safe-code-cloud/auth.db'
        db.parent.mkdir(parents=True)
        with closing(sqlite3.connect(db)) as conn:
            conn.executescript("""
            CREATE TABLE provider_models(provider,model_id,model_name,sort_order,effort_values,effort_default,updated_at,UNIQUE(provider,model_id));
            CREATE TABLE app_config(key PRIMARY KEY,value);
            CREATE TABLE sessions(provider,model,effort,updated_at);
            INSERT INTO provider_models VALUES('codex','local-team','Team alias',0,'["high"]','high',NULL);
            INSERT INTO sessions VALUES('codex','local-team','high',NULL);
            INSERT INTO sessions VALUES('codex','gone','low',NULL);
            """)
            conn.commit()
            # Old versions recorded all visible IDs without ownership evidence.
            agent.CODEX_STATE.write_text(json.dumps({'models':['local-team']}))
            def execute(args,stdin=None,timeout=5):
                if args[0]=='node':return done(json.dumps(self.listing))
                self.assertEqual(args, ['python3','-I','-c',agent.CODEX_MODELS_DB])
                return subprocess.run([sys.executable,'-I','-B','-X','utf8','-c',args[-1]],input=stdin,
                                      env={**os.environ,'HOME':str(root)},text=True,encoding='utf-8',capture_output=True,timeout=10)
            def refresh(*ids):
                self.listing={'login':True,'models':[dict(MODELS['models'][0], id=mid, name=mid) for mid in ids]}
                with patch.object(agent,'as_work_user',execute),patch.object(agent,'codex_probe',return_value=(PROBE,'')):
                    agent.setup_codex_models({})
                return json.loads(agent.CODEX_STATE.read_text())
            state=refresh('primary','local-team','gone','mine')
            self.assertCountEqual(state['managed'],['primary','gone','mine'])
            conn.execute("UPDATE provider_models SET model_name='My alias' WHERE model_id='mine'")
            conn.commit()
            state=refresh('primary')
            self.assertEqual(state['managed'],['primary'])
            rows=conn.execute("SELECT model_id,model_name FROM provider_models ORDER BY model_id").fetchall()
            self.assertEqual(rows,[('local-team','Team alias'), ('mine','My alias'), ('primary','primary')])
            self.assertEqual(conn.execute("SELECT model,effort FROM sessions ORDER BY rowid").fetchall(),
                             [('local-team','high'),('primary',None)])
            self.assertTrue(db.with_name('auth.db.before-gpt-models').exists())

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
