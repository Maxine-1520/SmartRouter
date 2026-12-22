import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, linkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { inspectFile } from '../src/project-files.js';

const root = mkdtempSync(join(tmpdir(), 'cfgw-project-browse-'));
const key = 'a'.repeat(16);
const project = join(root, key, 'Lab-abc012');
const get = (name: string) => inspectFile(root, key, project, name);
mkdirSync(join(project, '目录'), { recursive: true });
writeFileSync(join(project, '目录', 'paper.tex'), '摘要');
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('只读项目文本', () => {
  it('支持中文路径，跳过隐藏文件、常见密钥与链接', async () => {
    for (const name of ['.env', 'access.key', 'credentials.json']) writeFileSync(join(project, name), 'fixture');
    symlinkSync(join(project, '目录'), join(project, 'junction'), 'junction');
    expect(await get('')).toEqual({ type: 'directory', entries: [{ name: '目录', directory: true }], truncated: false });
    expect(await get('目录/paper.tex')).toEqual({ type: 'file', content: '摘要' });
    for (const name of ['..', '目录/../目录', '/paper', 'C:\\x', '.env', 'access.key', 'credentials.json', 'junction/paper.tex', '目录//paper.tex']) {
      await expect(get(name)).rejects.toMatchObject({ status: 404 });
    }
  });

  it('拒绝其他 Key、非托管项目、硬链接、二进制和大文件', async () => {
    await expect(inspectFile(root, 'b'.repeat(16), project, '')).rejects.toMatchObject({ status: 404 });
    await expect(inspectFile(root, key, root, '')).rejects.toMatchObject({ status: 404 });
    writeFileSync(join(root, 'sample'), 'sample');
    linkSync(join(root, 'sample'), join(project, 'second'));
    await expect(get('second')).rejects.toMatchObject({ status: 404 });
    writeFileSync(join(project, 'large'), Buffer.alloc(262145));
    await expect(get('large')).rejects.toMatchObject({ status: 413 });
    for (const bytes of [[65, 0], [0xff]]) {
      writeFileSync(join(project, 'binary'), Buffer.from(bytes));
      await expect(get('binary')).rejects.toMatchObject({ status: 415 });
    }
  });
});
