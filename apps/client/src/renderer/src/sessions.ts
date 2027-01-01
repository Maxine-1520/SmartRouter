import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { App as AntApp } from 'antd';
import { Inbox } from '@shared/inbox';
import { SessionCache } from '@shared/chat-sessions';
import type { FollowUpQueue } from '@shared/follow-ups';
import type { ConnState, RunningSession } from '@shared/types';
import { clearThumbs } from './components/AttachmentThumb';
import { cleanError } from './util';

const cf = window.claudefans;

export const identity = (s: ConnState) => s.keyId && s.status !== 'disconnected' ? JSON.stringify([s.origin, s.keyId]) : null;

/** 侧栏可能折叠或在手机上卸载，当前凭据的运行清单和订阅由 App 持有。 */
export function useSessions(conn: ConnState, changed: () => void, close: (id: string) => void) {
  const { message } = AntApp.useApp();
  const policy = conn.policy;
  const scope = JSON.stringify([identity(conn), !!policy?.nativeOnly, !!policy?.restrictReads, !!policy?.files, !!policy?.host]);
  const online = conn.status === 'connected' && !!conn.keyId;
  const cache = useMemo(() => new SessionCache(cf, (level, text, error) => {
    void message[level](error ? text + '（' + cleanError(error) + '）' : text);
  }, changed, undefined, new Inbox('smartRouter.inbox.' + scope)), [scope, changed, message]);
  const followUps = useMemo(() => new Map<string, FollowUpQueue>(), [cache]);
  const [current, setCurrent] = useState<{ cache: SessionCache; list: RunningSession[] }>();

  useLayoutEffect(() => {
    cache.onDenied = id => {
      for (const key of followUps.keys()) if (JSON.parse(key)[1] === id) followUps.delete(key);
      clearThumbs();
      close(id);
    };
    const off = cf.chat.onFrame(f => {
      if (f.kind === 'cf_projects_changed' && (f.removed || f.removedSession || f.removedProject)) {
        cache.inbox.remove(s => !!f.removed || s.sessionId === f.removedSession || s.projectId === f.removedProject);
        cache.remove(s => !!f.removed || s.id === f.removedSession || s.projectId === f.removedProject);
        for (const key of followUps.keys()) {
          const [projectId, id] = JSON.parse(key);
          if (f.removed || f.removedSession === id || f.removedProject === projectId) followUps.delete(key);
        }
        clearThumbs();
      } else cache.frame(f);
    });
    return () => {
      off();
      cache.setOnline(false);
      cache.remove(() => true);
      followUps.clear();
      clearThumbs();
    };
  }, [cache, followUps, close]);

  useLayoutEffect(() => cache.setOnline(online), [cache, online]);
  useEffect(() => {
    if (!online) return;
    let alive = true;
    let soon: ReturnType<typeof setTimeout> | undefined;
    const load = () => void cache.running().then(list => { if (list && alive) setCurrent({ cache, list }); });
    load();
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), 6_000);
    const off = cf.chat.onFrame(f => {
      if (f.kind === 'cf_projects_changed' && f.pinRevision !== undefined) return;
      if (!['cf_dispatched', 'cf_queued', 'complete', 'cf_canceled', 'session_upserted', 'cf_projects_changed'].includes(f.kind ?? '')) return;
      clearTimeout(soon);
      soon = setTimeout(load, 800);
    });
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      clearTimeout(soon);
      off();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [cache, online]);
  return { scope, cache, followUps, running: online && current?.cache === cache ? current.list : [] };
}
