import type {
  ClipboardImageResult,
  DesktopBridge,
  LocalBootstrapState,
  LocalDaemonInfo,
  NativeNotificationPayload,
  NavigatePayload,
  PickedFileAttachment,
  ServerConnectionResult,
  ServerProfile,
  SshHostEntry,
} from '../types/protocol';

const STORAGE_KEY = 'agentsec.desktop.servers.v1';

function createBrowserFallbackBridge(): DesktopBridge {
  const listeners = new Set<(payload: NavigatePayload) => void>();

  const loadServers = (): ServerProfile[] => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as ServerProfile[];
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return [];
  };

  const saveServers = (list: ServerProfile[]) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch {
      // ignore
    }
  };

  return {
    isElectron: false,
    platform: (typeof navigator !== 'undefined' && navigator.platform) || 'web',
    async getAppInfo() {
      return {
        platform: navigator.platform || 'web',
        version: '0.1.0',
        electronVersion: 'browser',
      };
    },
    async listServers() {
      return loadServers();
    },
    async saveServer(profile: ServerProfile) {
      const list = loadServers();
      const idx = list.findIndex((s) => s.id === profile.id);
      if (idx >= 0) list[idx] = profile;
      else list.push(profile);
      saveServers(list);
      return list;
    },
    async removeServer(serverId: string) {
      const next = loadServers().filter((s) => s.id !== serverId);
      saveServers(next);
      return next;
    },
    async detectLocalDaemon(): Promise<LocalDaemonInfo> {
      return {
        found: false,
        url: 'http://127.0.0.1:17830',
        port: 17830,
        token: '',
      };
    },
    async bootstrapLocal(): Promise<LocalBootstrapState> {
      return {
        phase: 'idle',
        daemonRunning: false,
        secretaryRunning: false,
        daemonUrl: 'http://127.0.0.1:17830',
        daemonPort: 17830,
        token: '',
        updatedAt: Date.now(),
      };
    },
    async getBootstrapState(): Promise<LocalBootstrapState> {
      return {
        phase: 'idle',
        daemonRunning: false,
        secretaryRunning: false,
        daemonUrl: 'http://127.0.0.1:17830',
        daemonPort: 17830,
        token: '',
        updatedAt: Date.now(),
      };
    },
    onBootstrapStateChange() {
      return () => {};
    },
    async importSshConfig(): Promise<SshHostEntry[]> {
      return [];
    },
    async connectServer(profile: ServerProfile): Promise<ServerConnectionResult> {
      if (profile.kind === 'ssh') {
        return {
          serverId: profile.id,
          connected: false,
          localUrl: '',
          wsBaseUrl: '',
          token: '',
          error: 'SSH tunneling requires the Electron desktop runtime',
        };
      }
      const cleanUrl = (profile.url || 'http://127.0.0.1:17830').replace(/\/+$/, '');
      return {
        serverId: profile.id,
        connected: true,
        localUrl: cleanUrl,
        wsBaseUrl: cleanUrl.replace(/^http/i, 'ws'),
        token: profile.token || '',
      };
    },
    async disconnectServer() {
      return { ok: true };
    },
    async readClipboardImage(): Promise<ClipboardImageResult | null> {
      return null;
    },
    async writeClipboardText(text: string) {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      return { ok: true };
    },
    async pickFiles(): Promise<PickedFileAttachment[]> {
      return [];
    },
    async showNotification(payload: NativeNotificationPayload) {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const n = new Notification(payload.title, { body: payload.body });
        n.onclick = () => {
          for (const l of listeners) {
            l({
              serverId: payload.serverId,
              sessionName: payload.sessionName,
              decisionId: payload.decisionId,
            });
          }
        };
      }
      return { ok: true };
    },
    async openExternal(url: string) {
      if (/^https?:\/\//i.test(url)) {
        window.open(url, '_blank', 'noopener,noreferrer');
        return { ok: true };
      }
      return { ok: false };
    },
    onNavigate(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async minimizeWindow() {
      return { ok: false };
    },
    async toggleMaximizeWindow() {
      return { maximized: false };
    },
    async closeWindow() {
      return { ok: false };
    },
    async isWindowMaximized() {
      return false;
    },
    onWindowMaximizedChange() {
      return () => {};
    },
  };
}

let cachedFallback: DesktopBridge | null = null;

export function getDesktopBridge(): DesktopBridge {
  if (typeof window !== 'undefined' && window.desktopBridge) {
    return window.desktopBridge;
  }
  if (!cachedFallback) {
    cachedFallback = createBrowserFallbackBridge();
  }
  return cachedFallback;
}
