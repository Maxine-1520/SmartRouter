import {
  Archive, Blocks, BookOpenText, Brain, Clock3, File, Files, Folder, GitBranch, GitPullRequest, MessageSquarePlus,
  Globe, GitCommitHorizontal, Info, ListChecks, Minimize2, History, FolderTree, PanelBottom, PenLine, Pin, Search, Settings, SlidersHorizontal, SquarePen, ChartNoAxesColumn, Zap,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { Choice } from './ChoiceMenu';
import { matchingPaths, type ChatProps, type Completion, type SpeedControl } from './thread';

export type MenuName = 'add' | 'model' | 'reason' | 'permission' | 'delivery';
type Command = Choice & { trigger: string };

interface Hints {
  view: ChatProps;
  token: Completion | null;
  plan: boolean;
  hasEffort: boolean;
  persistent?: () => void;
  speed?: SpeedControl;
  goal?(): void;
  context?(): void;
  compact?(): void;
  find(): void;
  status(): void;
  schedule(): void;
  togglePlan(): void;
  popup(name: MenuName): void;
  insert(value: string): void;
  run(action: () => void): void;
}

function useFileList(view: ChatProps, request: boolean) {
  const folder = view.project?.localFolder;
  const keyId = view.conn.keyId;
  const projectId = view.project?.projectId;
  const [catalog, setCatalog] = useState<{ scope: string; paths: string[]; truncated: boolean; loaded: number; error?: string }>();
  const scope = JSON.stringify([folder, projectId, keyId]);
  useEffect(() => {
    if (!folder || !projectId || !keyId || !request || !window.smartWorkspace) return;
    if (catalog?.scope === scope && Date.now() - catalog.loaded < 20_000) return;
    let canceled = false;
    void window.smartWorkspace.find({ folder, projectId, keyId }).then(
      (result) => !canceled && setCatalog({ scope, ...result, loaded: Date.now() }),
      () => !canceled && setCatalog({ scope, paths: [], truncated: false, loaded: Date.now(), error: '无法读取项目文件，请检查文件夹绑定' }),
    );
    return () => { canceled = true; };
  }, [scope, folder, projectId, keyId, request]);
  return catalog?.scope === scope ? catalog : undefined;
}

export function useSuggestions({ view, token, plan, hasEffort, persistent, speed, goal, context, compact, find, status, schedule, togglePlan, popup, insert, run }: Hints): Choice[] {
  const catalog = useFileList(view, token?.kind === '@');
  const paths = useMemo(() => token?.kind === '@' && catalog ? matchingPaths(catalog.paths, token.term) : [], [catalog, token?.kind, token?.term]);
  if (!token) return [];
  const { sessionId, capabilities, onSessionAction } = view;
  const matches = (label: string) => label.toLowerCase().includes(token.term);
  if (token.kind === '@') {
    if (!view.project?.localFolder || !window.smartWorkspace) return [];
    if (!paths.length) return [{
      key: 'empty', label: catalog?.error ?? (catalog ? '未找到匹配的文件' : '正在查找项目文件…'), disabled: true,
      detail: catalog?.truncated ? '项目较大，仅搜索已载入的目录' : undefined, action: () => {},
    }];
    return paths.map((path) => ({
      key: path, icon: <File size={16} />, label: path.split(/[\\/]/).at(-1) || path,
      detail: path, action: () => insert(/[\s]/.test(path) ? `@"${path}" ` : `@${path} `),
    }));
  }
  const skills: Choice[] = (view.skills ?? []).filter((s) =>
    s.enabled !== false && (matches(s.name) || matches(s.description ?? '')),
  ).slice(0, 50).map((s) => ({
    key: `skill:${s.name}`, icon: <Blocks size={16} />, label: '$' + s.name,
    detail: s.description || '调用技能', action: () => insert('$' + s.name + ' '),
  }));
  if (token.kind === '$') {
    if (!skills.length && !token.term && view.onSkills) return [{ key: 'skills', icon: <Blocks size={16} />, label: '管理技能', action: () => run(view.onSkills!) }];
    return skills;
  }

  const commands: Command[] = [];
  const add = (key: string, trigger: string, icon: Choice['icon'], label: string, action?: () => void) => {
    if (action && (matches(trigger) || matches(label))) commands.push({
      key, trigger, icon, label, meta: '/' + trigger, action: () => run(action),
    });
  };
  add('new', 'new', <SquarePen size={16} />, '新建聊天', view.onNew);
  add('chat', 'chat', <MessageSquarePlus size={16} />, '新建独立对话', view.onStandalone);
  add('side', 'side', <MessageSquarePlus size={16} />, '打开侧边对话', view.onSide);
  add('context', 'context', <SlidersHorizontal size={16} />, '设置模型上下文', context);
  add('model', 'model', <SlidersHorizontal size={16} />, '选择模型', () => popup('model'));
  if (hasEffort) add('reason', 'reasoning', <Brain size={16} />, '选择推理强度', () => popup('reason'));
  if (speed) add('fast', 'fast', <Zap size={16} />, speed.enabled ? '恢复标准速度' : '开启快速模式', speed.toggle);
  add('persistent', 'persistent', <Brain size={16} />, '开启持续模式', persistent);
  add('goal', 'goal', <Brain size={16} />, '设置任务目标', goal ?? persistent);
  add('plan', 'plan', <ListChecks size={16} />, (plan ? '关闭' : '开启') + (capabilities?.nativeSteer ? '计划模式' : '计划提示'), togglePlan);
  add('permissions', 'permissions', <BookOpenText size={16} />, '选择 VPS 权限', () => popup('permission'));
  add('mcp', 'mcp', <Blocks size={16}/>, '查看 MCP 服务器和工具', view.onMcp);
  add('skills', 'skills', <Blocks size={16} />, '管理技能', view.onSkills);
  add('browser', 'browser', <Globe size={16} />, '打开浏览器预览', view.onBrowser);
  add('workspace', 'project', <Folder size={16} />, '选择项目', view.onSelectProject);
  add('review', 'review', <GitPullRequest size={16} />, '查看代码更改', view.onReview);
  add('files', 'files', <FolderTree size={16} />, '打开文件树', view.onFiles);
  add('open', 'open', <File size={16} />, '快速打开项目文件', view.onQuickOpen);
  add('history', 'history', <History size={16} />, '查看提交历史', view.onGitHistory);
  add('commit', 'commit', <GitCommitHorizontal size={16} />, '检查并提交更改', view.onCommit);
  add('branch', 'branch', <GitBranch size={16} />, '新建分支', view.onBranch);
  add('worktree', 'worktree', <GitBranch size={16} />, '创建工作树', view.onWorktree);
  add('terminal', 'terminal', <PanelBottom size={16} />, '打开终端', view.onOpenTerminal);
  add('init', 'init', <Files size={16} />, '起草项目说明', () => insert('请阅读当前项目，归纳目录结构、开发命令、测试方法和协作规范，为项目起草 AGENTS.md。若文件存在，先展示拟修改内容。'));
  if (sessionId) {
    add('compact', 'compact', <Minimize2 size={16} />, '压缩上下文', compact);
    add('find', 'find', <Search size={16} />, '在对话中查找', find);
    if (onSessionAction) {
      if (capabilities?.fork) add('fork', 'fork', <GitBranch size={16} />, '创建对话分支', () => onSessionAction('fork'));
      add('pin', 'pin', <Pin size={16} />, '切换置顶', () => onSessionAction('pin'));
      add('rename', 'rename', <PenLine size={16} />, '重命名对话', () => onSessionAction('rename'));
      add('archive', 'archive', <Archive size={16} />, '归档对话', () => onSessionAction('archive'));
    }
  }
  add('schedule', 'schedule', <Clock3 size={16} />, '定时发送', schedule);
  add('status', 'status', <Info size={16} />, '查看对话信息', status);
  add('usage', 'usage', <ChartNoAxesColumn size={16} />, '查看用量与额度', view.onUsage);
  add('settings', 'settings', <Settings size={16} />, '设置', view.onSettings);
  // Exact matches take precedence over descriptions that happen to include the same word.
  const first = commands.findIndex((c) => c.trigger === token.term);
  if (first > 0) commands.unshift(commands.splice(first, 1)[0]!);
  if (skills.length && commands.length) skills[0]!.separator = true;
  return [...commands, ...skills];
}
