import type {
  DaemonLocaleItemResponse,
  DaemonLocaleListResponse,
} from '../i18n/types';
import type {
  AttachmentUploadRequest,
  CreateReminderRequest,
  CreateShellRequest,
  DaemonState,
  DecisionItem,
  FileContentResponse,
  InsightsResponse,
  InteractiveShellSession,
  MemoryBriefRequest,
  MemoryBriefResponse,
  MemoryItemContentResponse,
  MemoryListResponse,
  MemoryQueryParams,
  ModelsCatalogResponse,
  ParseReminderRequest,
  ParseReminderResponse,
  ReminderItem,
  ReviewDraft,
  ReviewSubmitPayload,
  ServerInfo,
  SessionCommandsResponse,
  SessionDialogAnswerRequest,
  SessionDialogAnswerResponse,
  SessionInspector,
  SessionSummary,
  SessionTurnsResponse,
  SessionVoiceResponse,
  ShellCreateResponse,
  ShellDeleteResponse,
  ShellListResponse,
  SimRunRequest,
  SimRunResponse,
  SpawnSessionRequest,
  TodoItem,
  TuiPromptDialog,
  TuiState,
  UploadedAttachment,
  WorkerControlAction,
  WsEventMessage,
} from '../types/protocol';
import { isAutoHandledWorkspaceTrustDialog } from '../utils/dialogNotifications';

export class DaemonHttpError extends Error {
  readonly status: number;
  readonly path: string;
  readonly body: string;
  readonly payload?: Record<string, unknown>;
  readonly reason?: string;
  readonly errorDetail?: string;

  constructor(status: number, path: string, body: string) {
    super(`HTTP ${status} ${path}: ${body}`);
    this.name = 'DaemonHttpError';
    this.status = status;
    this.path = path;
    this.body = body;
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        this.payload = rec;
        if (typeof rec.reason === 'string' && rec.reason.trim()) {
          this.reason = rec.reason.trim();
        }
        if (typeof rec.error === 'string' && rec.error.trim()) {
          this.errorDetail = rec.error.trim();
        }
      }
    } catch {
      // non-JSON response body
    }
  }
}

export interface PtyStreamHandle {
  sendInput(data: string): void;
  sendResize(cols: number, rows: number): void;
  close(): void;
  onOutput(listener: (chunk: string) => void): () => void;
  onClose(listener: () => void): () => void;
  onOpen?(listener: () => void): () => void;
}

export interface ShellStreamHandle {
  sendInput(data: string | Uint8Array): void;
  sendResize(cols: number, rows: number): void;
  close(): void;
  onOutput(listener: (chunk: string | Uint8Array) => void): () => void;
  onClose(listener: () => void): () => void;
  onOpen?(listener: () => void): () => void;
  onExit?(listener: (exitCode: number | null) => void): () => void;
  onReady?(listener: (shell: InteractiveShellSession) => void): () => void;
}

export interface PtyCursorState {
  visible?: boolean;
  cursor_flag?: number;
  x?: number;
  y?: number;
  alternate_on?: boolean;
  pane_width?: number;
  pane_height?: number;
}

