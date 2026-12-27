"""Run the real CloudCLI provider and official Codex locally, with no account, via a loopback fixture."""
import argparse
import importlib.util
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('context_fixture', ROOT / 'tools/test_codex_context.py')
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def launcher_setup(app, node, binary, env):
    """Place the selected binary where the unmodified npm launcher resolves its optional platform package."""
    def check(args):
        return subprocess.check_output([node, *args], cwd=app, env=env, timeout=20, text=True).strip()
    platform = check(['-p', 'process.platform+"-"+process.arch'])
    system, arch = platform.split('-')
    target = {'linux': 'unknown-linux-musl', 'win32': 'pc-windows-msvc', 'darwin': 'apple-darwin'}[system]
    triple = {'x64': 'x86_64', 'arm64': 'aarch64'}[arch] + '-' + target
    pkg = app / 'node_modules/@openai' / ('codex-' + platform)
    local = pkg / 'vendor' / triple / 'bin' / ('codex.exe' if system == 'win32' else 'codex')
    local.parent.mkdir(parents=True)
    (pkg / 'package.json').write_text('{"name":"@openai/codex","version":"0.180.0-' + platform + '"}')
    # No platform download. A hard link avoids a second 400+ MB copy on the same drive.
    try:
        os.link(binary, local)
    except OSError:
        shutil.copy2(binary, local)
    assert check([app / 'node_modules/@openai/codex/bin/codex.js', '--version']) == 'codex-cli 0.180.0'


def verify(binary, offline, official=False):
    files = fixture.provider_files(offline, [
        fixture.PROVIDER + '/codex-sessions.provider.js',
        fixture.SERVER + '/shared/utils.js',
        fixture.SERVER + '/shared/image-attachments.js',
        fixture.SERVER + '/shared/message-unification.js',
        fixture.SERVER + '/modules/websocket/services/chat-run-registry.service.js',
        fixture.SERVER + '/modules/websocket/services/chat-session-writer.service.js',
        fixture.SERVER + '/modules/websocket/services/websocket-state.service.js',
    ])
    server = fixture.CLOUD + '/' + fixture.SERVER
    # Stub only unrelated services. Exercise the exact CloudCLI routes and runtime from npm.
    route = files[fixture.CLOUD + '/' + fixture.ROUTES].decode('utf8')
    for name, file in re.findall(r"import \{ (\w+) \} from '../../modules/providers/services/([^']+)';", route):
        files[server + '/modules/providers/services/' + file] = ('export const ' + name + ' = {};').encode()
    files[server + '/shared/index.js'] = b'export * from "./utils.js"; export * from "./image-attachments.js";'
    files[server + '/shared/frontmatter.js'] = b'export const parseFrontMatter=()=>({});'
    files[server + '/modules/database/index.js'] = b'export const sessionsDb={};'
    files[server + '/modules/providers/index.js'] = b'''
export const sessionsService={}, providerModelsService={setSessionModel(){},setSessionEffort(){}};
'''
    files[server + '/modules/websocket/services/session-upsert-broadcast.service.js'] = (
        b'export async function broadcastSessionUpserted(){}'
    )
    files[fixture.CLOUD + '/' + fixture.PROVIDER + '/codex-app-server.client.js'] = b'export const codexAppServer={};'
    files['node_modules/cross-spawn/package.json'] = b'{"type":"module","main":"index.js"}'
    files['node_modules/cross-spawn/index.js'] = b'export default function() { throw Error("unexpected spawn"); }'
    files['node_modules/express/package.json'] = b'{"type":"module","main":"index.js"}'
    files['node_modules/express/index.js'] = b"""
export default { Router:() => new Proxy({}, { get:(_,method) => (path,handler) => {
  if (method === 'post' && path === '/sessions/:sessionId/smartrouter-turn') globalThis.steer = handler;
}}) };
"""
    if official:
        files.update(fixture.package(offline, '@openai/codex', '0.180.0',
                                    'e901cbeba1224d545f653b84c7e15c105f0d20e249834c0ab6e525b0cbac6524',
                                    ['package.json', 'bin/codex.js']))
    else:
        # Only account/read is simulated for Fast. No credential is created or passed to Codex.
        files['node_modules/@openai/codex/bin/codex.js'] = rb"""
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const child = spawn(process.env.TEST_CODEX_BIN, process.argv.slice(2), { stdio:['pipe','inherit','inherit'], windowsHide:true });
const lines = createInterface({ input:process.stdin });
lines.on('line', line => {
  const packet = JSON.parse(line);
  if (packet.method === 'account/read' && process.env.FIXTURE_SIGNED_IN === '1') {
    process.stdout.write(JSON.stringify({id:packet.id,result:{account:{type:'chatgpt'}}}) + '\n');
  } else child.stdin.write(line + '\n');
});
lines.on('close', () => child.stdin.end());
child.stdin.on('error', () => lines.close());
child.on('exit', code => process.exit(code ?? 1));
"""
    root = ROOT / '.cf-build' / 'tmp'
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root, prefix='turn-') as temp:
        app = Path(temp)
        for folder in ['home', 'tmp', 'repo/.git', 'codex']:
            (app / folder).mkdir(parents=True)
        for name, data in files.items():
            target = app / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        for name in ['codex-context.mjs', 'codex-turn.mjs']:
            shutil.copyfile(ROOT / 'vps/agent' / name, app / name)
        # Exercise the desktop's own history merging against two reads of the actual native rollout.
        shutil.copyfile(ROOT / 'apps/client/src/shared/chat.ts', app / 'desktop-chat.mts')
        entry = app / server / 'index.js'
        shutil.copyfile(ROOT / 'tools/codex-turn-probe.mjs', entry)
        env = {k: v for k, v in os.environ.items() if k.upper() in ('SYSTEMROOT','WINDIR','PATH','COMSPEC','PATHEXT')}
        home, tmp = str(app / 'home'), str(app / 'tmp')
        env.update(HOME=home, USERPROFILE=home, CODEX_HOME=str(app / 'codex'), LOCALAPPDATA=home, APPDATA=home,
                   TMP=tmp, TEMP=tmp, TMPDIR=tmp, TEST_CODEX_BIN=str(binary), GIT_CONFIG_NOSYSTEM='1',
                   NO_PROXY='127.0.0.1', HTTP_PROXY='http://127.0.0.1:9', HTTPS_PROXY='http://127.0.0.1:9',
                   ALL_PROXY='http://127.0.0.1:9', CODEX_DISABLE_UPDATE_CHECK='1')
        assert subprocess.check_output([binary, '--version'], cwd=temp, env=env, timeout=15).decode().strip() == 'codex-cli 0.180.0'
        node = shutil.which('node')
        if not node:
            raise RuntimeError('Node 22.15+ or 24+ required')
        if official:
            launcher_setup(app, node, binary, env)
            env['OFFICIAL_LAUNCHER'] = '1'
        subprocess.run([node, '--experimental-strip-types', '--import', (app / 'codex-context.mjs').as_uri(), str(entry)],
                       check=True, timeout=200, cwd=temp, env=env)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--codex', type=Path, required=True)
    parser.add_argument('--offline', type=Path)
    parser.add_argument('--official-launcher', action='store_true',
                        help='Use the original npm launcher. Skip the simulated signed-in Fast case.')
    args = parser.parse_args()
    if not __debug__ or not args.codex.is_file() or (os.name == 'nt' and args.codex.suffix.lower() != '.exe'):
        parser.error('Enable Python assertions and supply a native Codex 0.180.0 binary')
    verify(args.codex.resolve(), args.offline, args.official_launcher)
