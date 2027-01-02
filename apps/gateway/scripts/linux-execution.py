"""Offline Linux process test, run only as PID 1 in a fresh private network/mount/PID namespace.

Linux tools in .cf-local/toolchains/sr-linux are prepared separately. No useradd, systemd changes,
external requests, real server configuration, or persistent credentials. All guest files live in tmpfs.
"""
from contextlib import closing
import ctypes
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import select
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[3]
TOOLS = ROOT / '.cf-local/toolchains/sr-linux'
TEMP = ROOT / '.cf-local/tmp'
GATEWAY = ROOT / 'apps/gateway/dist/claudefans-gateway.mjs'
TEST = Path(__file__).with_name('linux-execution.cjs')
NODE = '/opt/node'
BUNDLE = '/opt/gateway.mjs'
CENTRAL = 58000
SHARED = 58003
ALIAS = '/home/control/claudefans-projects'
USERS = {'a' * 16: 58001, 'b' * 16: 58002}
SERVICE = ROOT / 'vps/gateway/execution_service.py'


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def file(path, body, uid=0, mode=0o644):
    path = Path(path)
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(body, encoding='utf-8')
    os.chown(path, uid, uid)
    path.chmod(mode)


def install(guest):
    # Only system binaries, not real HOME, /etc, writable disks or real credential files.
    for name in ('lib', 'lib64', 'bin', 'sbin'):
        (guest / name).symlink_to('usr/' + name)
    for name in ('usr/bin', 'usr/lib', 'usr/lib64', 'usr/share', 'usr/libexec', 'usr/sbin'):
        origin = Path('/') / name
        if not origin.is_dir():
            continue
        dest = guest / name
        dest.mkdir(parents=True, exist_ok=True)
        run('mount', '--bind', origin, dest)
        run('mount', '-o', 'remount,bind,ro,nosuid,nodev', dest)
    (guest / 'dev').mkdir()
    file(guest / 'home/control/owner', 'test-control-only', CENTRAL, 0o600)
    for name in ('null', 'urandom', 'random', 'zero', 'tty', 'full'):
        dest = guest / 'dev' / name
        dest.touch()
        run('mount', '--bind', '/dev/' + name, dest)
    (guest / 'dev/fd').symlink_to('/proc/self/fd')
    for fd, name in enumerate(('stdin', 'stdout', 'stderr')):
        (guest / 'dev' / name).symlink_to('/proc/self/fd/' + str(fd))
    for name in ('dev/pts', 'dev/shm', 'proc', 'opt/cloud', 'run/smartrouter', 'etc/smartrouter/workers', 'tmp',
                 'etc/smartrouter/guards', 'srv/smartrouter/users', 'control/state', 'control/projects'):
        (guest / name).mkdir(parents=True)
    run('mount', '-t', 'devpts', '-o', 'newinstance,ptmxmode=0666,mode=0620', 'devpts', guest / 'dev/pts')
    (guest / 'dev/ptmx').symlink_to('pts/ptmx')
    (guest / 'tmp').chmod(0o1777)
    run('mount', '-t', 'proc', '-o', 'nosuid,nodev,noexec,hidepid=2', 'proc', guest / 'proc')
    run('tar', '-xf', TOOLS / 'linux-cloud.tar', '--no-same-owner', '--no-same-permissions', '-C', guest / 'opt/cloud')
    run('tar','-xzf',TOOLS / 'claude-sdk.tgz','-C',guest / 'opt','--strip-components=1','package/claude')
    (guest / 'opt/claude').chmod(0o755)
    for src, dst in [(GATEWAY, 'gateway.mjs'), (TOOLS / 'node/bin/node', 'node'),
                     (TEST.with_name('linux-claude.cjs'), 'linux-claude.cjs'),
                     (TOOLS / 'bin/codex', 'codex'), (TOOLS / 'bin/rg', 'rg'), (TOOLS / 'bin/bwrap', 'bwrap'), (TEST, 'test.cjs')]:
        shutil.copyfile(src, guest / 'opt' / dst)
        (guest / 'opt' / dst).chmod(0o755)
    # Supply the Linux optional package using the same pinned CLI and resources as the native adapter.
    platform = guest / 'opt/cloud/node_modules/@openai/codex-linux-x64'
    platform.mkdir(exist_ok=True)
    run('tar','-xzf',TOOLS / 'codex.tgz','-C',platform,'--strip-components=1','package/package.json',
        'package/vendor/x86_64-unknown-linux-musl/codex-package.json')
    vendor = platform / 'vendor/x86_64-unknown-linux-musl'
    for src, dst in [('codex','bin/codex'),('bwrap','codex-resources/bwrap'),('rg','codex-path/rg')]:
        (vendor / dst).parent.mkdir(parents=True,exist_ok=True)
        os.link(guest / 'opt' / src, vendor / dst)
    file(guest / 'etc/hosts', '127.0.0.1 localhost\n')
    file(guest / 'etc/nsswitch.conf', 'passwd: files\ngroup: files\nhosts: files\n')
    file(guest / 'etc/ssl/openssl.cnf', '')
    file(guest / 'etc/os-release', 'ID=ubuntu\nVERSION_ID="22.04"\n')
    users = [('control', CENTRAL, '/control')] + [('sr_' + name[0], uid, '/srv/smartrouter/users/' + name + '/home') for name, uid in USERS.items()]
    file(guest / 'etc/passwd', 'root:x:0:0::/root:/bin/false\n' +
         ''.join(f'{name}:x:{uid}:{uid}::{home}:/usr/sbin/nologin\n' for name, uid, home in users))
    file(guest / 'etc/group', 'root:x:0:\n' + f'sr-shared:x:{SHARED}:sr_a,sr_b\n' +
         ''.join(f'{name}:x:{uid}:\n' for name, uid, _ in users))
    for path in ('control', 'control/state', 'control/projects'):
        os.chown(guest / path, CENTRAL, CENTRAL)
        (guest / path).chmod(0o700)
    run('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-days', '1', '-keyout', guest / 'control/state/key.pem',
        '-out', guest / 'control/state/cert.pem', stderr=subprocess.DEVNULL)
    for name in ('cert.pem','key.pem'):
        os.chown(guest / 'control/state' / name, CENTRAL, CENTRAL)
    for name in USERS:
        run('mount','-t','tmpfs','-o','nosuid,nodev,mode=0700,size=128m','tmpfs',
            make_mount(guest / 'srv/smartrouter/users' / name))


