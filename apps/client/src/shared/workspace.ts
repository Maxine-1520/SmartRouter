/** The renderer can address an existing binding but cannot select a path for IPC. */
export interface WorkspaceRef {
  keyId: string;
  origin?: string;
  folderRevision?: number;
  projectId: string;
  folder: string;
}

export type FileLayer = 'staged' | 'working';
export interface Delta {
  added: number;
  removed: number;
  binary?: boolean;
  unknown?: boolean;
}
export interface Change {
  path: string;
  index: string;
  tree: string;
  staged?: Delta;
  working?: Delta;
  conflict: boolean;
}

export interface Repository {
  branch: string;
  head: string;
  branches: string[];
  upstream?: string;
  ahead: number;
  behind: number;
  files: Change[];
  stageVersion: string;
  /** A commit affects the whole index. Never offer it with a partial list. */
  truncated: boolean;
  operation?: string;
}

export type Editor = 'vscode' | 'cursor' | 'explorer';
export interface WorkspaceInfo {
  trusted: boolean;
  editors: Editor[];
  repo?: Repository;
  gitError?: string;
  canInit?: boolean;
}

export interface Patch {
  patch: string;
  version: string;
  binary?: boolean;
  tooLarge?: boolean;
  canDiscard?: boolean;
  /** Supplied only for whole, losslessly verified text diffs. */
  hunkCount?: number;
}

export interface FileListing {
  entries: Array<{ path: string; directory: boolean }>;
  truncated: boolean;
}

export interface Preview {
  text: string;
  bytes: number;
  version?: string;
  eol?: 'CRLF' | 'LF';
  bom?: boolean;
  binary?: boolean;
  tooLarge?: boolean;
}

export type GitAction =
  | { kind: 'init' }
  | { kind: 'stage' | 'unstage'; paths: string[] }
  | { kind: 'stageHunk' | 'unstageHunk'; path: string; version: string; hunk: number }
  | { kind: 'undoDiscard'; token: string }
  | { kind: 'discard'; path: string; version: string }
  | { kind: 'commit'; message: string; stageVersion: string }
  | { kind: 'switch' | 'createBranch' | 'worktree'; branch: string; head: string };

export interface GitResult { message: string; folder?: string; undo?: string }

export type TerminalShell = 'powershell' | 'cmd';
export interface TerminalEvent {
  id: string;
  data?: string;
  exit?: number;
}

export interface GitCommit { id: string; author: string; time: number; title: string }
export interface GitHistory {
  commits: GitCommit[];
  more: boolean;
  /** Fully qualified local and locally cached remote branch names. */
  refs: string[];
}
export type CompareTarget = { kind: 'commit'; id: string } | { kind: 'branch'; ref: string };
export interface Comparison {
  from: string;
  to: string;
  files: Change[];
  truncated: boolean;
  version: string;
}
export interface Destination {
  remote: string;
  description: string;
  branch: string;
  head: string;
  version: string;
  tracked: boolean;
  githubBase?: string;
}
export type PublishKind = 'push' | 'pullRequest';

export interface WorkspaceApi {
  inspect(ref: WorkspaceRef): Promise<WorkspaceInfo>;
  trust(ref: WorkspaceRef): Promise<boolean>;
  patch(ref: WorkspaceRef, path: string, layer: FileLayer): Promise<Patch>;
  history(ref: WorkspaceRef, head: string, offset: number): Promise<GitHistory>;
  compare(ref: WorkspaceRef, target: CompareTarget): Promise<Comparison>;
  historicalPatch(ref: WorkspaceRef, target: CompareTarget, version: string, path: string): Promise<Patch>;
  remotes(ref: WorkspaceRef): Promise<string[]>;
  destination(ref: WorkspaceRef, remote: string): Promise<Destination>;
  publish(ref: WorkspaceRef, kind: PublishKind, remote: string, version: string): Promise<GitResult | null>;
  action(ref: WorkspaceRef, action: GitAction): Promise<GitResult | null>;
  open(ref: WorkspaceRef, editor: Editor, path?: string): Promise<void>;
  list(ref: WorkspaceRef, directory: string): Promise<FileListing>;
  find(ref: WorkspaceRef): Promise<{ paths: string[]; truncated: boolean }>;
  preview(ref: WorkspaceRef, path: string): Promise<Preview>;
  save(ref: WorkspaceRef, path: string, text: string, expectedVersion: string): Promise<Preview>;
  start(ref: WorkspaceRef, shell: TerminalShell, cols: number, rows: number): Promise<{ id: string; basic: boolean }>;
  input(id: string, text: string): void;
  ack(id: string, count: number): void;
  resize(id: string, cols: number, rows: number): void;
  close(id: string): void;
  onTerminal(listener: (event: TerminalEvent) => void): () => void;
}
