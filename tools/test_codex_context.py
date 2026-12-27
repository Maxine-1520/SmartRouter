"""Node 集成验证。默认仅从 npm 下载两个指定摘要的发布包，--offline DIR 可使用本地 tgz。
    python -I -B tools/test_codex_context.py [--offline DIR]
不安装依赖、不加载用户配置、不运行 Codex。只用发布包中的原版 runtime、auth 和 SDK。
"""
import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
CLOUD = 'node_modules/@cloudcli-ai/cloudcli'
SDK = 'node_modules/@openai/codex-sdk'
SERVER = 'dist-server/server'
PROVIDER = SERVER + '/modules/providers/list/codex'
RUNTIME = PROVIDER + '/codex-runtime.provider.js'
ROUTES = SERVER + '/modules/providers/provider.routes.js'
CHAT = SERVER + '/modules/websocket/services/chat-websocket.service.js'
AUTH = PROVIDER + '/codex-auth.provider.js'


def package(offline, name, version, expected, files):
    archive = name.rsplit('/', 1)[1] + '-' + version + '.tgz'
    if offline:
        data = (offline / archive).read_bytes()
    else:
        with urllib.request.urlopen('https://registry.npmjs.org/' + name + '/-/' + archive, timeout=60) as response:
            data = response.read()
    if sha256(data).hexdigest() != expected:
        raise ValueError('包摘要不匹配 ' + name)
    with tarfile.open(fileobj=BytesIO(data), mode='r:gz') as tar:
        return {'node_modules/' + name + '/' + filename: tar.extractfile('package/' + filename).read() for filename in files}


def provider_files(offline, extra_files=()):
    files = package(offline, '@cloudcli-ai/cloudcli', '1.37.7',
                    '7c9dd7dde3cd97aa514d08b420053c204eab80731933ecbedcb62b048e3cf253',
                    ['package.json', AUTH, RUNTIME, ROUTES, CHAT, *extra_files])
    files.update(package(offline, '@openai/codex-sdk', '0.180.0',
                         '1cb5f15e6d9dfbe0db47ff56246bec1dba35bbd5485b16f649d828980a5c5c0e',
                         ['package.json', 'dist/index.js']))
    files['node_modules/@openai/codex/package.json'] = b'{"name":"@openai/codex","version":"0.180.0"}'
    files['node_modules/@openai/codex/bin/codex.js'] = b'// test launcher placeholder'
    # 隔离 CloudCLI 其他依赖（数据库、通知、凭据和网络），调用真实 provider 的构造与运行代码。
    files[CLOUD + '/' + SERVER + '/shared/index.js'] = b"""
export const appendFilesInputTag = x => x, buildCodexInputItems = x => x, normalizeImageDescriptors = () => [],
  createCompleteMessage = x => ({ kind: 'complete', ...x }), createNormalizedMessage = x => x;
"""
    files.setdefault(CLOUD + '/' + SERVER + '/shared/utils.js', b"""
export const probeCliVersion = () => ({}), readObjectRecord = x => x, readOptionalString = x => x;
""")
    files[CLOUD + '/' + SERVER + '/modules/notifications/index.js'] = b'export const notifyRunFailed = () => {}, notifyRunStopped = () => {};'
    return files


def verify(offline):
    files = provider_files(offline)
    root = ROOT / '.cf-build' / 'tmp'
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root, prefix='codex-context-') as temp:
        workspace = Path(temp)
        loader = workspace / 'codex-context.mjs'
        shutil.copyfile(ROOT / 'vps/agent/codex-context.mjs', loader)
        shutil.copyfile(ROOT / 'vps/agent/codex-turn.mjs', workspace / 'codex-turn.mjs')
        node = shutil.which('node')
        if not node:
            raise RuntimeError('请安装 Node 22.15+ 或 24+')
        env = {k: v for k, v in os.environ.items() if k.upper() in ('SYSTEMROOT', 'WINDIR', 'PATH', 'TEMP', 'TMP')}
        env.update(HOME=temp, USERPROFILE=temp, CODEX_HOME=str(workspace / 'empty'))
        for mode, changed in [
            ('supported', None), ('older-routes', CLOUD + '/' + ROUTES), ('older-channel', CLOUD + '/' + CHAT), ('no-loader', None), ('other-entry', None),
            ('cloud-version', CLOUD + '/package.json'), ('runtime-hash', CLOUD + '/' + RUNTIME),
            ('auth-hash', CLOUD + '/' + AUTH), ('sdk-version', SDK + '/package.json'),
            ('sdk-hash', SDK + '/dist/index.js'), ('cli-version', 'node_modules/@openai/codex/package.json'),
        ]:
            for name, data in files.items():
                target = workspace / name
                target.parent.mkdir(parents=True, exist_ok=True)
                if changed == name:
                    data = json.dumps({**json.loads(data), 'version': '0.0.1'}).encode() if name.endswith('.json') else data + b'\n'
                target.write_bytes(data)
            entry = workspace / CLOUD / SERVER / ('other.js' if mode == 'other-entry' else 'index.js')
            shutil.copyfile(ROOT / 'tools/codex-context-probe.mjs', entry)
            args = [] if mode == 'no-loader' else ['--import', loader.as_uri()]
            subprocess.run([node, *args, str(entry), mode], check=True, timeout=20, cwd=temp, env=env)
            # 适配器仅在内存加载，不允许向安装目录写补丁。
            for name, data in files.items():
                if name != changed and (workspace / name).read_bytes() != data:
                    raise AssertionError('依赖被修改 ' + name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--offline', type=Path)
    verify(parser.parse_args().offline)
