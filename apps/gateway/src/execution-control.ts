import WebSocket from 'ws';
import { UpstreamError } from './cloudcli.js';

export const unavailable = () => new UpstreamError(503, '用户执行服务未就绪，请管理员核对账户、引擎及资源配置', 'USER_UNAVAILABLE');

export const CONTROL_BYTES = 8 * 1024 * 1024;

type Waiting = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};

/** 每个用户一条仅由网关发起的控制连接。两端分别列出可调用的动作，不接受任意管理操作。 */
export class ControlPeer {
  private readonly waiting = new Map<number, Waiting>();
  private serial = 0;
  private closed = false;
  private receiving = 0;
  private pong = true;
  private readonly heartbeat: NodeJS.Timeout;

  constructor(
    private readonly socket: WebSocket,
    private readonly handle: (method: string, payload: unknown) => unknown,
    private readonly onClose: () => void,
  ) {
    socket.once('error', () => this.close());
    socket.once('close', () => this.close());
    socket.on('message', (data, binary) => {
      if (binary || this.receiving >= 512) return this.close();
      void this.receive(data.toString()).catch(() => this.close());
    });
    socket.on('pong', () => { this.pong = true; });
    this.heartbeat = setInterval(() => {
      if (!this.pong || socket.readyState !== WebSocket.OPEN) return this.close();
      this.pong = false;
      socket.ping();
    }, 10_000);
    this.heartbeat.unref();
  }

  private send(frame: unknown) {
    const text = JSON.stringify(frame);
    if (this.closed || this.socket.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > CONTROL_BYTES ||
        Buffer.byteLength(text) > CONTROL_BYTES) throw unavailable();
    this.socket.send(text, error => { if (error) this.close(); });
  }

  private async receive(text: string) {
    const frame = JSON.parse(text) as { reply?: number; seq?: number; method?: string; payload?: unknown; failed?: boolean };
    if (frame.reply !== undefined) {
      const pending = this.waiting.get(frame.reply);
      if (!pending) {
        // 只读请求使用奇数编号，超时后的晚到回复不再占用内存或关闭整条控制连接。
        if (Number.isSafeInteger(frame.reply) && frame.reply > 0 && frame.reply % 2 === 1 && frame.reply <= this.serial * 2 + 1) return;
        throw unavailable();
      }
      this.waiting.delete(frame.reply);
      clearTimeout(pending.timer);
      if (frame.failed) pending.reject(unavailable());
      else pending.resolve(frame.payload);
      return;
    }
    if (!Number.isSafeInteger(frame.seq) || frame.seq! < 0 || typeof frame.method !== 'string') throw unavailable();
    this.receiving++;
    try {
      const payload = await this.handle(frame.method, frame.payload);
      if (frame.seq) this.send({ reply: frame.seq, payload });
    } catch {
      if (!frame.seq) throw unavailable();
      this.send({ reply: frame.seq, failed: true });
    } finally {
      this.receiving--;
    }
  }

  notify(method: string, payload: unknown) {
    try { this.send({ seq: 0, method, payload }); }
    catch { this.close(); }
  }

  call(method: string, payload: unknown, timeout = 15_000) {
    return new Promise<unknown>((resolve, reject) => {
      if (this.closed || this.waiting.size >= 512) return reject(unavailable());
      const read = method === 'projects' || method === 'usage' || method === 'background';
      const seq = ++this.serial * 2 + Number(read);
      const timer = setTimeout(() => {
        if (!read) return this.close();
        this.waiting.delete(seq);
        reject(unavailable());
      }, timeout);
      this.waiting.set(seq, { resolve, reject, timer });
      try { this.send({ seq, method, payload }); }
      catch { this.close(); }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer);
      reject(unavailable());
    }
    this.waiting.clear();
    this.socket.terminate();
    this.onClose();
  }
}
