"""经本机网关查询 Codex 订阅额度，使用已有 app-server 接口，不创建临时会话。"""
import json
import socket
from pathlib import Path

MANIFEST = Path('/etc/claudefans/gateway.json')


def main():
    try:
        manifest = json.loads(MANIFEST.read_text())
        config = json.loads(Path(manifest['config']).read_text())
        path = str(Path(config['stateDir']) / 'admin.sock')
    except (OSError, ValueError, KeyError, TypeError):
        print(json.dumps({'fallback': True}))
        return
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(70)
            conn.connect(path)
            # 旧网关不认识 codex.quota。不能调用其通用刷新操作，否则它会启动其他服务。
            conn.sendall(b'{"op":"codex.quota","refresh":true}\n')
            data = b''
            while len(data) < 256 * 1024:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                data += chunk
        reply = json.loads(data.decode('utf-8'))
    except (OSError, ValueError) as error:
        print(json.dumps({'error': '网关管理通道没有响应：' + str(error)[:200]}))
        return
    if 'error' in reply:
        print(json.dumps({'fallback': True} if '未知管理操作' in str(reply['error']) else {'error': str(reply['error'])[:300]}))
        return
    codex = (reply.get('value') or {}).get('codex')
    print(json.dumps({'quota': {'codex': codex}} if codex else {'fallback': True}))


if __name__ == '__main__':
    main()
