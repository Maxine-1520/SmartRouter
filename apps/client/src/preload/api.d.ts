import type { WorkspaceApi } from '../shared/workspace';
import type { ClientApi } from '../shared/types';

declare global {
  interface Window {
    claudefans: ClientApi;
    smartWorkspace?: WorkspaceApi;
    claudefansWindow?: { setChrome(color: string, symbol: string, bg: string): void };
  }
}

export {};
