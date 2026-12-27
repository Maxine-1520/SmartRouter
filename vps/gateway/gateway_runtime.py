"""以 root 运行：经管理通道读取 claudefans 网关当前的运行/排队数。只读，输出单行 JSON。

管理端每 10 秒调用一次，所以只用标准库直连 unix socket，不启动 Node。
"""
import json
import socket
from pathlib import Path

MANIFEST = Path('/etc/claudefans/gateway.json')


def main():
    try:
        manifest = json.loads(MANIFEST.read_text())
    except (OSError, ValueError):
        print(json.dumps({'installed': False}))
        return
    try:
        config = json.loads(Path(manifest['config']).read_text())
        path = str(Path(config['stateDir']) / 'admin.sock')
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(5)
            conn.connect(path)
            conn.sendall(b'{"op":"status"}\n')
            data = b''
            while len(data) < 256 * 1024:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                data += chunk
        reply = json.loads(data.decode('utf-8'))
        if 'error' in reply:
            raise ValueError(reply['error'])
        value = reply['value']
        # 旧网关总量可能混有其他服务，只采纳上游明确标记的 Codex 统计和缓存。
        counts = (value.get('byProvider') or {}).get('codex') or {}
        active = int(counts.get('active', 0))
        queued = int(counts.get('queued', 0))
        limits = value.get('limits') or {}
        total = limits.get('codexTotal', limits.get('total'))
        per_key = limits.get('codexPerKey', limits.get('perKey'))
        quota = (value.get('quota') or {}).get('codex')
        print(json.dumps({
            'installed': True, 'active': active, 'queued': queued,
            'limits': {'total': total, 'perKey': per_key, 'codexTotal': total, 'codexPerKey': per_key, 'queue': limits.get('queue')},
            'byProvider': {'codex': {'active': active, 'queued': queued}},
            'quota': {'codex': quota} if quota else None,
        }))
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(json.dumps({'installed': True, 'error': '网关管理通道没有响应：' + str(error)[:200]}))


if __name__ == '__main__':
    main()
