import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Notification,
  session,
  shell,
} from 'electron';
import { LocalBootstrapManager } from './localBootstrap';
import {
  handleWebContentsNavigation,
  isSafeExternalHttpUrl,
  LoopbackPortRegistry,
  resolveDevServerOrigin,
  shouldSuppressOwnWorkspaceTrustNotification,
} from './security';
import {
  detectLocalDaemon,
  resolveInitialProfile,
  ServerConfigStore,
} from './serverStore';
import { SshTunnelManager } from './sshTunnelManager';
import type {
  ClipboardImageResult,
  LocalBootstrapState,
  LocalVoiceDetection,
  NativeNotificationPayload,
  PickedFileAttachment,
  ServerConnectionResult,
  ServerProfile,
  VoiceSettingsPublic,
  VoiceSettingsUpdate,
  VoiceTranscribeRequest,
  VoiceTranscribeResult,
  WindowStateResult,
} from './types';
import {
  detectLocalVoiceBackends,
  transcribeVoiceAudio,
  VoiceConfigStore,
} from './voiceTranscribe';
import {
  buildMainWindowOptions,
  toggleWindowMaximize,
} from './windowControls';

// Auto-select native Wayland on Linux Wayland sessions (Chromium 150 / Electron 43+
// natively handles Wayland CSD shadows, rounded corners, and HTCAPTION drag-threshold double-click)
app.commandLine.appendSwitch('ozone-platform-hint', 'auto');

const allowedLoopbackPorts = new LoopbackPortRegistry([17830]);
const tunnelManager = new SshTunnelManager({
  onTunnelClosed: (serverId) => {
    allowedLoopbackPorts.unregisterServer(serverId);
  },
});
let serverStore: ServerConfigStore | null = null;
const voiceConfigStore = new VoiceConfigStore();
let mainWindow: BrowserWindow | null = null;
const localBootstrap = new LocalBootstrapManager({
  onStateChange: (state: LocalBootstrapState) => {
    if (state.daemonUrl) {
      registerLoopbackOrigin(state.daemonUrl);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('bootstrap:state-changed', state);
    }
  },
});

function registerLoopbackOrigin(urlString: string, serverId?: string): void {
  if (serverId) {
    allowedLoopbackPorts.registerServerUrl(serverId, urlString);
  } else {
    allowedLoopbackPorts.registerPinnedUrl(urlString);
  }
}

function guessMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.svg':
      return 'image/svg+xml';
    case '.pdf':
      return 'application/pdf';
    case '.md':
      return 'text/markdown';
    case '.json':
      return 'application/json';
    case '.txt':
    case '.log':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

