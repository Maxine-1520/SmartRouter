import type { FileHandle } from 'node:fs/promises';
import { extname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { PREVIEW_ARTIFACT_BYTES, type ArtifactKind } from '../../../packages/core/src/artifacts.js';

export type ArtifactFormat = { kind: ArtifactKind; mime: string };
const binary: ArtifactFormat = { kind: 'binary', mime: 'application/octet-stream' };
const archive = (mime: string): ArtifactFormat => ({ kind: 'archive', mime });
const image = (mime: string): ArtifactFormat => ({ kind: 'image', mime });
const office = new Map([
  ['.docx', ['word/document.xml', 'wordprocessingml.document']],
  ['.xlsx', ['xl/workbook.xml', 'spreadsheetml.sheet']],
  ['.pptx', ['ppt/presentation.xml', 'presentationml.presentation']],
] as const);
const text = new Map([
  ['.txt', 'text/plain'], ['.md', 'text/markdown'], ['.log', 'text/plain'],
  ['.csv', 'text/csv'], ['.json', 'application/json'],
]);

async function read(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let at = 0;
  while (at < length) {
    const n = (await handle.read(buf, at, length - at, offset + at)).bytesRead;
    if (!n) throw new Error('文件内容不完整');
    at += n;
  }
  return buf;
}

/** 只检查有限长度的中央目录。Office 只允许常规 OOXML，并且只解压有双重大小上限的类型清单。 */
async function zip(handle: FileHandle, size: number, ext: string): Promise<ArtifactFormat> {
  const tail = await read(handle, size - Math.min(size, 65_557), Math.min(size, 65_557));
  const end = tail.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < 0 || end + 22 > tail.length || end + 22 + tail.readUInt16LE(end + 20) !== tail.length ||
      tail.readUInt32LE(end + 4) !== 0) return binary;
  const count = tail.readUInt16LE(end + 10);
  const length = tail.readUInt32LE(end + 12);
  const start = tail.readUInt32LE(end + 16);
  if (tail.readUInt16LE(end + 8) !== count || start + length !== size - tail.length + end ||
      count > 8192 || length > 1024 ** 2) return binary;
  const entries = await read(handle, start, length);
  const names = new Set<string>();
  let index = 0;
  let manifest: { at: number; method: number; compressed: number; plain: number } | undefined;
  for (let i = 0; i < count; i++) {
    if (index + 46 > length || entries.readUInt32LE(index) !== 0x02014b50) return binary;
    const bytes = entries.readUInt16LE(index + 28);
    const next = index + 46 + bytes + entries.readUInt16LE(index + 30) + entries.readUInt16LE(index + 32);
    if (!bytes || next > length) return binary;
    const name = entries.toString('utf8', index + 46, index + 46 + bytes);
    const at = entries.readUInt32LE(index + 42);
    const compressed = entries.readUInt32LE(index + 20);
    if (at + 30 + bytes + compressed > start) return binary;
    if (ext !== '.zip') {
      const method = entries.readUInt16LE(index + 10);
      const plain = entries.readUInt32LE(index + 24);
      if (entries.readUInt16LE(index + 8) & 1 || ![0, 8].includes(method) ||
          names.has(name.toLowerCase()) || /(?:^|\/)\.{1,2}(?:\/|$)|^\/|[\\:\x00-\x1f%\ufffd]|vba|activex|embeddings|macrosheets|\.bin$/i.test(name)) return binary;
      names.add(name.toLowerCase());
      if (name === '[Content_Types].xml') manifest = { at, method, compressed, plain };
    }
    index = next;
  }
  if (index !== length) return binary;
  if (ext === '.zip') return archive('application/zip');
  const format = office.get(ext as '.docx' | '.xlsx' | '.pptx');
  if (!format || !names.has(format[0]) || !manifest) return binary;
  const { at, method, compressed, plain } = manifest;
  const limit = 256 * 1024;
  if (compressed > limit || plain > limit || !compressed || !plain) return binary;
  const local = await read(handle, at, 30);
  if (local.readUInt32LE(0) !== 0x04034b50 || local.readUInt16LE(8) !== method ||
      local.readUInt16LE(26) !== '[Content_Types].xml'.length) return binary;
  const body = at + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  if (body + compressed > start || (await read(handle, at + 30, local.readUInt16LE(26))).toString() !== '[Content_Types].xml') return binary;
  const data = await read(handle, body, compressed);
  const decoded = method === 0 ? data : inflateRawSync(data, { maxOutputLength: limit });
  if (decoded.length !== plain) return binary;
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(decoded);
  const mime = 'application/vnd.openxmlformats-officedocument.' + format[1];
  if (/<[!?](?:DOCTYPE|ENTITY|--)|macro|vba|activeX|&[#\w]/i.test(xml) ||
      !xml.includes(mime + '.main+xml') || !xml.includes('/' + format[0])) return binary;
  return { kind: 'office', mime };
}

async function safeText(handle: FileHandle, size: number) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const block = 64 * 1024;
  let carry = '';
  for (let at = 0; at < size; at += block) {
    const raw = await read(handle, at, Math.min(block, size - at));
    const value = carry + decoder.decode(raw, { stream: at + raw.length < size });
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|<\s*(?:!doctype\s+html|html|script|iframe|svg|object|embed|body|head)\b/i.test(value) ||
        !at && /^\s*(?:#!|@echo\b|<\?php)/i.test(value)) return false;
    carry = value.slice(-64);
  }
  return true;
}

/** 根据实际内容和后缀共同判断可用动作。未知或异常格式只提供普通二进制下载。 */
export async function classifyArtifact(handle: FileHandle, name: string, size: number): Promise<ArtifactFormat> {
  const ext = extname(name).toLowerCase();
  try {
    const mime = text.get(ext);
    if (mime) return size <= PREVIEW_ARTIFACT_BYTES && await safeText(handle, size)
      ? { kind: ext === '.csv' ? 'csv' : 'text', mime } : binary;
    const head = await read(handle, 0, Math.min(size, 512));
    const starts = (hex: string) => head.subarray(0, hex.length / 2).toString('hex') === hex;
    const tail = async (n: number) => read(handle, size - Math.min(size, n), Math.min(size, n));
    switch (ext) {
      case '.pdf':
        if (/^%PDF-[12]\.\d[\r\n]/.test(head.toString('latin1', 0, 10)) &&
            /%%EOF\s*$/.test((await tail(4096)).toString('latin1'))) return { kind: 'pdf', mime: 'application/pdf' };
        break;
      case '.png':
        if (size >= 45 && starts('89504e470d0a1a0a0000000d49484452') && head.readUInt32BE(16) && head.readUInt32BE(20) &&
            (await tail(12)).toString('hex') === '0000000049454e44ae426082') return image('image/png');
        break;
      case '.jpg': case '.jpeg':
        if (size >= 16 && starts('ffd8ff') && (await tail(2)).toString('hex') === 'ffd9') return image('image/jpeg');
        break;
      case '.gif':
        if (size >= 14 && /^GIF8[79]a/.test(head.toString('latin1', 0, 6)) && head.readUInt16LE(6) && head.readUInt16LE(8) &&
            (await tail(1))[0] === 0x3b) return image('image/gif');
        break;
      case '.webp':
        if (size >= 24 && starts('52494646') && head.readUInt32LE(4) + 8 === size &&
            /^WEBPVP8[ LX]$/.test(head.toString('latin1', 8, 16))) return image('image/webp');
        break;
      case '.zip': case '.docx': case '.xlsx': case '.pptx':
        if (starts('504b0304') || starts('504b0506')) return await zip(handle, size, ext);
        break;
      case '.7z': if (starts('377abcaf271c')) return archive('application/x-7z-compressed'); break;
      case '.rar': if (starts('526172211a0700') || starts('526172211a070100')) return archive('application/vnd.rar'); break;
      case '.gz': case '.tgz': if (starts('1f8b08')) return archive('application/gzip'); break;
      case '.tar': if (head.toString('latin1', 257, 262) === 'ustar') return archive('application/x-tar'); break;
    }
  } catch { /* 解析失败禁止预览或直接打开 */ }
  return binary;
}
