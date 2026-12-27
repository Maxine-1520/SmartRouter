import { App, Dropdown } from 'antd';
import { ChevronDown, Eraser, Maximize2, Minimize2, Plus, RotateCcw, SquareTerminal, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { TerminalEvent, TerminalShell } from '@shared/workspace';
import { cleanError } from '../util';
import { useWorkspace } from './context';
import { Tool } from './parts';

const labels: Record<TerminalShell, string> = { powershell: 'PowerShell', cmd: '命令提示符' };

function appearance() {
  const styles = getComputedStyle(document.documentElement);
  const color = (key: string) => styles.getPropertyValue(key).trim();
  const dark = document.documentElement.dataset.theme === 'dark';
  const theme: ITheme = {
    foreground: color('--text'), background: color('--bg'), cursor: color('--text'), cursorAccent: color('--bg'),
    selectionBackground: dark ? '#445c80' : '#bad6fb', selectionForeground: color('--text'),
    black: dark ? '#4c4c4c' : '#222222', brightBlack: dark ? '#a7a7a7' : '#6e6e6e',
    red: color('--danger'), green: color('--green'), yellow: color('--warning'), blue: color('--accent'),
    cyan: dark ? '#59d8ea' : '#0c6b82', magenta: dark ? '#dfabff' : '#8430a1',
    white: dark ? '#eeeeee' : '#494949', brightWhite: dark ? '#ffffff' : '#191919',
    brightGreen: dark ? '#77e8a7' : '#0a724d', brightBlue: dark ? '#8cc4ff' : '#005dd3',
    brightYellow: dark ? '#ffe760' : '#826008', brightRed: dark ? '#ff828d' : '#a91d36',
    brightCyan: dark ? '#6eeaff' : '#166674', brightMagenta: dark ? '#ecaaff' : '#8d2b99',
  };
  return { theme, fontFamily: color('--font-family-code'), fontSize: parseInt(color('--font-size-code'), 10) || 13 };
}

function Screen({ active, shell, onExit }: { active: boolean; shell: TerminalShell; onExit(): void }) {
  const { api, ref } = useWorkspace();
  const { message, modal } = App.useApp();
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | undefined>(undefined);
  const [fallback, setFallback] = useState(false);
  const exited = useRef(onExit);
  exited.current = onExit;

  useEffect(() => {
    if (!api || !ref || !host.current) return;
    const element = host.current;
    const term = new Terminal({
      ...appearance(), scrollback: 5000, cursorBlink: true, cursorStyle: 'bar', cursorWidth: 2, lineHeight: 1.16,
      allowProposedApi: false, allowTransparency: false, screenReaderMode: false, windowsPty: { backend: 'conpty' },
    });
    terminal.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    let disposed = false;
    let id = '';
    let starting = false;
    let ended = false;
    let frame = 0;
    let early: TerminalEvent[] = [];
    const receive = (event: TerminalEvent) => {
      if (disposed) return;
      if (!id && starting) { early.push(event); return; }
      if (!id || event.id !== id) return;
      if (event.data) {
        const data = event.data;
        term.write(data, () => { if (!disposed && id) api.ack(id, data.length); });
      }
      if (event.exit !== undefined) {
        ended = true;
        term.writeln('\r\n\x1b[90m进程已退出（代码 ' + event.exit + '）\x1b[0m');
        term.options.disableStdin = true;
        exited.current();
      }
    };
    const unsubscribe = api.onTerminal(receive);
    const input = term.onData((data) => {
      if (!id || ended) return;
      for (let offset = 0; offset < data.length;) {
        let end = Math.min(data.length, offset + 65536);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--;
        api.input(id, data.slice(offset, end));
        offset = end;
      }
    });
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown' || !event.ctrlKey || event.altKey) return true;
      const key = event.key.toLowerCase();
      if (!event.shiftKey && (key === 'l' || key === 'k')) {
        event.stopPropagation(); event.preventDefault(); term.clear(); return false;
      }
      if (key === 'c' && term.hasSelection()) {
        event.stopPropagation(); event.preventDefault();
        void navigator.clipboard.writeText(term.getSelection()).catch(() => message.error('无法复制终端文本'));
        term.clearSelection(); return false;
      }
      return true;
    });
    const fitAndStart = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (disposed || element.clientWidth < 24 || element.clientHeight < 22) return;
        fit.fit();
        if (id) {
          if (!ended) api.resize(id, term.cols, term.rows);
          return;
        }
        if (starting || ended) return;
        starting = true;
        term.focus();
        void api.start(ref, shell, term.cols, term.rows).then((session) => {
          if (disposed) { api.close(session.id); return; }
          id = session.id;
          setFallback(session.basic);
          for (const event of early) receive(event);
          early = [];
        }, (error) => {
          if (disposed) return;
          ended = true;
          term.writeln('\r\n' + cleanError(error));
          exited.current();
        }).finally(() => { starting = false; });
      });
    };
    const observer = new ResizeObserver(fitAndStart);
    observer.observe(element);
    const attrs = new MutationObserver(() => {
      term.options = appearance();
      fitAndStart();
    });
    attrs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    fitAndStart();
    return () => {
      disposed = true;
      attrs.disconnect(); observer.disconnect(); cancelAnimationFrame(frame);
      unsubscribe(); input.dispose();
      if (id) api.close(id);
      term.dispose(); terminal.current = undefined;
    };
  }, [api, message, ref, shell]);

  useEffect(() => {
    if (!active) return;
    const focus = () => terminal.current?.focus();
    const clear = () => { terminal.current?.clear(); focus(); };
    const frame = requestAnimationFrame(focus);
    window.addEventListener('workspace:focus-terminal', focus);
    window.addEventListener('workspace:clear-terminal', clear);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('workspace:focus-terminal', focus);
      window.removeEventListener('workspace:clear-terminal', clear);
    };
  }, [active]);

  return <div className="ws-screen" hidden={!active} onPasteCapture={(event) => {
    const text = event.clipboardData.getData('text/plain');
    if (!/[\r\n]/.test(text)) return;
    event.preventDefault();
    event.stopPropagation();
    modal.confirm({
      title: '要将多行文本粘贴到本机终端吗？',
      content: <><p>终端可能立即执行部分命令。请检查文本来源与内容。</p><pre className="ws-paste">{text.slice(0, 700)}{text.length > 700 ? '…' : ''}</pre></>,
      okText: '粘贴', cancelText: '取消',
      onOk: () => { terminal.current?.paste(text); terminal.current?.focus(); },
    });
  }}>
    {fallback && <div className="ws-hint">当前环境无法加载 ConPTY，已使用基础行模式。方向键和全屏程序不可用。</div>}
    <div ref={host} className="ws-term-host"/>
  </div>;
}