function setupLoopbackOriginRewrite(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    {
      urls: [
        'http://127.0.0.1:*/*',
        'http://localhost:*/*',
        'ws://127.0.0.1:*/*',
        'ws://localhost:*/*',
      ],
    },
    (details, callback) => {
      try {
        const target = new URL(details.url);
        const port = Number.parseInt(target.port || '80', 10);
        if (allowedLoopbackPorts.has(port)) {
          const headers = { ...details.requestHeaders };
          const expectedOrigin = `http://${target.hostname}:${port}`;
          if ('Origin' in headers) headers.Origin = expectedOrigin;
          if ('origin' in headers) headers.origin = expectedOrigin;
          callback({ requestHeaders: headers });
          return;
        }
      } catch {
        // fall through
      }
      callback({ requestHeaders: details.requestHeaders });
    },
  );
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow(
    buildMainWindowOptions(process.platform, path.join(__dirname, 'preload.cjs')),
  );

  const emitMaximizedState = () => {
    if (win.isDestroyed()) return;
    win.webContents.send('window:maximized-changed', win.isMaximized());
  };

  const emitActivityState = () => {
    if (win.isDestroyed()) return;
    win.webContents.send('window:activity-changed', {
      focused: win.isFocused(),
      minimized: win.isMinimized(),
      visible: win.isVisible(),
    });
  };

  win.on('maximize', emitMaximizedState);
  win.on('unmaximize', emitMaximizedState);
  win.on('enter-full-screen', emitMaximizedState);
  win.on('leave-full-screen', emitMaximizedState);

  win.on('focus', emitActivityState);
  win.on('blur', emitActivityState);
  win.on('minimize', emitActivityState);
  win.on('restore', emitActivityState);
  win.on('hide', emitActivityState);
  win.on('show', emitActivityState);

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  win.once('ready-to-show', () => {
    win.show();
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL || (process.env.NODE_ENV === 'development' ? 'http://localhost:5173' : '');
  const allowedDevOrigin = resolveDevServerOrigin(devUrl);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalHttpUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const onNavigation = (event: Electron.Event, url: string) => {
    handleWebContentsNavigation(event, url, allowedDevOrigin, (externalUrl) =>
      shell.openExternal(externalUrl),
    );
  };
  win.webContents.on('will-navigate', onNavigation);
  win.webContents.on('will-redirect', onNavigation);

  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    const indexHtml = path.resolve(__dirname, '../../dist/index.html');
    void win.loadFile(indexHtml);
  }

  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:info', () => ({
    platform: process.platform,
    version: app.getVersion(),
    electronVersion: process.versions.electron,
  }));

  ipcMain.handle('servers:list', () => serverStore?.list() ?? []);

  ipcMain.handle('servers:getActiveServerId', () => serverStore?.getActiveServerId() ?? null);

  ipcMain.handle('servers:save', (_event, profile: ServerProfile) => {
    if (!serverStore) return [];
    return serverStore.save(profile);
  });

  ipcMain.handle('servers:remove', (_event, serverId: string) => {
    tunnelManager.disconnect(serverId);
    allowedLoopbackPorts.unregisterServer(serverId);
    return serverStore?.remove(serverId) ?? [];
  });

  ipcMain.handle('servers:detectLocal', () => {
    const info = detectLocalDaemon();
    if (info.url) registerLoopbackOrigin(info.url);
    return info;
  });

  ipcMain.handle('bootstrap:ensure', async (): Promise<LocalBootstrapState> => {
    const state = await localBootstrap.ensureReady();
    if (state.daemonUrl) registerLoopbackOrigin(state.daemonUrl);
    return state;
  });

  ipcMain.handle('bootstrap:state', (): LocalBootstrapState => {
    return localBootstrap.getState();
  });

  ipcMain.handle('servers:importSshConfig', () => {
    return SshTunnelManager.listImportedSshHosts();
  });

  ipcMain.handle(
    'servers:connect',
    async (_event, profile: ServerProfile): Promise<ServerConnectionResult> => {
      // Single active secretary invariant: release previous server's loopback ports
      // and tear down any previous SSH tunnel when switching targets.
      allowedLoopbackPorts.clearServers();
      if (profile.kind === 'ssh') {
        const result = await tunnelManager.connect(profile);
        if (tunnelManager.getActiveServerId() !== profile.id) {
          return {
            serverId: profile.id,
            connected: false,
            localUrl: '',
            wsBaseUrl: '',
            token: '',
            error: 'SSH tunnel connection was superseded',
          };
        }
        registerLoopbackOrigin(result.localUrl, profile.id);
        serverStore?.setActiveServerId(profile.id);
        return result;
      }
      tunnelManager.disconnectAll();
      if (profile.kind === 'local') {
        const local = detectLocalDaemon();
        const url = ((local.found ? local.url : '') || profile.url || local.url).replace(/\/+$/, '');
        const token = local.token || profile.token || '';
        registerLoopbackOrigin(url, profile.id);
        serverStore?.setActiveServerId(profile.id);
        const wsBaseUrl = url.replace(/^http/i, 'ws');
        return {
          serverId: profile.id,
          connected: true,
          localUrl: url,
          wsBaseUrl,
          token,
          remotePort: local.port,
        };
      }
      if (profile.kind === 'direct_url' && profile.url) {
        const cleanUrl = profile.url.replace(/\/+$/, '');
        registerLoopbackOrigin(cleanUrl, profile.id);
        serverStore?.setActiveServerId(profile.id);
        return {
          serverId: profile.id,
          connected: true,
          localUrl: cleanUrl,
          wsBaseUrl: cleanUrl.replace(/^http/i, 'ws'),
          token: profile.token || '',
        };
      }
      return {
        serverId: profile.id,
        connected: false,
        localUrl: '',
        wsBaseUrl: '',
        token: '',
        error: 'Unsupported server connection configuration',
      };
    },
  );

  ipcMain.handle('servers:disconnect', (_event, serverId: string) => {
    tunnelManager.disconnect(serverId || undefined);
    if (serverId) {
      allowedLoopbackPorts.unregisterServer(serverId);
    } else {
      allowedLoopbackPorts.clearServers();
    }
    return { ok: true };
  });

  ipcMain.handle('clipboard:readImage', (): ClipboardImageResult | null => {
    const img = clipboard.readImage();
    if (img.isEmpty()) return null;
    const png = img.toPNG();
    const { width, height } = img.getSize();
    return {
      filename: `clipboard-${Date.now()}.png`,
      mime_type: 'image/png',
      data_base64: png.toString('base64'),
      width,
      height,
    };
  });

  ipcMain.handle('clipboard:writeText', (_event, text: string) => {
    clipboard.writeText(String(text ?? ''));
    return { ok: true };
  });

  ipcMain.handle('dialog:pickFiles', async (): Promise<PickedFileAttachment[]> => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Images & Docs', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'md', 'txt', 'log', 'json', 'pdf'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled) return [];
    const attachments: PickedFileAttachment[] = [];
    for (const filePath of result.filePaths) {
      const stat = fs.statSync(filePath);
      if (stat.size > 15 * 1024 * 1024) continue;
      const buf = fs.readFileSync(filePath);
      const filename = path.basename(filePath);
      attachments.push({
        filename,
        mime_type: guessMimeType(filename),
        data_base64: buf.toString('base64'),
        size: stat.size,
      });
    }
    return attachments;
  });

  ipcMain.handle('notify:show', (_event, payload: NativeNotificationPayload) => {
    if (shouldSuppressOwnWorkspaceTrustNotification(payload)) {
      return { ok: true };
    }
    if (!Notification.isSupported()) {
      return { ok: false };
    }
    const notif = new Notification({
      title: payload.title,
      body: payload.body,
    });
    notif.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
        mainWindow.webContents.send('desktop:navigate', {
          serverId: payload.serverId,
          sessionName: payload.sessionName,
          decisionId: payload.decisionId,
        });
      }
    });
    notif.show();
    return { ok: true };
  });

  ipcMain.handle('shell:openExternal', async (_event, url: string) => {
    if (!isSafeExternalHttpUrl(url)) {
      return { ok: false };
    }
    await shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle('voice:getSettings', (): VoiceSettingsPublic => {
    return voiceConfigStore.getPublic();
  });

  ipcMain.handle(
    'voice:saveSettings',
    (_event, update: VoiceSettingsUpdate): VoiceSettingsPublic => {
      return voiceConfigStore.save(update || {});
    },
  );

  ipcMain.handle('voice:detectLocal', (): LocalVoiceDetection => {
    return detectLocalVoiceBackends(voiceConfigStore.loadRaw());
  });

  ipcMain.handle(
    'voice:transcribe',
    async (_event, req: VoiceTranscribeRequest): Promise<VoiceTranscribeResult> => {
      return transcribeVoiceAudio(
        voiceConfigStore.loadRaw(),
        req || ({} as VoiceTranscribeRequest),
      );
    },
  );

  const resolveSenderWindow = (
    event: Electron.IpcMainInvokeEvent,
  ): BrowserWindow | null => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win && !win.isDestroyed() ? win : null;
  };

  ipcMain.handle('window:minimize', (event) => {
    const win = resolveSenderWindow(event);
    if (!win || !win.isMinimizable()) {
      return { ok: false };
    }
    win.minimize();
    return { ok: true };
  });

  ipcMain.handle(
    'window:toggleMaximize',
    (event): WindowStateResult => {
      const win = resolveSenderWindow(event);
      return toggleWindowMaximize(win);
    },
  );

  ipcMain.handle('window:close', (event) => {
    const win = resolveSenderWindow(event);
    if (!win) {
      return { ok: false };
    }
    win.close();
    return { ok: true };
  });

  ipcMain.handle('window:isMaximized', (event): boolean => {
    const win = resolveSenderWindow(event);
    return Boolean(win?.isMaximized());
  });
}

void app.whenReady().then(() => {
  serverStore = new ServerConfigStore(app.getPath('userData'));
  const initialLocal = detectLocalDaemon();
  if (initialLocal.url) {
    registerLoopbackOrigin(initialLocal.url);
  }
  setupLoopbackOriginRewrite();
  registerIpcHandlers();
  mainWindow = createWindow();
  // Kick off idempotent local daemon + secretary bootstrap immediately in parallel with renderer load
  // only when the single startup target is the local daemon (or on a fresh install).
  const initialProfiles = serverStore.list();
  const initialTarget = resolveInitialProfile(
    initialProfiles,
    serverStore.getActiveServerId(),
  );
  const shouldAutoBootstrap =
    initialProfiles.length === 0 ||
    (initialTarget?.kind === 'local' && initialTarget.autoConnect !== false);
  if (shouldAutoBootstrap) {
    void localBootstrap.ensureReady();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  // Only close Electron-owned SSH tunnels; never stop background local daemon or secretary tmux session.
  tunnelManager.disconnectAll();
});
