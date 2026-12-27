import { Button, Input, Select } from 'antd';
import { Keyboard, RotateCcw, Search, X } from 'lucide-react';
import { useState } from 'react';
import { DEFAULT_SETTINGS } from '@shared/settings';
import { chordFilter, searchShortcut, searchShortcutError, shortcutMatches } from '@shared/searchShortcut';
import { alternateShortcut } from '../conversation/thread';
import { mobile, useStudio } from './controller';
import { shortcuts } from './CommandMenu';

const keyOptions = ['Enter','Shift+Enter','Ctrl+Enter','Alt+Enter','Ctrl+Shift+Enter'].map((key) => ({ value:key, label:key }));

function RecordSearch() {
  const { settings,saveSettings } = useStudio();
  const [recording,setRecording] = useState(false);
  const [error,setError] = useState('');
  const stop = () => { setRecording(false); setError(''); };
  return <div className="st-setting-row">
    <div><div className="st-setting-name">搜索对话</div>
      <div className="st-hint" role={error ? 'alert' : undefined}>{error ||
        (recording ? '按下新的组合键，Esc 取消。' : '搜索标题、项目和历史消息。')}</div>
    </div>
    <div className="st-setting-control">
      <Button type={recording ? 'primary' : 'default'} aria-label="设置搜索对话快捷键"
        onClick={() => recording ? stop() : setRecording(true)} onBlur={stop}
        onKeyDownCapture={(e) => {
          if (!recording || e.nativeEvent.isComposing || e.key === 'Tab') return;
          e.preventDefault(); e.stopPropagation();
          if (['Control','Alt','Shift','Meta'].includes(e.key) || e.repeat) return;
          if (e.key === 'Escape') return stop();
          const next = searchShortcut(e);
          const issue = searchShortcutError(next);
          if (issue) { setError(issue); return; }
          void saveSettings({searchShortcut:next}); stop();
        }}>{recording ? '按下组合键' : settings.searchShortcut || '添加快捷键'}</Button>
      {settings.searchShortcut && <Button title="清除快捷键" aria-label="清除搜索快捷键" type="text"
        onClick={() => void saveSettings({searchShortcut:''})}><X size={15}/></Button>}
    </div>
  </div>;
}

export function KeyBindings() {
  const { settings:v, saveSettings } = useStudio();
  const [filter,setFilter] = useState('');
  const [capture, setCapture] = useState(false);
  const [exact, setExact] = useState(false);
  const custom = !!v.searchShortcut || v.shortcuts.send !== DEFAULT_SETTINGS.shortcuts.send || v.shortcuts.newline !== DEFAULT_SETTINGS.shortcuts.newline;
  const canonical = (text: string) => text.toLowerCase().replace(/\s/g,'');
  const matches = (label: string, keys: string) => exact && filter ? shortcutMatches(filter,keys) : canonical(label+' '+keys).includes(canonical(filter));
  const change = (which:'send'|'newline', value:string) => {
    const other = which === 'send' ? 'newline' : 'send';
    const keys = { ...v.shortcuts, [which]:value };
    if (keys[other] === value) keys[other] = v.shortcuts[which];
    void saveSettings({ shortcuts:keys });
  };
  const rows = ([
    ['工作时临时改为' + (v.followUp === 'queue' ? '补充指令' : '下一轮发送'), alternateShortcut(v.shortcuts)],
    ['上一个 / 下一个文件', 'Ctrl+PageUp  /  Ctrl+PageDown'],
    ['下一处匹配', 'Ctrl+G'], ['上一处匹配','Shift+F3'], ['切换至需要关注的对话','Ctrl+Alt+A'],
    ['恢复上一条输入（输入框为空时）','↑'], ['同意 / 拒绝当前确认','Enter  /  Esc'],
    ...shortcuts,
  ] as const).filter(([label,keys])=>matches(label,keys));
  const fields = (['send','newline'] as const).filter(k => matches(k==='send'?'发送消息':'插入换行',v.shortcuts[k]));
  const search = !mobile && matches('搜索对话',v.searchShortcut || '');
  return <>
    <div className="st-key-filter">
      <Input allowClear prefix={<Search size={16}/>} aria-label="查找快捷键"
        placeholder={capture ? '请按组合键，Esc 取消' : '搜索命令或快捷键'}
        value={capture ? '' : filter} onChange={(e) => { setExact(false); setFilter(e.target.value); }}/>
      {!mobile && <Button aria-label="按键查找" aria-pressed={capture} title="按下组合键查找对应命令" icon={<Keyboard size={17}/>}
        type={capture ? 'primary' : 'default'} onClick={()=>setCapture(!capture)} onBlur={()=>setCapture(false)}
        onKeyDownCapture={(e)=>{
          if (!capture || e.nativeEvent.isComposing || e.key === 'Tab' && !e.ctrlKey && !e.altKey) return;
          e.preventDefault(); e.stopPropagation();
          if (e.repeat) return;
          if (e.key === 'Escape' && !e.shiftKey) { setCapture(false); return; }
          const value = chordFilter(e);
          if (!value) return;
          setExact(true); setFilter(value); setCapture(false);
        }}/>}
      {custom && <Button aria-label="恢复默认快捷键" title="恢复发送、换行和搜索对话的默认快捷键"
        icon={<RotateCcw size={15}/>} onClick={()=>{
          void saveSettings({ shortcuts:{...DEFAULT_SETTINGS.shortcuts}, searchShortcut:'' });
          setFilter(''); setExact(false);
        }}/>}
    </div>
    {fields.map((k) => <div className="st-setting-row" key={k}><div className="st-setting-name">{k === 'send' ? '发送消息' : '插入换行'}</div>
      <div className="st-setting-control"><Select value={v.shortcuts[k]} aria-label={k === 'send' ? '发送快捷键' : '换行快捷键'}
        options={keyOptions} onChange={(key) => change(k,key)}/></div>
    </div>)}
    {search && <RecordSearch/>}
    {!!rows.length && <h3>Windows</h3>}
    {rows.map(([label,keys]) => <div className="st-setting-row st-binding-row" key={label}>
      <div className="st-setting-name">{label}</div>
      <div className="st-setting-control">{keys.split('  /  ').map((chord) => <kbd key={chord}>{chord}</kbd>)}</div>
    </div>)}
    {!fields.length && !search && !rows.length && <p className="st-no-results">没有匹配的快捷键</p>}
  </>;
}
