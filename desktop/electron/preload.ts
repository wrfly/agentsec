import { contextBridge, ipcRenderer } from 'electron';
import type {
  DesktopBridge,
  LocalBootstrapState,
  NativeNotificationPayload,
  NavigatePayload,
  ServerProfile,
  VoiceSettingsUpdate,
  VoiceTranscribeRequest,
  WindowActivityState,
} from './types';

const desktopBridge: DesktopBridge = {
  isElectron: true,
  platform: process.platform,
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  listServers: () => ipcRenderer.invoke('servers:list'),
  getActiveServerId: () => ipcRenderer.invoke('servers:getActiveServerId'),
  saveServer: (profile: ServerProfile) => ipcRenderer.invoke('servers:save', profile),
  removeServer: (serverId: string) => ipcRenderer.invoke('servers:remove', serverId),
  detectLocalDaemon: () => ipcRenderer.invoke('servers:detectLocal'),
  bootstrapLocal: () => ipcRenderer.invoke('bootstrap:ensure'),
  getBootstrapState: () => ipcRenderer.invoke('bootstrap:state'),
  onBootstrapStateChange: (listener: (state: LocalBootstrapState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: LocalBootstrapState) => {
      listener(state);
    };
    ipcRenderer.on('bootstrap:state-changed', handler);
    return () => {
      ipcRenderer.removeListener('bootstrap:state-changed', handler);
    };
  },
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
  toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggleMaximize'),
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
  onWindowActivityChange: (listener: (state: WindowActivityState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: WindowActivityState) => {
      listener({
        focused: Boolean(state?.focused),
        minimized: Boolean(state?.minimized),
        visible: Boolean(state?.visible),
      });
    };
    ipcRenderer.on('window:activity-changed', handler);
    return () => {
      ipcRenderer.removeListener('window:activity-changed', handler);
    };
  },
  getVoiceSettings: () => ipcRenderer.invoke('voice:getSettings'),
  saveVoiceSettings: (update: VoiceSettingsUpdate) =>
    ipcRenderer.invoke('voice:saveSettings', update),
  detectLocalVoice: () => ipcRenderer.invoke('voice:detectLocal'),
  transcribeVoice: (req: VoiceTranscribeRequest) =>
    ipcRenderer.invoke('voice:transcribe', req),
};

contextBridge.exposeInMainWorld('desktopBridge', desktopBridge);
