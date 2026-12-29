import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalTerminals } from '../src/main/workspaceTerminal';
import type { TerminalShell } from '../src/shared/workspace';

describe.runIf(process.platform === 'win32')('Windows integrated terminal', () => {
  for (const basic of [false, true]) {
    for (const shell of ['powershell', 'cmd'] as TerminalShell[]) {
      it(`${shell} runs interactively in the selected directory using ${basic ? 'line mode' : 'ConPTY'}`, async () => {
        const root = mkdtempSync(join(process.cwd(), '.cf-prompt-'));
        writeFileSync(join(root, 'marker.txt'), 'workspace-cwd-verified');
        let output = '';
        let timer: NodeJS.Timeout | undefined;
        let finish!: (code: number) => void;
        const ended = new Promise<number>((resolve) => { finish = resolve; });
        const terminals = new LocalTerminals(process.cwd(), (event) => {
          if (event.data) {
            output += event.data;
            terminals.ack(event.id, event.data.length);
          }
          if (event.exit !== undefined) finish(event.exit);
        }, basic ? () => { throw new Error('ConPTY not available'); } : undefined);
        try {
          const instance = terminals.start(root, { keyId: 'test', projectId: 'local', folder: root }, shell, 120, 35);
          expect(instance.basic).toBe(basic);
          terminals.resize(instance.id, 112, 26);
          const send = (text: string) => terminals.input(instance.id, text + '\r');
          send(shell === 'powershell' ? '$answer=40+2' : 'set /a answer=40+2');
          send(shell === 'powershell' ? 'Write-Output ("value:" + $answer)' : 'echo value:%answer%');
          send(shell === 'powershell' ? 'Get-Content -Encoding UTF8 marker.txt' : 'type marker.txt');
          send('exit 0');
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Shell timeout, terminal tail ' + JSON.stringify(output.slice(-700)))), 100_000);
          });
          expect(await Promise.race([ended, timeout])).toBe(0);
          const plain = output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
          expect(plain).toContain('value:42');
          expect(plain).toContain('workspace-cwd-verified');
        } finally {
          clearTimeout(timer);
          terminals.closeUnless();
          rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
      }, 120_000);
    }
  }
});