def make_mount(path):
    path.mkdir()
    return path


def restrict(uid):
    def drop():
        if uid in USERS.values():
            user = next(name for name, owner in USERS.items() if owner == uid)
            libc = ctypes.CDLL(None, use_errno=True)
            tmp = ('/srv/smartrouter/users/' + user + '/tmp').encode()
            if libc.unshare(0x00020000) or libc.mount(tmp, b'/tmp', None, 4096, None):
                raise OSError(ctypes.get_errno(), 'private /tmp failed')
            if libc.mount(b'tmpfs', b'/home', b'tmpfs', 6, b'mode=0755,size=1m'):
                raise OSError(ctypes.get_errno(), 'private /home failed')
            if uid == 58002:
                Path(ALIAS).mkdir(mode=0o755, parents=True)
                origin = ('/srv/smartrouter/users/' + user + '/projects').encode()
                if libc.mount(origin, ALIAS.encode(), None, 4096, None):
                    raise OSError(ctypes.get_errno(), 'private legacy project alias failed')
            if libc.mount(None, b'/home', None, 39, None):  # remount ro,nosuid,nodev
                raise OSError(ctypes.get_errno(), 'read only /home failed')
        os.setgroups([SHARED] if uid in USERS.values() else [])
        os.setgid(uid)
        os.setuid(uid)
        if ctypes.CDLL(None).prctl(38, 1, 0, 0, 0):
            raise RuntimeError('PR_SET_NO_NEW_PRIVS unavailable')
        os.umask(0o077)
    return drop


