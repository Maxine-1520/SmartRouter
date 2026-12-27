import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addUserMessage, applyFrame, emptyChat, fromHistory, keepPending, mergeTail, prependOlder, userText,
} from '../src/shared/chat';
import type { ClientApi, ConnState, Frame, ModelOption, Project } from '../src/shared/types';
import { mergeDraft, PendingSends } from '../src/renderer/src/conversation/pending';
import { streamParts } from '../src/renderer/src/conversation/streamParts';
import { FollowUpQueue } from '../src/renderer/src/conversation/queue';
import { projectLink } from '../src/renderer/src/conversation/pathLink';
import {
  alternateShortcut, blankPrompt, chatKey, completionAt, consumeSeed, deliveryFor, durationLabel, effortLabel, effortOptions,
  firstPrompt, insertCompletion, matchingPaths, persistentCommand, planCommand, readPlan, steerable,
  loadPreferences, planInstruction, promptPayload, readDraft, rememberDraft, resolvePreferences, resolveProject, savePreferences, timelineRows, turnSpeed, withoutSpeed,
} from '../src/renderer/src/conversation/thread';

describe('stable Markdown during long live answers', () => {
  it('keeps committed prefixes stable across arbitrary websocket packet boundaries', () => {
    const chunk = '段落'.repeat(36) + '，**重点**\n\n';
    const sample = chunk.repeat(9) + '末尾😀';
    const whole = streamParts(sample, 100);
    expect(whole.blocks.length).toBeGreaterThan(2);
    for (let n = 1; n <= sample.length; n += 11) {
      const prefix = sample.slice(0, n);
      const { blocks, tail } = streamParts(prefix, 100);
      expect(blocks.join('') + tail).toBe(prefix);
      expect(blocks).toEqual(whole.blocks.slice(0, blocks.length));
    }
  });

  it('does not split an open code fence, math expression, list continuation or hidden reasoning block', () => {
    for (const opening of ['````js\ntext\n\ncode\n```\n\nmore', '~~~\ntext\n\nmore',
        '$$\na+b\n\nc=d', '\\[\na+b\n\nc=d', '<think>\nfirst\n\nmore', '1. first\n\n2. second', 'a\n\n   continuation']) {
      expect(streamParts(opening, 1)).toEqual({ blocks:[], tail:opening });
    }
    const section = '```ts\ntext\n\ncode\n```\n\n';
    expect(streamParts(section+'end', 1)).toEqual({ blocks:[section], tail:'end' });
  });
});

