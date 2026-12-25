export type ServerConnectionKind = 'local' | 'ssh' | 'direct_url' | 'demo';

export interface SshJumpHop {
  raw: string;
  user?: string;
  host: string;
  port?: number;
}

export interface SshHostEntry {
  alias: string;
  hostName: string;
  user?: string;
  port: number;
  identityFiles: string[];
  proxyJump: SshJumpHop[];
  forwardAgent?: boolean;
  serverAliveInterval?: number;
}

export interface ServerProfile {
  id: string;
  name: string;
  kind: ServerConnectionKind;
  /** Used when kind === 'direct_url' or 'local' */
  url?: string;
  token?: string;
  /** Used when kind === 'ssh' */
  ssh?: {
    alias?: string;
    hostName: string;
    port?: number;
    user?: string;
    identityFiles?: string[];
    proxyJump?: string;
    remoteDaemonPort?: number;
    remoteUdsPath?: string;
    remoteAgentSecHome?: string;
    autoStartDaemon?: boolean;
  };
  color?: string;
  autoConnect?: boolean;
}

export interface ServerConnectionResult {
  serverId: string;
  connected: boolean;
  localUrl: string;
  wsBaseUrl: string;
  token: string;
  remotePort?: number;
  error?: string;
}

export interface ClipboardImageResult {
  filename: string;
  mime_type: string;
  data_base64: string;
  width: number;
  height: number;
}

export interface PickedFileAttachment {
  filename: string;
  mime_type: string;
  data_base64: string;
  size: number;
}

export interface NativeNotificationPayload {
  title: string;
  body: string;
  serverId: string;
  sessionName?: string;
  decisionId?: string;
}

export interface NavigatePayload {
  serverId: string;
  sessionName?: string;
  decisionId?: string;
}

export interface LocalDaemonInfo {
  found: boolean;
  url: string;
  port: number;
  token: string;
  pid?: number;
}

export type BootstrapPhase =
  | 'idle'
  | 'checking'
  | 'starting_daemon'
  | 'starting_secretary'
  | 'ready'
  | 'error';

export interface LocalBootstrapState {
  phase: BootstrapPhase;
  daemonRunning: boolean;
  secretaryRunning: boolean;
  daemonUrl: string;
  daemonPort: number;
  token: string;
  agentsecBin?: string;
  agentsecHome?: string;
  startedDaemon?: boolean;
  startedSecretary?: boolean;
  error?: string;
  detail?: string;
  updatedAt: number;
}

export interface WindowStateResult {
  maximized: boolean;
}

export type VoiceEngineMode = 'local' | 'api' | 'cli';

export interface VoiceSettingsPublic {
  enabled: boolean;
  mode: VoiceEngineMode;
  language: string;
  localModel: string;
  localEndpoint: string;
  localCommand: string;
  apiEndpoint: string;
  apiModel: string;
  hasApiKey: boolean;
  apiKeyMask: string;
}

export interface VoiceSettingsUpdate {
  enabled?: boolean;
  mode?: VoiceEngineMode;
  language?: string;
  localModel?: string;
  localEndpoint?: string;
  localCommand?: string;
  apiEndpoint?: string;
  apiModel?: string;
  apiKey?: string;
}

export interface LocalVoiceDetection {
  available: boolean;
  backends: Array<{
    id: 'local_endpoint' | 'custom_command' | 'whisper-cli' | 'whisper' | 'faster-whisper';
    label: string;
    path?: string;
  }>;
  hint?: string;
}

export interface VoiceTranscribeRequest {
  audioBase64: string;
  mimeType: string;
  mode?: VoiceEngineMode;
  language?: string;
}

export interface VoiceTranscribeResult {
  ok: boolean;
  text?: string;
  engine?: string;
  error?: string;
  hint?: string;
}

export interface WindowActivityState {
  focused: boolean;
  minimized: boolean;
  visible: boolean;
}

export interface DesktopBridge {
  isElectron: boolean;
  /** Synchronous OS platform string exposed by preload (`process.platform`), eliminating first-frame layout flash. */
  platform?: string;
  getAppInfo(): Promise<{ platform: string; version: string; electronVersion: string }>;
  listServers(): Promise<ServerProfile[]>;
  getActiveServerId?(): Promise<string | null>;
  saveServer(profile: ServerProfile): Promise<ServerProfile[]>;
  removeServer(serverId: string): Promise<ServerProfile[]>;
  detectLocalDaemon(): Promise<LocalDaemonInfo>;
  bootstrapLocal?(): Promise<LocalBootstrapState>;
  getBootstrapState?(): Promise<LocalBootstrapState>;
  onBootstrapStateChange?(listener: (state: LocalBootstrapState) => void): () => void;
  importSshConfig(): Promise<SshHostEntry[]>;
  connectServer(profile: ServerProfile): Promise<ServerConnectionResult>;
  disconnectServer(serverId: string): Promise<{ ok: boolean }>;
  readClipboardImage(): Promise<ClipboardImageResult | null>;
  writeClipboardText(text: string): Promise<{ ok: boolean }>;
  pickFiles(): Promise<PickedFileAttachment[]>;
  showNotification(payload: NativeNotificationPayload): Promise<{ ok: boolean }>;
  openExternal(url: string): Promise<{ ok: boolean }>;
  onNavigate(listener: (payload: NavigatePayload) => void): () => void;
  minimizeWindow(): Promise<{ ok: boolean }>;
  toggleMaximizeWindow(): Promise<WindowStateResult>;
  closeWindow(): Promise<{ ok: boolean }>;
  isWindowMaximized(): Promise<boolean>;
  onWindowMaximizedChange(listener: (maximized: boolean) => void): () => void;
  onWindowActivityChange?(listener: (state: WindowActivityState) => void): () => void;
  getVoiceSettings?(): Promise<VoiceSettingsPublic>;
  saveVoiceSettings?(update: VoiceSettingsUpdate): Promise<VoiceSettingsPublic>;
  detectLocalVoice?(): Promise<LocalVoiceDetection>;
  transcribeVoice?(req: VoiceTranscribeRequest): Promise<VoiceTranscribeResult>;
}
