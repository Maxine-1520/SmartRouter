"""Offline, one-user-at-a-time migration of SmartRouter projects.

The default operation is read-only. Never start/stop a service or log into a provider.
A disconnected image uses the exact same copy, route and verification logic as a host.
See docs/MIGRATION.md for the maintenance sequence and credential boundaries.
"""
import argparse
from collections import Counter
from contextlib import closing, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import sqlite3
import stat
import subprocess
import sys
from uuid import uuid4

ID = r'[a-f0-9]{16}'
UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
LEAF = r'[A-Za-z0-9-]{1,32}-[a-f0-9]{6}'
SESSION = r'[A-Za-z0-9_-]{8,80}'
PROJECT_FIELDS = 'project_id,project_path,custom_project_name,isStarred,isArchived'
SESSION_FIELDS = ('session_id,provider,provider_session_id,custom_name,project_path,jsonl_path,model,effort,'
                  'forked_from_session_id,isArchived,created_at,updated_at')
# Create only the two understood metadata tables. CloudCLI initializes its own fresh
# local user, configuration and credentials on first start. Never clone the source DB into the worker.
SCHEMA = """
CREATE TABLE projects (
  project_id TEXT PRIMARY KEY NOT NULL, project_path TEXT NOT NULL UNIQUE,
  custom_project_name TEXT DEFAULT NULL, isStarred BOOLEAN DEFAULT 0, isArchived BOOLEAN DEFAULT 0
);
CREATE TABLE sessions (
  session_id TEXT NOT NULL PRIMARY KEY, provider TEXT NOT NULL DEFAULT 'claude', provider_session_id TEXT,
  custom_name TEXT, project_path TEXT, jsonl_path TEXT, model TEXT, effort TEXT, forked_from_session_id TEXT,
  isArchived BOOLEAN DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (project_path) REFERENCES projects(project_path) ON DELETE SET NULL ON UPDATE CASCADE
);
"""
SYSTEM_PATH = '/usr/sbin:/usr/bin:/sbin:/bin'
BUNDLE = '/opt/claudefans/gateway/claudefans-gateway.mjs'
INSTALL = '/etc/claudefans/gateway.json'
FORMAT = 1
MAX_JSON = 64 * 1024 * 1024
BUFFER = 1024 * 1024


class Blocked(RuntimeError):
    """Only fixed, public diagnostics. Paths, account details and message bodies never appear in reports."""


def require(test, code):
    if not test:
        raise Blocked(code)


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value, re.ASCII) is not None


def encode(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def unique(pairs):
    data = dict(pairs)
    require(len(data) == len(pairs), 'duplicate-json-property')
    return data


def inspect(path, directory=False):
    path = Path(path)
    st = path.lstat()
    require(path.is_absolute() and path.resolve(strict=True) == path, 'linked-or-noncanonical-path')
    if directory:
        require(stat.S_ISDIR(st.st_mode), 'directory-required')
    else:
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, 'linked-or-special-file')
    return st


def exists(path):
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False


@contextmanager
def opened(path):
    st = inspect(path)
    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        require(os.path.samestat(st, os.fstat(fd)), 'file-changed')
        yield stream
        after = os.fstat(fd)
        require((after.st_size, after.st_mtime_ns, after.st_ctime_ns) ==
                (st.st_size, st.st_mtime_ns, st.st_ctime_ns), 'file-changed')


def read(path, limit=MAX_JSON):
    with opened(path) as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit, 'metadata-too-large')
    return data


def decode(data):
    return json.loads(data, object_pairs_hook=unique)


def load(path, default=None):
    return decode(read(path)) if exists(path) or default is None else default


def digest(path):
    with opened(path) as stream:
        value = hashlib.sha256()
        for part in iter(lambda: stream.read(BUFFER), b''):
            value.update(part)
        return value.hexdigest()


def identity(st):
    return st.st_uid, st.st_gid


def directory(path, owner=None):
    if not exists(path):
        directory(path.parent, owner)
        path.mkdir(mode=0o700)
        if owner:
            os.chown(path, *owner, follow_symlinks=False)
    st = inspect(path, True)
    if owner:
        require(identity(st) == owner, 'unexpected-directory-owner')


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write(path, data, owner=None, mode=0o600, replace=None, modified=None):
    """Write a private file, publishing it only after a full fsync. Never overwrite unrecognised data."""
    directory(path.parent, owner)
    temporary = path.with_name('.sr-' + uuid4().hex)
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'wb') as output:
            if isinstance(data, bytes):
                output.write(data)
            else:
                with opened(data) as source:
                    for block in iter(lambda: source.read(BUFFER), b''):
                        output.write(block)
            output.flush()
            if owner:
                os.fchown(output.fileno(), *owner)
            os.fchmod(output.fileno(), mode)
            if modified is not None:
                os.utime(output.fileno(), ns=(modified, modified))
            os.fsync(output.fileno())
        if replace is None:
            require(not exists(path), 'target-not-empty')
        else:
            require(digest(path) == replace, 'concurrent-writer')
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        temporary.unlink(missing_ok=True)


def metadata(path, folder=False):
    st = inspect(path, folder)
    record = dict(uid=st.st_uid, gid=st.st_gid, mode=stat.S_IMODE(st.st_mode), directory=folder)
    # Keep ACLs as data in the protected source manifest only. Never grant the old group access to the new UID.
    names = os.listxattr(path, follow_symlinks=False)
    for key in ('system.posix_acl_access', 'system.posix_acl_default'):
        if key in names:
            record[key] = os.getxattr(path, key, follow_symlinks=False).hex()
    if not folder:
        record.update(size=st.st_size, sha256=digest(path), modified=st.st_mtime_ns)
    return record


def walk(base, skip_socket=None):
    """Do not follow links or cross into submounts, even if they share a device."""
    top = inspect(base, True)
    # os.path.ismount alone misses same-filesystem bind mounts. Include individual mounted files.
    with open('/proc/self/mountinfo', 'rb') as mounts:
        for line in mounts:
            target = re.sub(rb'\\([0-7]{3})', lambda g: bytes([int(g[1], 8)]), line.split(b' ')[4])
            require(not Path(os.fsdecode(target)).is_relative_to(base), 'unexpected-mount')
    pending = [base]
    while pending:
        current = pending.pop()
        require(inspect(current, True).st_dev == top.st_dev, 'unexpected-mount')
        yield current, True
        for entry in sorted(current.iterdir()):
            st = entry.lstat()
            require(st.st_dev == top.st_dev, 'unexpected-mount')
            if entry == skip_socket and stat.S_ISSOCK(st.st_mode):
                continue
            if stat.S_ISDIR(st.st_mode):
                require(not os.path.ismount(entry), 'unexpected-mount')
                pending.append(entry)
            else:
                inspect(entry)
                yield entry, False


