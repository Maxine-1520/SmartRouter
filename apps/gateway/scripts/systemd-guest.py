"""PID 1 is a real systemd. All user and service changes below belong to the disposable guest."""
import grp
import json
import os
from pathlib import Path
import pwd
import subprocess as sp

CLOUD = '/opt/cloud/node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js'
ROOT = Path('/srv/smartrouter/users')
CTRL = Path('/control')
CPU = (50, 125)
MEM = 512
DISK = 96
TASKS = 160
A = 'a' * 16
B = 'b' * 16


def run(*args, **kwargs):
    result = sp.run(args, capture_output=True, encoding='utf8', **kwargs)
    if result.returncode:
        print('COMMAND FAILED:', args[0], result.stdout[-500:], result.stderr[-1200:], flush=True)
        result.check_returncode()
    return result.stdout.strip()


def write(path, content, uid=1000):
    path.write_text(content)
    os.chown(path, uid, pwd.getpwuid(uid).pw_gid)
    path.chmod(0o600)


def account(user):
    return 'sr_' + user[0]


def args(user):
    cpu = CPU[0 if user == A else 1]
    return ['/usr/bin/python3', '-ISB', '/opt/deploy.py', '--user-id', user, '--account', account(user),
            '--gateway-user', 'control',
            '--cpu-percent', str(cpu), '--memory-mib', str(MEM), '--disk-mib', str(DISK), '--tasks-max', str(TASKS),
            '--node', '/opt/node', '--cloudcli-entry', CLOUD, '--codex-bin', '/opt/vendor/bin/codex',
            *(['--preserve-legacy-path'] if user == B else [])]


def deploy(user, *flags, status):
    result = json.loads(run(*args(user), *flags))
    assert result['status'] == status, result


def limits(user):
    pid = int(run('systemctl', 'show', 'smartrouter-worker-' + user + '.service', '-p', 'MainPID', '--value'))
    proc = Path('/proc') / str(pid)
    assert pid and proc.stat().st_uid == pwd.getpwnam(account(user)).pw_uid
    cg = Path('/sys/fs/cgroup/system.slice/smartrouter-worker-' + user + '.service')
    assert (proc / 'cgroup').read_text().strip() == '0::' + str(cg).removeprefix('/sys/fs/cgroup')
    got = [(cg / key).read_text().strip() for key in ('cpu.max', 'memory.max', 'memory.swap.max', 'pids.max')]
    expected = [str(CPU[0 if user == A else 1] * 1000) + ' 100000', str(MEM * 1024**2), '0', str(TASKS)]
    assert got == expected, (got, expected)
    print('PASS', user, pid, proc.stat().st_uid, 'cgroup limits', got, flush=True)


def launch(user):
    # --verify checks unit files and sockets. Connect too, so ExecStartPre and the service really run.
    raw = """
import socket,sys
with socket.socket(socket.AF_UNIX) as s:
    s.settimeout(12)
    s.connect(sys.argv[1])
    s.sendall(b'GET /v1/me HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n')
    assert s.recv(512).startswith(b'HTTP/1.1 403')
"""
    run('/usr/bin/python3', '-ISB', '-c', raw, '/run/smartrouter/' + user + '.sock', user=1000, group=1000, extra_groups=())
    limits(user)


