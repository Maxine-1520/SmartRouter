import type { ReactNode } from 'react';

/** Keep the desktop editor, Git, preview and terminal out of phone bundles. */
export function Desktop({ children }: { children: ReactNode }) { return <>{children}</>; }
export function LocalChanges() { return null; }