def tree(base, with_owners=True):
    result = {}
    for path, folder in walk(base):
        item = metadata(path, folder)
        if not with_owners:
            item = {k: v for k, v in item.items() if k in ('directory', 'size', 'sha256')}
        result[str(path.relative_to(base))] = item
    return result


def database(path):
    inspect(path)
    # immutable is valid only for a quiescent snapshot. Fail on WAL or an incomplete transaction.
    for suffix in ('-wal', '-journal'):
        side = Path(str(path) + suffix)
        if exists(side):
            require(inspect(side).st_size == 0, 'database-checkpoint-required')
    db = sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)
    try:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA query_only=ON')
        require(db.execute('PRAGMA quick_check').fetchone()[0] == 'ok', 'database-not-clean')
        return db
    except BaseException:
        db.close()
        raise


def query(db, table, fields):
    # Only fixed tables and column lists, never accept SQL or identifiers from a plan.
    info = db.execute("SELECT type,sql FROM sqlite_master WHERE name=?", (table,)).fetchone()
    require(info and info[0] == 'table' and 'VIRTUAL' not in info[1].upper(), 'unsupported-database-schema')
    return [dict(row) for row in db.execute('SELECT ' + fields + ' FROM ' + table + ' ORDER BY 1')]


def validate_map(data, required=False):
    require(isinstance(data, dict) and type(data.get('version')) is int and data['version'] == FORMAT and
            matches(r'[a-z][a-z0-9_-]{0,30}', data.get('gatewayUser')) and data['gatewayUser'] != 'root', 'invalid-map')
    if set(data) == {'version', 'gatewayUser'} and not required:
        return data
    keys = data.get('keyIds')
    require(set(data) == {'version', 'gatewayUser', 'userId', 'batchId', 'keyIds'} and
            matches(ID, data['userId']) and matches('[a-f0-9]{32}', data['batchId']) and isinstance(keys, list)
            and 1 <= len(keys) <= 500 and all(matches(ID, k) for k in keys) and len(keys) == len(set(keys)), 'invalid-map')
    return {**data, 'keyIds': sorted(keys)}


class Layout:
    def __init__(self, mapping, image=None):
        self.mapping = mapping
        self.image = image is not None
        self.root = Path(image).absolute() if self.image else Path('/')
        inspect(self.root, True)
        if self.image:
            require(self.root != Path('/') and read(self.root / '.sr-offline-image', 64).strip() == b'SmartRouter fixture v1',
                    'image-marker-required')
        self.user = mapping['gatewayUser']
        self.uid = mapping.get('userId')
        self.selected = set(mapping.get('keyIds', []))
        self.home = self.path('/home/' + self.user)
        self.work = self.home / 'claudefans-projects'
        self.cfg = self.home / '.config/claudefans-gateway/config.json'
        self.state = self.home / '.local/state/claudefans-gateway'
        self.json = self.state / 'state.json'
        self.db = self.home / '.local/state/safe-code-cloud/auth.db'
        self.lock = self.state / '.migration.json'
        self.bundle = self.path(BUNDLE)
        self.installed = self.path(INSTALL)
        if self.uid:
            self.profile = self.path('/etc/smartrouter/workers/' + self.uid + '.json')
            self.target = self.path('/srv/smartrouter/users/' + self.uid)
            self.vault = self.path('/var/lib/smartrouter/migrations/' + mapping['batchId'])

    def path(self, logical):
        require(isinstance(logical, str) and logical.startswith('/') and str(Path(logical)) == logical and
                '..' not in Path(logical).parts and not logical.startswith('//'), 'noncanonical-source')
        return self.root / logical[1:]

    def logical(self, path):
        return '/' + str(path.relative_to(self.root))

    def root_file(self, path):
        st = inspect(path)
        if not self.image:
            require(st.st_uid == 0 and not st.st_mode & 0o022, 'untrusted-deployment')

    def owner(self):
        require(inspect(self.profile).st_size <= 16_384, 'invalid-worker')
        profile = load(self.profile)
        required = {'version', 'userId', 'account', 'uid', 'gid', 'sharedGid', 'root', 'legacyWorkRoot',
                    'socket', 'limits', 'engines', 'cloudcliEntry'}
        binaries = {'native': 'codexBin', 'codex': 'codexBin', 'claude': 'claudeBin', 'agy': 'agyBin'}
        blocked = {'root', 'nobody', 'daemon', 'bin', 'sys', 'sync', 'adm', 'sudo', 'systemd', 'sshd', 'sr-shared', self.user}
        require(isinstance(profile, dict) and required <= profile.keys() <= required.union(binaries.values()) and
                type(profile['version']) is int and profile['version'] == FORMAT and
                matches(r'[a-z][a-z0-9_-]{0,30}', profile['account']) and profile['account'] not in blocked and
                isinstance(profile['engines'], list) and len(set(profile['engines'])) == len(profile['engines']) and
                all(k in binaries and binaries[k] in profile for k in profile['engines']) and
                profile['socket'] == '/run/smartrouter/' + self.uid + '.sock', 'invalid-worker')
        for key in {'cloudcliEntry', *binaries.values()} & profile.keys():
            value = profile[key]
            require(matches(r'/[a-zA-Z0-9/_.@+-]+', value) and self.logical(self.path(value)) == value, 'invalid-worker')
        require(profile['userId'] == self.uid and profile['root'] == self.logical(self.target) and
                profile.get('legacyWorkRoot') == self.logical(self.work) and
                profile['gid'] != profile['sharedGid'] and
                all(type(profile[key]) is int and 0 < profile[key] < 0xffffffff
                    for key in ('uid', 'gid', 'sharedGid')), 'invalid-worker')
        return None if self.image and os.geteuid() != 0 else (profile['uid'], profile['gid'])

    def paused(self):
        if self.image:
            require(not exists(self.root / '.running'), 'services-active')
            return
        require(os.geteuid() == 0, 'root-required')
        name = 'smartrouter-worker-' + self.uid
        for unit in ('claudefans-gateway.service', 'safe-code-cloudcli.service', 'claudefans-cloudcli.service',
                     name + '.service', name + '.socket'):
            result = subprocess.run(['/usr/bin/systemctl', 'show', unit, '--property=LoadState,ActiveState,SubState'],
                                    capture_output=True, text=True, check=True, timeout=10,
                                    env={'PATH': SYSTEM_PATH, 'LC_ALL': 'C'}, cwd='/')
            status = dict(line.split('=', 1) for line in result.stdout.splitlines())
            if unit.endswith('-cloudcli.service') and status.get('LoadState') == 'not-found':
                continue
            require(status.get('LoadState') == 'loaded' and status.get('ActiveState') == 'inactive'
                    and status.get('SubState') == 'dead', 'services-active')
        profile = load(self.profile)
        account = pwd.getpwnam(profile['account'])
        controller = pwd.getpwnam(self.user)
        require((account.pw_uid, account.pw_gid) == self.owner() and account.pw_uid != controller.pw_uid
                and account.pw_dir == self.logical(self.target / 'home')
                and controller.pw_dir == self.logical(self.home), 'account-mismatch')
        for proc in Path('/proc').iterdir():
            if proc.name.isdecimal():
                try:
                    require(proc.stat().st_uid not in (account.pw_uid, controller.pw_uid), 'user-processes-active')
                except FileNotFoundError:
                    pass


