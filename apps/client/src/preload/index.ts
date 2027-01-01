import './browserPreview';
import type { WorkspaceApi, TerminalEvent } from '../shared/workspace';
import { contextBridge, ipcRenderer } from 'electron';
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
  artifacts: {
    saveAs: true,
    resolve: ref => invoke('artifact:resolve', ref),
    transfer: data => invoke('artifact:transfer', data),
    cancel: id => ipcRenderer.send('artifact:cancel', id),
    release: id => ipcRenderer.send('artifact:cancel', id),
    onProgress: cb => on('artifact:progress', cb),
    open: id => invoke('artifact:open', id),
    reveal: id => invoke('artifact:reveal', id),
  },
  keys: {
    current: () => invoke('keys:current'),
    list: () => invoke('keys:list'),
    setOnline: (id, online) => invoke('keys:online', id, online),
    set: (ticket, name) => invoke('keys:set', ticket, name),
    use: (id) => invoke('keys:use', id),
    remove: (id) => invoke('keys:remove', id),
  },
  conn: {
    connect: () => invoke('conn:connect'),
    installHostControl: () => invoke('conn:installHostControl'),
    disconnect: () => invoke('conn:disconnect'),
    state: () => invoke('conn:state'),
    onState: (listener) => on<ConnState>('conn:state', listener),
  },
  api: {
    skills: (p) => invoke('api:skills', p),
    skill: (p, id) => invoke('api:skill', p, id),
    toggleSkill: (p, id, enabled) => invoke('api:toggleSkill', p, id, enabled),
    createSkill: (p, input) => invoke('api:createSkill', p, input),
    me: () => invoke('api:me'),
    projects: () => invoke('api:projects'),
    createProject: (name, folder) => invoke('api:createProject', name, folder),
    setPrompt: (id, before, after) => invoke('api:setPrompt', id, before, after),
    changeFolder: (expected, folder) => invoke('api:changeFolder', expected, folder),
    openFolder: (expected) => invoke('api:openFolder', expected),
    computerName: () => invoke('api:computerName'),
    moveProject: (id, move, key, origin) => invoke('api:moveProject', id, move, key, origin),
    pinProject: (id, pinned, key, origin) => invoke('api:pinProject', id, pinned, key, origin),
    renameProject: (projectId, displayName) => invoke('api:renameProject', projectId, displayName),
    deleteProject: (projectId) => invoke('api:deleteProject', projectId),
    usage: (days) => invoke('api:usage', days),
    quota: (refresh) => invoke('api:quota', refresh),
    refreshQuota: () => invoke('api:refreshQuota'),
    pickAndUpload: () => invoke('api:pickAndUpload'),
    uploadBytes: (name, type, data) => invoke('api:uploadBytes', name, type, data),
    assetImage: (path) => invoke('api:assetImage', path),
    pickFolder: () => invoke('api:pickFolder'),
    sessions: (projectId, offset) => invoke('api:sessions', projectId, offset),
    createSession: (projectId, provider, engine) => invoke('api:createSession', projectId, provider, engine),
    codexGoal: (sessionId) => invoke('api:codexGoal', sessionId),
    changeGoal: (sessionId, action, revision) => invoke('api:changeGoal', sessionId, action, revision),
    forkCodex: (sessionId) => invoke('api:forkCodex', sessionId),
    providers: () => invoke('api:providers'),
    cancelTaskReply: (sid,id,source,keyId,origin) => invoke('api:cancelTaskReply',sid,id,source,keyId,origin),
    sessionSummary: (id) => invoke('api:sessionSummary',id),
    sessionProvider: (sessionId) => invoke('api:sessionProvider', sessionId),
    history: (sessionId, page) => invoke('api:history', sessionId, page),
    renameSession: (sessionId, summary) => invoke('api:renameSession', sessionId, summary),
    archiveSession: (sessionId) => invoke('api:archiveSession', sessionId),
    context: (engine, model) => invoke('api:context', engine, model),
    models: (provider, native) => invoke('api:models', provider, native),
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
    onOpenSession: (listener) => on<string>('app:openSession', listener),
    setTitles: (list) => ipcRenderer.send('chat:titles', list),
    writeRichClipboard: (data) => invoke('clipboard:writeRich', data),
    openDiagnostics: () => invoke('app:openDiagnostics'),
    relaunch: () => invoke('app:relaunch'),
  },
  chat: {
    watch: (sessionId) => ipcRenderer.send('chat:watch', sessionId),
    unwatch: (sessionId) => ipcRenderer.send('chat:unwatch', sessionId),
    send: (sessionId, content, options, followUpKey) => invoke('chat:send', sessionId, content, options, followUpKey),
    abort: (sessionId) => ipcRenderer.send('chat:abort', sessionId),
    stopTask: (sessionId, taskId) => ipcRenderer.send('chat:stopTask', sessionId, taskId),
    interject: (sessionId, content, folderRevision) => invoke('chat:interject', sessionId, content, folderRevision),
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