def prepare():
    print('VERSION', run('systemctl', '--version').splitlines()[0], os.uname().release)
    for disk, target in (('/dev/vda', '/opt/cloud'), ('/dev/vdb', '/opt/vendor')):
        assert Path(disk).is_block_device()
        assert Path('/sys/class/block', disk.split('/')[-1], 'ro').read_text().strip() == '1'
        os.mkdir(target)
        run('/usr/bin/tar', '--no-same-owner', '--no-same-permissions', '-xf', disk, '-C', target)
    print('VERSION', run('/opt/node', '--version'), run('/opt/vendor/bin/codex', '--version'))
    for path in [Path('/home/control'), CTRL, CTRL / 'state']:
        path.mkdir(exist_ok=True)
        os.chown(path, 1000, 1000)
        path.chmod(0o700)
    write(Path('/home/control/owner'), 'control-only')
    run('openssl', 'req', '-config', '/etc/ssl/openssl.cnf', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-days', '1',
        '-keyout', CTRL / 'state/key.pem', '-out', CTRL / 'state/cert.pem')
    for name in ('key.pem', 'cert.pem'):
        os.chown(CTRL / 'state' / name, 1000, 1000)
    records = []
    for user in (A, B):
        deploy(user, '--apply', status='installed')
        deploy(user, '--apply', status='verified')
        deploy(user, '--verify', status='verified')
        launch(user)
        deploy(user, '--apply', '--replace', '--verified-engine', 'native', status='installed')
        deploy(user, '--verify', '--verified-engine', 'native', status='verified')
        config = json.loads(Path('/etc/smartrouter/workers', user + '.json').read_text())
        uid = config['uid']
        record = dict(id=user, name=account(user), account=account(user), enabled=True, createdAt=100,
                      limits=config['limits'])
        records.append(record)
        codex = ROOT / user / 'home/.codex'
        codex.mkdir(exist_ok=True)
        codex.chmod(0o700)
        os.chown(codex, uid, config['gid'])
        write(codex / 'config.toml', 'model = "gpt-5.4"\nmodel_provider = "local_fixture"\n'
              'check_for_update_on_startup = false\n'
              '[model_providers.local_fixture]\nname = "local_fixture"\nbase_url = "http://127.0.0.1:28802/v1"\n'
              'wire_api = "responses"\nrequires_openai_auth = false\n', uid)
    # A root-owned fixture inherits the group and default ACL of the shared directory.
    public = ROOT.parent / 'shared/notice'
    public.write_text('admin-published')
    assert public.stat().st_gid == grp.getgrnam('sr-shared').gr_gid
    assert public.stat().st_mode & 0o777 == 0o640
    state = dict(version=1, keys=[], directory={'users': records, 'revision': 1},
                 limits={'total': 2, 'perKey': 1, 'memoryPercent': 0, 'queue': 8})
    config = dict(tls='static', listen={'host': '127.0.0.1', 'port': 28801}, stateDir='/control/state',
                  workRoot='/home/control/claudefans-projects', codexBin=False, agy={'bin': False}, executionOnly=True)
    write(CTRL / 'state/state.json', json.dumps(state))
    write(CTRL / 'config.json', json.dumps(config))
    run('systemctl', 'start', 'claudefans-gateway.service')


def test():
    prepare()

    def kills():
        events = Path('/sys/fs/cgroup/system.slice/memory.events').read_text()
        return int(dict(line.split() for line in events.splitlines())['oom_kill'])

    prior = kills()
    sp.run(['/opt/node', '/opt/test.cjs', 'systemd'], user=1000, group=1000, extra_groups=(), cwd=CTRL,
           env=dict(PATH='/opt:/usr/bin:/bin', HOME='/home/control', LANG='C.UTF-8'), timeout=160, check=True)
    limits(A)
    limits(B)
    assert kills() > prior, (prior, kills())
    assert list((ROOT / A / 'projects').glob('*/*/memory-probe')), 'memory probe did not start'
    print('PASS cgroup memory event, OOM kills', kills() - prior)
    print('SR_VM_ALL_PASSED', flush=True)


if __name__ == '__main__':
    if (not __debug__ or os.getuid() != 0 or Path('/sys/class/dmi/id/product_name').read_text().strip() != 'SR-Offline-Test'
            or Path('/proc/1/comm').read_text().strip() != 'systemd' or os.listdir('/sys/class/net') != ['lo']):
        raise SystemExit('Only inside the offline VM')
    try:
        test()
    except BaseException:
        for unit in ('claudefans-gateway', 'smartrouter-worker-' + A, 'smartrouter-worker-' + B):
            sp.run(['journalctl', '--no-pager', '-n', '10', '-u', unit + '.service'])
        raise