def related_projects(state):
    require(type(state['version']) is int and state['version'] == FORMAT and isinstance(state['keys'], list),
            'unknown-state-version')
    keys, owners, users, digests = {}, {}, {}, set()
    for row in state.get('directory', {}).get('users', []):
        uid = row['id']
        require(matches(ID, uid) and uid not in users, 'invalid-user-identity')
        users[uid] = row
    for key in state['keys']:
        kid = key['id']
        require(matches(ID, kid) and kid not in keys and matches('[a-f0-9]{64}', key['digest'])
                and key['digest'][:16] not in digests, 'ambiguous-key-identity')
        digests.add(key['digest'][:16])
        require('userId' not in key or key['userId'] in users, 'unresolved-key-owner')
        keys[kid] = key
        require(isinstance(key['projects'], list), 'invalid-project-list')
        for path in key['projects']:
            require(isinstance(path, str) and path and path not in owners, 'ambiguous-project-owner')
            owners[path] = kid
    return users, keys, owners


def inspect_deployment(layout, state):
    """Only the standard layout has a verified path adapter. Never guess on relocated installations."""
    report = {}
    require(not exists(layout.installed.with_name('gateway-upgrade-pending.json')), 'gateway-upgrade-pending')
    layout.root_file(layout.installed)
    layout.root_file(layout.bundle)
    installed, cfg = load(layout.installed), load(layout.cfg)
    require(matches(r'\d+\.\d+\.\d+', installed['version']) and installed['user'] == layout.user and
            installed['home'] == layout.logical(layout.home) and installed['bundle'] == BUNDLE and
            installed['config'] == layout.logical(layout.cfg), 'unrecognised-install')
    require(cfg['stateDir'] == layout.logical(layout.state) and cfg['workRoot'] == layout.logical(layout.work)
            and not any(name in cfg for name in ('codexHome', 'claudeProjectsDir', 'assetsDir')), 'nonstandard-roots')
    report.update(gateway=installed['version'], state=state['version'],
                  directoryRevision=state.get('directory', {}).get('revision', 0),
                  contextRevision=state.get('contextPolicy', {}).get('revision', 0),
                  isolated=cfg.get('executionOnly') is True and installed.get('executionOnly') is True
                  and cfg.get('cloudcli') is None)
    if layout.uid:
        require(report['gateway'] == '0.58.0' and report['isolated'], 'isolated-gateway-required')
        layout.root_file(layout.profile)
        layout.owner()
        check_directories(layout)
    return report


def check_directories(layout):
    owner = layout.owner()
    for name in ('', 'state', 'projects', 'home', 'tmp'):
        path = layout.target / name
        st = inspect(path, True)
        require(not owner or (identity(st) == owner and stat.S_IMODE(st.st_mode) == 0o700), 'worker-directory-mode')
    if not layout.image:
        controller = pwd.getpwnam(layout.user)
        for src in (layout.home, layout.work, layout.state, layout.json, layout.cfg):
            st = inspect(src, src not in (layout.json, layout.cfg))
            require(st.st_uid == controller.pw_uid and not st.st_mode & 0o022, 'unsafe-controller-directory')


def key_routes(layout, state, profile, worker=False):
    """Pin the UID, bump invalidation epochs, and move project preferences into the private state."""
    data = decode(encode(state))
    users, keys, _ = related_projects(data)
    user = users[layout.uid]
    user['account'] = profile['account']
    data['directory']['revision'] += 1
    data.setdefault('migration', {'version': FORMAT, 'users': {}})['users'][layout.uid] = {
        'batchId': layout.mapping['batchId'], 'keyIds': layout.mapping['keyIds'],
        'account': profile['account'], 'pending': False,
    }
    private = []
    for kid in sorted(layout.selected):
        key = keys[kid]
        # Migration cannot grant new capabilities. Host credentials stay with the source. Privileged
        # features need explicit review after cutover, including those set on an old shared account.
        key['userId'] = user['id']
        key['executionRevision'] = key.get('executionRevision', 0) + 1
        policy = key.get('policy') or {}
        key['policy'] = dict(codexWorkspaceOnly=True, host=False, files=False,
                             native=policy.get('native') is True, nativeOnly=policy.get('nativeOnly') is True,
                             restrictReads=policy.get('restrictReads') is True)
        key.pop('host', None)
        key['skillReview'] = sorted(key['projects'])
        revisions = key.setdefault('folderRevisions', {})
        local = {name: key[name] for name in ('id', 'userId', 'note', 'createdAt', 'revokedAt', 'projects',
                 'executionRevision', 'policy', 'skillReview', 'folderRevisions')}
        for path in key['projects']:
            old = revisions.get(path, 1 if key.get('folders', {}).get(path) else 0)
            require(type(old) is int and 0 <= old < 2**53 - 1, 'invalid-folder-revision')
            revisions[path] = old + 1
        for name in ('folders', 'projectPrompts'):
            original = key.pop(name, {})
            local[name] = {path: original[path] for path in key['projects'] if path in original}
        # Preserve user choices across a switch, never carrying projects from another Key.
        projects = set(key['projects'])
        if 'pinnedProjects' in key or 'pinRevision' in key or 'manualOrder' in key:
            order_changed = False
            if 'manualOrder' in key:
                order = key.pop('manualOrder')
                require(isinstance(order, list) and all(isinstance(p, str) for p in order)
                        and len(order) == len(set(order)), 'invalid-project-order')
                local['manualOrder'] = [p for p in order if p in projects]
                order_changed = len(local['manualOrder']) != len(order)
            pinned = key.pop('pinnedProjects', [])
            revision = key.pop('pinRevision', 0)
            require(isinstance(pinned, list) and all(isinstance(p, str) for p in pinned)
                    and len(pinned) == len(set(pinned)) and type(revision) is int and 0 <= revision < 2**53 - 1,
                    'invalid-project-pins')
            local['pinnedProjects'] = [p for p in pinned if p in projects]
            local['pinRevision'] = revision + int(order_changed or len(local['pinnedProjects']) != len(pinned))
        if 'pendingTitles' in key:
            pending = key.pop('pendingTitles')
            require(isinstance(pending, dict) and all(isinstance(p, str) for p in pending.values()),
                    'invalid-pending-titles')
            local['pendingTitles'] = {sid: p for sid, p in pending.items() if p in projects}
        # Match execution-profile.effectiveKey and GatewayState.installExecution. No reusable credential digest.
        local.update(projectEpochs={p: revisions[p] for p in key['projects']},
                     digest=key['digest'][:16] + '0' * 48, lastUsedAt=None)
        private.append(local)
    if worker:
        return dict(version=FORMAT, keys=private, directory={'users': [user], 'revision': 0}, limits=data.get('limits', {}))
    return data


