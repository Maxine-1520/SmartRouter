/** Interpret only relative and explicitly project-bound Windows references, never URLs or parent paths. */
export function projectLink(href: string, folder?: string): { path: string; line?: number } | undefined {
  if (!folder || !href || href.includes('?')) return;
  let value: string;
  try { value = decodeURIComponent(href).replaceAll('\\', '/'); } catch { return; }
  if (/[\u0000-\u001f]/.test(value) || value.startsWith('/')) return;
  const at = /(?:#L|:)(\d{1,8})(?:-\w*\d+|:\d+)?$/i.exec(value);
  if (at) value = value.slice(0, at.index);
  const root = folder.replaceAll('\\', '/').replace(/\/+$/, '') + '/';
  if (value.toLowerCase().startsWith(root.toLowerCase())) value = value.slice(root.length);
  else if (value.startsWith('./')) value = value.slice(2);
  if (/[#:?*"<>|]/.test(value) || value.split('/').some((part) => !part || part === '.' || part === '..')) return;
  const line = Number(at?.[1]);
  return line > 0 ? { path: value, line } : { path: value };
}
