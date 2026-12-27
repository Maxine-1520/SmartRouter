// Browser-only test page. The app never imports this entry point.
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/renderer/src/styles.css';
import { ThemeRoot } from '../src/renderer/src/theme';
import { ContextPolicy } from '../src/renderer/src/context/ContextPolicy';

const conn = { status: 'connected', keyId: 'fixture-key', attempts: 0, outbox: 0, host: { state: 'ready', alias: 'Francisco' } };
const project = { projectId: 'project', displayName: '示例项目', path: '/tmp/fixture', localFolder: 'D:\\example' };
const effort = { default: 'high', values: ['medium', 'high', 'xhigh'].map((value) => ({ value })) };
const models = [{ label: 'GPT-5.4', value: 'model-a', fast:true, effort }, { label: 'GPT-5.4 mini', value: 'model-b', effort }];
models.push({
  label: 'GPT-6.3 Astra', value: 'astra', fast:true,
  effort: { default: 'xhigh', values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map((value) => ({ value })) },
});
const clock = Date.parse('2026-02-03T06:25:36Z');
const history = [
  { id: 'h1', transcriptAnchorId: 'turn-1', kind: 'text', role: 'user', content: '给应用添加深色模式，并确认构建是否通过。' },
  { id: 'h2', kind: 'thinking', content: '先检查应用的主题配置。' },
  { id: 'h3', kind: 'tool_use', toolName: 'Bash', toolId: 'cmd', toolInput: { command: 'git status --short' }, status: 'completed' },
  { id: 'h4', kind: 'tool_result', toolId: 'cmd', content: ' M src/theme.ts' },
  { id: 'h5', kind: 'tool_use', toolName: 'Edit', toolId: 'edit', status: 'completed', toolInput: { file_path: 'src/theme.ts', old_string: 'mode: "light"', new_string: 'mode: "system"' } },
  { id: 'h6', kind: 'tool_use', toolName: 'TodoWrite', toolId: 'todo', toolInput: { todos: [{ content: '更新主题配置', status: 'completed' }, { content: '执行构建检查', status: 'completed' }] } },
  { id: 'h7', kind: 'text', role: 'assistant', content: '**深色模式已接入。** 现在可在设置中选择浅色、深色或跟随系统。\n\n已更新 [主题配置](src/theme.ts#L12)。本地构建通过。\n\n```sh\npnpm build\n```' },
].map((entry, i) => ({ ...entry, timestamp: new Date(clock + i * 5000).toISOString() }));
const file = { path: '/assets/example.txt', name: 'example.txt', size: 15, mimeType: 'text/plain', kind: 'file' };
const listeners = new Set();
const running = new Set();
const calls = [];
let active = '';
const record = (type, ...args) => { calls.push({ type, args }); return 'local-' + calls.length; };
const send = (type) => async (id, ...args) => {
  running.add(id);
  return record(type, id, ...args);
};
function emit(frame) {
  if (frame.kind === 'complete' || frame.kind === 'protocol_error') running.delete(frame.sessionId ?? active);
  for (const callback of listeners) callback({ sessionId: active, ...frame });
}
const stub = {
  platform: 'desktop',
  conn: { onState: () => () => {}, state: async () => conn, connect: () => record('connect') },
  api: {
    projects: async () => [project],
    models: async () => models,
    running: async () => Array.from(running, (sessionId) => ({ sessionId, tasks: [], background: false })),
    scheduled: async () => [],
    schedule: async (...args) => record('schedule', ...args),
    interjections: async () => [],
    history: async (id) => ({
      messages: id === 'history' ? history : [], total: id === 'history' ? history.length : 0, hasMore: false,
      tokenUsage: { used: 4000, total: 100000 },
    }),
    createSession: async (...args) => ({ sessionId: record('create', ...args) }),
    pickAndUpload: async () => [file],
    uploadBytes: async (name, mimeType, bytes) => {
      record('upload', name, mimeType, bytes.byteLength);
      return { ...file, name, mimeType, size: bytes.byteLength };
    },
  },
  chat: {
    onFrame: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    watch: (id) => record('watch', id),
    unwatch: (id) => record('unwatch', id),
    send: send('send'), sendNow: send('interrupt'), editSend: send('edit'),
    interject: async (...args) => record('steer', ...args),
    abort: (sessionId) => { record('abort', sessionId); emit({ kind: 'complete', sessionId, aborted: true }); },
    stopTask: (...args) => record('stopTask', ...args),
    answer: (...args) => record('answer', ...args),
  },
};
localStorage.setItem('smartrouter.codex.composer.v2', JSON.stringify({ permissionMode: 'bypassPermissions' }));
window.claudefans = stub;
window.smartWorkspace = {
  find: async (scope) => {
    record('find', scope);
    return { paths: ['src/theme.ts', 'docs/getting started.md'], truncated: false };
  },
};
window.addEventListener('codex:open-file', (event) => record('file', event.detail));
window.fixture = { calls, emit, record };

async function main() {
  const { ChatView } = await import('../src/renderer/src/components/ChatView');
  function Demo() {
    const [sessionId, navigate] = useState(null);
    const [options, change] = useState({});
    active = sessionId;
    const [side, setSide] = useState(false);
    const [sideId, changeSide] = useState(null);
    const [draftId, changeDraft] = useState('s1');
    Object.assign(window.fixture, { navigate, change, setSide, changeSide, changeDraft });
    return (
      <div className="st-app" style={{ height: '100vh', display: 'flex', flexDirection: 'row' }}>
        <main className="st-main" style={{ width: '100%', height: '100%', minWidth: 0 }}>
          <ChatView project={project} sessionId={sessionId} conn={conn}
            shortcuts={{ send: 'Enter', newline: 'Shift+Enter' }}
            capabilities={{ fork: true, edit: true }} skills={[{ name: 'pdf', description: '处理文档' }]}
            onChanged={() => record('refresh')} onCreated={(id, projectId) => { record('opened', id, projectId); navigate(id); }}
            onSessionAction={(...args) => record('action', ...args)}
            onReview={() => record('review')} onOpenTerminal={() => record('terminal')}
            onSettings={() => record('settings')} onConnect={() => record('settings-connection')}
            onRunningChange={(busy) => record('busy', busy)} onNew={() => navigate(null)}
            onUsage={() => record('usage')} onSkills={() => record('skills')}
            onStandalone={() => record('standalone-chat')} onSide={(text) => record('side-chat', text)}
            onFirstPrompt={(id, text) => record('title', id, text)}
            {...options} />
        </main>
        {side && <aside style={{ flex: '0 0 405px', minWidth: 0, height: '100%', borderLeft: '1px solid var(--border)' }}>
          <ChatView side draftId={draftId} project={project} sessionId={sideId} conn={conn}
            shortcuts={{ send: 'Enter', newline: 'Shift+Enter' }} followUp="queue"
            onChanged={() => record('side-refresh')} onCreated={changeSide} />
        </aside>}
      </div>
    );
  }
  createRoot(document.getElementById('root')).render(<StrictMode><ThemeRoot><ContextPolicy owner="fixture" supported visible={false} show={() => record('context')}><Demo /></ContextPolicy></ThemeRoot></StrictMode>);
}
void main();