describe('Codex transcript', () => {
  it('keeps the stable turn id and removes only the gateway instructions from display', () => {
    const content = '请看代码\n\n本机是 Francisco（`Windows`），项目文件夹是 `D:\\Project`。把它当作本次会话的项目根目录。\n\nSSH 说明';
    const user = { kind: 'text', id: 'read-one', role: 'user', transcriptAnchorId: 'turn', content };
    expect(fromHistory([user])[0]).toMatchObject({ id: 'read-one', anchorId: 'turn', text: '请看代码' });
    expect(userText({ content: '这是一个问题\n\n本机是 笔记本' })).toBe('这是一个问题\n\n本机是 笔记本');
    expect(userText({ content, displayText: '自定义标题' })).toBe('自定义标题');
  });

  it('merges history even when Codex synthesizes different row ids on each read', () => {
    const user = { id: 'a', role: 'user', kind: 'text', content: '甲', transcriptAnchorId: 't1' };
    const answer = { id: 'b', role: 'assistant', kind: 'text', content: '乙', timestamp: '2026-11-03T08:00:00Z' };
    const later = { ...answer, id: 'c', content: '丙' };
    const alone = mergeTail([user, answer], [{ ...answer, id: 'different' }, later]);
    expect(alone.reset).toBe(false);
    expect(alone.raw.map((m) => m.content)).toEqual(['甲', '乙', '丙']);
    expect(prependOlder(alone.raw, [{ ...user, id: 'new-copy' }])).toHaveLength(3);
    expect(prependOlder(alone.raw, [{ ...user, id: 'another', transcriptAnchorId: 't2' }])).toHaveLength(4);
  });

  it('parses JSON tool inputs and retains unstructured commands', () => {
    const list = fromHistory([
      { id: 'a', kind: 'tool_use', toolName: 'Edit', toolInput: '{"file_path":"src/app.ts"}' },
      { id: 'b', kind: 'tool_use', toolName: 'exec', toolInput: 'git status' },
      { id: 'c', kind: 'tool_use', toolName: 'exec', toolInput: '[incomplete JSON' },
    ]);
    expect(list[0]).toMatchObject({ input: { file_path: 'src/app.ts' } });
    expect(list[1]).toMatchObject({ input: 'git status' });
    expect(list[2]).toMatchObject({ input: '[incomplete JSON' });
  });

  it('applies a live status update to one tool without losing its partial stdout', () => {
    const tool = { id: 'sdk-row', toolId: 'call', kind: 'tool_use', toolName: 'Bash', toolInput: { command: 'pwd' } };
    let state = applyFrame(emptyChat(), { ...tool, status: 'in_progress' });
    state = applyFrame(state, { kind: 'tool_result', toolId: 'call', content: 'A' });
    state = applyFrame(state, { ...tool, status: 'completed' });
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ status: 'completed', result: { content: 'A' } });
    state = applyFrame(state, { kind: 'tool_result', toolId: 'call', content: 'AB' });
    expect(state.items[0]).toMatchObject({ result: { content: 'AB' } });
  });

  it('replaces checklist and response snapshots and updates token budget without adding chat rows', () => {
    let s = emptyChat();
    const item = { id: 'check', kind: 'tool_use', toolName: 'TodoWrite' };
    s = applyFrame(s, { ...item, toolInput: { todos: [] } });
    s = applyFrame(s, { ...item, toolInput: { todos: [{ content: '测试', status: 'completed' }] } });
    for (const content of ['A', 'A…', 'ABC']) s = applyFrame(s, { kind: 'text', id: 'reply', role: 'assistant', content });
    s = applyFrame(s, { kind: 'status', text: 'token_budget', tokenBudget: { used: 100, total: 500 } });
    expect(s.items).toHaveLength(2);
    expect(s.items[0]).toMatchObject({ input: { todos: [{ content: '测试', status: 'completed' }] } });
    expect(s.items[1]).toMatchObject({ text: 'ABC' });
    expect(s.tokenUsage).toEqual({ used: 100, total: 500 });
  });

  it('preserves an unconfirmed steer when an assistant message is streamed', () => {
    let s = addUserMessage(emptyChat(), '新的要求', 'm1', undefined, true);
    s = applyFrame(s, { kind: 'text', role: 'assistant', content: '输出' });
    expect(s.items[0]).toMatchObject({ pending: true, interject: true });
    expect(keepPending(s.items, [{ type: 'user', text: '新的要求', id: 'ij-m1', interject: true }], new Set())).toEqual([]);
  });

  it('keeps the edit replacement on a history truncation', () => {
    const before = fromHistory([
      { role: 'user', kind: 'text', id: 'u1', content: 'A', transcriptAnchorId: 'a' },
      { role: 'user', kind: 'text', id: 'u2', content: 'B', transcriptAnchorId: 'b' },
      { role: 'assistant', kind: 'text', id: 'a2', content: '回答' },
    ]);
    const state = addUserMessage({ ...emptyChat(), items: before }, 'B1', 'edit');
    const trimmed = applyFrame(state, { kind: 'history_truncated', anchorId: 'b' });
    expect(trimmed.items.map((m) => m.id)).toEqual(['u1', 'edit']);
    expect(trimmed.needsReload).toBe(true);
  });

  it('reports duration only for the last answer and groups consecutive activities', () => {
    const rows = fromHistory([
      { id: 'u', role: 'user', kind: 'text', content: 'problem', timestamp: 1_000 },
      { id: 'a1', role: 'assistant', kind: 'text', content: 'investigating', timestamp: 4_000 },
      { id: 't', kind: 'thinking', content: 'summary' },
      { id: 'tool', kind: 'tool_use', toolName: 'Bash' },
      { id: 'a2', role: 'assistant', kind: 'text', content: 'done', timestamp: 65_000 },
    ]);
    expect(timelineRows(rows, 0, false).map((r) => r.kind)).toEqual(['message', 'message', 'activity', 'message']);
    expect(timelineRows(rows, 0, false).at(-1)).toMatchObject({ duration: 64_000 });
    expect(timelineRows(rows, 0, true).at(-1)).not.toHaveProperty('duration');
    expect(durationLabel(64_000)).toBe('1 分 4 秒');
  });
});

