import type {
  ClipboardImageResult,
  DesktopBridge,
  LocalBootstrapState,
  LocalDaemonInfo,
  LocalVoiceDetection,
  NativeNotificationPayload,
  NavigatePayload,
  PickedFileAttachment,
  ServerConnectionResult,
  ServerProfile,
  SshHostEntry,
  VoiceSettingsPublic,
  VoiceSettingsUpdate,
  VoiceTranscribeRequest,
  VoiceTranscribeResult,
} from '../types/protocol';

const STORAGE_KEY = 'agentsec.desktop.servers.v1';
const VOICE_STORAGE_KEY = 'agentsec.desktop.voice.v1';

const DEFAULT_WEB_VOICE_SETTINGS: VoiceSettingsPublic = {
  enabled: false,
  mode: 'local',
  language: 'auto',
  localModel: 'small',
  localEndpoint: '',
  localCommand: '',
  apiEndpoint: 'https://api.openai.com/v1/audio/transcriptions',
  apiModel: 'whisper-1',
  hasApiKey: false,
  apiKeyMask: '',
};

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

  const loadWebVoiceSettings = (): VoiceSettingsPublic => {
    try {
      const raw = localStorage.getItem(VOICE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<VoiceSettingsPublic>;
        if (parsed && typeof parsed === 'object') {
          return {
            ...DEFAULT_WEB_VOICE_SETTINGS,
            ...parsed,
            enabled: Boolean(parsed.enabled),
            mode:
              parsed.mode === 'api' || parsed.mode === 'cli' || parsed.mode === 'local'
                ? parsed.mode
                : 'local',
          };
        }
      }
    } catch {
      // ignore
    }
    return { ...DEFAULT_WEB_VOICE_SETTINGS };
  };

  const saveWebVoiceSettings = (update: VoiceSettingsUpdate): VoiceSettingsPublic => {
    const cur = loadWebVoiceSettings();
    const next: VoiceSettingsPublic = {
      enabled: typeof update.enabled === 'boolean' ? update.enabled : cur.enabled,
      mode:
        update.mode === 'api' || update.mode === 'cli' || update.mode === 'local'
          ? update.mode
          : cur.mode,
      language:
        typeof update.language === 'string' && update.language.trim()
          ? update.language.trim()
          : cur.language,
      localModel:
        typeof update.localModel === 'string' && update.localModel.trim()
          ? update.localModel.trim()
          : cur.localModel,
      localEndpoint:
        typeof update.localEndpoint === 'string'
          ? update.localEndpoint.trim()
          : cur.localEndpoint,
      localCommand:
        typeof update.localCommand === 'string'
          ? update.localCommand.trim()
          : cur.localCommand,
      apiEndpoint:
        typeof update.apiEndpoint === 'string' && update.apiEndpoint.trim()
          ? update.apiEndpoint.trim()
          : cur.apiEndpoint,
      apiModel:
        typeof update.apiModel === 'string' && update.apiModel.trim()
          ? update.apiModel.trim()
          : cur.apiModel,
      hasApiKey:
        typeof update.apiKey === 'string'
          ? update.apiKey.trim().length > 0
          : cur.hasApiKey,
      apiKeyMask:
        typeof update.apiKey === 'string'
          ? update.apiKey.trim().length > 8
            ? `${update.apiKey.trim().slice(0, 3)}••••${update.apiKey.trim().slice(-4)}`
            : update.apiKey.trim()
              ? '••••'
              : ''
          : cur.apiKeyMask,
    };
    try {
      localStorage.setItem(VOICE_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
    return next;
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
    async getActiveServerId() {
      try {
        const raw = (localStorage.getItem('agentsec.desktop.active_server_id') || '').trim();
        return raw && raw !== 'all' ? raw : null;
      } catch {
        return null;
      }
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
    onWindowActivityChange() {
      return () => {};
    },
    async getVoiceSettings(): Promise<VoiceSettingsPublic> {
      return loadWebVoiceSettings();
    },
    async saveVoiceSettings(update: VoiceSettingsUpdate): Promise<VoiceSettingsPublic> {
      return saveWebVoiceSettings(update);
    },
    async detectLocalVoice(): Promise<LocalVoiceDetection> {
      return {
        available: false,
        backends: [],
        hint: 'Local speech-to-text detection requires the Electron desktop app.',
      };
    },
    async transcribeVoice(_req: VoiceTranscribeRequest): Promise<VoiceTranscribeResult> {
      return {
        ok: false,
        error:
          'Audio transcription requires the Electron desktop app (or switch Voice Dictation to Local CLI /voice mode).',
      };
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
