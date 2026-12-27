import { createHash } from 'node:crypto';
import type { FileLayer } from '../shared/workspace';
import { validateRelative } from './workspaceFiles';

/** Restrict partial staging to ordinary files with losslessly verifiable Git blobs. */
export const maxHunkFile = 256 * 1024;
const invalid = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufeff\ufffd]|\r(?!\n)/;
const validText = (text: string) => text.endsWith('\n') && !invalid.test(text) && Buffer.byteLength(text) <= maxHunkFile;
const valid = (text: string) => validText(text) && !(text.includes('\r') && /(^|[^\r])\n/.test(text));
const asText = (lines: string[]) => lines.length ? lines.join('\n') + '\n' : '';
const blobId = (text: string, length: number) => createHash(length === 64 ? 'sha256' : 'sha1')
  .update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex');

interface Block {
  left: number;
  right: number;
  before: string[];
  after: string[];
}
export interface HunkPlan {
  blocks: Block[];
  index: string[];
  mode: string;
  sourceId: string;
  worktree: Buffer;
  layer: FileLayer;
  path: string;
}

const position = (at: string, length: number) => Number(at) - (length ? 1 : 0);

/** Reconstruct and check both complete Git blobs. This rules out truncated
 * patches, binary/encoding conversions, unexpected filters and ambiguous rows.
 * No hunk text or file content supplied by the renderer is used for mutations. */
export async function prepareHunks(
  path: string,
  layer: FileLayer,
  patch: string,
  worktree: Buffer,
  readBlob: (id: string) => Promise<string>,
): Promise<HunkPlan | undefined> {
  try { validateRelative(path); } catch { return; }
  if (path.startsWith('-') || /["<>|?*\u007f\ufeff\ufffd]/.test(path)) return;
  const raw = worktree.toString('utf8');
  if (!valid(raw) || !validText(patch)) return;
  const lines = patch.slice(0, -1).split('\n');
  // Git terminates unquoted names containing spaces with a tab in the file headers.
  const suffix = path.includes(' ') ? '\t' : '';
  if (lines.length > 20_000 || lines[0] !== 'diff --git a/' + path + ' b/' + path ||
      lines[2] !== '--- a/' + path + suffix || lines[3] !== '+++ b/' + path + suffix) return;
  const header = /^index ([0-9a-f]{40}|[0-9a-f]{64})\.\.([0-9a-f]{40}|[0-9a-f]{64}) (100644|100755)$/.exec(lines[1] ?? '');
  if (!header) return;
  const leftId = header[1]!;
  const rightId = header[2]!;
  if (leftId.length !== rightId.length || leftId === rightId) return;
  let rightText = raw;
  // With core.autocrlf or attributes Git may diff LF blobs against a CRLF file.
  // Normalize exclusively for an exact blob-ID match. The worktree stays byte-for-byte unchanged.
  if (raw.includes('\r\n') && blobId(raw, rightId.length) !== rightId) rightText = raw.replace(/\r\n/g, '\n');
  if (blobId(rightText, rightId.length) !== rightId) {
    // A staged file can also contain unstaged edits. Its right side is the
    // index blob, never the newer text from disk.
    if (layer !== 'staged') return;
    rightText = await readBlob(rightId).catch(() => '');
    if (!valid(rightText) || blobId(rightText, rightId.length) !== rightId) return;
  }
  const right = rightText.slice(0, -1).split('\n');
  if (right.length > 20_000) return;
  const left: string[] = [];
  const blocks: Block[] = [];
  let cursor = 0;
  for (let i = 4; i < lines.length;) {
    const range = /^@@ -(\d{1,7})(?:,(\d{1,7}))? \+(\d{1,7})(?:,(\d{1,7}))? @@(?: .*)?$/.exec(lines[i++]!);
    if (!range || blocks.length >= 500) return;
    const n = Number(range[2] ?? 1);
    const m = Number(range[4] ?? 1);
    const a = position(range[1]!, n);
    const b = position(range[3]!, m);
    if (b < cursor || b + m > right.length || a !== left.length + b - cursor) return;
    const before: string[] = [];
    const after: string[] = [];
    let changed = false;
    while (i < lines.length && !lines[i]!.startsWith('@@ ')) {
      const line = lines[i++]!;
      if (!/^[ +\-]/.test(line)) return;
      if (line[0] !== '+') before.push(line.slice(1));
      if (line[0] !== '-') after.push(line.slice(1));
      if (line[0] !== ' ') changed = true;
    }
    if (!changed || n !== before.length || m !== after.length || after.some((line, j) => right[b + j] !== line)) return;
    left.push(...right.slice(cursor, b), ...before);
    cursor = b + m;
    blocks.push({ left: a, right: b, before, after });
  }
  if (!blocks.length) return;
  left.push(...right.slice(cursor));
  const leftText = asText(left);
  if (!valid(leftText) || blobId(leftText, leftId.length) !== leftId) return;
  if (leftText.includes('\r') !== rightText.includes('\r')) return;
  return {
    path, layer, worktree, blocks, mode: header[3]!,
    sourceId: layer === 'working' ? leftId : rightId,
    index: layer === 'working' ? left : right,
  };
}

/** Form a patch against the entire verified index preimage. A short context
 * hunk could relocate to duplicate text after a concurrent index change.
 * Only one block differs in the desired result, all other lines are preserved. */
export function indexPatch(plan: HunkPlan, number: number) {
  const block = plan.blocks[number];
  if (!Number.isSafeInteger(number) || number < 0 || !block) throw new Error('更改块无效，请刷新后重试');
  const { path, layer, index, sourceId, mode } = plan;
  const stage = layer === 'working';
  const start = stage ? block.left : block.right;
  const remove = stage ? block.before : block.after;
  const insert = stage ? block.after : block.before;
  const result = [...index.slice(0, start), ...insert, ...index.slice(start + remove.length)];
  const text = asText(result);
  if (!valid(text)) throw new Error('此更改不支持分块暂存，请使用整文件操作');
  // Quote both paths so even embedded " b/" text cannot be parsed as a second name.
  const oldName = '"a/' + path + '"';
  const newName = '"b/' + path + '"';
  return [
    'diff --git ' + oldName + ' ' + newName,
    'index ' + sourceId + '..' + blobId(text, sourceId.length) + ' ' + mode,
    '--- ' + oldName, '+++ ' + newName,
    '@@ -1,' + index.length + ' +1,' + result.length + ' @@',
    ...index.map((line) => '-' + line), ...result.map((line) => '+' + line), '',
  ].join('\n');
}
