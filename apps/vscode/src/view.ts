import { diagrams } from '../../client/src/renderer/src/rich/flowchart';
import MarkdownIt from 'markdown-it';
import renderMath from 'katex/contrib/auto-render';
import { formatTime } from '../../client/src/shared/chat';
import type { ChatItem, PendingPermission } from '../../client/src/shared/chat';
import type { ModelOption } from '../../client/src/shared/types';

declare function acquireVsCodeApi(): { postMessage(m: unknown): void };
const api = acquireVsCodeApi();
const send = (kind: string, extra?: object) => api.postMessage({ kind, ...extra });
const el = <T extends HTMLElement = HTMLElement>(name: string) => document.getElementById(name) as T;
const make = <T extends keyof HTMLElementTagNameMap>(tag: T, text = '') => {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
};
const scrollArea = el('scroll');
const input = el<HTMLTextAreaElement>('prompt');
const submit = el<HTMLButtonElement>('send');
const model = el<HTMLSelectElement>('model');
const effort = el<HTMLSelectElement>('effort');
let models: ModelOption[] = [];
let running = false;
let enabled = false;
let native = false;
let full = false;
let background = false;
let supported = false;
let more = false;
let lastPermissions = '';
const md = new MarkdownIt({ html: false, breaks: true, linkify: false, typographer: false });
md.validateLink = () => false;
md.renderer.rules.image = () => '[图片]';
const rendered = new Map<string, { signature: string; node: HTMLElement }>();

function markdown(parent: HTMLElement, text: string) {
  try {
    // 只接受 markdown-it 生成的静态标记，禁用原始 HTML、链接、外部图片和 KaTeX 信任模式。
    parent.innerHTML = md.render(text);
    diagrams(parent);
    if (text.includes('$')) renderMath(parent, {
      delimiters: [{ left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false }],
      trust: false, throwOnError: false, maxSize: 12, maxExpand: 500,
    });
  } catch { parent.textContent = text; }
}

