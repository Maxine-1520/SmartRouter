import type { WorkspaceApi } from '@shared/workspace';
import type { BrowserPreviewApi } from '@shared/browserPreview';
declare global { interface Window { smartWorkspace?: WorkspaceApi; localPreview?: BrowserPreviewApi } }
