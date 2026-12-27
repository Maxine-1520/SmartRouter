import type { ProjectAccessMode } from '@shared/types';
import type { ChatItem, ChatState } from '@shared/chat';
import type { AppSettings, Attachment, CodexCapabilities, ConnState, ModelOption, Project, SendOptions } from '@shared/types';
import type { ReactNode } from 'react';

export type SessionAction = 'archive' | 'rename' | 'pin' | 'fork';
export interface ChatProps {
  sessionId?: string | null;
  side?: boolean;
  draftId?: string;
  createStandalone?(): Promise<Project>;
  projectAccess?: ProjectAccessMode;
  rememberAccess?(project: Project, mode:ProjectAccessMode|null): Promise<void>;
  chooseLocalAccess?(project: Project): Promise<ProjectAccessMode | undefined>;
  capabilities?: CodexCapabilities;
  changes?: ReactNode;
  providerReady?: boolean;
  persistentMode?: boolean;
  needTitle?: boolean;
  onFirstPrompt?(sessionId: string, text: string): void;
  project?: Project;
  conn: ConnState;
  shortcuts: AppSettings['shortcuts'];
  followUp?: 'steer' | 'queue';
  projectPicker?: ReactNode;
  footerExtra?: ReactNode;
  seed?: { id: string; text: string };
  skills?: readonly { name: string; description?: string; enabled?: boolean }[];
  onChanged(): void;
  onCreated?(sessionId: string, projectId?: string): void;
  onRunningChange?(running: boolean): void;
  onSessionAction?(action: SessionAction, anchorId?: string): void;
  onNew?(): void;
  onStandalone?(): void;
  onSide?(text?: string): void;
  onSkills?(): void;
  onMcp?(): void;
  onSettings?(): void;
  onConnect?(): void;
  onSelectProject?(): void;
  onReview?(): void;
  onOpenTerminal?(): void;
  onBrowser?(): void;
  onFiles?(): void;
  onQuickOpen?(): void;
  onGitHistory?(): void;
  onCommit?(): void;
  onBranch?(): void;
  onWorktree?(): void;
  onUsage?(): void;
}

export type PendingAttachment = Attachment & { preview?: string };
export type Prompt = { text: string; files: PendingAttachment[]; plan: boolean; nativePlan?: true; nextTurnOnly?: boolean; createGoal?: boolean };
export type EditedPrompt = Prompt & { anchorId?: string };
export type Preferences = Pick<SendOptions, 'model' | 'effort' | 'permissionMode' | 'serviceTier'>;
export interface SpeedControl { enabled: boolean; toggle(): void }
export type Delivery = 'send' | 'steer' | 'interrupt' | 'queue';

export const blankPrompt = (): Prompt => ({ text: '', files: [], plan: false });
export const isBusy = (state: ChatState) => state.running || state.queuePosition != null || state.background.length > 0;

const preferenceKey = 'smartrouter.codex.composer.v2';
export const defaultPreferences: Preferences = { permissionMode: 'acceptEdits' };

export function loadPreferences(): Preferences {
  try {
    // Import only the model and effort from old builds. Never carry over arbitrary options or attachments.
    const raw = JSON.parse(localStorage.getItem(preferenceKey) ?? localStorage.getItem('claudefans.composer.codex.v1') ?? '{}');
    return {
      model: typeof raw.model === 'string' ? raw.model : undefined,
      effort: typeof raw.effort === 'string' ? raw.effort : undefined,
      permissionMode: defaultPreferences.permissionMode,
    };
  } catch {
    return defaultPreferences;
  }
}

export function savePreferences(prefs: Preferences) {
  try {
    // Both project permission and paid speed are excluded from global model preferences.
    const { model, effort } = prefs;
    localStorage.setItem(preferenceKey, JSON.stringify({ model, effort }));
  } catch {
    // Disabled browser storage should not prevent sending.
  }
}

