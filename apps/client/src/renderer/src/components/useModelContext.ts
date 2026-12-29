import { useEffect, useMemo, useState } from 'react';
import { contextKey, hasCodexContext, type CodexContextOptions } from '@shared/codex-controls';
import { checkEffective, cleanOverrides, contextError, legacyContext, preferenceKey } from '@shared/context';
import type { ConnState, ContextEngine, EffectiveContext } from '@shared/types';
import { cleanError } from '../util';

type Result = { id: string; effective?: EffectiveContext; error?: string };
const changed = 'smartrouter:context';
function store(name: string, value: CodexContextOptions) {
  if (hasCodexContext(value)) localStorage.setItem(name, JSON.stringify(value));
  else localStorage.removeItem(name);
}

export function useModelContext(conn: ConnState, engine: ContextEngine, model = '') {
  const { origin, keyId, contextRevision, nativeControls, status } = conn;
  const online = status === 'connected';
  const legacy = contextRevision === undefined;
  const [request, retry] = useState(0);
  const id = JSON.stringify([origin, keyId, engine, model, contextRevision, request]);
  const [response, setResponse] = useState<Result>();
  const [refresh, update] = useState(0);
  useEffect(() => {
    if (!online || legacy || !keyId) return;
    let active = true;
    void window.claudefans.api.context(engine, model)
      .then(e => checkEffective(e, engine, model, contextRevision))
      .then(effective => { if (active) setResponse({ id, effective }); })
      .catch(e => { if (active) setResponse({ id, error: '无法核对上下文策略 · ' + cleanError(e) }); });
    return () => { active = false; };
  }, [id, online, keyId, contextRevision, engine, model, legacy]);

  const current = response?.id === id ? response : undefined;
  const effective = useMemo(() => legacy ? legacyContext(engine, model, nativeControls === true) : current?.effective,
    [legacy, engine, model, nativeControls, current]);
  const name = keyId && model ? preferenceKey(origin, keyId, engine, model) : undefined;
  const previous = keyId && model && engine === 'native' ? contextKey(keyId, model) : undefined;
  const cached = useMemo(() => {
    if (!effective || !name || (legacy && !effective.canWindow)) return;
    try {
      const stored = localStorage.getItem(name);
      const old = stored === null && previous ? localStorage.getItem(previous) : null;
      return { ...cleanOverrides(effective, stored ?? old), migrate: old !== null };
    } catch { return; }
  }, [effective, name, previous, refresh, legacy]);
  useEffect(() => {
    if (!name || (!cached?.changed && !cached?.migrate)) return;
    try {
      store(name, cached.value);
      if (previous) localStorage.removeItem(previous);
    } catch { /* 仍然只会发送已验证的参数 */ }
  }, [cached, name, previous]);
  useEffect(() => {
    const renew = () => update(n => n + 1);
    window.addEventListener(changed, renew);
    window.addEventListener('storage', renew);
    return () => {
      window.removeEventListener(changed, renew);
      window.removeEventListener('storage', renew);
    };
  }, []);
  const value = cached?.value ?? {};
  const save = (next: CodexContextOptions) => {
    if (!name || !effective || contextError(effective, next)) return;
    store(name, next);
    if (previous) localStorage.removeItem(previous);
    window.dispatchEvent(new Event(changed));
  };
  const problem = current?.error ?? effective?.reason;
  return {
    id, engine, value, legacy, effective, save, problem, cleared: cached?.changed,
    options: { ...value, ...(!legacy && { contextRevision }) },
    blocked: !effective || !!problem, retry: current?.error ? () => retry(n => n + 1) : undefined,
  };
}
