import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { TerminalEvent, TerminalShell, WorkspaceRef } from '../shared/workspace';
import { executable } from './workspaceFiles';

interface Port {
  write(text: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  pause(): void;
  resume(): void;
}

interface Running {
  port: Port;
  ref: WorkspaceRef;
  unacknowledged: number;
}

const bounded = (value: number, min: number, max: number) => Math.max(min, Math.min(max, Number.isFinite(value) ? Math.floor(value) : min));
const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

function command(shell: TerminalShell) {
  if (shell === 'cmd') return { file: join(system, 'cmd.exe'), args: ['/d'] };
  if (shell !== 'powershell') throw new Error('未识别的终端类型');
  const file = executable([
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
    join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ]);
  if (!file) throw new Error('未找到 PowerShell，请尝试命令提示符');
  return { file, args: ['-NoLogo', '-NoProfile'] };
}

function shellEnv() {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(ELECTRON_|NODE_OPTIONS$|NODE_PATH$|GIT_(?:WORK_TREE|DIR|INDEX_FILE)$)/i.test(name)) env[name] = value;
  }
  return { ...env, TERM: 'xterm-256color', TERM_PROGRAM: 'SmartRouter', COLORTERM: 'truecolor' };
}

type Output = (chunk: string) => void;
type Exit = (code: number) => void;

/** Load lazily: a damaged native module must not prevent the app from starting.
 * Use the unpacked JS as well as the binaries: node-pty also starts a worker. */
function conpty(appPath: string, root: string, shell: TerminalShell, cols: number, rows: number, output: Output, exit: Exit): Port {
  const { file, args } = command(shell);
  const localRequire = createRequire(join(appPath.replace(/\.asar$/i, '.asar.unpacked'), 'package.json'));
  const pty = localRequire('node-pty') as typeof import('node-pty');
  const term = pty.spawn(file, args, {
    name: 'xterm-256color', cwd: root, cols, rows, env: shellEnv(), useConpty: true, useConptyDll: true,
  });
  term.onData(output);
  term.onExit((event) => exit(event.exitCode));
  return term;
}

/** An explicit line-mode fallback for machines without a usable ConPTY DLL.
 * The shell is persistent, preserving its variables, location and history.
 * Full-screen programs and arrow-key editing require the normal PTY. */
function lineShell(root: string, shell: TerminalShell, output: Output, exit: Exit): Port {
  const { file, args } = command(shell);
  if (shell === 'powershell') {
    args.push('-NoExit', '-Command', '[Console]::OutputEncoding = [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)');
  } else args.push('/k', 'chcp 65001>nul');
  const proc = spawn(file, args, { cwd: root, env: shellEnv(), stdio: 'pipe', windowsHide: true });
  proc.stdout.setEncoding('utf8').on('data', output);
  proc.stderr.setEncoding('utf8').on('data', output);
  proc.stdin.on('error', () => {});
  proc.on('error', (error) => output('\r\n' + error.message + '\r\n'));
  proc.on('close', (code) => exit(code ?? 1));
  let line = '';
  const kill = () => {
    if (!proc.pid || proc.exitCode !== null) return;
    execFile(join(system, 'taskkill.exe'), ['/t', '/f', '/pid', String(proc.pid)], { windowsHide: true }, () => {
      if (proc.exitCode === null) proc.kill();
    });
  };
  return {
    kill,
    pause() { proc.stdout.pause(); proc.stderr.pause(); },
    resume() { proc.stdout.resume(); proc.stderr.resume(); },
    resize() {},
    write(text) {
      let echo = '';
      for (const ch of text.replace(/\r\n/g, '\r').replace(/\x1b\[[0-9;]*[a-zA-Z~]/g, '')) {
        if (ch === '\r' || ch === '\n') {
          echo += '\r\n';
          proc.stdin.write(line + '\r\n');
          line = '';
        } else if (ch === '\u0003') {
          line = '';
          echo += '^C\r\n';
        } else if (ch === '\u007f' || ch === '\b') {
          if (line) { line = line.slice(0, /[\udc00-\udfff]$/.test(line) ? -2 : -1); echo += '\b \b'; }
        } else if (ch >= ' ' && line.length < 65536) { line += ch; echo += ch; }
      }
      if (echo) output(echo);
    },
  };
}

/** Only the local top-level renderer receives these events. No terminal
 * command or output is forwarded to the VPS unless the user copies it. */
export class LocalTerminals {
  private readonly running = new Map<string, Running>();

  constructor(
    private readonly appPath: string,
    private readonly send: (event: TerminalEvent) => void,
    private readonly nativeShell = conpty,
  ) {}

  start(root: string, ref: WorkspaceRef, shell: TerminalShell, cols: number, rows: number) {
    if (process.platform !== 'win32') throw new Error('集成终端仅支持 Windows');
    if (this.running.size >= 6) throw new Error('最多同时打开 6 个终端');
    const id = randomUUID();
    const output = (data: string) => {
      const entry = this.running.get(id);
      if (!entry || !data) return;
      entry.unacknowledged += data.length;
      if (entry.unacknowledged > 1024 * 1024) entry.port.pause();
      this.send({ id, data });
    };
    const exit = (code: number) => {
      if (this.running.delete(id)) this.send({ id, exit: code });
    };
    let basic = false;
    let port: Port;
    try {
      port = this.nativeShell(this.appPath, root, shell, bounded(cols, 10, 600), bounded(rows, 2, 250), output, exit);
    } catch {
      basic = true;
      port = lineShell(root, shell, output, exit);
    }
    this.running.set(id, { port, ref, unacknowledged: 0 });
    return { id, basic };
  }

  ack(id: string, count: number) {
    const entry = this.running.get(id);
    if (!entry || !Number.isSafeInteger(count) || count <= 0 || count > entry.unacknowledged) return;
    const was = entry.unacknowledged;
    entry.unacknowledged -= count;
    if (was > 256 * 1024 && entry.unacknowledged <= 256 * 1024) entry.port.resume();
  }

  input(id: string, text: string) {
    if (typeof text !== 'string' || text.length > 256 * 1024) return;
    try { this.running.get(id)?.port.write(text); } catch { this.close(id); }
  }

  resize(id: string, cols: number, rows: number) {
    try {
      this.running.get(id)?.port.resize(bounded(cols, 10, 600), bounded(rows, 2, 250));
    } catch { /* A native resize can race an already closed process. */ }
  }

  close(id: string) {
    const entry = this.running.get(id);
    if (!entry) return;
    this.running.delete(id);
    try { entry.port.kill(); } catch { /* Already closed. */ }
  }

  count(keyId: string, projectId: string) {
    return [...this.running.values()].filter(({ ref }) => ref.keyId === keyId && ref.projectId === projectId).length;
  }

  closeUnless(keep?: (ref: WorkspaceRef) => boolean) {
    for (const [id, entry] of this.running) if (!keep?.(entry.ref)) this.close(id);
  }
}
