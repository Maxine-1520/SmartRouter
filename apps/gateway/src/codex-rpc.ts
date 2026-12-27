import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

/** Safe Code 安装的 CloudCLI 自带的 Codex */
export const DEFAULT_CODEX_BIN = '/opt/safe-code/cloudcli/node_modules/@openai/codex/bin/codex.js';

/** Codex 的启动方式：bin 为 false 或找不到时返回 undefined。 */
export function codexLauncher(bin: string | false | undefined): string[] | undefined {
  if (bin === false) return undefined;
  const path = bin ?? DEFAULT_CODEX_BIN;
  if (!existsSync(path)) return undefined;
  return /\.[cm]?js$/i.test(path) ? [process.execPath, path] : [path];
}

export type CodexCall = (method: string, params: unknown) => Promise<unknown>;

/** app-server 返回的错误（保留原始消息，便于按内容判断原因） */
export class CodexRpcError extends Error {
  constructor(readonly method: string, readonly rpcMessage: string) {
    super(`${method}：${rpcMessage}`);
  }
}

/**
 * 启动一次 Codex app-server（JSON-RPC，一行一条），完成握手后交给 work 调用，结束后关掉。
 * timeoutMs 内没完成就放弃。setHome 为 true 时用 home 作 CODEX_HOME（测试用），否则用 Codex 默认目录。
 */
export function withCodexAppServer<T>(
  launcher: string[], home: string, setHome: boolean, work: (call: CodexCall) => Promise<T>, timeoutMs = 20_000,
  options?: { onNotice?(method: string, params: unknown): void; signal?: AbortSignal; waitForClose?: boolean; maxOutputBytes?: number; onInitialized?(result: unknown): void },
): Promise<T> {
  return new Promise((resolve, reject) => {
    const { signal, onNotice, waitForClose } = options ?? {};
    if (signal?.aborted) return reject(new Error('已取消操作'));
    const ownGroup = !!waitForClose && process.platform !== 'win32';
    const child = spawn(launcher[0]!, [...launcher.slice(1), 'app-server'], {
      // Codex 从没运行过时 ~/.codex 还不存在
      cwd: existsSync(home) ? home : homedir(),
      env: setHome ? { ...process.env, CODEX_HOME: home } : process.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: ownGroup,
      windowsHide: true,
    });
    const waiting = new Map<number, (message: { result?: unknown; error?: { message?: string } }) => void>();
    let buffer = '';
    let outputBytes = 0;
    let nextId = 0;
    let settled = false;
    let closed = false;
    child.once('close', () => { closed = true; });
    const finish = (error: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      waiting.clear();
      const settle = () => error ? reject(error) : resolve(value as T);
      if (!waitForClose || closed || !child.pid) {
        child.kill();
        return settle();
      }
      // Allow the native process to flush its rollout before another writer
      // takes the same thread. On Linux the npm wrapper owns a child process.
      const kill = (sig: NodeJS.Signals) => {
        try {
          if (ownGroup && child.pid) process.kill(-child.pid, sig);
          else child.kill(sig);
        } catch { /* already closed */ }
      };
      const stop = setTimeout(() => kill('SIGTERM'), 1600);
      const force = setTimeout(() => {
        kill('SIGKILL');
        // A detached descendant can inherit the pipe even after the wrapper
        // exits. Never keep a writer slot pending solely on that pipe.
        child.stdout.destroy();
        child.stdin.destroy();
        settle();
      }, 3500);
      child.once('close', () => { clearTimeout(stop); clearTimeout(force); settle(); });
      if (!child.stdin.destroyed) child.stdin.end();
      if (error) kill('SIGTERM');
    };
    const abort = () => finish(new Error('已取消操作'));
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => finish(new Error('Codex 没有响应')), timeoutMs);
    child.on('error', (error) => finish(error));
    child.on('exit', () => finish(new Error('Codex 提前退出')));
    child.stdin.on('error', () => undefined);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (settled) return;
      if (options?.maxOutputBytes !== undefined && (outputBytes += Buffer.byteLength(chunk)) > options.maxOutputBytes) {
        finish(new Error('Codex 返回的数据超过限制'));
        return;
      }
      buffer += chunk;
      let i: number;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        try {
          const message = JSON.parse(line) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
          if (message.id === undefined && typeof message.method === 'string' && onNotice) {
            try { onNotice(message.method, message.params); }
            catch (e) { finish(e instanceof Error ? e : new Error('无法读取 Codex 事件')); return; }
          }
          if (typeof message.id === 'number' && ('result' in message || 'error' in message)) {
            const settle = waiting.get(message.id);
            waiting.delete(message.id);
            settle?.(message);
          }
        } catch {
          /* 不是 JSON */
        }
      }
    });
    const call: CodexCall = (method, params) =>
      new Promise<unknown>((ok, fail) => {
        if (settled) return fail(new Error('Codex 会话已关闭'));
        const id = nextId++;
        waiting.set(id, (message) => (message.error ? fail(new CodexRpcError(method, message.error.message ?? '失败')) : ok(message.result)));
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    void (async () => {
      const initialized = await call('initialize', { clientInfo: { name: 'smartrouter-gateway', version: '1' } });
      options?.onInitialized?.(initialized);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
      finish(null, await work(call));
    })().catch((error: Error) => finish(error));
  });
}
