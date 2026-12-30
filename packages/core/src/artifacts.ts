/** 来源会话所在项目为 projectId，实际文件所在项目为 sourceProjectId。 */
export type ArtifactKind = 'pdf' | 'image' | 'text' | 'csv' | 'office' | 'archive' | 'binary';
export interface ArtifactRef { projectId: string; sessionId: string; path: string }
export interface ArtifactInfo {
  fileId: string;
  projectId: string;
  sourceProjectId: string;
  sourceProject: string;
  name: string;
  kind: ArtifactKind;
  mime: string;
  size: number;
  expiresAt: number;
  crossProject: boolean;
  download: boolean;
  preview: boolean;
  canOpen: boolean;
}
export interface ArtifactPolicy {
  artifactDownload?: boolean;
  artifactPreview?: boolean;
  artifactCrossProject?: boolean;
  artifactMaxBytes?: number;
}

export const DEFAULT_ARTIFACT_BYTES = 256 * 1024 ** 2;
export const HARD_ARTIFACT_BYTES = 4 * 1024 ** 3;
export const PREVIEW_ARTIFACT_BYTES = 16 * 1024 ** 2;

export function validArtifactPolicy(p: ArtifactPolicy & { files: boolean; restrictReads?: boolean }) {
  return [p.artifactDownload, p.artifactPreview, p.artifactCrossProject].every(flag => flag === undefined || typeof flag === 'boolean')
    && (!(p.artifactDownload || p.artifactPreview) || p.files === true)
    && (!p.artifactCrossProject || !p.restrictReads && !!(p.artifactDownload || p.artifactPreview))
    && (p.artifactMaxBytes === undefined || Number.isSafeInteger(p.artifactMaxBytes) && p.artifactMaxBytes > 0 && p.artifactMaxBytes <= HARD_ARTIFACT_BYTES);
}