export interface FormatPtySnapshotOptions {
  cursor?: PtyCursorState | null;
  cols?: number;
  rows?: number;
}

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;
const LEADING_ALT_SCREEN_RE = /^\x1b\[\?1049([hl])/;
const TRAILING_CURSOR_SYNC_RE = /(?:\x1b\[\d+;\d+H)?\x1b\[\?25[hl]$/;

function isWideCodePoint(cp: number): boolean {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

function visibleCellWidth(line: string): number {
  const plain = line
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_SINGLE_RE, '');
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || cp === 0x7f) continue;
    width += isWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

export function formatPtySnapshotChunk(
  raw: string,
  opts?: FormatPtySnapshotOptions,
): string {
  const rawStr = String(raw ?? '');
  const cursor = opts?.cursor ?? null;

  if (!cursor) {
    const altMatch = LEADING_ALT_SCREEN_RE.exec(rawStr);
    const bodyRaw = altMatch ? rawStr.slice(altMatch[0].length) : rawStr;
    const prefix = altMatch
      ? altMatch[1] === 'h'
        ? '\x1b[?1049h\x1b[2J\x1b[H'
        : '\x1b[?1049l\x1b[2J\x1b[3J\x1b[H'
      : '\x1b[2J\x1b[3J\x1b[H';
    const trimmed = bodyRaw.replace(/(?:\r?\n[ \t]*)+$/, '');
    if (!trimmed) {
      return prefix;
    }
    const normalized = trimmed.replace(/\r?\n/g, '\r\n');
    return `${prefix}${normalized}`;
  }

  const hasVisible =
    typeof cursor.visible === 'boolean' || typeof cursor.cursor_flag === 'number';
  const isVisible =
    typeof cursor.visible === 'boolean'
      ? cursor.visible
      : cursor.cursor_flag !== 0;
  const hasCoords =
    typeof cursor.x === 'number' &&
    Number.isFinite(cursor.x) &&
    typeof cursor.y === 'number' &&
    Number.isFinite(cursor.y);

  // Native PtyDaemonHost raw ring buffer snapshots (no explicit tmux x/y coordinates):
  // preserve raw stream positioning and only enforce DECTCEM cursor visibility.
  if (!hasCoords) {
    const trimmed = rawStr.replace(/(?:\r?\n[ \t]*)+$/, '');
    const normalized = trimmed ? trimmed.replace(/\r?\n/g, '\r\n') : '';
    let result = `\x1b[2J\x1b[3J\x1b[H${normalized}`;
    if (hasVisible) {
      const visSeq = isVisible ? '\x1b[?25h' : '\x1b[?25l';
      if (!result.endsWith(visSeq)) {
        result += visSeq;
      }
    }
    return result;
  }

  const cols =
    typeof opts?.cols === 'number' && Number.isFinite(opts.cols) && opts.cols > 0
      ? Math.floor(opts.cols)
      : 0;
  const rows =
    typeof opts?.rows === 'number' && Number.isFinite(opts.rows) && opts.rows > 0
      ? Math.floor(opts.rows)
      : 0;

  let cleanBody = rawStr.replace(LEADING_ALT_SCREEN_RE, '');
  cleanBody = cleanBody.replace(TRAILING_CURSOR_SYNC_RE, '');

  const rawLines = cleanBody ? cleanBody.split(/\r?\n/) : [];
  const cursorLineIdx = Math.max(0, Math.floor(cursor.y!));
  const cursorCol0 = Math.max(0, Math.floor(cursor.x!));

  let lastNonEmpty = -1;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (rawLines[i].trim()) {
      lastNonEmpty = i;
      break;
    }
  }
  const keepCount = isVisible
    ? Math.max(lastNonEmpty + 1, Math.min(rawLines.length, cursorLineIdx + 1))
    : lastNonEmpty + 1;
  const lines = keepCount > 0 ? rawLines.slice(0, keepCount) : [];

  const visualRowsPerLine = lines.map((ln) => {
    if (cols <= 0) return 1;
    const w = visibleCellWidth(ln);
    return w > cols ? Math.ceil(w / cols) : 1;
  });
  const totalVisualRows = visualRowsPerLine.reduce((acc, n) => acc + n, 0);

  let cursorVisualRow0 = 0;
  const limit = Math.min(cursorLineIdx, lines.length);
  for (let i = 0; i < limit; i++) {
    cursorVisualRow0 += visualRowsPerLine[i];
  }
  if (cursorLineIdx > lines.length) {
    cursorVisualRow0 += cursorLineIdx - lines.length;
  }

  let targetCol = cursorCol0 + 1;
  if (cols > 0 && cursorCol0 >= cols) {
    cursorVisualRow0 += Math.floor(cursorCol0 / cols);
    targetCol = (cursorCol0 % cols) + 1;
  }
  if (cols > 0) {
    targetCol = Math.max(1, Math.min(cols, targetCol));
  }

  const scrolled = rows > 0 && totalVisualRows > rows ? totalVisualRows - rows : 0;
  const cursorAboveViewport = rows > 0 && cursorVisualRow0 < scrolled;
  let targetRow = cursorVisualRow0 - scrolled + 1;
  if (rows > 0) {
    targetRow = Math.max(1, Math.min(rows, targetRow));
  } else {
    targetRow = Math.max(1, targetRow);
  }

  const useAltScreen =
    cursor.alternate_on === true && (rows <= 0 || totalVisualRows <= rows);
  const prefix = useAltScreen
    ? '\x1b[?1049h\x1b[2J\x1b[H'
    : typeof cursor.alternate_on === 'boolean'
      ? '\x1b[?1049l\x1b[2J\x1b[3J\x1b[H'
      : '\x1b[2J\x1b[3J\x1b[H';

  const normalizedBody = lines.join('\r\n');
  const effectiveVisible = isVisible && !cursorAboveViewport;
  const visSeq = hasVisible || cursorAboveViewport ? (effectiveVisible ? '\x1b[?25h' : '\x1b[?25l') : '';
  const suffix = `\x1b[${targetRow};${targetCol}H${visSeq}`;
  return `${prefix}${normalizedBody}${suffix}`;
}

export interface DaemonClient {
  readonly serverId: string;
  getServerInfo(): Promise<ServerInfo>;
  getState(): Promise<DaemonState>;
  getModels(opts?: {
    engine?: string;
    refresh?: boolean;
  }): Promise<ModelsCatalogResponse>;
  getSessionTurns(
    sessionName: string,
    opts?: { after?: string; limit?: number },
  ): Promise<SessionTurnsResponse>;
  getSessionInspector(sessionName: string): Promise<SessionInspector>;
  getFileContent(filePath: string): Promise<FileContentResponse>;
  getImagePreviewUrl?(filePath: string): string;
  sendMessage(
    sessionName: string,
    payload: { text: string; attachments?: UploadedAttachment[]; force?: boolean },
  ): Promise<{
    ok: boolean;
    via?: string;
    delivery?: string;
    slash_command?: string;
    command?: string;
    attachments?: string[];
    reply?: string;
    reason?: string;
    error?: string;
  }>;
  getSessionCommands?(sessionName: string): Promise<SessionCommandsResponse>;
  triggerSessionVoice?(
    sessionName: string,
    payload?: {
      action?: 'start' | 'stop' | 'toggle' | 'mute';
      mode?: 'default' | 'dictate' | 'live';
      force?: boolean;
    },
  ): Promise<SessionVoiceResponse>;
  sendTuiAction(
    sessionName: string,
    keys: string[],
  ): Promise<{ ok: boolean; tui_state?: TuiState; prompt_dialog?: TuiPromptDialog | null }>;
  answerSessionDialog(
    sessionName: string,
    payload: SessionDialogAnswerRequest,
  ): Promise<SessionDialogAnswerResponse>;
  controlSession(
    sessionName: string,
    action: WorkerControlAction,
    extra?: { model?: string; force?: boolean; note?: string },
  ): Promise<{ ok: boolean; model?: string; raw_model?: string; via?: string }>;
  spawnSession(req: SpawnSessionRequest): Promise<{ ok: boolean; session?: string }>;
  decideQueueItem(num: number, answer: string): Promise<{ ok: boolean }>;
  completeNotice(num: number): Promise<{ ok: boolean }>;
  createReminder(
    req: CreateReminderRequest,
  ): Promise<{ ok: boolean; id?: string; reminder?: ReminderItem }>;
  parseReminder?(
    req: ParseReminderRequest,
    opts?: { signal?: AbortSignal },
  ): Promise<ParseReminderResponse>;
  cancelReminder(rid: string): Promise<{ ok: boolean; id?: string }>;
  getReviewDraft(target: string): Promise<ReviewDraft | null>;
  saveReviewDraft(target: string, draft: ReviewDraft): Promise<{ ok: boolean }>;
  submitReview(payload: ReviewSubmitPayload): Promise<{
    ok: boolean;
    routed_to?: string;
    review_id?: string;
    formatted_text?: string;
    full_markdown?: string;
  }>;
  uploadAttachment(req: AttachmentUploadRequest): Promise<UploadedAttachment>;
  getMemory(params?: MemoryQueryParams): Promise<MemoryListResponse>;
  getMemoryItem(file: string): Promise<MemoryItemContentResponse>;
  getMemoryBrief(req: MemoryBriefRequest): Promise<MemoryBriefResponse>;
  getInsights(): Promise<InsightsResponse>;
  runSimulation(req: SimRunRequest): Promise<SimRunResponse>;
  listLocales?(opts?: { includeMessages?: boolean }): Promise<DaemonLocaleListResponse>;
  getLocale?(localeId: string): Promise<DaemonLocaleItemResponse>;
  saveLocale?(
    localeId: string,
    payload: {
      name?: string;
      baseLocale?: string;
      messages: Record<string, string>;
    },
  ): Promise<DaemonLocaleItemResponse>;
  deleteLocale?(localeId: string): Promise<{ ok: boolean; id: string }>;
  subscribeEvents(
    onEvent: (event: WsEventMessage) => void,
    onStatusChange?: (connected: boolean) => void,
  ): () => void;
  openPtyStream(sessionName: string, cols: number, rows: number): PtyStreamHandle;
  listShells?(): Promise<ShellListResponse>;
  createShell?(req?: CreateShellRequest): Promise<ShellCreateResponse>;
  deleteShell?(shellId: string): Promise<ShellDeleteResponse>;
  openShellStream?(
    shellId: string,
    cols: number,
    rows: number,
    opts?: { replay?: boolean },
  ): ShellStreamHandle;
}

function inferRepoName(dir: string): string {
  if (!dir) return 'workspace';
  const clean = dir.replace(/\/+$/, '');
  const parts = clean.split('/');
  const leaf = parts[parts.length - 1] || 'workspace';
  return leaf.replace(/-wt-[a-zA-Z0-9._-]+$/, '');
}

export function normalizeSessionStatus(session: SessionSummary): SessionSummary {
  const statusStr = String(session.status || '').trim().toLowerCase();
  const rawUpper = String(session.raw_state || '').trim().toUpperCase();
  const isAutoHandledDialog = Boolean(
    session.prompt_dialog && isAutoHandledWorkspaceTrustDialog(session.prompt_dialog, session),
  );
  const hasDialog = isAutoHandledDialog
    ? false
    : Boolean(session.pending_dialog || session.prompt_dialog);
  const needsUser = isAutoHandledDialog ? false : Boolean(session.needs_user);

  if (isAutoHandledDialog) {
    const isTerminal = statusStr === 'shelved' || statusStr === 'exited';
    const nextStatus: SessionSummary['status'] = isTerminal
      ? session.status
      : statusStr === 'waiting_permission' ||
          (statusStr === 'needs_attention' &&
            (rawUpper === '' ||
              rawUpper === 'STARTING' ||
              rawUpper === 'WORKING' ||
              rawUpper === 'RUNNING' ||
              rawUpper === 'WAITING' ||
              rawUpper === 'PROGRESS'))
        ? session.discuss
          ? 'discussing'
          : 'running'
        : session.status;
    return {
      ...session,
      pending_dialog: false,
      needs_user: false,
      status: nextStatus,
    };
  }

  if (
    (statusStr === 'waiting' ||
      (statusStr === 'needs_attention' && rawUpper === 'WAITING')) &&
    !hasDialog &&
    !needsUser
  ) {
    return {
      ...session,
      status: session.discuss ? 'discussing' : 'running',
    };
  }
  const isTerminal = statusStr === 'shelved' || statusStr === 'exited';
  const isAttention =
    statusStr === 'waiting_permission' ||
    statusStr === 'needs_attention' ||
    statusStr === 'blocked';
  if (!isTerminal && !isAttention && (hasDialog || needsUser)) {
    return {
      ...session,
      status: hasDialog ? 'waiting_permission' : 'needs_attention',
    };
  }
  return session;
}

/**
 * Normalize both Daemon v1 `/api/state` and legacy Phase-1 `/api/state` payloads
 * into a single unified `DaemonState` shape.
 */
export function normalizeDaemonState(
  raw: Record<string, unknown>,
  fallbackServerId: string,
): DaemonState {
  if (Array.isArray(raw.sessions) && raw.server && typeof raw.server === 'object') {
    const state = raw as unknown as DaemonState;
    return {
      ...state,
      sessions: state.sessions.map(normalizeSessionStatus),
    };
  }

  const daemon = (raw.daemon as Record<string, unknown> | undefined) ?? {};
  const legacyWorkers = Array.isArray(raw.workers)
    ? (raw.workers as Array<Record<string, unknown>>)
    : [];

  const sessions: SessionSummary[] = [
    {
      name: 'secretary',
      role: 'secretary',
      engine: 'claude',
      model: String((raw.secretary as Record<string, unknown> | undefined)?.model || ''),
      status: (raw.secretary as Record<string, unknown> | undefined)?.busy ? 'running' : 'idle',
      dir: String(daemon.home || '~/.agentsec'),
      repo_name: 'agentsec',
      has_pty: false,
      summary: 'Secretary coordinator',
    },
    ...legacyWorkers.map((w): SessionSummary => {
      const dir = String(w.dir || '');
      const rawState = String(w.state || 'running');
      const stateStr = rawState.toLowerCase();
      const needsUser = Boolean(w.needs_user);
      const pendingDialog = Boolean(w.pending_dialog);
      let status: SessionSummary['status'] = 'running';
      if (stateStr === 'shelved' || stateStr === 'closed') status = 'shelved';
      else if (stateStr === 'exited' || stateStr === 'archived') status = 'exited';
      else if (stateStr === 'waiting_permission' || pendingDialog) status = 'waiting_permission';
      else if (
        needsUser ||
        stateStr === 'need_decision' ||
        stateStr === 'api_error' ||
        stateStr === 'failed' ||
        stateStr === 'error' ||
        stateStr === 'stuck' ||
        stateStr === 'needs_attention'
      ) {
        status = 'needs_attention';
      } else if (stateStr === 'blocked') status = 'blocked';
      else if (w.discuss) status = 'discussing';
      else if (
        stateStr === 'waiting' ||
        stateStr === 'progress' ||
        stateStr === 'starting' ||
        stateStr === 'working' ||
        stateStr === 'running'
      ) {
        status = 'running';
      } else if (stateStr === 'done') status = 'done';
      else if (!w.alive) status = 'idle';
      return {
        name: String(w.name || 'worker'),
        role: 'worker',
        engine: String(w.agent || 'claude'),
        model: String(w.model || ''),
        status,
        raw_state: rawState,
        ...(needsUser ? { needs_user: true } : {}),
        ...(pendingDialog ? { pending_dialog: true } : {}),
        dir,
        repo_name: inferRepoName(dir),
        discuss: Boolean(w.discuss),
        delegated_by: String(w.delegated_by || ''),
        has_pty: Boolean(w.has_pty),
      };
    }),
  ];

  const decisions = Array.isArray(raw.decisions) ? (raw.decisions as DecisionItem[]) : [];
  const todos = Array.isArray(raw.todos) ? (raw.todos as TodoItem[]) : [];

  return {
    server: {
      server_id: fallbackServerId,
      hostname: String(daemon.host || fallbackServerId),
      platform: 'linux',
      version: 'v1-compat',
      home: String(daemon.home || '~/.agentsec'),
      daemon_url: String(daemon.url || ''),
    },
    sessions,
    decisions,
    todos,
    reminders: Array.isArray(raw.reminders) ? (raw.reminders as DaemonState['reminders']) : [],
    updated_at: new Date().toISOString(),
  };
}

export class HttpDaemonClient implements DaemonClient {
  readonly serverId: string;
  private baseUrl: string;
  private wsBaseUrl: string;
  private token: string;

  constructor(params: {
    serverId: string;
    baseUrl: string;
    wsBaseUrl?: string;
    token: string;
  }) {
    this.serverId = params.serverId;
    this.baseUrl = params.baseUrl.replace(/\/+$/, '');
    this.wsBaseUrl = (params.wsBaseUrl || this.baseUrl.replace(/^http/i, 'ws')).replace(
      /\/+$/,
      '',
    );
    this.token = params.token;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const resp = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: opts?.signal,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => resp.statusText);
      throw new DaemonHttpError(resp.status, path, text);
    }
    return (await resp.json()) as T;
  }

  async getServerInfo(): Promise<ServerInfo> {
    return this.request<ServerInfo>('GET', '/api/server/info');
  }

  async getState(): Promise<DaemonState> {
    const raw = await this.request<Record<string, unknown>>('GET', '/api/state');
    return normalizeDaemonState(raw, this.serverId);
  }

  async getModels(opts?: {
    engine?: string;
    refresh?: boolean;
  }): Promise<ModelsCatalogResponse> {
    const qs = new URLSearchParams();
    if (opts?.engine) qs.set('engine', opts.engine);
    if (opts?.refresh) qs.set('refresh', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<ModelsCatalogResponse>('GET', `/api/models${suffix}`);
  }

  async getSessionTurns(
    sessionName: string,
    opts?: { after?: string; limit?: number },
  ): Promise<SessionTurnsResponse> {
    const qs = new URLSearchParams();
    if (opts?.after) qs.set('after', opts.after);
    if (opts?.limit) qs.set('limit', String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<SessionTurnsResponse>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionName)}/turns${suffix}`,
    );
  }

  async getSessionInspector(sessionName: string): Promise<SessionInspector> {
    return this.request<SessionInspector>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionName)}/inspector`,
    );
  }

  async getFileContent(filePath: string): Promise<FileContentResponse> {
    return this.request<FileContentResponse>(
      'GET',
      `/api/files/content?path=${encodeURIComponent(filePath)}`,
    );
  }

  getImagePreviewUrl(filePath: string): string {
    const clean = String(filePath || '').trim();
    if (!clean) return '';
    if (/^(?:data:image\/(?:png|jpe?g|webp|gif);|blob:)/i.test(clean)) return clean;
    if (/^data:/i.test(clean)) return '';
    const qs = new URLSearchParams({ path: clean });
    if (this.token) {
      qs.set('token', this.token);
    }
    return `${this.baseUrl}/api/files/image?${qs.toString()}`;
  }

  async sendMessage(
    sessionName: string,
    payload: { text: string; attachments?: UploadedAttachment[]; force?: boolean },
  ): Promise<{
    ok: boolean;
    via?: string;
    delivery?: string;
    slash_command?: string;
    command?: string;
    attachments?: string[];
    reply?: string;
    reason?: string;
    error?: string;
  }> {
    return this.request<{
      ok: boolean;
      via?: string;
      delivery?: string;
      slash_command?: string;
      command?: string;
      attachments?: string[];
      reply?: string;
      reason?: string;
      error?: string;
    }>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionName)}/send`,
      payload,
    );
  }

  async getSessionCommands(sessionName: string): Promise<SessionCommandsResponse> {
    return this.request<SessionCommandsResponse>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionName)}/commands`,
    );
  }

  async triggerSessionVoice(
    sessionName: string,
    payload?: {
      action?: 'start' | 'stop' | 'toggle' | 'mute';
      mode?: 'default' | 'dictate' | 'live';
      force?: boolean;
    },
  ): Promise<SessionVoiceResponse> {
    return this.request<SessionVoiceResponse>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionName)}/voice`,
      payload ?? { action: 'toggle' },
    );
  }

  async sendTuiAction(
    sessionName: string,
    keys: string[],
  ): Promise<{ ok: boolean; tui_state?: TuiState; prompt_dialog?: TuiPromptDialog | null }> {
    return this.request<{ ok: boolean; tui_state?: TuiState; prompt_dialog?: TuiPromptDialog | null }>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionName)}/tui-action`,
      { keys },
    );
  }

  async answerSessionDialog(
    sessionName: string,
    payload: SessionDialogAnswerRequest,
  ): Promise<SessionDialogAnswerResponse> {
    return this.request<SessionDialogAnswerResponse>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionName)}/dialog`,
      payload,
    );
  }

  async controlSession(
    sessionName: string,
    action: WorkerControlAction,
    extra?: { model?: string; force?: boolean; note?: string },
  ): Promise<{ ok: boolean; model?: string; raw_model?: string; via?: string }> {
    return this.request<{ ok: boolean; model?: string; raw_model?: string; via?: string }>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionName)}/control`,
      { action, ...(extra ?? {}) },
    );
  }

  async spawnSession(req: SpawnSessionRequest): Promise<{ ok: boolean; session?: string }> {
    return this.request<{ ok: boolean; session?: string }>('POST', '/api/sessions/spawn', req);
  }

  async decideQueueItem(num: number, answer: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('POST', `/api/queue/${num}/decide`, { answer });
  }

  async completeNotice(num: number): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('POST', `/api/notices/${num}/done`, {});
  }

  async createReminder(
    req: CreateReminderRequest,
  ): Promise<{ ok: boolean; id?: string; reminder?: ReminderItem }> {
    return this.request<{ ok: boolean; id?: string; reminder?: ReminderItem }>(
      'POST',
      '/api/reminders',
      req,
    );
  }

  async parseReminder(
    req: ParseReminderRequest,
    opts?: { signal?: AbortSignal },
  ): Promise<ParseReminderResponse> {
    return this.request<ParseReminderResponse>(
      'POST',
      '/api/reminders/parse',
      req,
      opts,
    );
  }

  async cancelReminder(rid: string): Promise<{ ok: boolean; id?: string }> {
    return this.request<{ ok: boolean; id?: string }>(
      'DELETE',
      `/api/reminders/${encodeURIComponent(rid)}`,
    );
  }

  async getReviewDraft(target: string): Promise<ReviewDraft | null> {
    try {
      const resp = await this.request<{ draft?: ReviewDraft | null } | ReviewDraft>(
        'GET',
        `/api/reviews/drafts?target=${encodeURIComponent(target)}`,
      );
      if ('draft' in resp) return resp.draft ?? null;
      return resp as ReviewDraft;
    } catch {
      return null;
    }
  }

  async saveReviewDraft(target: string, draft: ReviewDraft): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(
      'PUT',
      `/api/reviews/drafts/${encodeURIComponent(target)}`,
      draft,
    );
  }

  async submitReview(payload: ReviewSubmitPayload): Promise<{
    ok: boolean;
    routed_to?: string;
    review_id?: string;
    formatted_text?: string;
    full_markdown?: string;
  }> {
    return this.request<{
      ok: boolean;
      routed_to?: string;
      review_id?: string;
      formatted_text?: string;
      full_markdown?: string;
    }>(
      'POST',
      '/api/reviews/submit',
      payload,
    );
  }

  async uploadAttachment(req: AttachmentUploadRequest): Promise<UploadedAttachment> {
    return this.request<UploadedAttachment>('POST', '/api/attachments', req);
  }

  async getMemory(params?: MemoryQueryParams): Promise<MemoryListResponse> {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.project) qs.set('project', params.project);
    if (params?.type) qs.set('type', params.type);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<MemoryListResponse>('GET', `/api/memory${suffix}`);
  }

  async getMemoryItem(file: string): Promise<MemoryItemContentResponse> {
    return this.request<MemoryItemContentResponse>(
      'GET',
      `/api/memory/item?file=${encodeURIComponent(file)}`,
    );
  }

  async getMemoryBrief(req: MemoryBriefRequest): Promise<MemoryBriefResponse> {
    return this.request<MemoryBriefResponse>('POST', '/api/memory/brief', req);
  }

  async getInsights(): Promise<InsightsResponse> {
    return this.request<InsightsResponse>('GET', '/api/insights');
  }

  async runSimulation(req: SimRunRequest): Promise<SimRunResponse> {
    return this.request<SimRunResponse>('POST', '/api/sim/run', req);
  }

  async listLocales(opts?: {
    includeMessages?: boolean;
  }): Promise<DaemonLocaleListResponse> {
    const suffix = opts?.includeMessages ? '?include_messages=1' : '';
    return this.request<DaemonLocaleListResponse>('GET', `/api/locales${suffix}`);
  }

  async getLocale(localeId: string): Promise<DaemonLocaleItemResponse> {
    return this.request<DaemonLocaleItemResponse>(
      'GET',
      `/api/locales/${encodeURIComponent(localeId)}`,
    );
  }

  async saveLocale(
    localeId: string,
    payload: {
      name?: string;
      baseLocale?: string;
      messages: Record<string, string>;
    },
  ): Promise<DaemonLocaleItemResponse> {
    return this.request<DaemonLocaleItemResponse>(
      'PUT',
      `/api/locales/${encodeURIComponent(localeId)}`,
      payload,
    );
  }

  async deleteLocale(localeId: string): Promise<{ ok: boolean; id: string }> {
    return this.request<{ ok: boolean; id: string }>(
      'DELETE',
      `/api/locales/${encodeURIComponent(localeId)}`,
    );
  }

  subscribeEvents(
    onEvent: (event: WsEventMessage) => void,
    onStatusChange?: (connected: boolean) => void,
  ): () => void {
    let closed = false;
    let ws: WebSocket | null = null;
    let sinceId = '';
    let retryMs = 1000;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      const qs = new URLSearchParams();
      if (sinceId) qs.set('since_id', sinceId);
      if (this.token) qs.set('token', this.token);
      const url = `${this.wsBaseUrl}/ws/events?${qs.toString()}`;

      try {
        ws = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }

      ws.onopen = () => {
        retryMs = 1000;
        onStatusChange?.(true);
      };

      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as WsEventMessage;
          if (parsed.id !== undefined) {
            sinceId = String(parsed.id);
          }
          onEvent(parsed);
        } catch {
          // ignore malformed event frame
        }
      };

      ws.onclose = () => {
        onStatusChange?.(false);
        if (!closed) scheduleReconnect();
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    const scheduleReconnect = () => {
      if (closed) return;
      timer = setTimeout(() => {
        retryMs = Math.min(retryMs * 1.8, 15000);
        connect();
      }, retryMs);
    };

    connect();

    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }

  openPtyStream(sessionName: string, cols: number, rows: number): PtyStreamHandle {
    let currentCols = Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : 110;
    let currentRows = Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 24;
    let lastSentCols = currentCols;
    let lastSentRows = currentRows;
    let pendingResize = false;

    const qs = new URLSearchParams({
      cols: String(currentCols),
      rows: String(currentRows),
    });
    if (this.token) qs.set('token', this.token);
    const url = `${this.wsBaseUrl}/ws/pty/${encodeURIComponent(sessionName)}?${qs.toString()}`;

    const outListeners = new Set<(chunk: string) => void>();
    const closeListeners = new Set<() => void>();
    const openListeners = new Set<() => void>();
    const ws = new WebSocket(url);

    ws.onopen = () => {
      if (pendingResize && ws.readyState === WebSocket.OPEN) {
        pendingResize = false;
        if (currentCols !== lastSentCols || currentRows !== lastSentRows) {
          lastSentCols = currentCols;
          lastSentRows = currentRows;
          ws.send(JSON.stringify({ type: 'resize', cols: currentCols, rows: currentRows }));
        }
      }
      for (const l of openListeners) l();
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const parsed = JSON.parse(ev.data) as {
            type?: string;
            data?: string;
            cursor?: PtyCursorState | null;
          };
          if (parsed && typeof parsed.data === 'string') {
            if (parsed.type === 'snapshot') {
              const formatted = formatPtySnapshotChunk(parsed.data, {
                cursor: parsed.cursor ?? null,
                cols: currentCols,
                rows: currentRows,
              });
              for (const l of outListeners) l(formatted);
              return;
            }
            if (parsed.type === 'output') {
              for (const l of outListeners) l(parsed.data);
              return;
            }
          }
        } catch {
          // raw text frame fallback
        }
        for (const l of outListeners) l(ev.data);
      }
    };

    ws.onclose = () => {
      pendingResize = false;
      const toNotify = Array.from(closeListeners);
      outListeners.clear();
      openListeners.clear();
      closeListeners.clear();
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      for (const l of toNotify) l();
    };

    return {
      sendInput(data: string) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data }));
        }
      },
      sendResize(nextCols: number, nextRows: number) {
        if (
          !Number.isFinite(nextCols) ||
          !Number.isFinite(nextRows) ||
          nextCols <= 0 ||
          nextRows <= 0
        ) {
          return;
        }
        const safeCols = Math.floor(nextCols);
        const safeRows = Math.floor(nextRows);
        currentCols = safeCols;
        currentRows = safeRows;
        if (ws.readyState === WebSocket.OPEN) {
          pendingResize = false;
          if (safeCols === lastSentCols && safeRows === lastSentRows) {
            return;
          }
          lastSentCols = safeCols;
          lastSentRows = safeRows;
          ws.send(JSON.stringify({ type: 'resize', cols: safeCols, rows: safeRows }));
        } else if (ws.readyState === WebSocket.CONNECTING) {
          pendingResize = safeCols !== lastSentCols || safeRows !== lastSentRows;
        }
      },
      close() {
        pendingResize = false;
        ws.close();
      },
      onOutput(listener) {
        outListeners.add(listener);
        return () => outListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      onOpen(listener) {
        openListeners.add(listener);
        if (ws.readyState === WebSocket.OPEN) {
          listener();
        }
        return () => openListeners.delete(listener);
      },
    };
  }

  async listShells(): Promise<ShellListResponse> {
    return this.request<ShellListResponse>('GET', '/api/shells');
  }

  async createShell(req: CreateShellRequest = {}): Promise<ShellCreateResponse> {
    return this.request<ShellCreateResponse>('POST', '/api/shells', req);
  }

  async deleteShell(shellId: string): Promise<ShellDeleteResponse> {
    return this.request<ShellDeleteResponse>(
      'DELETE',
      `/api/shells/${encodeURIComponent(shellId)}`,
    );
  }

  openShellStream(
    shellId: string,
    cols: number,
    rows: number,
    opts?: { replay?: boolean },
  ): ShellStreamHandle {
    const qs = new URLSearchParams({
      cols: String(cols),
      rows: String(rows),
    });
    if (opts?.replay === false) {
      qs.set('replay', '0');
    }
    if (this.token) qs.set('token', this.token);
    const url = `${this.wsBaseUrl}/ws/shell/${encodeURIComponent(shellId)}?${qs.toString()}`;

    const outListeners = new Set<(chunk: string | Uint8Array) => void>();
    const closeListeners = new Set<() => void>();
    const openListeners = new Set<() => void>();
    const exitListeners = new Set<(exitCode: number | null) => void>();
    const readyListeners = new Set<(shell: InteractiveShellSession) => void>();
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const encoder = new TextEncoder();

    ws.onopen = () => {
      for (const l of openListeners) l();
    };

    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(ev.data);
        for (const l of outListeners) l(bytes);
        return;
      }
      if (typeof ev.data === 'string') {
        try {
          const parsed = JSON.parse(ev.data) as {
            type?: string;
            data?: string;
            shell?: InteractiveShellSession;
            exit_code?: number | null;
          };
          if (parsed?.type === 'ready' && parsed.shell) {
            for (const l of readyListeners) l(parsed.shell);
            return;
          }
          if (parsed?.type === 'exit') {
            const code = typeof parsed.exit_code === 'number' ? parsed.exit_code : null;
            for (const l of exitListeners) l(code);
            return;
          }
          if (parsed?.type === 'pong') {
            return;
          }
          if (parsed && typeof parsed.data === 'string') {
            if (parsed.type === 'output' || parsed.type === 'snapshot') {
              for (const l of outListeners) l(parsed.data);
              return;
            }
          }
        } catch {
          // raw text frame fallback
        }
        for (const l of outListeners) l(ev.data);
      }
    };

    ws.onclose = () => {
      for (const l of closeListeners) l();
    };

    return {
      sendInput(data: string | Uint8Array) {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (data instanceof Uint8Array) {
          ws.send(data);
        } else {
          ws.send(encoder.encode(data));
        }
      },
      sendResize(nextCols: number, nextRows: number) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: nextCols, rows: nextRows }));
        }
      },
      close() {
        ws.close();
      },
      onOutput(listener) {
        outListeners.add(listener);
        return () => outListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      onOpen(listener) {
        openListeners.add(listener);
        if (ws.readyState === WebSocket.OPEN) {
          listener();
        }
        return () => openListeners.delete(listener);
      },
      onExit(listener) {
        exitListeners.add(listener);
        return () => exitListeners.delete(listener);
      },
      onReady(listener) {
        readyListeners.add(listener);
        return () => readyListeners.delete(listener);
      },
    };
  }
}
