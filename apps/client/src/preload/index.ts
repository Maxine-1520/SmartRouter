import './browserPreview';
import { contextBridge, ipcRenderer } from 'electron';
import type { WorkspaceApi, TerminalEvent } from '../shared/workspace';
import type { ClientApi, ConnState, Frame } from '../shared/types';

const on = <T>(channel: string, listener: (value: T) => void) => {
  const handler = (_e: unknown, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.off(channel, handler);
  };
};
const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

const api: ClientApi = {
  platform: 'desktop',
  keys: {
    current: () => invoke('keys:current'),
    list: () => invoke('keys:list'),
    set: (ticket, name) => invoke('keys:set', ticket, name),
    use: (id) => invoke('keys:use', id),
    remove: (id) => invoke('keys:remove', id),
  },
  conn: {
    connect: () => invoke('conn:connect'),
    installHostControl: () => invoke('conn:installHostControl'),
    retryHost: (keyId) => invoke('conn:retryHost', keyId),
    disconnect: () => invoke('conn:disconnect'),
    state: () => invoke('conn:state'),
    onState: (listener) => on<ConnState>('conn:state', listener),
  },
  api: {
    me: () => invoke('api:me'),
    projects: () => invoke('api:projects'),
    createProject: (name, folder) => invoke('api:createProject', name, folder),
    createServerProject: (name) => invoke('api:createServerProject', name),
    createStandalone: () => invoke('api:createStandalone'),
    archivedProjects: () => invoke('api:archivedProjects'),
    restoreProject: (projectId) => invoke('api:restoreProject', projectId),
    setFolder: (projectId, folder) => invoke('api:setFolder', projectId, folder),
    renameProject: (projectId, displayName) => invoke('api:renameProject', projectId, displayName),
    deleteProject: (projectId) => invoke('api:deleteProject', projectId),
    usage: (days) => invoke('api:usage', days),
    quota: (refresh) => invoke('api:quota', refresh),
    refreshQuota: () => invoke('api:refreshQuota'),
    pickAndUpload: (_onUpload, owner) => invoke('api:pickAndUpload', owner),
    uploadBytes: (name, type, data, owner) => invoke('api:uploadBytes', name, type, data, owner),
    assetImage: (path, owner) => invoke('api:assetImage', path, owner),
    pickFolder: (owner) => invoke('api:pickFolder', owner),
    sessions: (projectId, offset) => invoke('api:sessions', projectId, offset),
    archivedSessions: () => invoke('api:archivedSessions'),
    restoreSession: (sessionId) => invoke('api:restoreSession', sessionId),
    fork: (sessionId, upToAnchorId) => invoke('api:fork', sessionId, upToAnchorId),
    createSession: (projectId, _provider, initialMessage) => invoke('api:createSession', projectId, initialMessage),
    providers: () => invoke('api:providers'),
    sessionProvider: (sessionId) => invoke('api:sessionProvider', sessionId),
    history: (sessionId, page) => invoke('api:history', sessionId, page),
    mcp: () => invoke('api:mcp'),
    compact: (sessionId,options) => invoke('api:compact',sessionId,options),
    cancelCompact: (sessionId) => invoke('api:cancelCompact',sessionId),
    projectAccess: (keyId,projectId,folder) => invoke('api:projectAccess',keyId,projectId,folder),
    setProjectAccess: (keyId,projectId,folder,mode) => invoke('api:setProjectAccess',keyId,projectId,folder,mode),
    getGoal: (sessionId) => invoke('api:getGoal', sessionId),
    setGoal: (sessionId,update) => invoke('api:setGoal',sessionId,update),
    clearGoal: (sessionId) => invoke('api:clearGoal',sessionId),
    renameSession: (sessionId, summary) => invoke('api:renameSession', sessionId, summary),
    archiveSession: (sessionId) => invoke('api:archiveSession', sessionId),
    models: (provider) => invoke('api:models', provider),
    skills: (projectId) => invoke('api:skills', projectId),
    skill: (id, projectId) => invoke('api:skill', id, projectId),
    toggleSkill: (id, enabled, projectId) => invoke('api:toggleSkill', id, enabled, projectId),
    createSkill: (projectId, input) => invoke('api:createSkill', projectId, input),
    search: (q) => invoke('api:search', q),
    interjections: (sessionId) => invoke('api:interjections', sessionId),
    running: () => invoke('api:running'),
    scheduled: (sessionId) => invoke('api:scheduled', sessionId),
    schedule: (sessionId, content, scheduledFor, options) => invoke('api:schedule', sessionId, content, scheduledFor, options),
    cancelScheduled: (sessionId, id) => invoke('api:cancelScheduled', sessionId, id),
  },
  settings: {
    get: () => invoke('settings:get'),
    set: (patch) => invoke('settings:set', patch),
  },
  app: {
    hideToTray: () => invoke('window:hideToTray'),
    windowAction: (action) => invoke('window:action', action),
    takeChatLink: () => invoke('app:takeLink'),
    onCloseRequest: (listener) => {
      const off = on<boolean|'toggleGpu'>('app:closeRequest', listener);
      ipcRenderer.send('window:closeGuard', true);
      return () => { off(); ipcRenderer.send('window:closeGuard', false); };
    },
    onChatLink: (listener) => on<void>('app:linkPending', listener),
    onOpenSession: (listener) => on<string>('app:openSession', listener),
    setTitles: (list) => ipcRenderer.send('chat:titles', list),
    writeRichClipboard: (data) => invoke('clipboard:writeRich', data),
    openDiagnostics: () => invoke('app:openDiagnostics'),
    relaunch: (action) => invoke('app:relaunch', action),
  },
  chat: {
    watch: (sessionId) => ipcRenderer.send('chat:watch', sessionId),
    unwatch: (sessionId) => ipcRenderer.send('chat:unwatch', sessionId),
    send: (sessionId, content, options) => invoke('chat:send', sessionId, content, options),
    editSend: (sessionId, anchorId, content, options) => invoke('chat:editSend', sessionId, anchorId, content, options),
    abort: (sessionId) => ipcRenderer.send('chat:abort', sessionId),
    stopTask: (sessionId, taskId) => ipcRenderer.send('chat:stopTask', sessionId, taskId),
    interject: (sessionId, content) => invoke('chat:interject', sessionId, content),
    sendNow: (sessionId, content, options) => invoke('chat:sendNow', sessionId, content, options),
    answer: (answer) => ipcRenderer.send('chat:answer', answer),
    onFrame: (listener) => on<Frame>('chat:frame', listener),
  },
};