CLAUDE_SETTINGS = dict(autoCompactWindow=150000,env=dict(
    ANTHROPIC_BASE_URL='http://127.0.0.1:28891', ANTHROPIC_API_KEY='test-offline-only',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1', DISABLE_AUTOUPDATER='1', DISABLE_TELEMETRY='1'))


def provision(dep):
    sockets, profiles = {}, {}
    accounts = []
    for name, uid in USERS.items():
        root = Path('/srv/smartrouter/users') / name
        os.chown(root,uid,uid)
        os.setxattr(root, 'system.posix_acl_default', dep.default_acl(0))
        sock = socket.socket(socket.AF_UNIX)
        path = f'/run/smartrouter/{name}.sock'
        sock.bind(path)
        os.chown(path, CENTRAL, CENTRAL)
        os.chmod(path, 0o600)
        sock.listen(128)
        sockets[sock] = uid
        user = 'sr_' + name[0]
        cfg = dict(version=1, userId=name, account=user, uid=uid, gid=uid, sharedGid=SHARED, root=str(root),
                   socket=path, engines=['native', 'codex'], limits={},
                   codexBin='/opt/cloud/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex',
                   cloudcliEntry='/opt/cloud/node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js')
        if uid == 58001:
            cfg['claudeBin'] = '/opt/claude'
            cfg['engines'].append('claude')
        if uid == 58002:
            cfg['legacyWorkRoot'] = ALIAS
            cfg['engines'] = []
        profiles[uid] = f'/etc/smartrouter/workers/{name}.json'
        file(profiles[uid], json.dumps(cfg))
        dep.directories(cfg, True)
        home = root / 'home'
        file(home / 'owner', user, uid, 0o600)
        if uid == 58001:
            file(home / '.claude/settings.json', json.dumps(CLAUDE_SETTINGS), uid, 0o600)
            os.chown(home / '.claude',uid,uid)
            (home / '.claude').chmod(0o700)
        file(home / '.codex/config.toml',
             'model = "gpt-5.4"\nmodel_provider = "local_fixture"\ncheck_for_update_on_startup = false\n'
             '[model_providers.local_fixture]\nname = "local_fixture"\nbase_url = "http://127.0.0.1:28802/v1"\n'
             'wire_api = "responses"\nrequires_openai_auth = false\n', uid, 0o600)
        os.chown(home / '.codex',uid,uid)
        (home / '.codex').chmod(0o700)
        accounts.append(dict(id=name, name=user, account=user, enabled=uid != 58002, createdAt=100, limits={'concurrency':1}))
    file('/control/state/state.json', json.dumps(dict(version=1, keys=[], directory={'users':accounts,'revision':1},
         limits={'total':2,'perKey':2,'memoryPercent':0,'queue':9})), CENTRAL, 0o600)
    file('/control/owner', 'admin-test-only', CENTRAL, 0o600)
    file('/control/config.json',json.dumps(dict(tls='static',listen={'host':'127.0.0.1','port':28801},
         stateDir='/control/state', workRoot=ALIAS, codexBin=False, agy={'bin':False},
         executionOnly=True)),CENTRAL,0o600)
    return sockets, profiles


def migrate_guest(migration, profile_path):
    """Capture two real Codex rollouts, then migrate only their metadata and private files."""
    profile = json.loads(Path(profile_path).read_text())
    uid, user = profile['uid'], profile['userId']
    assert profile['engines'] == [] and profile['legacyWorkRoot'] == ALIAS
    ticket = secrets.token_urlsafe(32)
    digest = hashlib.sha256(ticket.encode()).hexdigest()
    # A previously rotated key's stable project ID differs from its current authentication ID.
    previous = secrets.token_urlsafe(32)
    key = hashlib.sha256(previous.encode()).hexdigest()[:16]
    mapping = migration.validate_map(dict(version=1, batchId=uuid4().hex, gatewayUser='control',
                                          userId=user, keyIds=[key]), required=True)
    image = Path('/migration-image')
    image.mkdir(mode=0o700)
    file(image / '.sr-offline-image', 'SmartRouter fixture v1\n')
    layout = migration.Layout(mapping, image=image)
    project = f'{ALIAS}/{key}/name-123abc'
    folder = r'C:\迁移 验收'
    contents = 'SmartRouter 迁移字节检验\n'
    native, cloud, project_id = 'cx-' + str(uuid4()), str(uuid4()), str(uuid4())
    for name in ('', 'home', 'projects', 'state', 'tmp'):
        path = layout.target / name
        path.mkdir(mode=0o700, parents=True)
        os.chown(path, uid, uid)
    file(layout.profile, json.dumps(profile))
    file(layout.cfg, json.dumps(dict(stateDir=layout.logical(layout.state), workRoot=ALIAS, executionOnly=True)),
         CENTRAL, 0o600)
    file(layout.installed, json.dumps(dict(user='control', home='/home/control', version='0.58.0',
                                         bundle=migration.BUNDLE, config=layout.logical(layout.cfg), executionOnly=True)))
    layout.bundle.parent.mkdir(parents=True)
    shutil.copyfile(BUNDLE, layout.bundle)
    state_file = Path('/control/state/state.json')
    state = json.loads(state_file.read_text())
    assert not next(row['enabled'] for row in state['directory']['users'] if row['id'] == user)
    state['keys'] = [dict(id=key, digest=digest, projects=[project], note='migration', createdAt=100,
                          revokedAt=None, lastUsedAt=None, providers=['codex'],
                          policy=dict(native=True, nativeOnly=False, host=True, files=True, codexWorkspaceOnly=True),
                          pinnedProjects=[project], pinRevision=3,
                          folders={project: folder}, folderRevisions={project: 4},
                          projectPrompts={project: dict(before='SR_OLD_PROJECT', after='')})]
    file(layout.json, json.dumps(state), CENTRAL, 0o600)
    file(layout.path(project) / '旧文件.txt', contents, CENTRAL, 0o600)
    destination = Path(profile['root'])
    file(layout.home / '.codex/config.toml', (destination / 'home/.codex/config.toml').read_text(), CENTRAL, 0o600)
    for path in (layout.home, layout.state, layout.work, layout.home / '.codex', layout.path(project)):
        os.chown(path, CENTRAL, CENTRAL)
        path.chmod(0o700)

    def legacy_control():
        # Only the seeding process sees the image's old HOME at its historic absolute path.
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.unshare(0x00020000) or libc.mount(os.fsencode(layout.home), b'/home/control', None, 4096, None):
            raise OSError(ctypes.get_errno(), 'legacy image mount failed')
        restrict(CENTRAL)()

    run(NODE, '/opt/test.cjs', 'seed', project, cwd='/control', preexec_fn=legacy_control, timeout=60,
        env=dict(PATH='/opt:/usr/bin:/bin', HOME='/home/control', CODEX_HOME='/home/control/.codex',
                 TMPDIR='/tmp', LANG='C.UTF-8'))
    traces = {}
    for path in (layout.home / '.codex/sessions').rglob('rollout-*.jsonl'):
        body = path.read_text()
        meta = json.loads(body.splitlines()[0])['payload']
        assert meta['cwd'] == project and 'SR_LOCAL_OK' in body
        tags = [tag for tag in ('NATIVE', 'CLOUD') if 'SR_BEFORE_' + tag in body]
        assert len(tags) == 1 and tags[0] not in traces
        traces[tags[0]] = (meta['id'], path)
    assert len(traces) == 2 and traces['NATIVE'][0] != traces['CLOUD'][0]
    local = layout.state / 'native-codex'
    now = int(time.time() * 1000)
    file(local / 'sessions.json', json.dumps({native: dict(id=native, keyId=key, threadId=traces['NATIVE'][0],
         projectPath=project, title='Before migration', createdAt=now, updatedAt=now)}), CENTRAL, 0o600)
    frames = [dict(id=str(uuid4()), sessionId=native, kind='text', role=role, content=text, provider='codex',
                   timestamp='2026-01-01T00:00:00.000Z')
              for role, text in (('user', 'SR_BEFORE_NATIVE'), ('assistant', 'SR_LOCAL_OK'))]
    file(local / (native + '.jsonl'), ''.join(json.dumps(row) + '\n' for row in frames), CENTRAL, 0o600)
    layout.db.parent.mkdir(parents=True)
    with closing(sqlite3.connect(layout.db)) as db:
        db.executescript(migration.SCHEMA + 'CREATE TABLE scheduled_messages(id TEXT, session_id TEXT, status TEXT);')
        db.execute('INSERT INTO projects(project_id, project_path, custom_project_name) VALUES(?,?,?)',
                   (project_id, project, 'Migration fixture'))
        # Old CloudCLI's scanner could already have imported the native rollout under its thread ID.
        for tag, session_id in (('CLOUD', cloud), ('NATIVE', traces['NATIVE'][0])):
            thread, transcript = traces[tag]
            db.execute('INSERT INTO sessions(session_id, provider, provider_session_id, project_path, jsonl_path, model) '
                       'VALUES(?,?,?,?,?,?)', (session_id, 'codex', thread, project,
                                                layout.logical(transcript), 'gpt-5.4'))
        db.commit()
    os.chown(layout.db, CENTRAL, CENTRAL)
    report = migration.operate(layout, 'plan')
    fingerprint = report['fingerprint']
    assert fingerprint and not report['conflicts'], report['conflicts']
    assert report['totals']['nativeIndexAliases'] == 1
    selected, = report['keys']
    assert selected['projects'] == selected['cloudSessions'] == selected['nativeSessions'] == 1
    for mode in ('stage', 'verify', 'switch'):
        result = migration.operate(layout, mode, fingerprint)
        assert result['fingerprint'] == fingerprint and result['routesChanged'] == (mode == 'switch')
    assert result['enabled'] is False and not layout.lock.exists()
    assert json.loads(layout.profile.read_text())['engines'] == []
    with closing(migration.database(layout.target / 'state/cloud.db')) as db:
        assert [row[0] for row in db.execute('SELECT session_id FROM sessions')] == [cloud]
    # Transfer the verified image tree into the existing per-user tmpfs. The only pre-existing
    # files here are the guest's local model configuration and ownership sentinel.
    for source in sorted(layout.target.rglob('*')):
        target = destination / source.relative_to(layout.target)
        if source.is_dir():
            target.mkdir(exist_ok=True)
        else:
            assert source.is_file() and not target.exists()
            shutil.copy2(source, target)
        os.chown(target, uid, uid)
        target.chmod(source.stat().st_mode & 0o777)
    file(state_file, layout.json.read_text(), CENTRAL, 0o600)
    file('/control/migrated.json', json.dumps(dict(id=key, secret=ticket, previous=previous,
         project=project, projectId=project_id, threads={tag: item[0] for tag, item in traces.items()},
         folder=folder, contents=contents, sessions=dict(NATIVE=native, CLOUD=cloud))), CENTRAL, 0o600)
    # Explicit administrator approval after switch, before users.save enables this account.
    file(profile_path, json.dumps({**profile, 'engines': ['native', 'codex']}))
    print('PASS real Codex threads, deduplicated old CloudCLI index, plan/stage/verify/switch, inactive target', flush=True)
    return destination, project, native, cloud, {tag: item[0] for tag, item in traces.items()}


def check_migration(destination, project, native, cloud, threads):
    """Verify that resume appended to exactly the original rollouts on disk."""
    sessions = json.loads((destination / 'state/native-codex/sessions.json').read_text())
    assert sessions[native]['threadId'] == threads['NATIVE'] and sessions[native]['projectPath'] == project
    with closing(sqlite3.connect((destination / 'state/cloud.db').as_uri() + '?mode=ro', uri=True)) as db:
        thread, cwd, record = db.execute('SELECT provider_session_id, project_path, jsonl_path FROM sessions '
                                         'WHERE session_id=?', (cloud,)).fetchone()
    assert thread == threads['CLOUD'] and cwd == project
    for tag, thread in threads.items():
        path, = (destination / 'home/.codex/sessions').rglob('rollout-*' + thread + '.jsonl')
        if tag == 'CLOUD':
            assert Path(record) == path
        body = path.read_text()
        assert 'SR_BEFORE_' + tag in body and 'SR_AFTER_' + tag in body
        contexts = [row['payload']['cwd'] for row in map(json.loads, body.splitlines()) if row['type'] == 'turn_context']
        assert len(contexts) >= 2 and all(cwd == project for cwd in contexts)
    print('PASS original rollout IDs, CloudCLI private DB pointer and cwd across resumed turns', flush=True)


def supervise(dep, migration):
    sockets, profiles = provision(dep)
    migrated = migrate_guest(migration, profiles[58002])
    active = {}
    env = dict(PATH='/opt:/usr/bin:/bin', HOME='/control', LANG='C.UTF-8', TMPDIR='/control')
    client = subprocess.Popen([NODE,'/opt/test.cjs'], cwd='/control', preexec_fn=restrict(CENTRAL), env=env)
    stop = time.monotonic() + 240
    while client.poll() is None:
        if time.monotonic() > stop:
            raise TimeoutError('Linux test timeout')
        for sock, proc in list(active.items()):
            if proc.poll() is not None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                del active[sock]
        ready, _, _ = select.select([s for s in sockets if s not in active], [], [], 0.05)
        for sock in ready:
            uid = sockets[sock]
            fd = sock.fileno()
            script = 'import os;os.dup2(' + str(fd) + ',3,inheritable=True);os.set_inheritable(3,True);os.execv("/opt/node",' + repr(
                [NODE, BUNDLE,'worker','--config',profiles[uid]]) + ')'
            active[sock] = subprocess.Popen(['/usr/bin/python3','-ISB','-c',script], pass_fds=(fd,),
                preexec_fn=restrict(uid), start_new_session=True, env=dict(PATH=env['PATH'],LANG=env['LANG']))
    if client.returncode:
        raise RuntimeError('gateway scenarios failed')
    # Wait for service shutdown before inspecting transient tool directories.
    for proc in active.values():
        proc.wait(timeout=10)
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    for user, uid in USERS.items():
        base = Path('/srv/smartrouter/users') / user
        assert (base / 'state/cloud.db').stat().st_uid == uid
        assert (base / 'state/cloud-identity.json').stat().st_uid == uid
        assert not (base / 'state/admin.sock').exists()
        state = json.loads((base / 'state/state.json').read_text())
        assert all(k['userId'] == user and k['digest'].endswith('0' * 48) for k in state['keys'])
        # The CLI creates symlinks to its root-owned binaries. Check owners of the links themselves.
        foreign = [str(file.relative_to(base)) for file in base.rglob('*') if file.lstat().st_uid != uid]
        assert not foreign, foreign[:8]
    # Check the actual CLI's persisted compaction event in both execution modes.
    sessions = Path('/srv/smartrouter/users/' + 'a'*16 + '/home/.codex/sessions')
    expected = {f'SR_{engine}_COMPACT_{n}': int(n > 80000) for engine in ('NATIVE', 'CLOUD') for n in (65000,81000)}
    observed = {}
    for rollout in sessions.rglob('rollout-*.jsonl'):
        body = rollout.read_text()
        for marker in expected:
            if marker in body:
                assert marker not in observed
                events = [json.loads(line) for line in body.splitlines() if line]
                observed[marker] = sum(row.get('type') == 'compacted' for row in events)
    assert observed == expected, observed
    print('PASS native and CloudCLI Codex compaction at configured 80000, below / above on the same model',flush=True)
    claude = sessions.parents[1] / '.claude'
    settings = json.loads((claude / 'settings.json').read_text())
    # The gateway registers its interjection hooks once. No turn may change the settings underneath them.
    assert settings.pop('hooks', None)
    assert settings == CLAUDE_SETTINGS
    compactions = {}
    for path in (claude / 'projects').rglob('*.jsonl'):
        body = path.read_text()
        for window in (180000,100000):
            if f'SR_CLAUDE_{window}_TURN_3' not in body:
                continue
            assert window not in compactions and f'SR_CLAUDE_{window}_TURN_0' in body
            rows = [json.loads(line) for line in body.splitlines() if line]
            compactions[window] = [r.get('compactMetadata',{}).get('trigger') for r in rows
                                   if r.get('subtype') == 'compact_boundary']
    assert compactions == {180000:[],100000:['auto']}, compactions
    print('PASS Claude real auto compact boundary at 100000 vs 180000, user compaction and environment intact', flush=True)
    check_migration(*migrated)
    assert Path('/home/control/owner').read_text() == 'test-control-only'
    assert not Path(ALIAS).exists()
    print('PASS historical project paths exist only in the intended private mount',flush=True)
    print('PASS private CloudCLI databases, UID file ownership, no admin endpoint or credential digests',flush=True)


def main():
    if (os.getuid() != 0 or os.getpid() != 1 or
            Path(os.environ.get('TMPDIR','')).resolve() != TEMP.resolve()):
        raise SystemExit('Only run through the documented isolated namespace command')
    run('ip','link','set','lo','up')
    if subprocess.check_output(['ip','route','show','default']).strip():
        raise SystemExit('Offline network required')
    spec = importlib.util.spec_from_file_location('execution_service',SERVICE)
    dep = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dep)
    spec = importlib.util.spec_from_file_location('migrate_workbench', SERVICE.with_name('migrate_workbench.py'))
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    guest = Path(tempfile.mkdtemp(dir=TEMP,prefix='sr-worker-'))
    try:
        run('mount','-t','tmpfs','-o','nosuid,mode=0755,size=3g','tmpfs',guest)
        try:
            install(guest)
            child = os.fork()
            if not child:
                # User namespaces used by the CLI sandbox require a true mount root.
                # Change only this child's private mount namespace, never the host.
                try:
                    libc = ctypes.CDLL(None, use_errno=True)
                    if os.uname().machine != 'x86_64' or libc.unshare(0x00020000):
                        raise RuntimeError('private mount namespace unavailable')
                    os.chdir(guest)
                    os.mkdir('.previous')
                    if libc.syscall(155, b'.', b'.previous'):
                        raise OSError(ctypes.get_errno(), 'pivot_root failed')
                    os.chdir('/')
                    if libc.umount2(b'/.previous',2):
                        raise OSError(ctypes.get_errno(), 'old root still mounted')
                    os.rmdir('/.previous')
                    supervise(dep, migration)
                except BaseException:
                    import traceback
                    traceback.print_exc()
                    os._exit(1)
                os._exit(0)
            if os.waitpid(child,0)[1] != 0:
                raise SystemExit(1)
        finally:
            run('umount','-l',guest)
    finally:
        guest.rmdir()


if __name__ == '__main__':
    main()
