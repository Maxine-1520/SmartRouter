import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Agent } from '../src/deploy.js';
import type { SshSupervisor } from '../src/ssh/supervisor.js';

function fixture(corrupt?: string) {
  const uploads: string[] = [];
  const requests: unknown[] = [];
  const ssh = Object.assign(new EventEmitter(), {
    async exec(command: string, args?: { stdin?: string }) {
      const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
      if (command.startsWith('mktemp ')) return ok('/tmp/claudefans.abcdefgh\n');
      if (command.startsWith('rm -f ')) return ok();
      if (command.startsWith('sudo python3 -u ')) return ok('SC_RESULT:{"ok":true}\n');
      if (command.includes('/request-')) {
        requests.push(JSON.parse(args!.stdin!));
        return ok();
      }
      const name = command.match(/\/([\w.-]+\.(?:py|mjs))/)?.[1];
      if (!name) throw new Error(command);
      const source = readFileSync(new URL('../../../vps/agent/' + name, import.meta.url), 'utf8');
      if (command.startsWith('sha256sum ')) {
        return ok(createHash('sha256').update(name === corrupt ? 'truncated' : source).digest('hex') + '  ' + name);
      }
      expect(args?.stdin).toBe(source);
      uploads.push(name);
      return ok();
    },
  });
  const agent = new Agent(ssh as unknown as SshSupervisor, async () => 'sudo ');
  return { agent, ssh, uploads, requests };
}

describe('Manager deployment payload', () => {
  it('verifies the four embedded files on each connection and only forwards explicit fullInstall options', async () => {
    const { agent, ssh, uploads, requests } = fixture();
    const files = ['agent.py', 'network.py', 'codex-turn.mjs', 'codex-context.mjs'];
    await Promise.all([agent.request('inspect'), agent.request('cloud', {}, { background: true })]);
    expect(uploads).toEqual(files);
    expect(requests).toContainEqual({ op: 'cloud', options: {}, background: true });
    ssh.emit('ready');
    await agent.request('cloud', { fullInstall: true }, { background: true });
    expect(uploads).toEqual([...files, ...files]);
    expect(requests.at(-1)).toEqual({ op: 'cloud', options: { fullInstall: true }, background: true });
  });

  it.each(['codex-context.mjs', 'codex-turn.mjs'])('does not run the installer if %s is incomplete', async name => {
    const { agent, requests } = fixture(name);
    await expect(agent.request('cloud', {})).rejects.toMatchObject({ code: 'upload_failed' });
    expect(requests).toHaveLength(0);
  });
});
