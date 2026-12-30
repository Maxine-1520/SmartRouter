import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { classifyArtifact } from '../src/artifact-kind.js';

const root = mkdtempSync(join(tmpdir(), 'cfgw-artifact-kind-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function classify(name: string, content: string | Buffer) {
  const path = join(root, name);
  writeFileSync(path, content);
  const handle = await open(path);
  try { return await classifyArtifact(handle, name, Buffer.byteLength(content)); }
  finally { await handle.close(); }
}

/** 合成仅含本地头、原始 deflate、中央目录、尾记录的最小夹具。 */
function zip(entries: Record<string, string>, lie = false) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, value] of Object.entries(entries)) {
    const path = Buffer.from(name);
    const data = deflateRawSync(value);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(lie ? 100 : Buffer.byteLength(value), 22);
    header.writeUInt16LE(path.length, 26);
    local.push(header, path, data);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    header.copy(record, 6, 4);
    record.writeUInt32LE(at, 42);
    central.push(record, path);
    at += header.length + path.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, ...central, end]);
}

describe('artifact format checks', () => {
  it('requires matching extension and bytes, including the tail', async () => {
    const pdf = '%PDF-1.7\n1 0 obj\nendobj\n%%EOF\n';
    expect(await classify('slide.PDF', pdf)).toEqual({ kind: 'pdf', mime: 'application/pdf' });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64');
    expect(await classify('picture.png', png)).toEqual({ kind: 'image', mime: 'image/png' });
    for (const [name, bytes] of [
      ['fake.pdf', png], ['fake.png', pdf], ['partial.pdf', pdf.slice(0, -4)],
      ['fake.jpg', '#!/usr/bin/python3'], ['bad.png', png.subarray(0, png.length - 1)],
      ['run.cmd', pdf], ['active.html', '<script>'], ['script.sh', 'true'], ['code.exe', 'MZ'],
    ] as const) expect((await classify(name, bytes)).kind).toBe('binary');
  });

  it('decodes bounded UTF-8 across chunk boundaries and rejects control, binary and active content', async () => {
    const prefix = 'a'.repeat(65_535);
    expect((await classify('report.md', prefix + '正常')).kind).toBe('text');
    expect((await classify('数据.csv', '数值,计数\n12,3')).kind).toBe('csv');
    for (const input of [Buffer.from([255]), 'abc\0abc', prefix + '<script>alert()</script>',
      '#!/bin/sh', '\ufeff<!DOCTYPE html>', 'x\n' + prefix + '\x01']) {
      expect((await classify('report.txt', input)).kind).toBe('binary');
    }
  });

  it('identifies ZIP separately from plain OOXML and rejects macro, malformed or oversized manifests', async () => {
    const contents = '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
    const valid = { '[Content_Types].xml': contents, 'word/document.xml': '<document/>' };
    expect((await classify('report.docx', zip(valid))).kind).toBe('office');
    expect((await classify('result.zip', zip({ 'hello.txt': 'hello' }))).kind).toBe('archive');
    expect((await classify('result.zip', zip({}))).kind).toBe('archive');
    expect((await classify('report.xlsx', zip(valid))).kind).toBe('binary');
    for (const buf of [zip(valid).subarray(0, -2), zip({ ...valid, 'word/vbaProject.bin': 'bin' }),
      zip({ ...valid, '[Content_Types].xml': contents.replace('document.main', 'document.macroEnabled.main') }),
      zip({ ...valid, '[Content_Types].xml': contents + ' '.repeat(512 * 1024) }, true),
      zip({ 'word/document.xml': '<xml/>' }), zip({ ...valid, '../v.txt': '' })]) {
      expect((await classify('report.docx', buf)).kind).toBe('binary');
    }
  });
});
