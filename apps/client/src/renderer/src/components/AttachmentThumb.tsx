import { Image } from 'antd';
import { FileText } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { UserAttachment } from '@shared/chat';

const cf = window.claudefans;
type Entry = { src?: string | null; promise: Promise<string | null> };
// A server may reuse a path after the user changes account. Share only within one key.
const cache = new Map<string, Entry>();
const assetKey = (owner: string | null, path: string) => JSON.stringify([owner, path]);

function put(key: string, entry: Entry) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > 60) cache.delete(cache.keys().next().value!);
}

export function rememberThumb(path: string | undefined, src: string, owner: string | null) {
  if (path) put(assetKey(owner, path), { src, promise: Promise.resolve(src) });
}

function loadThumb(key: string, path: string, owner: string | null): Promise<string | null> {
  const hit = cache.get(key);
  if (hit) return hit.promise;
  const entry: Entry = {
    promise: cf.api.assetImage(path, owner).then(
      (src) => (entry.src = src),
      () => {
        // Retry transient network errors on the next visit.
        if (cache.get(key) === entry) cache.delete(key);
        return null;
      },
    ),
  };
  put(key, entry);
  return entry.promise;
}

export function AttachmentThumb({ attachment, owner }: { attachment: UserAttachment; owner: string | null }) {
  const key = attachment.path ? assetKey(owner, attachment.path) : '';
  return <Preview key={key} file={attachment} asset={key} owner={owner} />;
}

function Preview({ file, asset, owner }: { file: UserAttachment; asset: string; owner: string | null }) {
  const [fetched, setFetched] = useState(() => cache.get(asset)?.src);
  const [broken, setBroken] = useState<string[]>([]);
  const usable = (s?: string | null) => (s && !broken.includes(s) ? s : undefined);
  const image = file.kind === 'image';
  const src = image ? (usable(file.preview) ?? usable(fetched)) : undefined;
  const waiting = image && !usable(file.preview) && Boolean(file.path) && fetched === undefined;

  useEffect(() => {
    if (!waiting || !file.path) return;
    let alive = true;
    void loadThumb(asset, file.path, owner).then((value) => alive && setFetched(value));
    return () => { alive = false; };
  }, [waiting, file.path, asset, owner]);

  if (src) return <Image src={src} alt={file.name} title={file.name} onError={() => setBroken((b) => [...b, src])} />;
  if (waiting) return <span className="thumb-loading" title={file.name} />;
  return <span className="attach-chip" title={file.name}><FileText size={15} />{file.name}</span>;
}
