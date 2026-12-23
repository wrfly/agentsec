import { contextBridge, ipcRenderer } from 'electron';
import type {
  DesktopBridge,
  NativeNotificationPayload,
  NavigatePayload,
  ServerProfile,
  WindowMaximizeOptions,
} from './types';

const desktopBridge: DesktopBridge = {
  isElectron: true,
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  listServers: () => ipcRenderer.invoke('servers:list'),
  saveServer: (profile: ServerProfile) => ipcRenderer.invoke('servers:save', profile),
  removeServer: (serverId: string) => ipcRenderer.invoke('servers:remove', serverId),
  detectLocalDaemon: () => ipcRenderer.invoke('servers:detectLocal'),
  importSshConfig: () => ipcRenderer.invoke('servers:importSshConfig'),
  connectServer: (profile: ServerProfile) => ipcRenderer.invoke('servers:connect', profile),
  disconnectServer: (serverId: string) => ipcRenderer.invoke('servers:disconnect', serverId),
  readClipboardImage: () => ipcRenderer.invoke('clipboard:readImage'),
  writeClipboardText: (text: string) => ipcRenderer.invoke('clipboard:writeText', text),
  pickFiles: () => ipcRenderer.invoke('dialog:pickFiles'),
  showNotification: (payload: NativeNotificationPayload) =>
    ipcRenderer.invoke('notify:show', payload),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  onNavigate: (listener: (payload: NavigatePayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: NavigatePayload) => {
      listener(payload);
    };
    ipcRenderer.on('desktop:navigate', handler);
    return () => {
      ipcRenderer.removeListener('desktop:navigate', handler);
    };
  },
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: (options?: WindowMaximizeOptions) =>
    ipcRenderer.invoke('window:toggleMaximize', options),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  isWindowMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  onWindowMaximizedChange: (listener: (maximized: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, maximized: boolean) => {
      listener(Boolean(maximized));
    };
    ipcRenderer.on('window:maximized-changed', handler);
    return () => {
      ipcRenderer.removeListener('window:maximized-changed', handler);
    };
  },
};

contextBridge.exposeInMainWorld('desktopBridge', desktopBridge);
