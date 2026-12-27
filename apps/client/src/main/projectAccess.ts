import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectAccessMode } from '../shared/types';
import type { WorkspaceRef } from '../shared/workspace';
import { canonicalFolder, samePath } from './workspaceFiles';

type Entry = WorkspaceRef & { origin:string; mode:ProjectAccessMode; canonical?:string; identity?:string };
export type AccessBinding = WorkspaceRef & { origin:string };
const modeOf = (value: unknown): value is ProjectAccessMode =>
  value === 'default' || value === 'acceptEdits' || value === 'bypassPermissions';

async function identify(folder:string) {
  const canonical = await canonicalFolder(folder);
  const info = await stat(canonical, { bigint:true });
  if (!info.isDirectory()) throw new Error('本机文件夹已经改变，请重新选择');
  return { canonical, identity:[info.dev,info.ino,info.birthtimeNs].join(':') };
}

/** A VPS permission selection is distinct from permission to use a local
 * terminal. Neither grants the other. The main process supplies Key + origin
 * and checks the current gateway path before and after filesystem lookups. */
export class ProjectAccessStore {
  private readonly file: string;
  private entries: Entry[] = [];
  // Reset, rebind and downgrade always invalidate an older verification,
  // even when it was the first grant and there was no entry to remove.
  private epoch = 0;
  private readonly changes = new Map<string,number>();
  invalidate() { this.epoch++; this.changes.clear(); }
  private change(keyId:string,projectId:string) {
    const id = JSON.stringify([keyId,projectId]);
    const revision = (this.changes.get(id) ?? 0) + 1;
    const epoch = this.epoch;
    this.changes.set(id,revision);
    return () => epoch === this.epoch && this.changes.get(id) === revision;
  }
  reconcile(keyId:string) {
    const kept = this.entries.filter(row => row.keyId !== keyId || this.valid(row));
    if (kept.length !== this.entries.length) {
      this.invalidate();
      this.commit(kept);
    }
  }
  constructor(dataFolder:string, private readonly valid:(ref:WorkspaceRef)=>boolean) {
    this.file = join(dataFolder,'project-access.json');
    try {
      if (!existsSync(this.file)) return;
      const source = JSON.parse(readFileSync(this.file,'utf8'));
      if (Array.isArray(source)) this.entries = source.filter(entry => entry && modeOf(entry.mode) &&
        [entry.keyId,entry.projectId,entry.folder,entry.origin].every(value => typeof value === 'string' && value) &&
        (entry.mode !== 'bypassPermissions' || (typeof entry.canonical === 'string' && typeof entry.identity === 'string')));
    } catch { /* An unreadable profile never enables full access. */ }
  }
  private require(ref:AccessBinding) {
    if (!ref?.origin || !this.valid(ref)) throw new Error('当前连接或项目目录已更改，请重新选择');
  }
  private commit(next:Entry[]) {
    const temp = this.file+'.'+process.pid+'.tmp';
    writeFileSync(temp, JSON.stringify(next), {mode:0o600});
    renameSync(temp,this.file);
    this.entries = next;
  }
  forget(keyId:string,projectId?:string) {
    if (projectId) this.change(keyId,projectId);
    else this.invalidate();
    const next = this.entries.filter(entry => entry.keyId !== keyId || (!!projectId && entry.projectId !== projectId));
    if (next.length !== this.entries.length) this.commit(next);
  }
  async get(ref:AccessBinding):Promise<ProjectAccessMode|null> {
    this.require(ref);
    const entry = this.entries.find(row => row.keyId === ref.keyId && row.projectId === ref.projectId);
    if (!entry) return null;
    if (entry.origin !== ref.origin || !samePath(entry.folder,ref.folder)) {
      this.forget(ref.keyId,ref.projectId);
      return null;
    }
    if (entry.mode !== 'bypassPermissions') return entry.mode;
    const current = await identify(ref.folder).catch(() => null);
    this.require(ref);
    if (!this.entries.includes(entry)) return this.get(ref);
    if (!current || !entry.canonical || !samePath(entry.canonical,current.canonical) || entry.identity !== current.identity) {
      this.forget(ref.keyId,ref.projectId);
      return null;
    }
    return entry.mode;
  }
  async set(ref:AccessBinding, mode:ProjectAccessMode|null) {
    this.require(ref);
    if (mode === null) { this.forget(ref.keyId,ref.projectId); return; }
    if (!modeOf(mode)) throw new Error('无效的项目访问权限');
    const latest = this.change(ref.keyId,ref.projectId);
    const identity = mode === 'bypassPermissions' ? await identify(ref.folder) : {};
    this.require(ref);
    if (!latest()) throw new Error('项目权限已变化，已取消旧的选择');
    const { keyId, origin, projectId, folder } = ref;
    const kept = this.entries.filter(row => row.keyId !== keyId || row.projectId !== projectId);
    this.commit([...kept, { keyId, origin, projectId, folder, mode, ...identity }]);
  }
}
