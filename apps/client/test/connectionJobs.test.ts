import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { connectionFiles, hostHandshake } from '../src/main/connectionJobs';
import type { HostBridgeStatus } from '../src/main/hostbridge';
import type { Attachment, HostControlState } from '../src/shared/types';

const ready = { state: 'ready', port: 22, username: 'user', hostname: 'pc', hostKey: 'fake' } as const;
function delayed<T>() {
  let release!: (value: T) => void;
  const result = new Promise<T>((done) => { release = done; });
  return { result, release };
}

describe('connection-scoped Windows tasks', () => {
  it('never grants a delayed SSH authorization to a disconnected gateway', async () => {
    const initial = delayed<HostBridgeStatus>();
    const accepted: string[] = [];
    const bridge = { status: vi.fn().mockReturnValueOnce(initial.result).mockResolvedValue(ready),
      authorize: (key: string) => accepted.push(key) };
    let current = 'a';
    const start = (name: string) => hostHandshake(bridge,
      { registerHost: () => accepted.push('register ' + name) }, () => current === name, () => {});
    const slow = start('a')({ publicKey: 'a' });
    current = 'b';
    await start('b')({ publicKey: 'b' });
    initial.release(ready);
    await slow;
    expect(accepted).toEqual(['b', 'register b']);
  });

  it('ignores a stale status after a second hello from the same connection', async () => {
    const initial = delayed<HostBridgeStatus>();
    const statuses: HostControlState[] = [];
    const authorize = vi.fn();
    const prepare = hostHandshake(
      { status: vi.fn().mockReturnValueOnce(initial.result).mockResolvedValue(ready), authorize },
      { registerHost: vi.fn() }, () => true, (state) => statuses.push(state));
    const old = prepare({ publicKey: 'first' });
    await prepare({ publicKey: 'second', alias: 'second-pc' });
    initial.release({ state: 'missing', message: 'obsolete' });
    await old;
    expect(authorize.mock.calls).toEqual([['second']]);
    expect(statuses.at(-1)).toEqual({ state: 'preparing', alias: 'second-pc' });
  });

  it('stops when installation starts and reports current failures without modifying SSH', async () => {
    let active = true;
    const pending = delayed<HostBridgeStatus>();
    const authorize = vi.fn();
    const update = vi.fn();
    const prepare = hostHandshake(
      { status: vi.fn().mockReturnValueOnce(pending.result).mockRejectedValue(new Error('probe')), authorize },
      { registerHost: vi.fn() }, () => active, update);
    const task = prepare({ publicKey: 'test' });
    active = false;
    pending.release(ready);
    await task;
    expect(authorize).not.toHaveBeenCalled();
    active = true;
    await prepare(null);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({state:'failed',message:expect.stringContaining('Codex')}));
    await prepare({ publicKey: 'test' });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({state:'failed',message:expect.stringContaining('probe')}));
  });

  function owner(id: string, onUpload = () => {}) {
    return { ticket: { id, name: id, origin: 'https://example.invalid', secret:'fake' },
      async upload<T>(url: string, _data: Buffer): Promise<T> {
        onUpload();
        return { path: url } as T;
      } };
  }
  it('validates the rendered identity and revokes an open picker on a same-Key reconnect', async () => {
    let current = owner('a');
    expect(() => connectionFiles(() => current, 'b')).toThrow(/切换/);
    expect(() => connectionFiles(() => current, null)).toThrow(/切换/);
    const batch = connectionFiles(() => current, 'a');
    current = owner('a');
    expect(batch.check).toThrow(/切换/);
    await expect(batch.uploadSelection(['ignored'])).rejects.toThrow(/切换/);
    await expect(batch.upload('dropped', 'text/plain', new Uint8Array())).rejects.toThrow(/切换/);
  });
  it('does not read or send the second file of a batch after switching keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-upload-'));
    try {
      const path = join(dir, 'one.txt');
      writeFileSync(path, 'fake test file');
      const calls: string[] = [];
      const b = owner('b', () => calls.push('b'));
      const a = owner('a', () => { calls.push('a'); current = b; });
      let current = a;
      const batch = connectionFiles(() => current, 'a');
      await expect(batch.uploadSelection([path, join(dir, 'missing.txt')])).rejects.toThrow(/切换/);
      expect(calls).toEqual(['a']);
      const files: Attachment[] = await connectionFiles(() => current, 'b').uploadSelection([path]);
      expect(files[0]?.path).toBe('/v1/assets?name=one.txt&type=text%2Fplain');
      expect(calls).toEqual(['a','b']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