describe('Codex composer', () => {
  it('ignores legacy full-access preferences and never stores project permissions', () => {
    const getItem = vi.fn(() => JSON.stringify({ model: 'fixture', permissionMode: 'bypassPermissions', serviceTier:'priority' }));
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem, setItem });
    try {
      expect(loadPreferences()).toMatchObject({ model: 'fixture', permissionMode: 'acceptEdits' });
      expect(loadPreferences()).not.toHaveProperty('serviceTier');
      savePreferences({ model: 'fixture', permissionMode: 'bypassPermissions', serviceTier:'priority' });
      expect(JSON.parse(setItem.mock.calls[0]![1])).toEqual({ model: 'fixture' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resolves a standalone placeholder only through the project factory', async () => {
    const project = { projectId: '@standalone', displayName: '无项目', path: '', serverOnly: true };
    const createStandalone = vi.fn(async () => ({ ...project, projectId: 'server-id' }));
    await expect(resolveProject({ project })).rejects.toThrow();
    await expect(resolveProject({ project, createStandalone })).resolves.toMatchObject({ projectId: 'server-id' });
    await expect(resolveProject({ project: { ...project, projectId: 'other' }, createStandalone })).resolves.toMatchObject({ projectId: 'other' });
    expect(createStandalone).toHaveBeenCalledOnce();
  });

  it('separates unsent side-chat drafts but follows a real thread when it moves to the main pane', () => {
    expect(chatKey('A', null, true)).not.toBe(chatKey('A', null));
    expect(chatKey('A', null, true, 'first')).not.toBe(chatKey('A', null, true, 'second'));
    expect(chatKey('A', 'session', true, 'first')).toBe(chatKey('A', 'session'));
  });

  it('does not reinsert an old selection when reopening a saved side draft', () => {
    const scope = chatKey('owner', null, true, 'side-id');
    const seed = { id: 'selection', text: 'quote' };
    expect(consumeSeed(scope, seed)).toBe('quote');
    expect(consumeSeed(scope, seed)).toBeUndefined();
    expect(consumeSeed(scope, { ...seed, id: 'another' })).toBe('quote');
  });

  it('only sends model/effort combinations offered by the server', () => {
    const models: ModelOption[] = [
      { value: 'm1', label: 'A', effort: { default: 'high', values: [{ value: 'low' }, { value: 'high' }] } },
      { value: 'm2', label: 'B' },
    ];
    expect(resolvePreferences({ model: 'old', effort: 'xhigh' }, models)).toMatchObject({ model: 'm1', effort: 'high' });
    expect(resolvePreferences({ model: 'm2', effort: 'xhigh' }, models)).toMatchObject({ model: 'm2', effort: undefined });
    expect(resolvePreferences({ model: 'm1', effort: 'low' }, models).effort).toBe('low');
  });

  it('limits Fast to a confirmed current model and native transport without affecting schedules and retries', () => {
    const models = [{ value:'a', label:'A', fast:true }, { value:'b', label:'B', fast:true }, { value:'c', label:'C' }];
    const confirmed = { model:'a', effort:'high', serviceTier:'priority' as const };
    expect(turnSpeed(confirmed, models, true).serviceTier).toBe('priority');
    expect(turnSpeed(confirmed, models, false)).not.toHaveProperty('serviceTier');
    expect(turnSpeed(confirmed, [], true)).not.toHaveProperty('serviceTier');
    expect(turnSpeed({ ...confirmed, model:'c' }, models, true)).not.toHaveProperty('serviceTier');
    expect(turnSpeed({ model:'a' }, models, true).serviceTier).toBe('default');
    expect(resolvePreferences(confirmed, models).serviceTier).toBe('priority');
    expect(resolvePreferences(confirmed, models,'b')).not.toHaveProperty('serviceTier');
    expect(withoutSpeed(confirmed)).toEqual({ model:'a', effort:'high' });
    expect(confirmed.serviceTier).toBe('priority');
  });

  it('treats plan mode as a one-message option, preserving old prefixed text for compatibility only', () => {
    const prompt = { ...blankPrompt(), text:'先列出步骤', plan:true, nativePlan:true as const };
    const prefs = { model:'current', effort:'high', serviceTier:'priority' as const };
    const native = promptPayload(prompt, prefs);
    expect(native.content).toBe(prompt.text);
    expect(native.options).toMatchObject({ ...prefs, planMode:true });
    const plain = promptPayload({ ...prompt, plan:false }, native.options);
    expect(plain.content).toBe(prompt.text);
    expect(plain.options).not.toHaveProperty('planMode');
    const legacy = promptPayload({ ...prompt, nativePlan:undefined }, native.options);
    expect(legacy.content).toEqual(planInstruction+'\n\n'+prompt.text);
    expect(legacy.options).not.toHaveProperty('planMode');
    expect(readPlan(legacy.content)).toEqual({text:prompt.text, plan:true});
    expect(readPlan(prompt.text,true)).toEqual({text:prompt.text, plan:true});
    expect(readPlan(prompt.text)).toEqual({text:prompt.text, plan:false});
    expect(() => promptPayload({ ...prompt, createGoal:true }, prefs)).toThrow('分别发送');
    expect(planCommand('/plan')).toBe('');
    expect(planCommand(' /PLAN 先列出步骤')).toBe(prompt.text);
    expect(planCommand('/planet')).toBeUndefined();
    expect(deliveryFor(true, { ...blankPrompt(), text:'/plan '+prompt.text }, 'steer', true)).toBe('queue');
    expect(deliveryFor(true, prompt, 'steer', true)).toBe('queue');
  });

  it('queues full oversize legacy text without rejecting normal native steers', () => {
    const action = (text: string, native = false) =>
      deliveryFor(true, { ...blankPrompt(), text }, 'steer', native);
    const exact = '<'.repeat(1_332) + '中x';
    expect(action(exact)).toBe('steer');
    expect(action(exact + 'x')).toBe('queue');
    expect(action('x'.repeat(7_996))).toBe('steer');
    expect(action('x'.repeat(7_997))).toBe('queue');
    expect(action('预设段落。'.repeat(1_800))).toBe('queue');
    expect(action('预设段落。'.repeat(1_800), true)).toBe('steer');
    expect(action('中'.repeat(20_000), true)).toBe('steer');
    expect(action('中'.repeat(20_001), true)).toBe('queue');
    expect(action('😀'.repeat(1_999))).toBe('steer');
    expect(action('😀'.repeat(2_000))).toBe('queue');
  });

  it('keeps attachment previews out of the transport and never converts them to text-only steers', () => {
    const file = { kind: 'image' as const, path: 'tmp/1', mimeType: 'image/png', name: '1.png', size: 500, preview: 'blob:local' };
    const prompt = { ...blankPrompt(), files: [file] };
    const request = promptPayload(prompt, { permissionMode: 'default' });
    expect(request.content).toBe('请查看附件。');
    expect(request.options.images?.[0]).not.toHaveProperty('preview');
    expect(request.options.permissionMode).toBe('default');
    expect(deliveryFor(true, prompt, 'steer')).toBe('queue');
    expect(deliveryFor(true, { ...blankPrompt(), text: 'x'.repeat(20_001) }, 'steer')).toBe('queue');
    expect(deliveryFor(true, { ...blankPrompt(), text: 'add tests' }, 'steer')).toBe('steer');
    expect(deliveryFor(false, prompt, 'queue')).toBe('send');
  });

  it('keeps catalog-specific levels in order and separates persistent mode', () => {
    const model = { value: 'astra', label: 'Astra', effort: {
      default: 'high', values: ['low', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'custom', 'high'].map((value) => ({ value })),
    } };
    expect(effortOptions(model, 'low')).toMatchObject({
      levels: ['low', 'high', 'xhigh', 'max', 'ultra', 'custom'], fallback: 'high', canPersist: false, persistent: false,
    });
    expect(effortOptions(model, 'high', true)).toMatchObject({ canPersist: true, persistent: false });
    expect(effortOptions(model, 'persistent', false)).toMatchObject({ canPersist: true, persistent: true });
    expect(effortOptions(undefined, 'persistent', true).canPersist).toBe(false);
    expect(effortLabel('persistent')).toBe('持续模式');
    expect(effortLabel('custom')).toBe('custom');
    expect(effortLabel('constructor')).toBe('constructor');
  });

  it('parses inline goals while preserving explicit next-turn delivery and custom shortcuts', () => {
    expect(persistentCommand('/goal')).toBe('');
    expect(persistentCommand(' /persistent   先规划\n再执行')).toBe('先规划\n再执行');
    expect(persistentCommand('说明 /goal 的用途')).toBeUndefined();
    expect(persistentCommand('/goals/README.md')).toBeUndefined();
    expect(steerable({ ...blankPrompt(), text: '目标', nextTurnOnly: true })).toBe(false);
    expect(deliveryFor(true, { ...blankPrompt(), text: '/goal 目标' }, 'steer')).toBe('queue');
    expect(alternateShortcut({ send: 'Enter', newline: 'Shift+Enter' })).toBe('Ctrl+Enter');
    expect(alternateShortcut({ send: 'Ctrl+Enter', newline: 'Enter' })).toBe('Ctrl+Shift+Enter');
    expect(alternateShortcut({ send: 'Shift+Ctrl+Enter', newline: 'Ctrl+Enter' })).toBe('Ctrl+Alt+Enter');
  });

  it('finds the earliest non-steer prompt without gateway or plan instructions', () => {
    expect(firstPrompt([
      { id: 'steer', type: 'user', text: 'later', interject: true },
      { id: 'unsent', type: 'user', text: 'draft', pending: true },
      { id: 'user', type: 'user', text: planInstruction + '\n\n第一句' },
      { id: 'next', type: 'user', text: '第二句' },
    ])).toBe('第一句');
  });

  it('distinguishes planning prompts from execution permissions', () => {
    const plan = promptPayload({ text: '改版', plan: true, files: [] }, { permissionMode: 'acceptEdits' });
    expect(plan.options.permissionMode).toBe('acceptEdits');
    expect(plan.content).toBe(planInstruction + '\n\n改版');
    expect(promptPayload({ text: plan.content, plan: true, files: [] }, {}).content).toBe(plan.content);
  });

  it('completes commands, skills and file references without replacing the surrounding text', () => {
    expect(completionAt('/mod', 4)).toEqual({ kind: '/', term: 'mod', start: 0, end: 4 });
    const source = '使用 $pd 生成报告';
    const skill = completionAt(source, 6);
    expect(skill?.kind).toBe('$');
    expect(insertCompletion(source, skill, '$pdf').text).toBe('使用 $pdf 生成报告');
    expect(completionAt('@src/lib', 8)?.term).toBe('src/lib');
    expect(completionAt('name@example', 12)).toBeNull();
    expect(completionAt('/usr/bin', 8)).toBeNull();
    expect(matchingPaths(['src/app/main.ts', 'lib/util.ts', 'src/pre-main.ts', 'src/main.tsx'], 'main.ts')).toEqual([
      'src/app/main.ts', 'src/main.tsx', 'src/pre-main.ts',
    ]);
  });

  it('keeps per-connection and per-chat drafts independent', () => {
    const a = chatKey('A', 'thread');
    rememberDraft(a, { ...blankPrompt(), text: 'draft' });
    expect(readDraft(chatKey('B', 'thread')).text).toBe('');
    expect(readDraft(chatKey('A')).text).toBe('');
    expect(readDraft(a).text).toBe('draft');
    rememberDraft(a, blankPrompt());
    expect(readDraft(a).text).toBe('');
  });

  it('opens source locations only inside the chosen Windows project', () => {
    const folder = 'D:\\Study\\App';
    expect(projectLink('./src/file%20name.ts#L45', folder)).toEqual({ path: 'src/file name.ts', line: 45 });
    expect(projectLink('d:/study/app/src/main.ts:2:4', folder)).toEqual({ path: 'src/main.ts', line: 2 });
    for (const value of ['../outside', '%2e%2e/secret', 'D:/study/App2/parent', 'https://site/', '//host/path', 'file:///C:/secret', 'src/%2e%2e/a']) {
      expect(projectLink(value, folder)).toBeUndefined();
    }
  });
});

describe('late transport results', () => {
  function fixture() {
    const listeners = new Set<(frame: Frame) => void>();
    const pending = new PendingSends({
      onFrame: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    });
    const emit = (frame: Frame) => listeners.forEach((fn) => fn(frame));
    return { listeners, pending, emit };
  }

  afterEach(() => { vi.useRealTimers(); });

  it('honors the one-minute upstream rejection window without affecting another conversation or restoring twice', async () => {
    vi.useFakeTimers();
    const { pending, emit, listeners } = fixture();
    const scope = chatKey('owner', 'original');
    const retry = vi.fn(() => true);
    for (const id of ['first', 'second']) {
      pending.track(scope, id, { ...blankPrompt(), text:id }, retry);
      emit({ kind:'cf_dispatched', clientMessageId:id, sessionId:'original' });
    }
    await vi.advanceTimersByTimeAsync(59_900);
    const rejected = { kind:'protocol_error', code:'RUN_IN_PROGRESS', clientMessageId:'first' };
    emit({ ...rejected, sessionId:'other' });
    expect(retry).not.toHaveBeenCalled();
    emit({ ...rejected, sessionId:'original' });
    emit({ ...rejected, sessionId:'original' });
    await vi.advanceTimersByTimeAsync(100);
    emit({ ...rejected, sessionId:'original', clientMessageId:'second' });
    expect(retry).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(0);
  });

  it('rebinds multiple undelivered steers to one fallback ID, preserving their order on rejection', () => {
    const { pending, emit } = fixture();
    const key = chatKey('A', 'thread');
    const rows: string[] = [];
    for (const id of ['a', 'b', 'c', 'd']) pending.track(key, id, { ...blankPrompt(), text:id }, () => {
      rows.unshift(id);
      return true;
    }, true);
    expect(pending.waitingForSteer(key)).toBe(true);
    pending.delivered(key, ['a']);
    emit({ kind:'cf_interject_redirected', sessionId:'thread', clientMessageIds:['d'] });
    emit({ kind:'cf_interject_fallback', sessionId:'thread', clientMessageIds:['b','c'], fallbackClientMessageId:'retry-1' });
    expect(pending.waitingForSteer(key)).toBe(false);
    emit({ kind:'cf_dispatched', clientMessageId:'retry-1' });
    for (const id of ['a','b','c','d','retry-1','retry-1']) {
      emit({ kind:'protocol_error', code:'RUN_IN_PROGRESS', clientMessageId:id });
    }
    expect(rows).toEqual(['b','c']);
  });

  it('retains unacknowledged messages even with more than forty outstanding receipts', () => {
    const { pending, emit } = fixture();
    const key = chatKey('A', 'thread');
    const recover = vi.fn(() => true);
    for (let i = 0; i < 70; i++) pending.track(key, String(i), blankPrompt(), recover, true);
    pending.delivered(key, Array.from({ length:69 }, (_, i) => String(i+1)));
    emit({ kind:'cf_interject_unconfirmed', sessionId:'thread', clientMessageId:'0' });
    expect(recover).toHaveBeenCalledWith(expect.stringContaining('未确认'));
    expect(pending.waitingForSteer(key)).toBe(false);
  });

  it('returns a rejected send to its conversation even after navigating away', () => {
    const { pending, emit, listeners } = fixture();
    const scope = chatKey('owner', 'original');
    const other = chatKey('owner', 'different');
    const remove = pending.listen(scope, () => { throw new Error('detached'); });
    pending.track(scope, 'first', { ...blankPrompt(), text: 'failed' });
    rememberDraft(scope, { ...blankPrompt(), text: 'existing' });
    remove();
    emit({ kind: 'protocol_error', clientMessageId: 'first' });
    expect(readDraft(scope).text).toBe('failed\n\nexisting');
    expect(readDraft(other).text).toBe('');
    expect(listeners.size).toBe(0);
  });

  it('matches batched interjection receipts and restores only the actually rejected message', () => {
    const { pending, emit, listeners } = fixture();
    const scope = chatKey('owner', 'batched');
    const rejected = vi.fn(() => true);
    for (const id of ['a', 'b', 'c', 'd']) pending.track(scope, id, { ...blankPrompt(), text: id }, rejected);
    emit({ kind: 'cf_interject_delivered', clientMessageIds: ['a', 'b'] });
    emit({ kind: 'cf_interject_fallback', clientMessageIds: ['c'] });
    for (const id of ['a', 'b', 'c', 'd']) emit({ kind: 'protocol_error', clientMessageId: id });
    expect(rejected).toHaveBeenCalledOnce();
    expect(readDraft(scope).text).toBe('');
    expect(listeners.size).toBe(0);
  });

  it('keeps a queued prompt until dispatch, and discards a delivered receipt', () => {
    const { pending, emit, listeners } = fixture();
    const scope = chatKey('owner', 'queued');
    const recover = vi.fn();
    pending.listen(scope, recover);
    pending.track(scope, 'canceled', { ...blankPrompt(), text: 'return' });
    pending.track(scope, 'dispatched', { ...blankPrompt(), text: 'do not restore' });
    emit({ kind: 'cf_queued', clientMessageId: 'canceled' });
    emit({ kind: 'cf_canceled', clientMessageId: 'canceled' });
    emit({ kind: 'cf_dispatched', clientMessageId: 'dispatched' });
    emit({ kind: 'protocol_error', clientMessageId: 'dispatched' });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recover.mock.calls[0]![0].text).toBe('return');
    expect(listeners.size).toBe(0);
  });
});

