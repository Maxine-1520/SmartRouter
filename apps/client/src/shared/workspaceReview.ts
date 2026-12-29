import type { Change, Delta } from './workspace';

export interface DiffRow {
  kind: 'add' | 'remove' | 'context' | 'marker';
  content: string;
  before?: number;
  after?: number;
  /** Only a real @@ header has an index. Git diagnostics are also markers. */
  hunk?: number;
}

export function diffRows(patch: string): DiffRow[] {
  let before = 0;
  let after = 0;
  let inHunk = false;
  let hunkIndex = 0;
  const rows: DiffRow[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      before = Number(hunk[1]); after = Number(hunk[2]); inHunk = true;
      rows.push({ kind: 'marker', content: line, hunk: hunkIndex++ });
      continue;
    }
    if (!inHunk || !line) continue;
    if (line.startsWith('-')) rows.push({ kind: 'remove', content: line.slice(1), before: before++ });
    else if (line.startsWith('+')) rows.push({ kind: 'add', content: line.slice(1), after: after++ });
    else if (line.startsWith(' ')) rows.push({ kind: 'context', content: line.slice(1), before: before++, after: after++ });
    else rows.push({ kind: 'marker', content: line });
  }
  return rows;
}

export function totals(files: Change[]): Delta {
  const result: Delta = { added: 0, removed: 0 };
  for (const file of files) {
    for (const value of [file.staged, file.working]) {
      if (!value) continue;
      result.added += value.added; result.removed += value.removed;
      if (value.unknown || value.binary) result.unknown = true;
    }
  }
  return result;
}

export function quickMatches(paths: string[], filter: string, limit = 80) {
  const term = filter.trim().toLowerCase().replaceAll('\\', '/');
  if (!term) return paths.slice(0, limit);
  return paths.map((path) => {
    const lower = path.toLowerCase();
    const file = lower.slice(lower.lastIndexOf('/') + 1);
    let rank = file === term ? 0 : file.startsWith(term) ? 1 : file.includes(term) ? 2 : lower.includes(term) ? 3 : 4;
    if (rank === 4) {
      let cursor = 0;
      for (const c of term) {
        const at = lower.indexOf(c, cursor);
        if (at < 0) { rank = Infinity; break; }
        cursor = at + c.length;
      }
    }
    return { path, rank };
  }).filter((entry) => Number.isFinite(entry.rank))
    .sort((a, b) => a.rank - b.rank || a.path.length - b.path.length)
    .slice(0, limit).map((entry) => entry.path);
}