export function resolvePreferences(prefs: Preferences, models: readonly ModelOption[], selected = prefs.model): Preferences {
  const model = models.find((item) => item.value === selected) ?? models[0];
  if (!model) return withoutSpeed(prefs);
  const choices = model.effort?.values ?? [];
  const effort = choices.find((item) => item.value === prefs.effort)?.value ??
    choices.find((item) => item.value === model.effort?.default)?.value ?? choices[0]?.value;
  const next: Preferences = { model: model.value, effort, permissionMode: prefs.permissionMode };
  if (model.value === prefs.model && model.fast === true && prefs.serviceTier) next.serviceTier = prefs.serviceTier;
  return next;
}

/** Scheduled sends and legacy retries never inherit a paid tier. */
export function withoutSpeed(prefs: Preferences | undefined): Preferences {
  const next = { ...prefs };
  delete next.serviceTier;
  return next;
}

/** Only this exact model and a native transport can use an explicit speed. */
export function turnSpeed(prefs: Preferences, models: readonly ModelOption[], native?: boolean): Preferences {
  const next = withoutSpeed(prefs);
  if (native && models.find((model) => model.value === prefs.model)?.fast === true) {
    next.serviceTier = prefs.serviceTier === 'priority' ? 'priority' : 'default';
  }
  return next;
}

const effortLabels: Record<string, string> = {
  none: '无', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', ultra: '超高',
  max: '最大', persistent: '持续模式', default: '默认',
};
export const effortLabel = (effort: string) => Object.hasOwn(effortLabels, effort) ? effortLabels[effort]! : effort;

/** Preserve the catalog order, including custom efforts. Persistent cannot be combined with a fixed effort. */
export function effortOptions(model: ModelOption | undefined, current?: string, enabled?: boolean) {
  const values = [...new Set((model?.effort?.values ?? []).map((entry) => entry.value).filter(Boolean))];
  const levels = values.filter((value) => value !== 'persistent');
  const persistent = values.includes('persistent') && current === 'persistent';
  const canPersist = values.includes('persistent') && (!!enabled || persistent);
  const fallback = levels.find((value) => value === model?.effort?.default) ?? levels[0];
  return { levels, persistent, canPersist, fallback };
}

export const planInstruction = '【计划模式】仅分析需求并给出可执行的分步计划，在我确认之前请勿修改文件或执行有副作用的操作。';
export function planCommand(text: string): string | undefined {
  const command = /^\s*\/plan(?=\s|$)/i.exec(text);
  return command ? text.slice(command[0].length).trimStart() : undefined;
}

export function readPlan(text: string, native?: boolean) {
  const prefix = planInstruction + '\n\n';
  return text.startsWith(prefix) ? { text:text.slice(prefix.length), plan:true } : { text, plan:native === true };
}

export function firstPrompt(items: readonly ChatItem[]) {
  const user = items.find((item) => item.type === 'user' && !item.interject && !item.pending && item.text.trim());
  if (user?.type !== 'user') return;
  return readPlan(user.text).text;
}

export function planText(text: string, plan: boolean) {
  return plan && !text.startsWith(planInstruction) ? `${planInstruction}\n\n${text}` : text;
}

export function promptPayload(prompt: Prompt, prefs: Preferences): { content: string; options: SendOptions } {
  const plain = ({ path, name, size, mimeType }: PendingAttachment) => ({ path, name, size, mimeType });
  const options: SendOptions = {
    ...prefs,
    images: prompt.files.filter((a) => a.kind === 'image').map(plain),
    files: prompt.files.filter((a) => a.kind === 'file').map(plain),
  };
  if (prompt.plan && prompt.createGoal) throw new Error('计划模式和创建目标需要分别发送');
  // A native plan is a per-message collaboration mode. Never inherit it from
  // a model preference, a draft previously moved from the queue, or a goal.
  if (prompt.plan && prompt.nativePlan) options.planMode = true;
  else delete options.planMode;
  // The objective is a property of this one message, never of the next turn's preferences.
  if (prompt.createGoal) options.goal = { objective: prompt.text.trim() };
  else delete options.goal;
  return { content: planText(prompt.text.trim() || '请查看附件。', prompt.plan && !options.planMode), options };
}

