import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { changeContext, readContextEntries, withContext, type ContextTarget, type ModelLimit } from './limits';

interface Policy {
  supported: boolean;
  entries: ReadonlyMap<string,ModelLimit>;
  target?: ContextTarget;
  open?(target:ContextTarget): void;
  save?(entry:ModelLimit): boolean;
}

const Context = createContext<Policy>({ supported:false, entries:new Map() });

/** The desktop controller unmounts with the active gateway key, including both composers. */
export function ContextPolicy({ children, owner, supported, show, visible }: {
  children:ReactNode; owner?:string|null; supported:boolean; show?:()=>void; visible:boolean;
}) {
  const key = owner ? 'smartrouter.desktop.' + owner + '.context.v1' : '';
  const [entries,setEntries] = useState(() => {
    try { return readContextEntries(key ? localStorage.getItem(key) : null); }
    catch { return new Map<string,ModelLimit>(); }
  });
  const [target,setTarget] = useState<ContextTarget>();
  if (!visible && target) setTarget(undefined);
  const save = useCallback((entry: ModelLimit) => {
    if (!key) return false;
    const next = changeContext(entries,entry);
    setEntries(next);
    try {
      if (!next.size) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify([...next.values()]));
      return true;
    } catch { return false; }
  }, [key,entries]);
  return <Context.Provider value={{
    supported, entries, save:key ? save : undefined, target,
    open:show ? (value) => { setTarget(value); show(); } : undefined,
  }}>{children}</Context.Provider>;
}

export const useContextPolicy = () => useContext(Context);

export function useModelContext(model?: string) {
  const { entries, supported, open } = useContextPolicy();
  const saved = model ? entries.get(model) : undefined;
  const entry = supported ? saved : undefined;
  return { saved, active:entry, open, apply:<T extends {model?: string},>(prefs:T) => withContext(prefs,entry) };
}