function message(item: ChatItem) {
  const signature = JSON.stringify(item);
  const existing = rendered.get(item.id);
  if (existing?.signature === signature) return existing.node;
  const node = make('article');
  node.className = item.type;
  if (item.type === 'tool' || item.type === 'thinking') {
    const details = make('details');
    const title = item.type === 'thinking' ? '执行说明' : item.name + (item.result ? (item.result.isError ? ' · 失败' : ' · 完成') : '');
    details.append(make('summary', title));
    const body = item.type === 'thinking' ? item.text : [JSON.stringify(item.input, null, 2), item.result?.content].filter(Boolean).join('\n');
    details.append(make('pre', body.slice(0, 20000)));
    node.append(details);
  } else if (item.type === 'process') {
    node.textContent = '执行过程 · ' + item.count + ' 条';
  } else if (item.type === 'compact') {
    node.textContent = '上下文压缩 · ' + ({ running: '进行中', done: '已完成', failed: '未完成' })[item.phase];
  } else if (item.type === 'notice') {
    node.textContent = item.text;
  } else {
    const role = item.type === 'user' ? (item.interject ? '补充' : '你') + (item.pending ? ' · 发送中' : '') : item.type === 'summary' ? '摘要' : 'Codex';
    const body = make('div');
    body.className = 'body';
    if (item.type === 'user') {
      if (/^```(?:flowchart|mermaid)\b/m.test(item.text)) markdown(body,item.text);
      else body.textContent = item.text;
      for (const file of item.attachments ?? []) body.append(make('small', '附件 · ' + file.name));
    } else markdown(body, item.text);
    node.append(make('strong', role));
    if ('at' in item && item.at !== undefined) node.append(make('small', '  ' + formatTime(item.at)));
    node.append(body);
  }
  rendered.set(item.id, { signature, node });
  return node;
}

function renderRequests(list: PendingPermission[]) {
  const key = JSON.stringify(list);
  if (key === lastPermissions) return;
  lastPermissions = key;
  el('requests').replaceChildren(...list.map((request) => {
    const node = make('div');
    const ask = request.toolName === 'AskUserQuestion';
    node.append(make('strong', ask ? 'Codex 提问' : request.toolName), make('pre', JSON.stringify(request.input, null, 2)));
    for (const allow of [true, false]) {
      const button = make('button', allow ? (ask ? '答复…' : '核对并批准…') : '拒绝');
      button.onclick = () => send('answer', { key: request.requestId, allow });
      node.append(button);
    }
    return node;
  }));
}

interface Snapshot {
  items: ChatItem[];
  online: boolean;
  pending: boolean;
  running: boolean;
  permissions: PendingPermission[];
  streaming: string;
  hasMore: boolean;
  changes: boolean;
  queuePosition?: number;
  access?: string;
  canChoose?: boolean;
  full?: boolean;
  background?: boolean;
  tokenUsage?: { used?: number; total?: number };
  plan: { step: string; status: string }[];
}

function draw(state: Snapshot) {
  const follow = scrollArea.scrollHeight - scrollArea.scrollTop - scrollArea.clientHeight < 65;
  const height = scrollArea.scrollHeight;
  running = state.running;
  enabled = state.online && !state.pending && !state.queuePosition;
  const list = el('messages');
  const ids = new Set(state.items.map((i) => i.id));
  for (const id of rendered.keys()) if (!ids.has(id)) rendered.delete(id);
  const nodes = state.items.map(message);
  if (nodes.length !== list.children.length || nodes.some((node, i) => list.children[i] !== node)) list.replaceChildren(...nodes);
  el('stream').textContent = state.streaming;
  el('stream').hidden = !state.streaming;
  el('more').hidden = !state.hasMore;
  el('changes').hidden = !state.changes;
  if (more) { scrollArea.scrollTop += scrollArea.scrollHeight - height; more = false; }
  else if (follow) scrollArea.scrollTop = scrollArea.scrollHeight;
  el('stop').hidden = !(running || state.queuePosition);
  el<HTMLButtonElement>('fork').disabled = running || !enabled;
  background = !!state.background;
  full = !!state.canChoose && !!state.full;
  const mode = el<HTMLButtonElement>('mode');
  mode.disabled = !state.online;
  mode.textContent = native ? full ? '原生 · 完全放行' : state.canChoose ? '原生 · 工作区' : '权限 · 原生'
    : full ? '完全放行' : state.canChoose ? '工作区写入' : '权限 · 受限';
  mode.title = !state.online ? '正在等待网关连接' : full ? '切回工作区写入。只影响后续发送。' :
    state.canChoose ? '切换到完全放行。需要在 VS Code 确认。' : native ? '查看原生会话的权限和授权方法' : '查看权限限制原因';
  mode.setAttribute('aria-label', 'Codex 执行权限 · ' + mode.textContent + '。' + mode.title);
  mode.classList.toggle('full', full);
  el('status').textContent = [!state.online ? '等待重连' : state.pending ? '正在发送' : state.queuePosition ? '排队 · ' + state.queuePosition : running ? '运行中' : '在线', state.access || (native ? '工作区沙箱' : full ? '下次发送 · 完全放行' : '请求工作区写入')].join(' · ');
  const ctx = state.tokenUsage;
  el('usage').textContent = ctx?.total ? '上下文 ' + Math.round((ctx.used || 0) / ctx.total * 100) + '%' : '';
  model.disabled = effort.disabled = running;
  const plan = el('plan');
  plan.hidden = !state.plan.length;
  plan.querySelector('summary')!.textContent = '计划 · ' + state.plan.filter((s) => s.status === 'completed').length + ' / ' + state.plan.length;
  plan.querySelector('ol')!.replaceChildren(...state.plan.map((s) => make('li', (s.status === 'completed' ? '✓ ' : s.status === 'inProgress' ? '→ ' : '') + s.step)));
  renderRequests(state.permissions);
  updateInput();
}

function updateInput() {
  const value = input.value.trim();
  const command = /^\/(goal(?: status)?|status|fork)$/.test(value) || (!native && /^\/goal\s+(pause|clear|resume)$/.test(value));
  const locked = !enabled || running || background || !!input.value.trim();
  for (const button of Array.from(el('target').querySelectorAll('button[data-action]'))) {
    (button as HTMLButtonElement).disabled = locked || !supported;
  }
  const note = document.getElementById('goal-note');
  if (note) note.textContent = !supported ? '操作兼容目标需要网关 0.41.0。' :
    running || background ? '请先停止当前任务或等它结束。' : input.value.trim() ? '请先处理草稿。' :
    !enabled ? '等待连接或排队结束。' : native ? '点击填入草稿，核对后发送。' : '继续会激活目标并填写草稿，需发送后执行。';
  submit.textContent = command ? '执行' : running ? '插话' : '发送';
  submit.disabled = !enabled || !value || input.value.length > input.maxLength;
  el('hint').textContent = native
    ? '原生指令  /plan 任务  ·  /review  ·  /goal --budget 30000 目标  ·  /compact'
    : 'CloudCLI · /goal 查看和管理目标 · /fork 分叉 · /status 状态';
}
function option(value: string, label: string) {
  const node = make('option', label);
  node.value = value;
  return node;
}
model.onchange = () => {
  const settings = models.find((m) => m.value === model.value)?.effort;
  effort.replaceChildren(option('', '默认强度'), ...(settings?.values ?? []).map((v) => option(v.value, v.value)));
};
function publish() { if (!submit.disabled) send('send', { text: input.value, model: model.value, effort: effort.value, full, steer: running }); }
input.oninput = updateInput;
input.onkeydown = (e) => {
  if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); publish(); }
};
submit.onclick = publish;
el('reload').onclick = () => send('refresh');
el('more').onclick = () => { more = true; send('more'); };
el('changes').onclick = () => send('changes');
el('mode').onclick = () => send('mode');
el('goal').onclick = () => send('goal');
el('fork').onclick = () => send('fork');
el('stop').onclick = () => send('stop');
window.addEventListener('message', ({ data }) => {
  if (!data || typeof data !== 'object') return;
  if (data.kind === 'init') {
    native = !!data.native;
    el('name').textContent = data.project;
    el('place').textContent = native ? 'Codex 原生 · VPS' : 'Codex · CloudCLI';
  } else if (data.kind === 'models') {
    models = data.models;
    model.replaceChildren(option('', '默认模型'), ...models.map((m) => option(m.value, m.label || m.value)));
  } else if (data.kind === 'chat') draw(data);
  else if (data.kind === 'sent') {
    if (input.value === data.original) input.value = '';
    updateInput();
  } else if (data.kind === 'insert') {
    input.value += (input.value ? '\n\n' : '') + data.text;
    input.focus();
    updateInput();
  } else if (data.kind === 'target') {
    const target = el('target');
    const close = make('button', '关闭');
    close.onclick = () => { target.hidden = true; send('closeGoal'); };
    supported = data.supported === true;
    target.hidden = false;
    target.replaceChildren(close, make('span', data.text));
    if (Array.isArray(data.drafts) && data.drafts.length) {
      const actions = make('div');
      actions.className = 'goal-drafts';
      for (const { label, command } of data.drafts) {
        const button = make('button', label);
        button.dataset.action = label;
        button.onclick = () => {
          if (button.disabled || input.value.trim() || running || background || !enabled) return;
          if (!native) return send('goalAction', {command, revision:data.revision});
          input.value = command;
          input.focus();
          close.click();
          updateInput();
        };
        actions.append(button);
      }
      const note = make('small');
      note.id = 'goal-note';
      target.append(actions, note);
    }
    updateInput();
  } else if (data.kind === 'continueGoal') {
    if (!input.value.trim()) { input.value = data.text; input.focus(); }
    else { el('notice').textContent = '已激活目标。草稿已保留，请手动发送继续请求。'; el('notice').hidden = false; }
    updateInput();
  } else if (data.kind === 'notice') {
    const close = make('button', '关闭');
    close.onclick = () => { el('notice').hidden = true; };
    el('notice').hidden = false;
    el('notice').replaceChildren(close, make('span', data.text));
  }
});
send('ready');