export function persistentCommand(text: string): string | undefined {
  const command = /^\s*\/(?:goal|persistent)(?=\s|$)/i.exec(text);
  return command ? text.slice(command[0].length).trimStart() : undefined;
}

/** Native turn/steer accepts a full text input. The legacy hook has a
 * smaller output budget, shared by the encoded message and its wrapper.
 * Keep this wire-size check aligned with interject.ts and interject_hook.py. */
export function steerSizeWarning(text: string, nativeSteer = false): string | undefined {
  const body = text.trim();
  if (body.length > 20_000) return '补充超过 20,000 个字符，将完整排到下一轮';
  if (nativeSteer || body.length < 1_330) return;
  const wire = JSON.stringify([body]).replace(/[<>]/g, '000000');
  if (new TextEncoder().encode(wire).byteLength > 8_000) return '消息超过兼容模式的补充长度，将完整排到下一轮';
}

/** Steers use an existing turn. Do not silently drop attachments or options. */
export function steerable(prompt: Prompt, nativeSteer = false): boolean {
  const text = prompt.text.trim();
  return !!text && !prompt.files.length && !prompt.plan && !prompt.nextTurnOnly &&
    !prompt.createGoal && planCommand(text) === undefined && persistentCommand(text) === undefined && !steerSizeWarning(text, nativeSteer);
}

export function deliveryFor(active: boolean, prompt: Prompt, followUp: ChatProps['followUp'], nativeSteer = false): Delivery {
  if (!active) return 'send';
  return followUp === 'queue' || !steerable(prompt, nativeSteer) ? 'queue' : 'steer';
}

/** Respect custom send and newline chords, including noncanonical modifier order. */
export function alternateShortcut({ send, newline }: AppSettings['shortcuts']) {
  const normalize = (keys: string) => keys.split('+').sort().join('+');
  return ['Ctrl+Enter', 'Ctrl+Shift+Enter', 'Ctrl+Alt+Enter'].find((keys) =>
    normalize(keys) !== normalize(send) && normalize(keys) !== normalize(newline))!;
}