class Inventory:
    """Build a deterministic copy manifest. Only report() is ever returned to the terminal."""

    def __init__(self, layout):
        self.l = layout
        self.state = load(layout.json)
        self.users, self.keys, self.owners = related_projects(self.state)
        self.versions = inspect_deployment(layout, self.state)
        self.source, self.copy, self.generated = {}, {}, {}
        self.counts = Counter()
        self.errors = Counter()
        self.selected = {path: k for path, k in self.owners.items() if k in layout.selected}
        self.stats = {k: Counter() for k in self.keys}
        self.projects, self.sessions = [], []
        self.session_paths = {}
        self.traces = {}
        self.native_threads = {}
        self.profile = {}
        self.account_uid = inspect(layout.home, True).st_uid

    def remember(self, path, folder=False, user_data=False):
        name = self.l.logical(path)
        if name not in self.source:
            self.source[name] = metadata(path, folder)
        record = self.source[name]
        if user_data:
            require(record['uid'] == self.account_uid, 'unexpected-source-owner')
        return record

    def add(self, path, dest, folder=False):
        record = self.remember(path, folder, True)
        item = str(dest)
        require(item not in self.generated and not dest.is_absolute() and '..' not in dest.parts, 'invalid-destination')
        original = self.l.logical(path)
        require(self.copy.setdefault(item, original) == original, 'conflicting-destination')
        if not folder:
            self.counts['selectedBytes'] += record['size']

    def validate_batch(self):
        l = self.l
        self.profile = load(l.profile)
        require(l.selected <= self.keys.keys() and l.uid in self.users, 'unknown-batch-member')
        user = self.users[l.uid]
        require(user.get('enabled') is False and user.get('account') in (None, self.profile['account']),
                'disable-and-check-user')
        require(all(u['id'] == l.uid or u.get('account') != self.profile['account'] for u in self.users.values()),
                'duplicate-worker-account')
        require(all(row.get('userId') in (None, l.uid) for kid, row in self.keys.items() if kid in l.selected) and
                all(k in l.selected for k, row in self.keys.items() if row.get('userId') == l.uid), 'key-mapping-conflict')
        migrations = self.state.get('migration', {'version': FORMAT, 'users': {}})
        require(migrations['version'] == FORMAT and l.uid not in migrations['users']
                and all(row['batchId'] != l.mapping['batchId'] for row in migrations['users'].values()), 'already-migrated')
        require(self.profile['engines'] == [], 'initial-worker-must-be-inactive')
        limits = {k: v for k, v in user['limits'].items() if k != 'concurrency'}
        require(limits == self.profile['limits'], 'resource-limits-differ')
        for path in (l.bundle, l.installed, l.cfg, l.json, l.db, l.profile):
            self.remember(path)
        for path in (l.path('/etc/systemd/system/claudefans-gateway.service'),
                     l.path('/etc/systemd/system/smartrouter-worker-' + l.uid + '.service'),
                     l.path('/etc/systemd/system/smartrouter-worker-' + l.uid + '.socket')):
            if exists(path) or not l.image:
                l.root_file(path)
                self.remember(path)

    def projects_and_skills(self):
        l = self.l
        for path, kid in sorted(self.owners.items()):
            chosen = kid in l.selected
            stat_row = self.stats[kid]
            stat_row['projects'] += 1
            if not matches(re.escape(l.logical(l.work)) + '/' + kid + '/' + LEAF, path):
                stat_row['nonstandard'] += 1
                if chosen:
                    self.errors['nonstandard-project'] += 1
                continue
            src = l.path(path)
            if not exists(src):
                stat_row['missing'] += 1
                if chosen:
                    self.errors['missing-project'] += 1
                continue
            try:
                if chosen:
                    for entry, folder in walk(src):
                        self.add(entry, Path('projects') / entry.relative_to(l.work), folder)
                        if not folder:
                            stat_row['files'] += 1
                for sub in ('.agents/skills', '.codex/skills', '.claude/skills'):
                    if exists(src / sub):
                        stat_row['skills'] += sum(not d and p.name == 'SKILL.md' for p, d in walk(src / sub))
                inspect(src, True)
            except (Blocked, OSError) as exc:
                stat_row['unverifiedDirectories'] += 1
                if chosen:
                    self.errors[str(exc) if isinstance(exc, Blocked) else 'unreadable-project'] += 1
        catalog = l.state / 'public-skills/catalog.json'
        if exists(catalog):
            self.counts['publicSkills'] = len(load(catalog)['skills'])
            if l.uid:
                self.remember(catalog)
        for uid in self.users:
            src = l.state / 'users' / uid / 'home/.agents/skills'
            if exists(src):
                for p, folder in walk(src):
                    if not folder and p.name == 'SKILL.md':
                        self.counts['personalSkills'] += 1
                    if uid == l.uid:
                        self.add(p, Path('home/.agents/skills') / p.relative_to(src), folder)
                        if not folder and p.name == 'SKILL.md':
                            self.counts['selectedPersonalSkills'] += 1

    def note_session(self, sid, path, engine):
        require(matches(SESSION, sid) and sid not in self.session_paths, 'ambiguous-session')
        self.session_paths[sid] = path
        owner = self.owners.get(path)
        if not owner:
            self.counts['unassignedSessions'] += 1
            return False
        self.stats[owner][engine] += 1
        if owner not in self.l.selected:
            return False
        log = self.l.state / 'interjections' / (sid + '.json')
        if exists(log):
            require(isinstance(load(log), list), 'invalid-interjection-log')
            self.add(log, Path('state/interjections') / log.name)
        return True

    def codex_record(self, src_home, thread, project):
        require(matches(UUID, thread), 'unsupported-thread-id')
        base = src_home / '.codex/sessions'
        if base not in self.traces:
            found = {}
            if exists(base):
                for path, folder in walk(base):
                    if not folder and path.name.startswith('rollout-') and path.name.endswith('.jsonl'):
                        found.setdefault(path.name[-42:-6], []).append(path)
            self.traces[base] = found
        choices = self.traces[base].get(thread, [])
        require(len(choices) == 1, 'missing-or-duplicate-rollout')
        path = choices[0]
        with opened(path) as stream:
            head = decode(stream.readline(8 * BUFFER))
        require(head.get('type') == 'session_meta' and head['payload'].get('id') == thread and
                head['payload'].get('cwd') == project, 'thread-cwd-or-identity')
        dest = Path('home/.codex/sessions') / path.relative_to(base)
        self.add(path, dest)
        return path, dest

    def claude_record(self, thread, project):
        require(matches(SESSION, thread), 'unsupported-thread-id')
        leaf = re.sub(r'[^A-Za-z0-9]', '-', project)
        rel = Path('.claude/projects') / leaf / (thread + '.jsonl')
        path = self.l.home / rel
        require(exists(path), 'missing-claude-history')
        seen = False
        with opened(path) as stream:
            for line in stream:
                if not line.strip():
                    continue
                row = decode(line)
                if row.get('cwd'):
                    require(row['cwd'] == project, 'thread-cwd-or-identity')
                    seen = True
                require(row.get('sessionId', thread) == thread, 'thread-cwd-or-identity')
        require(seen, 'unverified-claude-history')
        self.add(path, Path('home') / rel)
        return path, Path('home') / rel

    def cloud(self):
        l = self.l
        with closing(database(l.db)) as db:
            projects = query(db, 'projects', PROJECT_FIELDS)
            sessions = query(db, 'sessions', SESSION_FIELDS)
            schedules = query(db, 'scheduled_messages', 'id,session_id,status')
            retired = query(db, 'superseded_provider_sessions', 'provider_session_id,session_id') if db.execute(
                "SELECT 1 FROM sqlite_master WHERE name='superseded_provider_sessions'").fetchone() else []
        self.counts.update(cloudProjects=len(projects), cloudSessions=len(sessions), cloudSchedules=len(schedules))
        for item in projects:
            path = item['project_path']
            if path not in self.owners:
                self.counts['unassignedProjects'] += 1
            if path in self.selected:
                require(matches(r'[\w-]{1,2048}', item['project_id']), 'invalid-cloud-project')
                self.projects.append(item)
        listed = {r['project_path'] for r in projects}
        for path in self.owners.keys() - listed:
            self.stats[self.owners[path]]['unlisted'] += 1
            if path in self.selected:
                self.errors['project-not-in-database'] += 1
        session_index = {s['session_id']: s['project_path'] for s in sessions}
        provider_owners = {}
        for row in sessions:
            if row['provider_session_id']:
                owner = (row['provider'], row['provider_session_id'])
                provider_owners.setdefault(owner, set()).add(row['project_path'])
        for row in sessions:
            sid, path = row['session_id'], row['project_path']
            if row['provider'] == 'codex' and (row['provider_session_id'] in self.native_threads
                                              or sid in self.native_threads):
                # The stock synchronizer indexes a native rollout with the thread ID as both IDs.
                # It is not another session and must not reopen a native thread via the compatibility API.
                project, log = self.native_threads.get(sid, (None, None))
                require(path == project and sid == row['provider_session_id'] and row['jsonl_path'] == log,
                        'ambiguous-native-alias')
                self.counts['nativeIndexAliases'] += 1
                continue
            if not self.note_session(sid, path, 'cloudSessions'):
                continue
            require(not row['forked_from_session_id'] or session_index.get(row['forked_from_session_id']) == path,
                    'unverified-fork')
            thread, provider = row['provider_session_id'], row['provider']
            require(provider in ('codex', 'claude'), 'unsupported-cloud-engine')
            if thread:
                require(len(provider_owners[(provider, thread)]) == 1, 'ambiguous-provider-session')
                src, dest = (self.codex_record(l.home, thread, path) if provider == 'codex'
                             else self.claude_record(thread, path))
                require(not row['jsonl_path'] or row['jsonl_path'] == l.logical(src), 'unverified-cloud-history')
                # The CLI metadata still has the original cwd. Only the DB pointer to the copied
                # private transcript changes, never its project or its provider session id.
                row = {**row, 'jsonl_path': l.logical(l.target / dest)}
            else:
                require(not row['jsonl_path'], 'unverified-cloud-history')
            self.sessions.append(row)
        for row in retired:
            if session_index.get(row['session_id']) in self.selected:
                self.errors['superseded-thread-review'] += 1
        for plan in schedules:
            project = session_index.get(plan['session_id'])
            if project in self.selected and plan['status'] not in ('failed', 'sent', 'cancelled'):
                self.errors['cloud-schedule-not-drained'] += 1
            if project in self.owners:
                self.stats[self.owners[project]]['cloudSchedules'] += 1
            elif plan['status'] not in ('failed', 'sent', 'cancelled') and l.uid:
                self.errors['unassigned-cloud-schedule'] += 1

    def local_sessions(self):
        l = self.l
        for native, service in ((True, 'native-codex'), (False, 'agy')):
            folder = l.state / service
            index = folder / 'sessions.json'
            if not exists(index):
                continue
            if l.uid:
                self.remember(index, user_data=True)
            raw = load(index)
            if not native:
                require(raw['version'] == 1, 'unknown-agy-version')
                raw = raw['sessions']
            selected = {}
            for sid, row in raw.items():
                project = row['projectPath']
                require(sid == row['id'] and matches(('cx-' if native else 'agy-') + UUID, sid), 'invalid-local-session')
                if native and (row['keyId'] in l.selected or project in self.selected):
                    require(self.selected.get(project) == row['keyId'], 'native-key-mismatch')
                if not self.note_session(sid, project, 'nativeSessions' if native else 'agySessions'):
                    continue
                if native and row.get('threadId'):
                    key = self.keys[row['keyId']]
                    base = l.state / 'users' / l.uid / 'home' if key.get('userId') else l.home
                    thread = row['threadId']
                    require(thread not in self.native_threads, 'ambiguous-native-alias')
                    log, _ = self.codex_record(base, thread, project)
                    self.native_threads[thread] = project, l.logical(log)
                if not native and row.get('acpId'):
                    self.errors['agy-resume-unverified'] += 1
                rel = Path(service) / ('' if native else 'history') / (sid + '.jsonl')
                if exists(l.state / rel):
                    self.add(l.state / rel, Path('state') / rel)
                elif row.get('threadId') or row.get('acpId'):
                    self.errors['missing-local-history'] += 1
                selected[sid] = row
            if selected:
                self.generated['state/' + service + '/sessions.json'] = encode(
                    selected if native else {'version': 1, 'sessions': selected})

    def pending(self):
        l = self.l
        # Existing task receipts remain in the source archive. Never replay a follow-up on the new worker.
        tasks = l.state / 'tasks.json'
        if exists(tasks):
            self.remember(tasks, user_data=True)
            records = load(tasks)
            require(isinstance(records, list), 'invalid-task-ledger')
            for task in records:
                require(isinstance(task, dict) and isinstance(task.get('keyId'), str)
                        and isinstance(task.get('path'), str), 'invalid-task-ledger')
                if task['keyId'] in l.selected or task['path'] in self.selected:
                    if (task.get('status') not in ('completed', 'failed', 'stopped', 'unknown') or
                            task.get('follow') not in ('answered', 'cancelled', 'none', 'unknown')):
                        self.errors['task-not-drained'] += 1
                    else:
                        self.counts['retainedTasks'] += 1
                        if 'unknown' in (task['status'], task['follow']):
                            self.counts['unconfirmedTasks'] += 1
        folder = l.state / 'scheduled'
        if exists(folder):
            inspect(folder, True)
            for path in sorted(folder.iterdir()):
                require(matches('sr-' + UUID + r'\.json', path.name), 'unknown-schedule-format')
                row = load(path)
                require(row['id'] + '.json' == path.name and row['keyId'] in self.keys, 'unassigned-schedule')
                self.stats[row['keyId']]['schedules'] += 1
                self.counts['schedules'] += 1
                if row['keyId'] in l.selected or row['projectPath'] in self.selected:
                    self.remember(path, user_data=True)
                    if self.selected.get(row['projectPath']) != row['keyId'] or row['status'] != 'failed':
                        self.errors['schedule-not-drained'] += 1
                    else:
                        self.counts['retainedFailures'] += 1
        inbox = l.state / 'interject'
        if exists(inbox):
            self.counts['pendingInterjections'] = sum(not d for _, d in walk(inbox))
            if l.uid and self.counts['pendingInterjections']:
                self.errors['interjections-not-drained'] += 1
        old = l.state / 'uploads.json'
        if exists(old):
            for item in load(old).values():
                if item['keyId'] in l.selected:
                    self.counts['retainedAttachments'] += 1

    def scan(self):
        if self.l.uid:
            self.validate_batch()
        self.projects_and_skills()
        self.local_sessions()
        self.cloud()
        self.pending()
        if self.l.uid:
            self.generated['state/state.json'] = encode(key_routes(self.l, self.state, self.profile, worker=True))
        return self

    def fingerprint(self):
        return sha(encode([self.l.mapping, self.versions, self.source, self.copy, self.projects, self.sessions,
                           {k: sha(v) for k, v in self.generated.items()}]))

    def report(self):
        return dict(versions=self.versions, totals={**self.counts, 'users': len(self.users), 'keys': len(self.keys),
                    'projects': len(self.owners), 'selectedProjects': len(self.selected),
                    'unmappedKeys': sum('userId' not in k for k in self.keys.values())},
                    users=[dict(id=uid, enabled=user['enabled'] is True, independent=bool(user.get('account')))
                           for uid, user in self.users.items()],
                    keys=[dict(id=k, userId=self.keys[k].get('userId'), selected=k in self.l.selected,
                               revoked=bool(self.keys[k].get('revokedAt')), **self.stats[k]) for k in self.keys],
                    conflicts=dict(self.errors), fingerprint=self.fingerprint() if self.l.uid and not self.errors else None)


