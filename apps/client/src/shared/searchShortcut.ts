/** Search is unassigned by default, just as on Windows. Keep editor and workbench keys available. */
const occupied = new Set([
  ...'ABCFGJKLNOPQRSTUVWXYZ'.split('').map(letter => 'Ctrl+' + letter),
  ...'ABCEFGKMNOPRSTUVWYZ'.split('').map(letter => 'Ctrl+Shift+' + letter),
  ...'ABCLOPRSUW'.split('').map(letter => 'Ctrl+Alt+' + letter),
  'Ctrl+Alt+Shift+C', 'Ctrl+Alt+Shift+O',
  'Ctrl+F4','Ctrl+F5','Ctrl+F6','Ctrl+Shift+F6',
]);
const format = /^Ctrl\+(?:Alt\+)?(?:Shift\+)?(?:[A-Z]|F(?:[1-9]|1[0-2]))$/;

export function searchShortcutError(shortcut: string) {
  if (!format.test(shortcut)) return '请按 Ctrl 和字母或功能键，可同时按 Alt 或 Shift。';
  if (occupied.has(shortcut)) return '这个组合已被应用或编辑器使用，请换一个。';
}

export function searchShortcut(event: {ctrlKey:boolean; altKey:boolean; shiftKey:boolean; metaKey:boolean; code:string}) {
  if (!event.ctrlKey || event.metaKey) return '';
  const key = event.code.replace(/^Key/,'');
  return ['Ctrl', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', key].filter(Boolean).join('+');
}

const keySymbols: Record<string,string> = {
  ArrowUp:'↑', ArrowDown:'↓', ArrowLeft:'←', ArrowRight:'→', Escape:'Esc', Backquote:'`', Space:'Space',
  Comma:',', Period:'.', Slash:'/', BracketLeft:'[', BracketRight:']', Minus:'-', Equal:'+', NumpadAdd:'+', NumpadSubtract:'-',
};

/** Display-only capture in Settings. Never install a global key handler. */
export function chordFilter(e: {key:string; code:string; altKey:boolean; ctrlKey:boolean; metaKey:boolean; shiftKey:boolean}) {
  if (['Shift','Control','Alt','Meta','Process','Dead','Unidentified'].includes(e.key)) return '';
  const value = keySymbols[e.code] ?? (/^(Key[A-Z]|Digit\d)$/.test(e.code) ? e.code.replace(/^(Key|Digit)/,'') : e.key);
  if (!value) return '';
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.metaKey && 'Win', e.shiftKey && value !== '+' && 'Shift', value].filter(Boolean).join('+');
}

export function shortcutMatches(chord:string, listed:string) {
  return listed.split('  /  ').some(key => {
    if (key === chord) return true;
    if (key.endsWith('↑↓')) return ['↑','↓'].some(arrow => chord === key.slice(0,-2) + arrow);
    const range = /^(.*\+)(\d)–(\d)$/.exec(key);
    return !!range && chord.slice(0,-1) === range[1] && /\d/.test(chord.slice(-1)) &&
      +chord.slice(-1) >= Number(range[2]) && +chord.slice(-1) <= Number(range[3]);
  });
}
