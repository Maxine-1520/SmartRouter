import {
  Bot, Brain, ChevronRight, CircleAlert, FilePenLine, Globe2, LoaderCircle, Terminal, Wrench,
} from 'lucide-react';
import { memo, useState } from 'react';
import { shortJson, toolSummary } from '../util';
import { MessageContent } from '../rich/MessageContent';
import type { Activity, Tool } from './thread';

const commandNames = new Set(['bash', 'exec', 'shell', 'exec_command', 'command_execution']);
const fileNames = new Set(['write', 'edit', 'apply_patch', 'file_change']);
const isError = (item: Activity) => item.type === 'tool' && (item.result?.isError || item.status === 'failed');
const record = (x: unknown): Record<string, unknown> => x && typeof x === 'object' ? x as Record<string, unknown> : {};
const string = (x: unknown) => typeof x === 'string' ? x : '';

function describe(tool: Tool, running: boolean) {
  const name = tool.name.toLowerCase();
  const detail = toolSummary(name, tool.input);
  if (commandNames.has(name)) return { Icon: Terminal, label: running ? '正在运行' : '已运行', detail };
  if (fileNames.has(name)) {
    const deleted = record(tool.input).deleted === true;
    const action = deleted ? '删除' : name === 'write' ? '创建' : '编辑';
    return { Icon: FilePenLine, label: (running ? '正在' : '已') + action, detail };
  }
  if (name === 'websearch' || name === 'web_search') return { Icon: Globe2, label: running ? '正在搜索' : '已搜索网页', detail };
  if (name === 'task' || name === 'spawn_agent') return { Icon: Bot, label: '子代理', detail };
  if (name.startsWith('mcp__')) return { Icon: Wrench, label: tool.name.split('__').slice(1).join(' · '), detail };
  return { Icon: Wrench, label: tool.name, detail };
}

function summarize(items: Activity[]) {
  let commands = 0;
  let files = 0;
  let searches = 0;
  let tools = 0;
  let thinking = 0;
  for (const item of items) {
    if (item.type === 'thinking') { thinking++; continue; }
    const name = item.name.toLowerCase();
    if (commandNames.has(name)) commands++;
    else if (fileNames.has(name)) files++;
    else if (name === 'websearch' || name === 'web_search') searches++;
    else tools++;
  }
  return [
    thinking && `${thinking} 段思考`,
    commands && `运行了 ${commands} 条命令`,
    searches && `搜索了 ${searches} 次网页`,
    files && `${files} 次文件更改`,
    tools && `调用了 ${tools} 次工具`,
  ].filter(Boolean).join('，');
}

function ExpandableText({ text, error = false }: { text: string; error?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const cut = text.length > 12_000 && !expanded;
  return (
    <div className="cx-activity-text">
      <pre className={error ? 'cx-activity-error' : undefined}>{cut ? text.slice(0, 12_000) : text || '（无输出）'}</pre>
      {cut && <button type="button" className="cx-link" onClick={() => setExpanded(true)}>展开剩余 {(text.length - 12_000).toLocaleString()} 个字符</button>}
    </div>
  );
}

/** CloudCLI's Codex transcript includes the before/after excerpts for an edit, not the complete file. */
function FileExcerpt({ tool }: { tool: Tool }) {
  const data = record(tool.input);
  const oldText = string(data.old_string);
  const newText = string(data.new_string) || string(data.content);
  const path = string(data.file_path ?? data.path);
  if (!oldText && !newText) return <ExpandableText text={path || shortJson(tool.input)} />;
  return (
    <div className="cx-excerpt">
      {path && <div>{path}</div>}
      {oldText && <div className="cx-removed"><ExpandableText text={oldText} /></div>}
      {newText && <div className="cx-added"><ExpandableText text={newText} /></div>}
    </div>
  );
}

function ToolBody({ tool }: { tool: Tool }) {
  const kind = tool.name.toLowerCase();
  const input = record(tool.input);
  const command = input.command ?? input.cmd;
  const arg = commandNames.has(kind) && command ? command : tool.input;
  return (
    <div className="cx-activity-card">
      {fileNames.has(kind) ? <FileExcerpt tool={tool} /> :
        <ExpandableText text={typeof arg === 'string' ? arg : shortJson(arg, 100_000)} />}
      {tool.result && <div className="cx-result">
        {kind === 'task' && !tool.result.isError ?
          <MessageContent className="cx-prose" content={tool.result.content} /> :
          <ExpandableText text={tool.result.content} error={tool.result.isError} />}
      </div>}
    </div>
  );
}

const Entry = memo(function Entry({ item, live, searchable }: { item: Activity; live: boolean; searchable: boolean }) {
  const [opened, setOpened] = useState(false);
  const running = item.type === 'tool' && live && item.status === 'in_progress';
  const error = isError(item);
  const { Icon, label, detail } = item.type === 'tool' ? describe(item, running) :
    { Icon: Brain, label: '思考摘要', detail: item.text.replace(/^[#* \n]+/, '').split('\n')[0]?.replace(/\*\*/g, '') ?? '' };
  return (
    <details className="cx-activity" onToggle={(e) => setOpened(e.currentTarget.open)}>
      <summary title={detail}>
        {error ? <CircleAlert className="cx-activity-error" size={15} /> :
          running ? <LoaderCircle size={15} className="cx-spin" /> : <Icon size={15} />}
        <span className="cx-activity-label">{error ? '执行失败' : label}</span>
        {detail && <span className="cx-activity-detail">{detail}</span>}
        <ChevronRight className="cx-chevron" size={13} />
      </summary>
      {(opened || searchable) && (item.type === 'thinking' ? <MessageContent className="cx-thought cx-prose" content={item.text} /> : <ToolBody tool={item} />)}
    </details>
  );
});

export function ActivityGroup({ items, live, searchable = false }: { items: Activity[]; live: boolean; searchable?: boolean }) {
  const [opened, setOpened] = useState(false);
  if (items.length === 1) return <Entry item={items[0]!} searchable={searchable} live={live} />;
  const last = items.at(-1);
  const lastTool = live && last?.type === 'tool' && last.status === 'in_progress' ? describe(last, true) : undefined;
  return (
    <details className="cx-activity cx-group" onToggle={(e) => setOpened(e.currentTarget.open)}>
      <summary>
        {items.some(isError) && <CircleAlert size={14} className="cx-activity-error" />}
        <span className="cx-activity-summary">{summarize(items)}</span>
        {lastTool && <span className="cx-activity-detail">{lastTool.label} {lastTool.detail}</span>}
        <ChevronRight className="cx-chevron" size={13} />
      </summary>
      {(opened || searchable) && <div className="cx-group-body">{items.map((item, index) =>
        <Entry key={item.id} item={item} searchable={searchable} live={live && index === items.length - 1} />)}</div>}
    </details>
  );
}