def snapshot(layout, files, destination):
    """The vault is private to root. Keep source permissions as metadata, never relax vault ownership."""
    directory(destination)
    for name, record in sorted(files.items()):
        src, out = layout.path(name), destination / name[1:]
        require(record == metadata(src, record['directory']), 'source-changed')
        if record['directory']:
            directory(out)
        else:
            write(out, src)
            require(digest(out) == record['sha256'], 'backup-mismatch')
    write(destination.parent / 'metadata.json', encode(files))


def verify_snapshot(layout, files, destination):
    require(load(destination.parent / 'metadata.json') == files, 'backup-manifest-mismatch')
    for name, record in files.items():
        layout.path(name)  # Validate every relative component before looking up a vault entry.
        out = destination / name[1:]
        st = inspect(out, record['directory'])
        if not layout.image:
            require(st.st_uid == 0 and not st.st_mode & 0o077, 'unsafe-backup')
        if not record['directory']:
            require(digest(out) == record['sha256'], 'backup-mismatch')


def create_seed(inventory):
    """Do not import SQL, login state, model configuration, triggers or queued jobs from the old DB."""
    seed = inventory.l.vault / 'seed.db'
    require(not exists(seed), 'target-not-empty')
    with closing(sqlite3.connect(seed)) as db:
        db.execute('PRAGMA foreign_keys=ON')
        db.executescript(SCHEMA)
        for table, columns, rows in (('projects', PROJECT_FIELDS, inventory.projects),
                                     ('sessions', SESSION_FIELDS, inventory.sessions)):
            db.executemany('INSERT INTO ' + table + '(' + columns + ') VALUES (' +
                           ','.join(':' + col for col in columns.split(',')) + ')', rows)
        db.commit()
    seed.chmod(0o600)
    return seed