interface Tab { id: number; shell: TerminalShell; ended?: boolean }
export default function TerminalPanel({ maximized, toggleMaximized }: { maximized: boolean; toggleMaximized(): void }) {
  const w = useWorkspace();
  const [tabs, setTabs] = useState<Tab[]>([{ id: 1, shell: 'powershell' }]);
  const [current, setCurrent] = useState(1);
  const counter = useRef(1);
  const add = useCallback((shell: TerminalShell, replace = false) => {
    const id = ++counter.current;
    const next = { id, shell };
    setTabs((prev) => replace ? prev.map((tab) => tab.id === current ? next : tab) : [...prev, next]);
    setCurrent(id);
  }, [current]);
  const close = (id: number) => {
    const rest = tabs.filter((tab) => tab.id !== id);
    if (!rest.length) { w.closeTerminals(); return; }
    setTabs(rest);
    if (current === id) setCurrent(rest.at(-1)!.id);
  };
  const active = tabs.find((tab) => tab.id === current)!;
  return <>
    <div className="ws-panel-head ws-term-tabs">
      <div className="ws-term-list">
        {tabs.map((tab) => <button type="button" key={tab.id} className="ws-tab" aria-pressed={tab.id === current} onClick={() => {
          setCurrent(tab.id);
          if (tab.id === current) window.dispatchEvent(new Event('workspace:focus-terminal'));
        }}>
          <SquareTerminal size={15}/>{labels[tab.shell]}{tabs.length > 1 ? ' ' + tab.id : ''}{tab.ended && ' · 已退出'}
        </button>)}
      </div>
      <span className="ws-spacer"/>
      {active.ended && <Tool tip="重新启动" onClick={() => add(active.shell, true)}><RotateCcw size={14}/></Tool>}
      <Tool tip="新建终端" disabled={tabs.length >= 6} onClick={() => add('powershell')}><Plus size={16}/></Tool>
      <Dropdown trigger={['click']} overlayClassName="st-dropdown" menu={{
        items: (['powershell', 'cmd'] as TerminalShell[]).map((shell) => ({ key: shell, label: labels[shell], disabled: tabs.length >= 6, onClick: () => add(shell) })),
      }}><button type="button" className="ws-tool" aria-label="选择终端"><ChevronDown size={14}/></button></Dropdown>
      <Tool tip="清空终端" shortcut="Ctrl+L" onClick={() => window.dispatchEvent(new Event('workspace:clear-terminal'))}><Eraser size={15}/></Tool>
      <Tool tip="终止当前终端" onClick={() => close(current)}><Trash2 size={15}/></Tool>
      <Tool tip={maximized ? '还原终端' : '最大化终端'} onClick={toggleMaximized}>{maximized ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}</Tool>
      <Tool tip="隐藏终端" shortcut="Ctrl+J" onClick={w.toggleTerminal}><X size={16}/></Tool>
    </div>
    {tabs.map((tab) => <Screen key={tab.id} active={tab.id === current && w.terminal} shell={tab.shell}
      onExit={() => setTabs((prev) => prev.map((item) => item.id === tab.id ? { ...item, ended: true } : item))}/>)}
  </>;
}
