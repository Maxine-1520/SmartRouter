import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { bracketMatching, HighlightStyle, indentOnInput, indentUnit, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { c, cpp, csharp, dart, java, kotlin, scala } from '@codemirror/legacy-modes/mode/clike';
import { go } from '@codemirror/legacy-modes/mode/go';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { swift } from '@codemirror/legacy-modes/mode/swift';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { xml } from '@codemirror/legacy-modes/mode/xml';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

export const wrapping = new Compartment();
export const wrapExtension = (on:boolean) => on ? EditorView.lineWrapping : [];

function language(ext:string):Extension {
  switch (ext) {
    case 'js': case 'mjs': case 'cjs': case 'jsx': return javascript({jsx:true});
    case 'ts': case 'mts': case 'cts': case 'tsx': return javascript({typescript:true,jsx:ext==='tsx'});
    case 'json': case 'jsonl': return json();
    case 'py': case 'pyw': case 'pyi': return python();
    case 'css': case 'scss': return css();
    case 'htm': case 'html': case 'vue': case 'svelte': return html();
    case 'md': case 'markdown': case 'mdown': return markdown();
    case 'ps1': case 'psm1': case 'psd1': return StreamLanguage.define(powerShell);
    case 'bash': case 'sh': case 'zsh': case 'env': return StreamLanguage.define(shell);
    case 'c': case 'h': return StreamLanguage.define(c);
    case 'cpp': case 'hpp': case 'cc': case 'cxx': return StreamLanguage.define(cpp);
    case 'cs': return StreamLanguage.define(csharp);
    case 'java': return StreamLanguage.define(java);
    case 'kt': case 'kts': return StreamLanguage.define(kotlin);
    case 'dart': return StreamLanguage.define(dart);
    case 'scala': return StreamLanguage.define(scala);
    case 'go': return StreamLanguage.define(go);
    case 'rb': return StreamLanguage.define(ruby);
    case 'rs': return StreamLanguage.define(rust);
    case 'sql': return StreamLanguage.define(standardSQL);
    case 'swift': return StreamLanguage.define(swift);
    case 'toml': return StreamLanguage.define(toml);
    case 'svg': case 'xml': return StreamLanguage.define(xml);
    case 'yaml': case 'yml': return StreamLanguage.define(yaml);
    default: return [];
  }
}

const syntax = HighlightStyle.define([
  {tag:[t.keyword,t.modifier,t.bool,t.null,t.typeName,t.standard(t.variableName)],color:'var(--code-keyword)'},
  {tag:[t.string,t.regexp,t.attributeValue,t.url],color:'var(--code-string)'},
  {tag:[t.number,t.integer,t.float,t.atom],color:'var(--code-number)'},
  {tag:[t.tagName,t.attributeName,t.className,t.function(t.variableName),t.function(t.propertyName)],color:'var(--code-function)'},
  {tag:[t.link,t.meta,t.labelName],color:'var(--accent)'},
  {tag:t.comment,color:'var(--code-comment)',fontStyle:'italic'},
  {tag:[t.heading,t.strong],fontWeight:'bold'},
  {tag:t.emphasis,fontStyle:'italic'},
  {tag:t.invalid,color:'var(--danger)'},
]);
const labels = EditorState.phrases.of({
  'Go to line':'跳转到行',go:'跳转',Find:'查找',Replace:'替换为',next:'下一个',previous:'上一个',all:'全选',
  'match case':'区分大小写',regexp:'正则', 'by word':'全词',replace:'替换','replace all':'全部替换',close:'关闭',
  'current match':'当前位置','on line':'行', 'Control character':'控制字符', 'replaced $ matches':'已替换 $ 处',
  'replaced match on line $':'已替换第 $ 行的匹配项',
});

// No component callbacks in the state. An inactive file keeps its syntax
// tree, undo stack and selections without retaining an old EditorView.
export function createEditorState(path:string, text:string, wrap:boolean) {
  const ext = path.split('.').at(-1)?.toLowerCase() ?? '';
  const doc = text.replace(/\r\n/g,'\n');
  const indent = /^(?:\t| {2,})\S/m.exec(doc.slice(0,16384))?.[0].slice(0,-1);
  return EditorState.create({doc,extensions:[
    labels, EditorView.contentAttributes.of({
      'aria-label':'编辑文件内容', spellcheck:'false', autocorrect:'off',autocapitalize:'off',
    }),
    lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), highlightActiveLine(),
    bracketMatching(), closeBrackets(), indentOnInput(), history(), highlightSelectionMatches(), search({top:true}),
    EditorState.tabSize.of(2), indentUnit.of(indent === '\t' || indent==='    ' ? indent : ext==='py' ? '    ' : '  '),
    wrapping.of(wrapExtension(wrap)), language(ext), syntaxHighlighting(syntax),
    keymap.of([
      { key:'Mod-Shift-z', run:redo, preventDefault:true },
      ...closeBracketsKeymap, ...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab,
    ]),
  ]});
}