def check_seed(inventory, target):
    with closing(database(target)) as db:
        require(query(db, 'projects', PROJECT_FIELDS) == inventory.projects
                and query(db, 'sessions', SESSION_FIELDS) == inventory.sessions
                and not db.execute('PRAGMA foreign_key_check').fetchall(), 'cloud-metadata-mismatch')


def private_mode(record):
    return 0o700 if record['directory'] or record['mode'] & 0o100 else 0o600


def restore_private(inventory):
    l = inventory.l
    owner = l.owner()
    for item, name in sorted(inventory.copy.items()):
        dest = l.target / item
        meta = inventory.source[name]
        if meta['directory']:
            directory(dest, owner)
        else:
            # CloudCLI compares transcript mtime with updated_at when deciding whether to unarchive.
            write(dest, l.vault / 'source' / name[1:], owner, private_mode(meta), modified=meta['modified'])
    for item, data in inventory.generated.items():
        write(l.target / item, data, owner)
    seed = create_seed(inventory)
    write(l.target / 'state/cloud.db', seed, owner)


def expected_target(inventory):
    l = inventory.l
    owner = l.owner()
    entries = {'home': None, 'projects': None, 'state': None}
    for item, source in inventory.copy.items():
        row = inventory.source[source]
        entries[item] = None if row['directory'] else (row['sha256'], private_mode(row))
    for item, data in inventory.generated.items():
        entries[item] = (sha(data), 0o600)
    entries['state/cloud.db'] = (digest(l.vault / 'seed.db'), 0o600)
    for item in list(entries):
        for part in Path(item).parents:
            if part != Path('.'):
                require(entries.setdefault(str(part), None) is None, 'conflicting-destination')
    seen = {}
    for root in ('home', 'projects', 'state'):
        for path, folder in walk(l.target / root):
            name = str(path.relative_to(l.target))
            require(name in entries and folder == (entries[name] is None), 'unexpected-target-data')
            row = metadata(path, folder)
            value = entries[name]
            if owner:
                require((row['uid'], row['gid']) == owner and row['mode'] == (0o700 if folder else value[1]),
                        'wrong-target-ownership')
            if value is not None:
                require(value[0] == row['sha256'], 'private-file-mismatch')
                if name in inventory.copy:
                    require(row['modified'] == inventory.source[inventory.copy[name]]['modified'], 'timestamp-mismatch')
            seen[name] = row
    require(seen.keys() == entries.keys(), 'incomplete-copy')
    check_seed(inventory, l.target / 'state/cloud.db')
    return sha(encode(seen))


