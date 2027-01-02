"""Exercise the actual migration against a disconnected tree, never a real homedir or service."""
from contextlib import closing, redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('migration', Path(__file__).parents[1] / 'vps/gateway/migrate_workbench.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

USER = 'e' * 16
KEY = 'a' * 16
OTHER = 'b' * 16
A = '/home/workspace/claudefans-projects/' + KEY + '/alpha-a1b2c3'
B = '/home/workspace/claudefans-projects/' + OTHER + '/beta-b1b2c3'
SESSION = 'cx-11111111-2222-4333-8444-555555555555'
THREAD = 'eeeeeeee-2222-4333-8444-555555555555'
CODEX = 'bbbbbbbb-2222-4333-8444-555555555555'
CLAUDE = 'cccccccc-2222-4333-8444-555555555555'
AGY = 'agy-55555555-2222-4333-8444-555555555555'
PLAN = 'sr-11111111-2222-4333-8444-555555555555'
MAPPING = dict(version=1, gatewayUser='workspace', userId=USER, keyIds=[KEY], batchId='4' * 32)
PRIVATE = 'fixture-sentinel-do-not-print'


def put(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content if isinstance(content, bytes) else m.encode(content))


def key(kid, path):
    return dict(id=kid, digest=kid + '2' * 48, note='private key note', createdAt=111, lastUsedAt=None,
                revokedAt=None, projects=[path], policy=dict(host=True, files=True, native=True,
                nativeFullAccess=True, projectSkills=True, codexWorkspaceOnly=False), host={'secret': PRIVATE},
                folders={path: r'S:\lab'}, projectPrompts={path: {'before': 'hello', 'after': ''}},
                folderRevisions={path: 4})


class Migration(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name).absolute()
        # The synthetic image is never a deployment. On DrvFS, don't try to alter any real uid/gid.
        if os.geteuid() == 0:
            check = patch.object(m.os, 'geteuid', return_value=1000)
            check.start()
            self.addCleanup(check.stop)
        self.no_services = patch.object(m.subprocess, 'run', side_effect=AssertionError('real service'))
        self.no_services.start()
        self.addCleanup(self.no_services.stop)
        put(self.base / '.sr-offline-image', b'SmartRouter fixture v1')
        self.mapping = self.base / 'private.json'
        put(self.mapping, MAPPING)
        l = self.l = m.Layout(m.validate_map(MAPPING), self.base)
        put(l.bundle, b'mock bundle')
        put(l.installed, dict(version='0.58.0', bundle=m.BUNDLE, user='workspace', home='/home/workspace',
                              config=l.logical(l.cfg), executionOnly=True))
        put(l.cfg, dict(workRoot=l.logical(l.work), stateDir=l.logical(l.state), executionOnly=True, test=PRIVATE))
        put(l.profile, dict(version=1, userId=USER, account='sr_lab', uid=31001, gid=31001, limits={},
                            sharedGid=49001, socket='/run/smartrouter/' + USER + '.sock', cloudcliEntry='/opt/cloud/index.js',
                            root=l.logical(l.target), legacyWorkRoot=l.logical(l.work), engines=[]))
        for d in ('home', 'state', 'projects', 'tmp'):
            (l.target / d).mkdir(parents=True)
        put(l.json, dict(version=1, keys=[key(KEY, A), key(OTHER, B)], limits={}, directory={
            'revision': 1, 'users': [dict(id=USER, name='student', limits={}, enabled=False, createdAt=1)]}))
        put(l.home / '.codex/auth.json', dict(token=PRIVATE))
        put(l.home / '.ssh/identity', PRIVATE.encode())
        put(l.path(A) / 'papers/研究.txt', '保留结果'.encode())
        put(l.path(A) / '.agents/skills/check/SKILL.md', b'skill')
        (l.path(A) / 'empty').mkdir()
        put(l.path(B) / 'study.txt', PRIVATE.encode())
        self.native = l.state / 'native-codex/sessions.json'
        put(self.native, {SESSION: dict(id=SESSION, keyId=KEY, projectPath=A, threadId=THREAD, updatedAt=1,
                                        createdAt=1, title='private session title')})
        put(self.native.parent / (SESSION + '.jsonl'), b'{"kind":"text","content":"original"}\n')
        put(l.state / 'interjections' / (SESSION + '.json'), [{'id': 'd1'}])
        put(l.state / 'agy/sessions.json', dict(version=1, sessions={AGY: dict(id=AGY, projectPath=A)}))
        self.plan = l.state / 'scheduled' / (PLAN + '.json')
        put(self.plan, dict(id=PLAN, keyId=KEY, sessionId=SESSION, projectPath=A, status='failed', content=PRIVATE))
        self.rollouts = {}
        for thread in (THREAD, CODEX):
            src = l.home / '.codex/sessions/2026/12/08' / ('rollout-2026-12-08T10-00-00-' + thread + '.jsonl')
            put(src, dict(type='session_meta', payload={'cwd': A, 'id': thread}))
            self.rollouts[thread] = src
        claude = l.home / '.claude/projects' / A.replace('/', '-') / (CLAUDE + '.jsonl')
        put(claude, {'cwd': A, 'sessionId': CLAUDE})
        l.db.parent.mkdir(parents=True)
        with closing(sqlite3.connect(l.db)) as db:
            db.executescript(m.SCHEMA + """
                CREATE TABLE users (secret TEXT);
                CREATE TABLE scheduled_messages (id TEXT, session_id TEXT, status TEXT);
                CREATE TABLE superseded_provider_sessions (provider_session_id TEXT,session_id TEXT);
            """)
            db.execute('INSERT INTO users VALUES (?)', (PRIVATE,))
            db.executemany('INSERT INTO projects(project_id,project_path) VALUES (?,?)', [('proj-a', A), ('proj-b', B)])
            db.executemany('INSERT INTO sessions(session_id,project_path,provider,provider_session_id,jsonl_path)'
                           ' VALUES (?,?,?,?,?)',
                           [('cloud-0001', A, 'codex', CODEX, l.logical(self.rollouts[CODEX])),
                            ('cloud-0002', A, 'claude', CLAUDE, l.logical(claude)),
                            ('cloud-0003', B, 'codex', None, None)])
            db.commit()

    def sql(self, statement, args=()):
        with closing(sqlite3.connect(self.l.db)) as db:
            db.execute(statement, args)
            db.commit()

    def cli(self, mode='plan', expected=None, ok=True):
        args = ['--image', str(self.base), '--map', str(self.mapping), '--mode', mode]
        if expected:
            args += ['--expect', expected]
        output = io.StringIO()
        with redirect_stdout(output):
            code = m.main(args)
        raw = output.getvalue()
        self.assertEqual(code, 0 if ok else 2, raw)
        for hidden in (PRIVATE, 'private session title', 'private key note', 'alpha-', 'beta-', 'student',
                       '研究', 'workspace', KEY + '2' * 48, THREAD, str(self.base)):
            self.assertNotIn(hidden, raw)
        return json.loads(raw)

    def staged(self):
        fp = self.cli()['fingerprint']
        self.assertFalse(self.cli('stage', fp)['routesChanged'])
        return fp

    def switched(self):
        fp = self.staged()
        self.assertTrue(self.cli('verify', fp)['verified'])
        self.assertTrue(self.cli('switch', fp)['routesChanged'])
        self.assertFalse(self.l.lock.exists())
        return fp

    def test_redacted_inventory_and_deterministic_plan_do_not_write(self):
        before = m.tree(self.base)
        plan = self.cli()
        self.assertEqual(plan, self.cli())
        self.assertEqual(m.tree(self.base), before)
        self.assertEqual(plan['totals']['selectedProjects'], 1)
        self.assertEqual(plan['totals']['unmappedKeys'], 2)
        self.assertEqual(plan['keys'][0]['nativeSessions'], 1)
        self.assertEqual(plan['keys'][0]['skills'], 1)
        self.assertEqual(plan['keys'][0]['cloudSessions'], 2)
        self.assertEqual(plan['totals']['retainedFailures'], 1)
        put(self.mapping, dict(version=1, gatewayUser='workspace'))
        self.assertIsNone(self.cli()['fingerprint'])
        self.assertEqual(self.cli('stage', '0' * 64, False)['blocked'], 'invalid-map')
        self.assertFalse(self.l.vault.exists())

    def test_task_ledger_is_archived_and_never_dispatched_after_migration(self):
        ledger = self.l.state / 'tasks.json'
        put(ledger, [dict(keyId=KEY, path=A, status='completed', follow='answered'),
                     dict(keyId=KEY, path=A, status='failed', follow='unknown'),
                     dict(keyId=OTHER, path=B, status='running', follow='none')])
        plan = self.cli()
        self.assertEqual(plan['totals']['retainedTasks'], 2)
        self.assertEqual(plan['totals']['unconfirmedTasks'], 1)
        self.switched()
        self.assertFalse((self.l.target / 'state/tasks.json').exists())
        self.assertEqual(m.digest(ledger), m.digest(self.l.vault / 'source' / self.l.logical(ledger)[1:]))

    def test_only_selected_data_and_project_cwd_survive_switch(self):
        l = self.l
        before = m.load(l.json)
        before['keys'][0].update(pinnedProjects=[A, B], manualOrder=[B, A], pinRevision=7, pendingTitles={CLAUDE: A, CODEX: B})
        put(l.json, before)
        source = m.tree(l.home)
        fp = self.staged()
        self.assertTrue(l.lock.exists())
        self.assertEqual(m.load(l.json), before)
        self.assertTrue(self.cli('verify', fp)['verified'])
        self.assertTrue(self.cli('switch', fp)['routesChanged'])
        after = m.load(l.json)
        self.assertNotEqual(after, before)
        self.assertFalse(l.lock.exists())
        self.assertEqual(after['keys'][1], before['keys'][1])
        self.assertEqual(after['keys'][0]['userId'], USER)
        self.assertEqual(after['keys'][0]['skillReview'], [A])
        self.assertEqual(after['keys'][0]['folderRevisions'][A], 5)
        self.assertEqual(after['directory']['users'][0]['account'], 'sr_lab')
        self.assertFalse(after['directory']['users'][0]['enabled'])
        self.assertFalse(after['migration']['users'][USER]['pending'])
        self.assertFalse(after['keys'][0]['policy']['host'])
        self.assertNotIn('nativeFullAccess', after['keys'][0]['policy'])
        for k in ('host', 'folders', 'projectPrompts', 'pinnedProjects', 'manualOrder', 'pinRevision', 'pendingTitles'):
            self.assertNotIn(k, after['keys'][0])
        for rel, item in source.items():
            if item['directory'] or l.home / rel == l.json:
                continue
            self.assertEqual(m.metadata(l.home / rel), item)
        self.assertEqual(m.load(l.vault / 'source' / l.logical(l.json)[1:]), before)
        self.assertEqual(m.digest(l.db), m.digest(l.vault / 'source' / l.logical(l.db)[1:]))
        tgt = l.target / 'projects' / KEY / 'alpha-a1b2c3'
        self.assertEqual(m.tree(tgt, False), m.tree(l.path(A), False))
        self.assertFalse((l.target / 'projects' / OTHER).exists())
        self.assertFalse((l.target / 'state/scheduled').exists())
        for path, folder in m.walk(l.target):
            if not folder:
                data = path.read_bytes()
                self.assertNotIn(PRIVATE.encode(), data)
                self.assertNotIn(before['keys'][0]['digest'].encode(), data)
                self.assertNotIn(B.encode(), data)
        worker = m.load(l.target / 'state/state.json')
        self.assertEqual(len(worker['keys']), 1)
        row = worker['keys'][0]
        self.assertEqual(row['folders'], {A: r'S:\lab'})
        self.assertEqual(row['projectPrompts'][A]['before'], 'hello')
        self.assertEqual(row['projectEpochs'][A], 5)
        self.assertEqual(row['pinnedProjects'], [A])
        self.assertEqual(row['manualOrder'], [A])
        self.assertEqual(row['pinRevision'], 8)
        self.assertEqual(row['pendingTitles'], {CLAUDE: A})
        self.assertEqual(m.load(l.target / 'state/native-codex/sessions.json')[SESSION]['threadId'], THREAD)
        with closing(m.database(l.target / 'state/cloud.db')) as db:
            self.assertEqual({r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")},
                             {'projects', 'sessions'})
            self.assertEqual([r[0] for r in db.execute('SELECT project_path FROM projects')], [A])
            copied = m.query(db, 'sessions', m.SESSION_FIELDS)
            self.assertEqual(len(copied), 2)
            for r in copied:
                self.assertEqual(r['project_path'], A)
                self.assertTrue(l.path(r['jsonl_path']).is_file())
        self.assertEqual(self.cli('switch', fp, False)['blocked'], 'already-migrated')

    def test_quarantine_preserves_later_edits_and_other_users(self):
        self.switched()
        l = self.l
        later = l.target / 'projects' / KEY / 'alpha-a1b2c3/new.txt'
        put(later, b'after cutover')
        state = m.load(l.json)
        state['keys'][1]['note'] = 'later unrelated edit'
        state['keys'][0]['digest'] = 'd' * 64
        put(l.json, state)
        first = self.cli('recovery-plan')
        self.assertEqual(first['action'], 'rollback')
        put(later, b'last update before rollback')
        self.assertEqual(self.cli('rollback', first['fingerprint'], False)['blocked'], 'recovery-plan-changed')
        result = self.cli('rollback', self.cli('recovery-plan')['fingerprint'])
        self.assertFalse(result['enabled'])
        self.assertTrue(result['pending'])
        self.assertEqual((l.vault / result['checkpoint'] / 'source' / l.logical(later)[1:]).read_bytes(), later.read_bytes())
        self.assertTrue(m.load(l.json)['migration']['users'][USER]['pending'])
        verify = self.cli('recovery-plan')
        self.assertEqual(verify['action'], 'recover')
        self.assertFalse(self.cli('recover', verify['fingerprint'])['pending'])
        resumed = m.load(l.json)
        self.assertFalse(resumed['directory']['users'][0]['enabled'])
        self.assertEqual(resumed['keys'][1], state['keys'][1])
        self.assertEqual(resumed['keys'][0]['digest'], 'd' * 64)
        self.assertGreater(resumed['keys'][0]['executionRevision'], state['keys'][0]['executionRevision'])
        self.assertEqual(later.read_bytes(), b'last update before rollback')

    def test_busy_stale_or_unconfirmed_stage_refuses_before_publishing(self):
        l = self.l
        fp = self.cli()['fingerprint']
        before = l.json.read_bytes()
        put(l.root / '.running', b'1')
        self.assertEqual(self.cli('stage', fp, False)['blocked'], 'services-active')
        (l.root / '.running').unlink()
        put(l.path(A) / 'extra', b'new')
        self.assertEqual(self.cli('stage', fp, False)['blocked'], 'plan-changed')
        self.assertEqual(self.cli('stage', None, False)['blocked'], 'expected-fingerprint-required')
        put(l.target / 'home/.codex/auth.json', b'already occupied')
        self.assertIn('target-not-empty', self.cli(ok=False)['conflicts'])
        self.assertFalse(l.lock.exists())
        self.assertFalse(l.vault.exists())
        self.assertEqual(l.json.read_bytes(), before)

    def test_modified_source_backup_and_worker_all_block_cutover(self):
        l = self.l
        before = l.json.read_bytes()
        fp = self.staged()
        for path, reason in [(l.path(A) / 'papers/研究.txt', 'plan-changed'),
                             (l.vault / 'source' / m.BUNDLE[1:], 'backup-mismatch'),
                             (l.target / 'state/state.json', 'private-file-mismatch')]:
            with self.subTest(path=path):
                saved = path.read_bytes()
                timestamp = path.stat().st_mtime_ns
                path.write_bytes(saved + b'x')
                self.assertEqual(self.cli('switch', fp, False)['blocked'], reason)
                self.assertEqual(l.json.read_bytes(), before)
                path.write_bytes(saved)
                os.utime(path, ns=(timestamp, timestamp))
        put(l.target / 'state/extra', b'x')
        self.assertEqual(self.cli('verify', fp, False)['blocked'], 'unexpected-target-data')
        self.assertTrue(l.lock.exists())
        result = self.cli('abandon', fp)
        self.assertTrue(result['partialCopyRetained'])
        self.assertFalse(l.lock.exists())
        self.assertEqual(l.json.read_bytes(), before)
        self.assertTrue((l.target / 'state/extra').exists())

    def test_nonstandard_and_unowned_history_does_not_move(self):
        l = self.l
        row = m.load(self.native)
        row[SESSION]['keyId'] = OTHER
        put(self.native, row)
        self.assertEqual(self.cli(ok=False)['blocked'], 'native-key-mismatch')
        row[SESSION]['keyId'] = KEY
        put(self.native, row)
        rollout = self.rollouts[THREAD]
        saved = rollout.read_bytes()
        put(rollout, {'type': 'session_meta', 'payload': {'cwd': B, 'id': THREAD}})
        self.assertEqual(self.cli(ok=False)['blocked'], 'thread-cwd-or-identity')
        rollout.unlink()
        self.assertEqual(self.cli(ok=False)['blocked'], 'missing-or-duplicate-rollout')
        put(rollout, saved)
        self.sql("UPDATE sessions SET jsonl_path=? WHERE session_id='cloud-0001'", (l.logical(l.home / '.ssh/identity'),))
        self.assertEqual(self.cli(ok=False)['blocked'], 'unverified-cloud-history')
        self.assertFalse(l.vault.exists())

    def test_unsupported_or_pending_items_are_counted_and_never_replayed(self):
        l = self.l
        plan = m.load(self.plan)
        put(self.plan, {**plan, 'status': 'sending'})
        put(l.state / 'tasks.json', [dict(keyId=KEY, path=A, status='completed', follow='waiting')])
        agy = l.state / 'agy/sessions.json'
        state = m.load(agy)
        state['sessions'][AGY]['acpId'] = 'unknown'
        put(agy, state)
        put(l.state / 'interject/undelivered.json', {'content': PRIVATE})
        self.sql("INSERT INTO scheduled_messages VALUES ('item','cloud-0002','pending')")
        self.sql("INSERT INTO superseded_provider_sessions VALUES ('older','cloud-0001')")
        result = self.cli(ok=False)
        for code in ('agy-resume-unverified', 'schedule-not-drained', 'interjections-not-drained',
                     'cloud-schedule-not-drained', 'task-not-drained', 'superseded-thread-review'):
            self.assertEqual(result['conflicts'][code], 1)
        self.assertIsNone(result['fingerprint'])
        self.assertEqual(self.cli('stage', '1' * 64, False)['blocked'], 'resolve-plan-conflicts')
        self.assertFalse(l.lock.exists())
        self.assertTrue(self.plan.exists())

    def test_faults_never_unlock_partial_copy_or_replace_changed_source(self):
        l = self.l
        before = l.json.read_bytes()
        fp = self.cli()['fingerprint']
        with patch.object(m, 'restore_private', side_effect=OSError('no space ' + PRIVATE)):
            self.assertEqual(self.cli('stage', fp, False)['blocked'], 'storage-or-filesystem-error')
        self.assertTrue(l.lock.exists())
        self.assertEqual(self.cli('stage', fp, False)['blocked'], 'batch-or-maintenance-exists')
        self.assertEqual(self.cli('abandon', '9' * 64, False)['blocked'], 'wrong-maintenance-window')
        self.assertEqual(l.json.read_bytes(), before)
        l.json.write_bytes(before + b'\n')
        self.assertEqual(self.cli('abandon', fp, False)['blocked'], 'source-changed')
        l.json.write_bytes(before)
        self.assertTrue(self.cli('abandon', fp)['partialCopyRetained'])
        self.assertFalse(l.lock.exists())

    def test_native_rollout_autodiscovery_does_not_duplicate_the_migrated_session(self):
        l = self.l
        old = self.rollouts[THREAD]
        when = 1611000000000000000
        os.utime(old, ns=(when, when))
        self.sql('INSERT INTO sessions(session_id,provider,provider_session_id,project_path,jsonl_path)'
                 " VALUES (?,'codex',?,?,?)", (THREAD, THREAD, A, l.logical(old)))
        self.assertEqual(self.cli()['totals']['nativeIndexAliases'], 1)
        self.sql("UPDATE sessions SET session_id='different-session' WHERE session_id=?", (THREAD,))
        self.assertEqual(self.cli(ok=False)['blocked'], 'ambiguous-native-alias')
        self.sql("UPDATE sessions SET session_id=? WHERE session_id='different-session'", (THREAD,))
        self.switched()
        self.assertEqual((l.target / 'home' / old.relative_to(l.home)).stat().st_mtime_ns, when)
        with closing(m.database(l.target / 'state/cloud.db')) as db:
            self.assertEqual(len(m.query(db, 'sessions', m.SESSION_FIELDS)), 2)

    def test_one_batch_can_include_multiple_keys_of_one_user(self):
        l = self.l
        state = m.load(l.json)
        state['keys'][0]['userId'] = USER
        state['keys'][1]['userId'] = USER
        put(l.json, state)
        self.assertEqual(self.cli(ok=False)['blocked'], 'key-mapping-conflict')
        put(self.mapping, {**MAPPING, 'keyIds': [OTHER, KEY]})
        home = l.state / 'users' / USER / 'home'
        put(home / '.agents/skills/example/SKILL.md', b'team')
        put(home / '.codex/auth.json', PRIVATE.encode())
        self.assertEqual(self.cli(ok=False)['blocked'], 'missing-or-duplicate-rollout')
        log = self.rollouts[THREAD]
        put(home / log.relative_to(l.home), log.read_bytes())
        log.unlink()
        self.switched()
        self.assertEqual((l.target / 'home/.agents/skills/example/SKILL.md').read_bytes(), b'team')
        self.assertFalse((l.target / 'home/.codex/auth.json').exists())
        self.assertEqual([(row['id'], row['projects']) for row in m.load(l.target / 'state/state.json')['keys']],
                         [(KEY, [A]), (OTHER, [B])])

    def test_cross_batch_edits_survive_later_rollback(self):
        l = self.l
        second = 'c' * 16
        state = m.load(l.json)
        state['directory']['users'].append({**state['directory']['users'][0], 'id': second, 'name': 'second'})
        put(l.json, state)
        self.switched()
        mapping = {**MAPPING, 'userId': second, 'batchId': 'd' * 32, 'keyIds': [OTHER]}
        twin = m.Layout(mapping, self.base)
        for name in ('home', 'projects', 'state', 'tmp'):
            (twin.target / name).mkdir(parents=True)
        put(twin.profile, {**m.load(l.profile), 'userId': second, 'account': 'sr_other', 'uid': 31002,
                           'gid': 31002, 'socket': '/run/smartrouter/' + second + '.sock', 'root': twin.logical(twin.target)})
        put(self.mapping, mapping)
        self.switched()
        put(self.mapping, MAPPING)
        original = m.load(l.json)
        self.cli('rollback', self.cli('recovery-plan')['fingerprint'])
        data = m.load(l.json)
        self.assertEqual(data['keys'][1], original['keys'][1])
        self.assertEqual(data['migration']['users'][second], original['migration']['users'][second])
        self.assertFalse(data['migration']['users'][second]['pending'])
        self.assertTrue(data['migration']['users'][USER]['pending'])

    def test_refuse_unknown_map_versions_ambiguous_identity_and_unsafe_install(self):
        l = self.l
        for bad in [dict(version=True), dict(version=2), dict(gatewayUser='../escape'), dict(userId=USER.upper()),
                    dict(batchId='../'), dict(keyIds=[KEY, KEY]), dict(keyIds=[]), dict(extra=PRIVATE)]:
            put(self.mapping, {**MAPPING, **bad})
            self.assertEqual(self.cli(ok=False)['blocked'], 'invalid-map')
        put(self.mapping, MAPPING)
        cfg = m.load(l.cfg)
        put(l.cfg, {**cfg, 'executionOnly': False})
        self.assertEqual(self.cli(ok=False)['blocked'], 'isolated-gateway-required')
        put(l.cfg, cfg)
        state = m.load(l.json)
        state['keys'][1]['projects'].append(A)
        put(l.json, state)
        self.assertEqual(self.cli(ok=False)['blocked'], 'ambiguous-project-owner')
        (l.root / '.sr-offline-image').unlink()
        self.assertEqual(self.cli(ok=False)['blocked'], 'missing-required-file')

    def test_symlink_hardlink_and_special_files_are_not_copied(self):
        l = self.l
        path = l.path(A) / 'unsafe'
        for link in (lambda: path.symlink_to(l.home / '.ssh/identity'), lambda: os.link(l.home / '.ssh/identity', path),
                     lambda: os.mkfifo(path)):
            try:
                link()
            except (OSError, NotImplementedError):
                # DrvFS has no FIFO support. The regular private tmpfs Linux run exercises all cases.
                continue
            result = self.cli(ok=False)
            self.assertIsNone(result['fingerprint'])
            self.assertTrue(result['conflicts'])
            self.assertFalse(l.lock.exists())
            path.unlink()

    def test_finish_fault_before_and_after_publishing_a_route(self):
        l = self.l
        state = m.load(l.json)
        del state['keys'][0]['folderRevisions']
        put(l.json, state)
        fp = self.staged()
        with patch.object(m, 'release', side_effect=OSError('interrupted after switch')):
            self.cli('switch', fp, False)
        self.assertTrue(l.lock.exists())
        self.assertEqual(m.load(l.json)['keys'][0]['folderRevisions'][A], 2)
        self.assertEqual(self.cli('abandon', fp, False)['blocked'], 'route-already-switched')
        self.assertTrue(self.cli('finish', fp)['routesChanged'])
        for action in ('rollback', 'recover'):
            fingerprint = self.cli('recovery-plan')['fingerprint']
            with patch.object(m, 'publish_state', side_effect=OSError('interrupted before publish')):
                self.cli(action, fingerprint, False)
            self.assertEqual(self.cli('finish', fp, False)['blocked'], 'wrong-maintenance-window')
            self.assertFalse(self.cli('finish', fingerprint)['routesChanged'])
            with patch.object(m, 'release', side_effect=OSError('interrupted after publish')):
                self.cli(action, fingerprint, False)
            saved = l.json.read_bytes()
            l.json.write_bytes(saved + b'\n')
            self.assertEqual(self.cli('finish', fingerprint, False)['blocked'], 'route-changed')
            l.json.write_bytes(saved)
            self.assertTrue(self.cli('finish', fingerprint)['routesChanged'])
            self.assertFalse(l.lock.exists())
        self.assertFalse(m.load(l.json)['directory']['users'][0]['enabled'])

    def test_incomplete_database_and_changed_layout_never_guessed(self):
        l = self.l
        side = Path(str(l.db) + '-wal')
        put(side, b'not drained')
        self.assertEqual(self.cli(ok=False)['blocked'], 'database-checkpoint-required')
        side.unlink()
        profile = m.load(l.profile)
        for changes, code in [({'legacyWorkRoot': '/home/other/claudefans-projects'}, 'invalid-worker'),
                              ({'engines': ['native'], 'codexBin': '/opt/codex'}, 'initial-worker-must-be-inactive'),
                              ({'sharedGid': 31001}, 'invalid-worker'),
                              ({'socket': '/run/smartrouter/other.sock'}, 'invalid-worker'),
                              ({'cloudcliEntry': '/opt/../home/person/index.js'}, 'noncanonical-source'),
                              ({'limits': {'cpuPercent': 100}}, 'resource-limits-differ')]:
            put(l.profile, {**profile, **changes})
            self.assertEqual(self.cli(ok=False)['blocked'], code)
        put(l.profile, profile)
        self.sql('DROP TABLE scheduled_messages')
        self.assertEqual(self.cli(ok=False)['blocked'], 'unsupported-database-schema')


if __name__ == '__main__':
    unittest.main()