const workspace: WorkspaceApi = {
  inspect: (ref) => invoke('workspace:inspect', ref),
  trust: (ref) => invoke('workspace:trust', ref),
  patch: (ref, path, layer) => invoke('workspace:patch', ref, path, layer),
  history: (ref, head, offset) => invoke('workspace:history', ref, head, offset),
  compare: (ref, target) => invoke('workspace:compare', ref, target),
  historicalPatch: (ref, target, version, path) => invoke('workspace:historicalPatch', ref, target, version, path),
  remotes: (ref) => invoke('workspace:remotes', ref),
  destination: (ref, remote) => invoke('workspace:destination', ref, remote),
  publish: (ref, kind, remote, version) => invoke('workspace:publish', ref, kind, remote, version),
  action: (ref, action) => invoke('workspace:action', ref, action),
  open: (ref, editor, path) => invoke('workspace:open', ref, editor, path),
  list: (ref, directory) => invoke('workspace:list', ref, directory),
  find: (ref) => invoke('workspace:find', ref),
  preview: (ref, path) => invoke('workspace:preview', ref, path),
  save: (ref, path, text, version) => invoke('workspace:save', ref, path, text, version),
  start: (ref, shell, cols, rows) => invoke('workspace:start', ref, shell, cols, rows),
  input: (id, text) => ipcRenderer.send('workspace:input', id, text),
  ack: (id, count) => ipcRenderer.send('workspace:ack', id, count),
  resize: (id, cols, rows) => ipcRenderer.send('workspace:resize', id, cols, rows),
  close: (id) => ipcRenderer.send('workspace:close', id),
  onTerminal: (listener) => on<TerminalEvent>('workspace:terminal', listener),
};
contextBridge.exposeInMainWorld('smartWorkspace', workspace);
contextBridge.exposeInMainWorld('claudefans', api);
contextBridge.exposeInMainWorld('claudefansWindow', {
  setChrome: (color: string, symbol: string, bg: string) => ipcRenderer.send('window:chrome', { color, symbol, bg }),
});
// 系统网络恢复时让主进程立即重连
(globalThis as unknown as { addEventListener(type: string, fn: () => void): void }).addEventListener('online', () => ipcRenderer.send('net:online'));
