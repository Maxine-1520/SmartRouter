import { contextBridge, ipcRenderer } from 'electron';
import { previewChannels as channels, type BrowserPreviewApi, type PreviewEvent } from '../shared/browserPreview';

// Loaded only by the app window. The preview itself has no preload or IPC bridge.
const api: BrowserPreviewApi = {
  open: (id, address) => ipcRenderer.invoke(channels.open, id, address),
  action: (id, command) => ipcRenderer.invoke(channels.action, id, command),
  takePoint: (id, token) => ipcRenderer.invoke(channels.takePoint, id, token),
  place: (id, bounds) => ipcRenderer.send(channels.place, id, bounds),
  close: (id) => ipcRenderer.send(channels.close, id),
  onEvent: (listener) => {
    const receive = (_event: unknown, message: PreviewEvent) => listener(message);
    ipcRenderer.on(channels.event, receive);
    return () => { ipcRenderer.off(channels.event, receive); };
  },
};
contextBridge.exposeInMainWorld('localPreview', api);
