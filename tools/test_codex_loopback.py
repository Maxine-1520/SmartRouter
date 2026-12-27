"""Optional local integration test with a native Codex 0.180.0 executable and a loopback-only Responses fixture."""
import argparse
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from queue import Queue
import subprocess
import sys
import tempfile
from threading import Thread

MODEL = 'gpt-6.3-astra'
ROOT = Path(__file__).resolve().parents[1]
BASE = ['--config', 'model_provider="local_test"', '--config', 'approval_policy="never"']


class Responses(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != '/v1/responses' or self.headers.get('Authorization'):
            return self.send_error(403)
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.requests.append(data)
        n = len(self.server.requests)
        if n > self.server.limit or data.get('model') != MODEL:
            return self.send_error(400)
        # Only text, never a tool invocation. Token counts are synthetic.
        item = {'type': 'message', 'role': 'assistant', 'id': f'msg_{n}', 'phase': 'final_answer',
                'status': 'completed', 'content': [{'type': 'output_text', 'text': f'Local fixture {n}.'}]}
        response = {'id': f'resp_{n}', 'model': MODEL}
        usage = {'input_tokens': 50, 'output_tokens': 12, 'total_tokens': 62,
                 'input_tokens_details': {'cached_tokens': 0}, 'output_tokens_details': {'reasoning_tokens': 0}}
        events = [
            dict(type='response.created', response=dict(response, status='in_progress')),
            dict(type='response.output_item.done', output_index=0, item=item),
            dict(type='response.completed', response=dict(response, status='completed', usage=usage)),
        ]
        body = ''.join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def app(binary, opts):
    """Launch a fresh app-server for each operation. Retain notices even if they precede the RPC reply."""
    queue = Queue()
    with subprocess.Popen([binary, 'app-server', *BASE], **opts, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        def reader():
            for line in proc.stdout:
                queue.put(json.loads(line))
            queue.put(None)

        Thread(target=reader, daemon=True).start()
        notices = []
        serial = 0

        def send(**data):
            proc.stdin.write(json.dumps(dict(jsonrpc='2.0', **data)) + '\n')
            proc.stdin.flush()

        def receive():
            msg = queue.get(timeout=25)
            assert msg is not None, 'app-server exited'
            if 'method' in msg:
                assert 'id' not in msg, 'unexpected request from app-server'
                notices.append((msg['method'], msg.get('params', {})))
            return msg

        def call(method, **params):
            nonlocal serial
            serial += 1
            send(id=serial, method=method, params=params)
            while True:
                msg = receive()
                if msg.get('id') == serial:
                    assert 'error' not in msg, (method, msg.get('error'))
                    return msg['result']

        def turn_or_compact(tid, effort=None, tier=None):
            notices.clear()
            if effort:
                change = {'serviceTierForTurn': tier} if tier else {}
                call('turn/start', threadId=tid, effort=effort, input=[{'type': 'text', 'text': 'Reply with OK.'}], **change)
            else:
                call('thread/compact/start', threadId=tid)
            turn = item = None
            done = bool(effort)
            while True:
                if not notices:
                    receive()
                    continue
                name, event = notices.pop(0)
                if event.get('threadId') != tid:
                    continue
                if name == 'turn/started':
                    turn = event['turn']['id']
                if turn and event.get('turnId') == turn and event.get('item', {}).get('type') == 'contextCompaction':
                    if name == 'item/started':
                        item = event['item']['id']
                    if name == 'item/completed' and item:
                        done = event['item']['id'] == item
                if name == 'turn/completed' and event['turn']['id'] == turn:
                    assert done and event['turn']['status'] == 'completed' and not event['turn'].get('error')
                    return

        try:
            call('initialize', clientInfo={'name': 'smartrouter-loopback', 'version': '1'})
            send(method='initialized', params={})
            yield call, turn_or_compact
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
                raise


def verify(binary, root, http):
    home, work = root / 'codex', root / 'repo'
    home.mkdir()
    temp = root / 'tmp'
    temp.mkdir()
    (work / '.git').mkdir(parents=True)
    env = {k: v for k, v in os.environ.items() if k.upper() in ('SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PATH')}
    env.update(HOME=str(root), USERPROFILE=str(root), CODEX_HOME=str(home),
               LOCALAPPDATA=str(root / 'Local'), APPDATA=str(root / 'Roaming'), TMP=str(temp), TEMP=str(temp), TMPDIR=str(temp),
               NO_PROXY='127.0.0.1', HTTP_PROXY='http://127.0.0.1:9', HTTPS_PROXY='http://127.0.0.1:9',
               ALL_PROXY='http://127.0.0.1:9', CODEX_DISABLE_UPDATE_CHECK='1')
    opts = dict(env=env, cwd=work, text=True, encoding='utf-8')
    (home / 'config.toml').write_text(f'''model_provider = "local_test"
model = "{MODEL}"
cli_auth_credentials_store = "file"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
analytics.enabled = false
[model_providers.local_test]
name = "Loopback"
wire_api = "responses"
requires_openai_auth = false
base_url = "http://127.0.0.1:{http.server_port}/v1"
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 5000
''', encoding='utf8')
    assert subprocess.check_output([binary, '--version'], **opts, timeout=15).strip() == 'codex-cli 0.180.0'
    params = dict(model=MODEL, cwd=str(work), approvalPolicy='never', sandbox='read-only')
    with app(binary, opts) as (call, _):
        tid = call('thread/start', **params, ephemeral=False)['thread']['id']
        user = dict(threadId=tid, origin='user')
        call('thread/goal/set', **user, objective='GOAL_A', status='paused', tokenBudget=100000)

    def goal(status, objective, /, **change):
        if change:
            with app(binary, opts) as (call, _):
                saved = call('thread/goal/set', **user, **change)['goal']
        with app(binary, opts) as (call, _):
            current = call('thread/goal/get', threadId=tid)['goal']
        assert not change or saved == current
        assert current['status'] == status and current['objective'] == objective
        return current['tokensUsed']

    def execute(*configs, thread_id=tid):
        args = [binary, 'exec', '--experimental-json', *BASE, '--model', MODEL, '--cd', str(work),
                '--skip-git-repo-check', '--sandbox', 'read-only', *configs]
        if thread_id:
            args += ['resume', '--', thread_id]
        run = subprocess.run(args, input='Continue the saved objective.', **opts, capture_output=True, timeout=40)
        assert run.returncode == 0, 'exec resume failed'
        started, = (m['thread_id'] for line in run.stdout.splitlines() if (m := json.loads(line))['type'] == 'thread.started')
        assert started and (not thread_id or thread_id == started)
        return started

    def window(expected):
        file, = (home / 'sessions').rglob(f'rollout-*-{tid}.jsonl')
        rows = [json.loads(line) for line in file.read_text(encoding='utf8').splitlines()]
        info = [p['info'] for r in rows if (p := r['payload']).get('type') == 'token_count' and p.get('info')]
        assert info[-1]['model_context_window'] == expected and info[-1]['last_token_usage']['total_tokens'] > 0
        print('Codex model_context_window', expected)
        return rows

    goal('paused', 'GOAL_A')
    goal('active', 'GOAL_A', status='active')
    assert not http.requests
    execute('--config', 'model_context_window=128000', '--config', 'model_auto_compact_token_limit=100000')
    window(121600)
    used = goal('paused', 'GOAL_A', status='paused')
    assert used > 0
    assert goal('paused', 'GOAL_B', objective='GOAL_B', tokenBudget=None) == used
    assert goal('active', 'GOAL_B', status='active') == used
    assert len(http.requests) == 1 and 'GOAL_A' in json.dumps(http.requests[0])
    execute()
    window(258400)
    assert len(http.requests) == 2 and 'GOAL_B' in json.dumps(http.requests[1])
    assert goal('paused', 'GOAL_B', status='paused') > used
    with app(binary, opts) as (call, compact):
        result = call('thread/resume', **params, threadId=tid, excludeTurns=True, config={'model_context_window': 192000})
        assert result['thread']['id'] == tid and len(http.requests) == 2
        compact(tid)
    rows = window(182400)
    assert any(r['type'] == 'compacted' for r in rows)
    goal('paused', 'GOAL_B')
    with app(binary, opts) as (call, _):
        call('thread/goal/clear', **user)
    with app(binary, opts) as (call, _):
        assert call('thread/goal/get', threadId=tid)['goal'] is None
    assert len(http.requests) == 3 and not (home / 'auth.json').exists()
    print('OK: goal lifecycle, window isolation, compaction item and turn, 3 local responses')


    if http.check_speed:
        # Negative compatibility test. A "default" config on resume alone would leave Fast on.
        with app(binary, opts) as (call, _):
            rows = call('model/list', limit=100, includeHidden=False)['data']
            model = next(m for m in rows if m['model'] == MODEL)
            assert any(t['id'] == 'priority' for t in model['serviceTiers'])

        def tier(thread_id, expected, *configs):
            count = len(http.requests)
            result = execute(*configs, thread_id=thread_id)
            assert len(http.requests) == count + 1 and http.requests[-1].get('service_tier') == expected
            return result

        priority = ('--config', 'service_tier="priority"')
        standard = ('--config', 'service_tier="default"')
        normal = tier(None, None)
        tier(normal, None, *priority)
        fast = tier(None, 'priority', *priority)
        tier(fast, 'priority', *standard)
        tier(fast, None, *standard, '--config', 'features.fast_mode=false')
        tier(fast, 'priority')
        with app(binary, opts) as (call, _):
            data = call('thread/read', threadId=fast, includeTurns=True)
            assert 'serviceTier' not in data['thread']
            resumed = call('thread/resume', threadId=fast, excludeTurns=True, serviceTier='default')
            assert resumed['serviceTier'] == 'default' and len(http.requests) == 9
        tier(fast, None)
        assert len(http.requests) == 10
        print('OK: confirmed service_tier inheritance on exec resume, 7 more local responses')



    if http.check_turn:
        # Unlike exec resume, turn/start has an explicitly non-persistent service tier.
        efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
        for baseline in ('default', 'priority'):
            thread_id = None
            levels = ['priority', 'default', None, 'priority', None, 'default', 'priority'] if baseline == 'default' else ['default', None, 'priority']
            for level, effort in zip(levels, efforts):
                with app(binary, opts) as (call, turn):
                    if thread_id:
                        info = call('thread/resume', **params, threadId=thread_id, excludeTurns=True)
                    else:
                        info = call('thread/start', **params, serviceTier=baseline, ephemeral=False)
                    assert info['serviceTier'] == baseline
                    thread_id = info['thread']['id']
                    count = len(http.requests)
                    turn(thread_id, effort, level)
                assert len(http.requests) == count + 1
                expected = 'priority' if (level or baseline) == 'priority' else None
                assert http.requests[-1].get('service_tier') == expected
                file, = (home / 'sessions').rglob(f'rollout-*-{thread_id}.jsonl')
                events = (json.loads(line) for line in file.read_text(encoding='utf8').splitlines())
                assert [m['payload'].get('effort') for m in events if m['type'] == 'turn_context'][-1] == effort
        print('OK: turn/start tiers on standard and Fast threads, 7 native effort values, 10 local responses')

    if http.check_mcp:
        # Local commands only. A filtered lookup must not start the unselected fixture.
        fixture = work / 'mcp_fixture.py'
        fixture.write_text(r'''
import json, sys
from pathlib import Path
trace = Path(__file__).with_name(sys.argv[1] + '.trace')
trace.write_text('started\n')
for line in sys.stdin:
    msg = json.loads(line)
    method = msg['method']
    with trace.open('a') as stream:
        stream.write(method + '\n')
    if 'id' not in msg:
        continue
    result = {}
    if method == 'initialize':
        result = dict(protocolVersion=msg['params']['protocolVersion'], capabilities={'tools': {}},
                      serverInfo={'name': 'fixture', 'version': '1'})
    if method == 'tools/list':
        result = {'tools': [{'name': 'fake_read', 'inputSchema': {'type': 'object'}}]}
    print(json.dumps(dict(jsonrpc='2.0', id=msg['id'], result=result)), flush=True)
''', encoding='utf8')
        with (home / 'config.toml').open('a', encoding='utf8') as f:
            for name in ['demo', 'other']:
                f.write(f'\n[mcp_servers.{name}]\ncommand = {json.dumps(sys.executable)}\n')
                f.write('args = ' + json.dumps(['-I', '-B', str(fixture), name]) + '\n')
        count = len(http.requests)
        with app(binary, opts) as (call, _):
            assert not list(work.glob('*.trace'))
            result = call('mcpServerStatus/list', serverName='demo', detail='toolsAndAuthOnly', limit=1)
            row, = result['data']
            assert row['name'] == 'demo' and list(row['tools']) == ['fake_read']
        seen = (work / 'demo.trace').read_text().splitlines()
        assert 'tools/list' in seen and set(seen) <= {'started', 'server/discover', 'initialize', 'notifications/initialized', 'tools/list'}
        assert not (work / 'other.trace').exists() and len(http.requests) == count
        print('OK: scoped MCP discovery, no tools/call and no model requests')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--codex', type=Path, required=True, help='Absolute path to the native Codex 0.180.0 binary')
    parser.add_argument('--check-speed', action='store_true', help='Also verify why exec resume cannot safely toggle Fast')
    parser.add_argument('--check-mcp', action='store_true', help='Verify scoped MCP discovery with two local fixtures')
    parser.add_argument('--check-turn', action='store_true', help='Exercise native per-turn service tiers and efforts')
    args = parser.parse_args()
    cli = args.codex
    if not __debug__ or not cli.is_absolute() or not cli.is_file() or (os.name == 'nt' and cli.suffix.lower() != '.exe'):
        parser.error('Enable Python assertions and supply an absolute path to the native binary')
    tmp = ROOT / '.cf-build' / 'tmp'
    tmp.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='codex-loopback-', dir=tmp) as workspace:
        with ThreadingHTTPServer(('127.0.0.1', 0), Responses) as server:
            server.requests = []
            server.check_speed = args.check_speed
            server.check_mcp = args.check_mcp
            server.check_turn = args.check_turn
            server.limit = 3 + 7 * args.check_speed + 10 * args.check_turn
            Thread(target=server.serve_forever, daemon=True).start()
            try:
                verify(cli, Path(workspace), server)
            finally:
                server.shutdown()
