import type { ArtifactInfo, ArtifactRef } from '../../../../packages/core/src/artifacts';
export * from '../../../../packages/core/src/artifacts';

export type ArtifactAction = 'save' | 'saveAs' | 'preview' | 'share';
export interface ArtifactTransfer {
  fileId: string;
  projectId: string;
  action: ArtifactAction;
  transferId: string;
  confirmedProjectId?: string;
}
export interface ArtifactResult {
  transferId: string;
  name: string;
  localId?: string;
  path?: string;
  previewUrl?: string;
  text?: string;
}
export interface ArtifactProgress { transferId: string; received: number; total: number }
export interface ArtifactClient {
  resolve(ref: ArtifactRef): Promise<ArtifactInfo>;
  transfer(request: ArtifactTransfer): Promise<ArtifactResult>;
  cancel(transferId: string): void;
  onProgress(cb: (event: ArtifactProgress) => void): () => void;
  release(transferId: string): void;
  open?(localId: string): Promise<void>;
  reveal?(localId: string): Promise<void>;
  saveAs?: boolean;
  share?: boolean;
}

export function artifactSize(bytes: number) {
  const step = Math.max(0, Math.min(3, Math.floor(Math.log2(bytes || 1) / 10)));
  return (bytes / 1024 ** step).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][step];
}