export function durationLabel(ms: number): string {
  const seconds = Math.max(1, Math.floor(ms / 1_000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h ? `${h} 小时` : '', m ? `${m} 分` : '', s && !h ? `${s} 秒` : ''].filter(Boolean).join(' ');
}

export function chatKey(keyId: string | null, sessionId?: string | null, side = false, draftId?: string, origin?:string) {
  // A server move can keep the public Key ID. The in-memory draft and pending
  // turn must not migrate to another endpoint with an overlapping session ID.
  const parts = !sessionId && (side || draftId)
    ? [keyId, null, side ? 'side' : 'main', draftId || null]
    : [keyId, sessionId || null];
  return JSON.stringify(origin ? [...parts,origin] : parts);
}

// Reopening a saved side draft remounts ChatView. Do not append a quoted selection again.
const consumedSeeds = new Set<string>();
export function consumeSeed(scope: string, seed: ChatProps['seed']) {
  if (!seed) return;
  const token = JSON.stringify([scope, seed.id]);
  if (consumedSeeds.has(token)) return;
  consumedSeeds.add(token);
  while (consumedSeeds.size > 80) consumedSeeds.delete(consumedSeeds.values().next().value!);
  return seed.text;
}

/** Resolve the local placeholder only on submission. Never send it to a gateway. */
export async function resolveProject(view: Pick<ChatProps, 'project' | 'createStandalone'>): Promise<Project> {
  const project = view.project?.projectId === '@standalone' ? await view.createStandalone?.() : view.project;
  if (!project?.projectId || project.projectId === '@standalone') throw new Error('无法创建独立对话，请重新选择项目');
  return project;
}

/** Never persist prompts or uploaded file references to localStorage. Keep only a bounded set while navigating. */
const drafts = new Map<string, EditedPrompt>();
export const hasDrafts = () => drafts.size > 0;
export function rememberDraft(key: string, prompt: EditedPrompt) {
  drafts.delete(key);
  if (prompt.text || prompt.plan || prompt.files.length || prompt.anchorId) drafts.set(key, prompt);
  while (drafts.size > 40) drafts.delete(drafts.keys().next().value!);
}
export const readDraft = (key: string): EditedPrompt => drafts.get(key) ?? blankPrompt();

export type Tool = Extract<ChatItem, { type: 'tool' }>;
export type Activity = Extract<ChatItem, { type: 'thinking' | 'tool' }>;
export type Row =
  | { kind: 'activity'; id: string; items: Activity[]; index: number }
  | { kind: 'message'; id: string; item: ChatItem; index: number; duration?: number };

export function specializedTool(name: string): 'questions' | 'plan' | 'checklist' | undefined {
  switch (name.toLowerCase().replaceAll('_', '')) {
    case 'askuserquestion':
    case 'requestuserinput': return 'questions';
    case 'updateplan':
    case 'todowrite': return 'checklist';
    case 'exitplanmode':
    case 'proposedplan': return 'plan';
    default: return undefined;
  }
}

/** Only show “worked for” on the final assistant message of a turn. Interjections do not restart its clock. */
export function timelineRows(items: ChatItem[], first: number, active: boolean): Row[] {
  const rows: Row[] = [];
  let start: number | undefined;
  let answer: Extract<Row, { kind: 'message' }> | undefined;
  let processing = false;
  const finish = () => {
    if (!answer || !start || answer.item.type !== 'assistant' || !answer.item.at) return;
    const duration = answer.item.at - start;
    if (duration >= 5_000 && (processing || duration >= 30_000)) answer.duration = duration;
  };
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.type === 'user' && !item.interject) {
      finish();
      start = item.at;
      answer = undefined;
      processing = false;
    }
    const fold = item.type === 'thinking' || (item.type === 'tool' && !specializedTool(item.name));
    if (fold) processing = true;
    if (i < first) continue;
    const last = rows.at(-1);
    if (fold) {
      if (last?.kind === 'activity') last.items.push(item);
      else rows.push({ kind: 'activity', id: item.id, items: [item], index: i });
      continue;
    }
    const row = { kind: 'message', id: item.id, item, index: i } as const;
    if (item.type === 'assistant') answer = row;
    rows.push(row);
  }
  if (!active) finish();
  return rows;
}

export type Completion = { kind: '/' | '$' | '@'; term: string; start: number; end: number };
export function completionAt(text: string, cursor: number): Completion | null {
  const prefix = text.slice(0, cursor);
  const token = /^\/([^\s/]*)$/.exec(prefix) ?? /(?:^|\s)\$([\p{L}\p{N}._:-]*)$/u.exec(prefix) ?? /(?:^|\s)@([^\s@]*)$/.exec(prefix);
  if (!token || /\S/.test(text.charAt(cursor))) return null;
  const term = token[1] ?? '';
  const start = cursor - term.length - 1;
  return { kind: text[start] as '/' | '$', term: term.toLowerCase(), start, end: cursor };
}

export function insertCompletion(text: string, token: Completion | null, value: string) {
  if (!token) return { text: value, cursor: value.length };
  const body = text.slice(0, token.start) + value;
  return { text: body + text.slice(token.end), cursor: body.length };
}

/** Prioritize exact file names and segment prefixes, then paths. Never look beyond the supplied project listing. */
export function matchingPaths(paths: string[], query: string, limit = 12): string[] {
  const term = query.replaceAll('\\', '/').toLowerCase();
  const exact: string[] = [];
  const prefix: string[] = [];
  const partial: string[] = [];
  for (const path of paths) {
    const normalized = path.replaceAll('\\', '/').toLowerCase();
    if (!normalized.includes(term)) continue;
    const base = normalized.split('/').at(-1)!;
    if (base === term || normalized === term) exact.push(path);
    else if (base.startsWith(term) || normalized.startsWith(term)) prefix.push(path);
    else partial.push(path);
    if (exact.length >= limit || (!term && prefix.length >= limit)) break;
  }
  return [...exact, ...prefix, ...partial].slice(0, limit);
}