def verify_vault(l):
    for folder in (l.vault.parent, l.vault):
        st = inspect(folder, True)
        if not l.image:
            require(st.st_uid == 0 and stat.S_IMODE(st.st_mode) == 0o700, 'unsafe-backup')


@contextmanager
def maintenance(l):
    """Share the installer and execution-service locks. Neither lock replaces draining active work."""
    locked = []
    try:
        for path in (l.bundle.parent, l.profile.parent.parent):
            inspect(path, True)
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            locked.append(fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Blocked('maintenance-in-progress') from None
        l.paused()
        yield
    finally:
        for fd in reversed(locked):
            os.close(fd)


def check_source(inv, expected):
    require(not inv.errors, 'resolve-plan-conflicts')
    require(inv.fingerprint() == expected, 'plan-changed')


def stage(inv, expected):
    l = inv.l
    check_source(inv, expected)
    require(not exists(l.lock) and not exists(l.vault), 'batch-or-maintenance-exists')
    require(all(not any((l.target / d).iterdir()) for d in ('projects', 'home', 'state')), 'target-not-empty')
    l.paused()
    directory(l.vault.parent)
    l.vault.mkdir(mode=0o700)
    verify_vault(l)
    receipt = {'map': l.mapping, 'fingerprint': expected}
    write(l.vault / 'plan.json', encode(receipt))
    write(l.vault / 'before.json', encode({'state': inv.source[l.logical(l.json)]['sha256']}))
    write(l.lock, encode(receipt))
    # From this point, errors deliberately keep the marker. A partial target must never start serving.
    l.paused()
    snapshot(l, inv.source, l.vault / 'source')
    verify_snapshot(l, inv.source, l.vault / 'source')
    restore_private(inv)
    target = expected_target(inv)
    check_source(Inventory(l).scan(), expected)
    write(l.vault / 'staged.json', encode({'source': expected, 'target': target}))
    return {'fingerprint': expected, 'privateFiles': len(inv.copy) + len(inv.generated) + 1, 'routesChanged': False}


def publish_state(l, previous, after):
    l.paused()
    st = inspect(l.json)
    require(not exists(l.installed.with_name('gateway-upgrade-pending.json')), 'gateway-upgrade-pending')
    data = encode(after) + b'\n'
    write(l.json, data, None if l.image and os.geteuid() != 0 else identity(st), replace=previous)
    require(digest(l.json) == sha(data) and load(l.json) == after, 'state-publication-failed')


def release(l, receipt):
    require(load(l.lock) == receipt, 'maintenance-marker-changed')
    l.lock.unlink()
    sync_directory(l.state)


def verify_or_switch(inv, expected, switch):
    l = inv.l
    verify_vault(l)
    receipt = {'map': l.mapping, 'fingerprint': expected}
    require(load(l.lock) == receipt == load(l.vault / 'plan.json'), 'wrong-maintenance-window')
    check_source(inv, expected)
    verify_snapshot(l, inv.source, l.vault / 'source')
    target = expected_target(inv)
    require(load(l.vault / 'staged.json') == {'source': expected, 'target': target}, 'stage-changed')
    if switch:
        next_state = key_routes(l, inv.state, inv.profile)
        original = inv.source[l.logical(l.json)]['sha256']
        write(l.vault / 'switch.json', encode({'before': original, 'after': sha(encode(next_state) + b'\n')}))
        publish_state(l, original, next_state)
        release(l, receipt)
    return {'fingerprint': expected, 'verified': True, 'routesChanged': switch, 'enabled': False}


def recovery_files(l, state):
    users, _, _ = related_projects(state)
    profile = load(l.profile)
    user = users[l.uid]
    record = state['migration']['users'][l.uid]
    require(record['batchId'] == l.mapping['batchId'] and record['keyIds'] == l.mapping['keyIds']
            and user['account'] == record['account'] == profile['account'] and user['enabled'] is False
            and type(record['pending']) is bool, 'disable-and-check-user')
    require(load(l.vault / 'plan.json')['map'] == l.mapping and exists(l.vault / 'switch.json'),
            'unknown-recovery-batch')
    files = {l.logical(src): metadata(src) for src in (l.cfg, l.json, l.bundle, l.installed, l.profile)}
    # Retain post-cutover data, including the worker's own DB credentials, only inside the protected
    # checkpoint. Never apply it to a different UID. No stale sockets or pending dispatches are replayed.
    owner = l.owner()
    for root in ('state', 'projects', 'home/.codex/sessions', 'home/.claude/projects',
                 'home/.agents/skills', 'home/.cloudcli/assets'):
        path = l.target / root
        if not exists(path):
            continue
        for entry, folder in walk(path, skip_socket=l.target / 'state/cloud.sock'):
            details = metadata(entry, folder)
            require(not owner or (details['uid'], details['gid']) == owner, 'wrong-target-ownership')
            files[l.logical(entry)] = details
    return files


def recovery(l, mode, expected):
    verify_vault(l)
    require(not exists(l.lock), 'maintenance-in-progress')
    state = load(l.json)
    inspect_deployment(l, state)
    files = recovery_files(l, state)
    record = state['migration']['users'][l.uid]
    action = 'recover' if record['pending'] else 'rollback'
    fingerprint = sha(encode([action, l.mapping, files]))
    if mode == 'recovery-plan':
        return dict(action=action, fingerprint=fingerprint, entries=len(files), enabled=False)
    require(mode == action and fingerprint == expected, 'recovery-plan-changed')
    l.paused()
    checkpoint = l.vault / (action + '-' + uuid4().hex)
    snapshot(l, files, checkpoint / 'source')
    verify_snapshot(l, files, checkpoint / 'source')
    require(recovery_files(l, state) == files, 'source-changed')
    receipt = {'map': l.mapping, 'action': action, 'fingerprint': fingerprint, 'checkpoint': checkpoint.name}
    # Older shared routes lack the required isolation. Hold this UID disabled, never put the
    # old admin account back on an active route, and never restore unrelated keys from a snapshot.
    record['pending'] = action == 'rollback'
    state['directory']['revision'] += 1
    for key in state['keys']:
        if key.get('userId') == l.uid:
            key['executionRevision'] = key.get('executionRevision', 0) + 1
    write(checkpoint / 'route.json', encode({**receipt, 'before': files[l.logical(l.json)]['sha256'],
                                            'after': sha(encode(state) + b'\n')}))
    write(l.lock, encode(receipt))
    publish_state(l, files[l.logical(l.json)]['sha256'], state)
    release(l, receipt)
    return dict(checkpoint=checkpoint.name, enabled=False, pending=record['pending'])


def finish(l, expected):
    """Clear a crash marker only when the durable route and snapshot prove exactly what happened."""
    verify_vault(l)
    receipt = load(l.lock)
    require(receipt['map'] == l.mapping and receipt['fingerprint'] == expected, 'wrong-maintenance-window')
    action = receipt.get('action')
    state = load(l.json)
    inspect_deployment(l, state)
    user = related_projects(state)[0][l.uid]
    require(user['enabled'] is False, 'disable-and-check-user')
    current = digest(l.json)
    if action in ('rollback', 'recover'):
        name = receipt['checkpoint']
        require(matches(action + '-[a-f0-9]{32}', name), 'wrong-checkpoint')
        root = l.vault / name
        route = load(root / 'route.json')
        require({k: v for k, v in route.items() if k not in ('before', 'after')} == receipt, 'wrong-checkpoint')
        saved = load(root / 'metadata.json')
        require(sha(encode([action, l.mapping, saved])) == expected and
                route['before'] == saved[l.logical(l.json)]['sha256'], 'wrong-checkpoint')
        verify_snapshot(l, saved, root / 'source')
        live = recovery_files(l, state)
        live[l.logical(l.json)] = saved[l.logical(l.json)]
        require(live == saved, 'checkpoint-data-changed')
        require(current in (route['before'], route['after']), 'route-changed')
        published = current == route['after']
        require(state['migration']['users'][l.uid]['pending'] == (published == (action == 'rollback')),
                'wrong-checkpoint')
    else:
        require(action is None and receipt == load(l.vault / 'plan.json'), 'wrong-maintenance-window')
        route = load(l.vault / 'switch.json')
        require(route['before'] == receipt_state_hash(l) and route['after'] == current, 'no-confirmed-switch')
        require(state['migration']['users'][l.uid]['batchId'] == l.mapping['batchId'], 'wrong-checkpoint')
        verify_snapshot(l, load(l.vault / 'metadata.json'), l.vault / 'source')
        saved = load(l.vault / 'staged.json')
        observed = {str(p.relative_to(l.target)): metadata(p, d)
                    for base in ('state', 'projects', 'home') for p, d in walk(l.target / base)}
        require(saved['source'] == expected and sha(encode(observed)) == saved['target'], 'stage-changed')
        published = True
    l.paused()
    release(l, receipt)
    return dict(routesChanged=published, enabled=False, operation=action or 'switch')


def abandon(l, expected):
    """Release a failed staging lock only if the source route never changed. No deletion of partial copies."""
    verify_vault(l)
    receipt = {'map': l.mapping, 'fingerprint': expected}
    require(load(l.lock) == receipt == load(l.vault / 'plan.json'), 'wrong-maintenance-window')
    state = load(l.json)
    require(l.uid not in state.get('migration', {}).get('users', {}) and
            related_projects(state)[0][l.uid]['enabled'] is False, 'route-already-switched')
    # Missing or changed source state needs manual inspection before restart.
    require(digest(l.json) == receipt_state_hash(l), 'source-changed')
    write(l.vault / 'abandoned.json', encode(receipt))
    release(l, receipt)
    return dict(routesChanged=False, partialCopyRetained=True, enabled=False)


def receipt_state_hash(l):
    value = load(l.vault / 'before.json')
    require(matches('[a-f0-9]{64}', value.get('state')), 'unknown-recovery-batch')
    return value['state']


def operate(l, mode='plan', expected=None):
    if mode == 'plan':
        inv = Inventory(l).scan()
        if l.uid:
            if exists(l.vault) or exists(l.lock):
                inv.errors['batch-or-maintenance-exists'] += 1
            if any(any((l.target / d).iterdir()) for d in ('projects', 'home', 'state')):
                inv.errors['target-not-empty'] += 1
        return inv.report()
    require(l.uid, 'mapping-required')
    if mode != 'recovery-plan':
        require(matches('[a-f0-9]{64}', expected), 'expected-fingerprint-required')
    with maintenance(l):
        if mode in ('recovery-plan', 'rollback', 'recover'):
            return recovery(l, mode, expected)
        if mode == 'finish':
            return finish(l, expected)
        if mode == 'abandon':
            return abandon(l, expected)
        inv = Inventory(l).scan()
        if mode == 'stage':
            return stage(inv, expected)
        require(mode in ('verify', 'switch'), 'invalid-operation')
        return verify_or_switch(inv, expected, mode == 'switch')


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Blocked('invalid-arguments')


def main(argv=None):
    parser = Parser(description=__doc__)
    parser.add_argument('--map', type=Path, required=True, help='Private JSON plan. Defaults to inventory only.')
    parser.add_argument('--image', type=Path, help='Marked, disconnected test image. Never use on live data.')
    parser.add_argument('--mode', choices=('plan', 'stage', 'verify', 'switch', 'abandon', 'finish',
                                          'recovery-plan', 'rollback', 'recover'), default='plan')
    parser.add_argument('--expect', help='Full fingerprint from an approved plan.')
    try:
        args = parser.parse_args(argv)
        require(args.image or os.geteuid() == 0, 'root-required')
        path = args.map.absolute()
        st = inspect(path)
        require(args.image or (st.st_uid == 0 and not st.st_mode & 0o077), 'private-map-required')
        layout = Layout(validate_map(load(path), args.mode != 'plan'), args.image)
        result = operate(layout, args.mode, args.expect)
        print(encode({'mode': args.mode, **result}).decode())
        return 2 if result.get('conflicts') else 0
    except Blocked as exc:
        code = str(exc)
    except FileNotFoundError:
        code = 'missing-required-file'
    except PermissionError:
        code = 'permission-denied'
    except sqlite3.Error:
        code = 'unsupported-or-incomplete-database'
    except OSError:
        code = 'storage-or-filesystem-error'
    except subprocess.SubprocessError:
        code = 'cannot-confirm-maintenance'
    except (AttributeError, KeyError, ValueError, TypeError, RuntimeError, UnicodeError, OverflowError):
        code = 'invalid-or-unsupported-metadata'
    print(encode({'blocked': code}).decode())
    return 2


if __name__ == '__main__':
    os.umask(0o077)
    sys.exit(main())