describe('in-app follow-up queue', () => {
  afterEach(() => { vi.useRealTimers(); });
  function fixture() {
    vi.useFakeTimers();
    const conn: ConnState = { keyId: 'A', status: 'connected', attempts: 0, outbox: 0, host: { state: 'ready' } };
    const project: Project = { projectId: 'proj', localFolder: 'D:\\app', displayName: 'App', path: '/srv' };
    const listeners = new Set<(f: Frame) => void>();
    const emit = (f: Frame) => listeners.forEach((fn) => fn({ sessionId: 'thread', ...f }));
    const send = vi.fn(async (_sessionId: string, content: string, _options?: unknown) => content + '-id');
    const running = vi.fn(async (): Promise<{ sessionId: string }[]> => []);
    const client = {
      platform: 'desktop',
      conn: { state: async () => conn, onState: () => () => {} },
      chat: { onFrame: (fn: (f: Frame) => void) => { listeners.add(fn); return () => listeners.delete(fn); }, send, unwatch: vi.fn() },
      api: { projects: async () => [project], running },
    } as unknown as ClientApi;
    const waiting = vi.fn(() => false);
    const queue = new FollowUpQueue(client, undefined, waiting);
    const key = chatKey('A', 'thread');
    const add = (text: string, remoteQueued = false) =>
      queue.add('A', 'thread', 'proj', project.localFolder!, { ...blankPrompt(), text }, {}, remoteQueued);
    return { queue, add, listeners, emit, key, send, running, project, conn, waiting, client };
  }

  it('keeps separate drafts and queues when a saved Key moves to another gateway', async () => {
    const { queue, project, conn, send, emit } = fixture();
    const before = 'https://192.0.2.1';
    const after = 'https://192.0.2.2';
    const key = chatKey('A','thread',false,undefined,before);
    const next = chatKey('A','thread',false,undefined,after);
    const prompt = { ...blankPrompt(),text:'旧网关草稿' };
    rememberDraft(key,prompt);
    expect(readDraft(next).text).toBe('');
    rememberDraft(key,blankPrompt());
    conn.gatewayOrigin = before;
    queue.add('A','thread','proj',project.localFolder!,prompt,{},false,before);
    const item = queue.snapshot(key).items[0]!;
    const post = vi.fn();
    conn.gatewayOrigin = after;
    emit({kind:'complete'});
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).not.toHaveBeenCalled();
    await expect(queue.take(key,item.id,project,post)).rejects.toThrow('连接尚未就绪');
    expect(post).not.toHaveBeenCalled();
    expect(queue.snapshot(next).items).toHaveLength(0);
    expect(queue.snapshot(key).items).toHaveLength(1);
    conn.gatewayOrigin = before;
    queue.resume(key);
    await vi.advanceTimersByTimeAsync(1500);
    expect(send).toHaveBeenCalledTimes(1);
    expect(queue.snapshot(key).items).toHaveLength(0);
  });

  it('revalidates queued full-access goals automatically, manually, and after an explicit permission reset', async () => {
    const { queue, key, client, send, project } = fixture();
    const post = vi.fn();
    const access = vi.fn<NonNullable<typeof client.api.projectAccess>>().mockResolvedValue(null);
    client.api.projectAccess = access;
    queue.add('A', 'thread', 'proj', project.localFolder!, { ...blankPrompt(), text:'目标', createGoal:true, nextTurnOnly:true },
      { permissionMode:'bypassPermissions' });
    queue.resume(key);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(access).toHaveBeenCalledWith('A', 'proj', project.localFolder);
    expect(send).not.toHaveBeenCalled();
    expect(queue.snapshot(key).paused).toContain('权限已变更');
    const item = queue.snapshot(key).items[0]!;
    expect(item.prompt.text).toEqual('目标');
    access.mockResolvedValue('acceptEdits');
    await expect(queue.take(key, item.id, project, post)).rejects.toThrow('权限已变更');
    expect(post).not.toHaveBeenCalled();
    access.mockRejectedValue(new Error('folder replaced'));
    await expect(queue.take(key, item.id, project, post)).rejects.toThrow('权限已变更');
    expect(queue.snapshot(key).items).toHaveLength(1);
    access.mockResolvedValue('bypassPermissions');
    queue.resume(key);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(send).toHaveBeenCalledWith('thread','目标',expect.objectContaining({
      permissionMode:'bypassPermissions', goal: { objective:'目标' },
    }));
    expect(queue.snapshot(key).items).toHaveLength(0);
  });

  it('retains the message when the active connection changes during a full-access identity check', async () => {
    const { queue, key, client, send, project, conn } = fixture();
    client.api.projectAccess = async () => {
      conn.keyId = 'B';
      return 'bypassPermissions';
    };
    queue.add('A', 'thread', 'proj', project.localFolder!, { ...blankPrompt(), text:'for A' }, { permissionMode:'bypassPermissions' });
    queue.resume(key);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(send).not.toHaveBeenCalled();
    expect(queue.snapshot(key).items[0]?.prompt.text).toBe('for A');
  });

  it('protects queued native plans from a downgraded transport and retries only with native support', async () => {
    const { queue, client, project, key, send } = fixture();
    const providers = vi.fn<typeof client.api.providers>().mockResolvedValue([{id:'codex',label:'Codex',ready:true}]);
    client.api.providers = providers;
    queue.add('A', 'thread', 'proj', project.localFolder!, { ...blankPrompt(), text:'检查目录', plan:true, nativePlan:true }, {model:'m'});
    queue.resume(key);
    await vi.advanceTimersByTimeAsync(1200);
    expect(send).not.toHaveBeenCalled();
    expect(queue.snapshot(key).paused).toContain('原生计划');
    const item = queue.snapshot(key).items[0]!;
    const post = vi.fn();
    providers.mockRejectedValueOnce(new Error('offline'));
    await expect(queue.take(key,item.id,project,post)).rejects.toThrow('原生计划');
    expect(post).not.toHaveBeenCalled();
    queue.edit(key, item.id, '修改后的计划要求');
    queue.finishEdit(key,true);
    providers.mockResolvedValue([{id:'codex',label:'Codex',ready:true,capabilities:{nativeSteer:true}}]);
    queue.resume(key);
    await vi.advanceTimersByTimeAsync(1200);
    expect(send).toHaveBeenCalledExactlyOnceWith('thread','修改后的计划要求',expect.objectContaining({model:'m',planMode:true}));
  });

  it('orders independently arriving steer recoveries before unsent turns and de-duplicates callbacks', () => {
    const { queue, key, add, project } = fixture();
    add('下一轮');
    const recover = ['一', '二', '三'].map(text =>
      queue.recovery('A','thread','proj',project.localFolder!, { ...blankPrompt(), text }, {}));
    for (const i of [0,2,1,1]) recover[i]!('等待核对');
    expect(queue.snapshot(key).items.map(row => row.prompt.text)).toEqual(['一','二','三','下一轮']);
    expect(queue.snapshot(key).paused).toBe('等待核对');
  });

  it('holds queued goals behind late steers, even during manual resume and a delayed fallback', async () => {
    const { queue, key, project, waiting, emit, send } = fixture();
    waiting.mockReturnValue(true);
    queue.add('A', 'thread', 'proj', project.localFolder!,
      { ...blankPrompt(), text:'queued', createGoal:true, nextTurnOnly:true }, { model:'test' });
    emit({ kind:'complete' });
    queue.resume(key);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(send).not.toHaveBeenCalled();
    await expect(queue.take(key, queue.snapshot(key).items[0]!.id, project, vi.fn())).rejects.toThrow('尚未确认');
    waiting.mockReturnValue(false);
    emit({ kind:'cf_interject_fallback' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(send).not.toHaveBeenCalled();
    emit({ kind:'complete' });
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toMatchObject({ goal:{ objective:'queued' } });
  });

  it('restores a late failure ahead of a full queue while another row is being edited', () => {
    const { queue, key, project, add } = fixture();
    for (let n = 1; n <= 20; n++) add('row-' + n);
    const first = queue.snapshot(key).items[0]!.id;
    queue.edit(key, first, 'still here');
    const restore = queue.recovery('A', 'thread', 'proj', project.localFolder!, { ...blankPrompt(), text:'goal', createGoal:true }, { model:'previous' });
    expect(restore()).toBe(true);
    expect(queue.snapshot(key).items).toHaveLength(21);
    expect(queue.snapshot(key).items[0]!.prompt.createGoal).toBe(true);
    expect(queue.snapshot(key).editing).toMatchObject({ id:first, text:'still here' });
    queue.finishEdit(key, true);
    expect(queue.snapshot(key).items[1]!.prompt.text).toBe('still here');
    expect(queue.snapshot(key).paused).toContain('未送达');
  });

  it('cannot dispatch a pending row to a stale project binding or an offline host', async () => {
    const { queue, key, project, add, conn } = fixture();
    add('guarded');
    const id = queue.snapshot(key).items[0]!.id;
    const stale = { ...project };
    const send = vi.fn(async () => {});
    project.localFolder = 'D:\\elsewhere';
    await expect(queue.take(key, id, stale, send)).rejects.toThrow('目录');
    project.localFolder = stale.localFolder;
    conn.status = 'reconnecting';
    await expect(queue.take(key, id, stale, send)).rejects.toThrow('连接');
    conn.status = 'connected';
    conn.keyId = 'B';
    await expect(queue.take(key, id, stale, send)).rejects.toThrow('连接');
    expect(send).not.toHaveBeenCalled();
    expect(queue.snapshot(key).items[0]!.prompt.text).toBe('guarded');
  });

  it('sends one queued prompt after each completed turn and cleans up its subscription', async () => {
    const { queue, add, key, emit, send, listeners } = fixture();
    add('first'); add('second');
    emit({ kind: 'complete' }); emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(800);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[1]).toBe('first');
    expect(queue.snapshot(key).items).toHaveLength(1);
    emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(800);
    expect(send.mock.calls[1]?.[1]).toBe('second');
    expect(listeners.size).toBe(0);
  });

  it('does not send on abort or before background work is finished', async () => {
    const { queue, add, key, emit, send, running } = fixture();
    add('next');
    emit({ kind: 'complete', aborted: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(send).not.toHaveBeenCalled();
    expect(queue.snapshot(key).paused).toBeTruthy();
    running.mockResolvedValueOnce([{ sessionId: 'thread' }]);
    queue.resume(key);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not send while the gateway still has this session queued', async () => {
    const { add, emit, send } = fixture();
    add('wait', true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).not.toHaveBeenCalled();
    emit({ kind: 'cf_dispatched' }); emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send).toHaveBeenCalledOnce();
  });

  it('checks connection and folder ownership immediately before dispatch', async () => {
    const { queue, add, key, emit, send, conn, project } = fixture();
    add('must not be sent to another project');
    conn.keyId = 'B';
    emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(800);
    conn.keyId = 'A';
    project.localFolder = 'D:\\other';
    emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(800);
    expect(send).not.toHaveBeenCalled();
    expect(queue.snapshot(key).paused).toContain('目录');
  });

  it('retains a queued item while editing when completion arrives, then sends the edited version exactly once', async () => {
    const { queue, add, key, emit, send } = fixture();
    add('original'); add('later');
    const id = queue.snapshot(key).items[0]!.id;
    queue.edit(key, id, 'changed');
    emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(send).not.toHaveBeenCalled();
    queue.finishEdit(key, true);
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[1]).toBe('changed');
    expect(queue.snapshot(key).items.map((entry) => entry.prompt.text)).toEqual(['later']);
  });

  it('prevents concurrent dispatch when manually steering; rolls back on failure without touching siblings', async () => {
    const { queue, add, key, emit, send, project } = fixture();
    add('first'); add('second');
    const id = queue.snapshot(key).items[1]!.id;
    let resolve!: () => void;
    const wait = new Promise<void>((done) => { resolve = done; });
    const steer = vi.fn(async () => wait);
    const task = queue.take(key, id, project, steer);
    queue.remove(key, id);
    await queue.take(key, id, project, steer);
    emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(steer).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(queue.snapshot(key).sendingId).toBe(id);
    resolve();
    await task;
    expect(queue.snapshot(key).items.map((entry) => entry.prompt.text)).toEqual(['first']);
    await expect(queue.take(key, queue.snapshot(key).items[0]!.id, project, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(queue.snapshot(key).items).toHaveLength(1);
    expect(queue.snapshot(key).sending).toBe(false);
  });

  it('does not treat a paused gateway queue as idle after resume', async () => {
    const { queue, add, key, emit, send } = fixture();
    add('after', true);
    queue.pause(key);
    queue.resume(key);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(send).not.toHaveBeenCalled();
    emit({ kind: 'cf_dispatched' });
    emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledOnce();
  });

  it('validates edited queued goals, snapshots the revised objective, and never applies it to ordinary messages', async () => {
    const { queue, key, project, emit, send } = fixture();
    const goal = { ...blankPrompt(), text: '目标', createGoal: true, nextTurnOnly: true };
    queue.add('A', 'thread', 'proj', project.localFolder!, goal, { model: 'codex' });
    const row = queue.snapshot(key).items[0]!;
    queue.edit(key, row.id, '字'.repeat(4001));
    queue.finishEdit(key, true);
    expect(queue.snapshot(key).editing?.id).toBe(row.id);
    queue.edit(key, row.id, '已校订的目标');
    queue.finishEdit(key, true);
    let recovery: (() => boolean) | undefined;
    queue.onSent(key, (_id, _prompt, onFailure) => { recovery = onFailure; });
    emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(500);
    expect(send.mock.calls[0]?.[2]).toMatchObject({ model: 'codex', goal: { objective: '已校订的目标' } });
    expect(recovery?.()).toBe(true);
    expect(queue.snapshot(key).paused).toContain('未送达');
    const retried = queue.snapshot(key).items[0]!;
    expect(retried.prompt).toMatchObject({ createGoal: true, nextTurnOnly: true, text: '已校订的目标' });
    expect(steerable(retried.prompt)).toBe(false);
    expect(mergeDraft(retried.prompt, blankPrompt())).toEqual({ ...blankPrompt(), text: '/goal 已校订的目标' });
    const saved = promptPayload(goal, row.prefs).options;
    expect(promptPayload({ ...blankPrompt(), text: '普通问题' }, saved).options).not.toHaveProperty('goal');
  });

  it('supports moving and removing prompts and retaining failed sends', async () => {
    const { queue, add, key, emit, send } = fixture();
    add('a'); add('b'); add('c');
    const ids = queue.snapshot(key).items.map((i) => i.id);
    queue.remove(key, ids[1]!);
    queue.moveUp(key, ids[2]!);
    send.mockRejectedValueOnce(new Error('offline'));
    emit({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(800);
    expect(queue.snapshot(key).paused).toContain('失败');
    expect(queue.snapshot(key).items.map((i) => i.prompt.text)).toEqual(['c', 'a']);
  });
});
