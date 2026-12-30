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
  return /\.[cm]?js$/.test(path) ? [process.execPath, path] : [path];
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
export function withCodexAppServer<T>(launcher: string[], home: string, setHome: boolean, work: (call: CodexCall) => Promise<T>, timeoutMs = 20_000, experimentalApi = false, env?: NodeJS.ProcessEnv): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(launcher[0]!, [...launcher.slice(1), 'app-server'], {
      // Codex 从没运行过时 ~/.codex 还不存在
      cwd: env || existsSync(home) ? home : homedir(),
      env: env ?? (setHome ? { ...process.env, CODEX_HOME: home } : process.env),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const waiting = new Map<number, (message: { result?: unknown; error?: { message?: string } }) => void>();
    let buffer = '';
    let nextId = 0;
    let settled = false;
    const finish = (error: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(value as T);
    };
    const timer = setTimeout(() => finish(new Error('Codex 没有响应')), timeoutMs);
    child.on('error', (error) => finish(error));
    child.on('exit', () => finish(new Error('Codex 提前退出')));
    child.stdin.on('error', () => undefined);
    // JSON 行可能在多字节字符中间分块，尤其是中文目标描述。让流保留上个分块末尾的不完整字符。
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let i: number;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        try {
          const message = JSON.parse(line) as { id?: number; method?: unknown; result?: unknown; error?: { message?: string } };
          // 服务端发起的请求也带 id，不能当成客户端某次调用的应答。
          if (typeof message.id === 'number' && !message.method) {
            waiting.get(message.id)?.(message);
            waiting.delete(message.id);
          }
        } catch {
          /* 不是 JSON */
        }
      }
    });
    const call: CodexCall = (method, params) =>
      new Promise<unknown>((ok, fail) => {
        const id = nextId++;
        waiting.set(id, (message) => (message.error ? fail(new CodexRpcError(method, message.error.message ?? '失败')) : ok(message.result)));
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    void (async () => {
      await call('initialize', { clientInfo: { name: 'smartrouter-gateway', version: '1' }, ...(experimentalApi ? { capabilities: { experimentalApi: true } } : {}) });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
      finish(null, await work(call));
    })().catch((error: Error) => finish(error));
  });
}
