import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { CodexRpcError } from './codex-rpc.js';

export type NativeFrame = Record<string, unknown>;
type Id = string | number;
type Waiter = { finish(error?: Error, result?: NativeFrame): void };
export interface ChannelHandlers {
  event(method: string, params: NativeFrame, id?: Id): void;
  closed(): void;
}
export interface NativeChannel {
  request(method: string, params: NativeFrame): Promise<NativeFrame>;
  reply(id: Id, result?: NativeFrame): void;
  close(): void;
}

/** 仅用于由网关独占的原生轮次。stdin/stdout 双向 RPC，服务器请求的 ID 域和客户端完全分开。 */
export class CodexChannel implements NativeChannel {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private readonly pending = new Map<number, Waiter>();
  private counter = 0;
  private ended = false;

  constructor(launcher: string[], cwd: string, home: string | undefined, private readonly handlers: ChannelHandlers, env?: NodeJS.ProcessEnv) {
    this.child = spawn(launcher[0]!, [...launcher.slice(1), 'app-server'], {
      cwd, windowsHide: true,
      env: env ?? (home ? { ...process.env, CODEX_HOME: home } : process.env),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const stop = () => this.close();
    this.child.once('error', stop);
    this.child.once('close', stop);
    this.child.stdin.on('error', stop);
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on('error', stop);
    lines.on('line', (line) => {
      if (this.ended || !line) return;
      try {
        const msg = JSON.parse(line) as NativeFrame;
        if (typeof msg.method === 'string') {
          const id = typeof msg.id === 'number' || typeof msg.id === 'string' ? msg.id : undefined;
          handlers.event(msg.method, (msg.params ?? {}) as NativeFrame, id);
        } else if (typeof msg.id === 'number') {
          this.pending.get(msg.id)?.finish(msg.error ? new CodexRpcError('app-server', '操作失败') : undefined, msg.result as NativeFrame);
        }
      } catch { stop(); }
    });
  }

  async request(method: string, params: NativeFrame): Promise<NativeFrame> {
    if (this.ended) throw new Error('Codex 已断开');
    const id = ++this.counter;
    const result = await new Promise<NativeFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Codex 应答超时'));
        this.close();
      }, 25_000);
      this.pending.set(id, { finish: (error, data) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(data ?? {});
      } });
      this.send({ method, params, id });
    });
    if (method === 'initialize') this.send({ method: 'initialized', params: {} });
    return result;
  }

  reply(id: Id, result?: NativeFrame) {
    this.send(result ? { id, result } : { id, error: { code: -32601, message: 'Unsupported request' } });
  }

  private send(data: NativeFrame) {
    if (!this.ended) this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
  }

  close() {
    if (this.ended) return;
    this.ended = true;
    for (const item of this.pending.values()) item.finish(new Error('Codex 已断开'));
    this.child.stdin.end();
    // 留时间给 App Server 写入会话记录。不能依赖悬挂的反向请求自行退出。
    const timer = setTimeout(() => this.child.kill(), 2000);
    timer.unref();
    this.child.once('close', () => clearTimeout(timer));
    this.handlers.closed();
  }
}
