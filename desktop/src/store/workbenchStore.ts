import { create } from 'zustand';
import { getDesktopBridge } from '../api/bridge';
import {
  DaemonHttpError,
  HttpDaemonClient,
  normalizeSessionStatus,
  type DaemonClient,
} from '../api/client';
import { DEMO_SERVER_PROFILES, MockServerAdapter } from '../api/mockAdapter';
import { t, useI18nStore } from '../i18n';
import {
  buildOptimisticBatchReviewMarkdown,
  extractBatchReviewId,
  parseBatchReviewText,
} from '../review/batchReviewParser';
import type { ReplyTarget } from '../review/replyQuote';
import { useReviewStore } from '../review/reviewStore';
import type {
  AttachmentUploadRequest,
  CreateReminderRequest,
  DaemonState,
  EngineModelCatalog,
  FileContentResponse,
  InsightsResponse,
  LocalBootstrapState,
  MemoryBriefRequest,
  MemoryBriefResponse,
  MemoryListResponse,
  MemoryQueryParams,
  NativeNotificationPayload,
  ParseReminderRequest,
  ParseReminderResponse,
  ServerProfile,
  ServerRuntimeEntry,
  SessionCommandsResponse,
  SessionDialogAnswerRequest,
  SessionInspector,
  SessionStatus,
  SessionSummary,
  SessionTurnsResponse,
  SessionVoiceResponse,
  SimRunRequest,
  SimRunResponse,
  SpawnSessionRequest,
  TuiPromptDialog,
  TuiState,
  Turn,
  UploadedAttachment,
  VoiceSettingsPublic,
  VoiceSettingsUpdate,
  WorkerControlAction,
  WorkerStep,
  WorkerSubtask,
  WsEventMessage,
} from '../types/protocol';
import {
  dialogNotificationSignature,
  getDialogNotificationDebounceMs,
  isAutoHandledWorkspaceTrustDialog,
} from '../utils/dialogNotifications';

export type GroupByMode = 'project' | 'status';
export type ViewTab = 'stream' | 'report' | 'diff';
export type TerminalMode = 'closed' | 'bottom' | 'split';
export type ThemeMode = 'dark' | 'light';
export type ThemePreference = 'dark' | 'light' | 'system';
export type SendShortcutMode = 'enter' | 'mod_enter';
export type MemoryInsightsTab = 'memory' | 'insights';
export type HelpModalTab = 'shortcuts' | 'guide' | 'about';
export type SettingsTab = 'appearance' | 'voice' | 'servers' | 'shortcuts' | 'about';

export const DEFAULT_VOICE_SETTINGS_PUBLIC: VoiceSettingsPublic = {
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

export interface BreadcrumbItem {
  serverId: string;
  sessionName: string;
}

export interface ToastMessage {
  id: number;
  message: string;
  kind: 'info' | 'success' | 'error';
}

export interface ShellTabItem {
  id: string;
  serverId: string;
  title: string;
  shellName: string;
  cwd: string;
  host: string;
  hostAlias: string;
  remote: boolean;
  alive: boolean;
  exitCode: number | null;
}

export interface PendingReplyEntry {
  sentAt: number;
  baselineAssistantTurnId: string | null;
  sawActiveTui: boolean;
}

export type PendingOutgoingStatus = 'sending' | 'queued';

export interface PendingOutgoingMessage {
  clientId: string;
  text: string;
  attachments: UploadedAttachment[];
  createdAt: number;
  status: PendingOutgoingStatus;
  reviewId?: string;
  baselineTurnIds?: string[];
  baselineTurnCount?: number;
}

interface PendingDialogNotificationEntry {
  timer: ReturnType<typeof setTimeout>;
  signature: string;
  serverId: string;
  sessionName: string;
}

let singleActiveClient: DaemonClient | null = null;
let singleActiveServerId = '';
let singleActiveWsUnsub: (() => void) | null = null;
let singleActiveConnectionGen = 0;
const pendingReplyTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingOutgoingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingDialogNotifTimers = new Map<string, PendingDialogNotificationEntry>();
const attachmentPreviewRegistry = new Map<string, string>();
let pendingOutgoingCounter = 0;
let lastPendingReplySentAt = 0;
let bootstrapBridgeUnsub: (() => void) | null = null;
let navigateBridgeUnsub: (() => void) | null = null;

export const OPTIMISTIC_TURN_PREFIX = 'optimistic-user-';
const OPTIMISTIC_TURN_TTL_MS = 20_000;
export const PENDING_REPLY_TTL_MS = 20_000;
export const PENDING_OUTGOING_STALE_MS = 120_000;
export const PENDING_OUTGOING_TIME_SKEW_MS = 5_000;
export const MAX_CACHED_SESSIONS = 6;

/**
 * Insert or update a key in a plain-object LRU cache (JS string keys preserve
 * insertion order: oldest first, most-recently-used last).
 * Evicts the oldest non-pinned keys once size exceeds `maxEntries`.
 */
export function upsertLruRecord<T>(
  cache: Record<string, T>,
  key: string,
  value: T,
  maxEntries = MAX_CACHED_SESSIONS,
  pinnedKey?: string,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const k of Object.keys(cache)) {
    if (k !== key) {
      next[k] = cache[k];
    }
  }
  next[key] = value;

  const cap = Math.max(1, maxEntries);
  const keys = Object.keys(next);
  if (keys.length > cap) {
    let remaining = keys.length;
    for (const k of keys) {
      if (remaining <= cap) break;
      if (k === key || (pinnedKey && k === pinnedKey)) continue;
      delete next[k];
      remaining -= 1;
    }
  }
  return next;
}

/**
 * Update an already-cached key in place without promoting a background session
 * ahead of recently viewed sessions, while still enforcing `maxEntries`.
 */
export function updateExistingLruRecord<T>(
  cache: Record<string, T>,
  key: string,
  value: T,
  maxEntries = MAX_CACHED_SESSIONS,
  pinnedKey?: string,
): Record<string, T> {
  if (!(key in cache)) return cache;
  const next: Record<string, T> = { ...cache, [key]: value };
  const cap = Math.max(1, maxEntries);
  const keys = Object.keys(next);
  if (keys.length > cap) {
    let remaining = keys.length;
    for (const k of keys) {
      if (remaining <= cap) break;
      if (k === key || (pinnedKey && k === pinnedKey)) continue;
      delete next[k];
      remaining -= 1;
    }
  }
  return next;
}

function touchLruRecord<T>(
  cache: Record<string, T>,
  key: string,
): Record<string, T> {
  if (!(key in cache)) return cache;
  const keys = Object.keys(cache);
  if (keys[keys.length - 1] === key) return cache;
  const next: Record<string, T> = {};
  for (const k of keys) {
    if (k !== key) next[k] = cache[k];
  }
  next[key] = cache[key];
  return next;
}

function omitServerPrefix<T>(
  cache: Record<string, T>,
  serverId: string,
): Record<string, T> {
  const prefix = `${serverId}::`;
  let changed = false;
  for (const k of Object.keys(cache)) {
    if (k.startsWith(prefix)) {
      changed = true;
      break;
    }
  }
  if (!changed) return cache;
  const next: Record<string, T> = {};
  for (const k of Object.keys(cache)) {
    if (!k.startsWith(prefix)) {
      next[k] = cache[k];
    }
  }
  return next;
}

function arePromptDialogsEqual(
  a: TuiPromptDialog | null | undefined,
  b: TuiPromptDialog | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  if (
    a.kind !== b.kind ||
    a.title !== b.title ||
    a.command_or_detail !== b.command_or_detail ||
    a.question_index !== b.question_index ||
    a.question_total !== b.question_total ||
    a.selected_index !== b.selected_index ||
    a.is_multi_select !== b.is_multi_select ||
    a.has_write_in !== b.has_write_in ||
    a.write_in_active !== b.write_in_active ||
    a.write_in_draft !== b.write_in_draft
  ) {
    return false;
  }
  const aOpts = a.options ?? [];
  const bOpts = b.options ?? [];
  if (aOpts.length !== bOpts.length) return false;
  for (let i = 0; i < aOpts.length; i += 1) {
    const ao = aOpts[i];
    const bo = bOpts[i];
    if (
      ao.label !== bo.label ||
      ao.description !== bo.description ||
      ao.recommended !== bo.recommended ||
      ao.selected !== bo.selected ||
      ao.checked !== bo.checked ||
      (ao.keys ?? []).join('\0') !== (bo.keys ?? []).join('\0')
    ) {
      return false;
    }
  }
  return true;
}

function areTuiStatesEqual(
  a: TuiState | undefined,
  b: TuiState | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return (
    a.status === b.status &&
    a.active_tool === b.active_tool &&
    a.spinner_text === b.spinner_text &&
    a.stream_tokens === b.stream_tokens &&
    arePromptDialogsEqual(a.prompt_dialog, b.prompt_dialog)
  );
}

function areWorkerChildrenEqual(
  a: SessionInspector['children'],
  b: SessionInspector['children'],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ac = a[i];
    const bc = b[i];
    if (
      ac.name !== bc.name ||
      ac.status !== bc.status ||
      ac.engine !== bc.engine ||
      ac.summary !== bc.summary ||
      ac.host !== bc.host ||
      ac.children_count !== bc.children_count
    ) {
      return false;
    }
  }
  return true;
}

function areJsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) {
    return a === b;
  }
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!areJsonValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i];
    if (!Object.prototype.hasOwnProperty.call(bObj, k)) return false;
    if (!areJsonValuesEqual(aObj[k], bObj[k])) return false;
  }
  return true;
}

/**
 * Reconcile an incoming `DaemonState` snapshot against the previous snapshot using structural
 * sharing and semantic equality (ignoring volatile `updated_at`). Returns the exact `prev`
 * reference when nothing substantive changed so Zustand skips notifying all subscribers.
 */
function reconcileDaemonState(
  prev: DaemonState | undefined,
  next: DaemonState,
): DaemonState {
  if (!prev) return next;
  if (prev === next) return prev;

  const prevByName = new Map(prev.sessions.map((s) => [s.name, s]));
  let sessionsChanged = prev.sessions.length !== next.sessions.length;
  const reconciledSessions = next.sessions.map((ns, idx) => {
    const ps = prevByName.get(ns.name);
    if (ps && areJsonValuesEqual(ps, ns)) {
      if (prev.sessions[idx] !== ps) {
        sessionsChanged = true;
      }
      return ps;
    }
    sessionsChanged = true;
    return ns;
  });

  const stripVolatileServer = (srv: DaemonState['server']) => {
    if (!srv) return srv;
    const { uptime_sec: _ignored, ...rest } = srv;
    return rest;
  };
  const serverSame = areJsonValuesEqual(
    stripVolatileServer(prev.server),
    stripVolatileServer(next.server),
  );
  const costSame = areJsonValuesEqual(prev.cost, next.cost);
  const costTodaySame = areJsonValuesEqual(prev.cost_today, next.cost_today);
  const remoteHostsSame = areJsonValuesEqual(prev.remote_hosts, next.remote_hosts);
  const decisionsSame = areJsonValuesEqual(prev.decisions, next.decisions);
  const todosSame = areJsonValuesEqual(prev.todos, next.todos);
  const remindersSame = areJsonValuesEqual(prev.reminders, next.reminders);

  if (
    !sessionsChanged &&
    serverSame &&
    costSame &&
    costTodaySame &&
    remoteHostsSame &&
    decisionsSame &&
    todosSame &&
    remindersSame
  ) {
    return prev;
  }

  return {
    ...next,
    server: serverSame ? prev.server : next.server,
    cost: costSame ? prev.cost : next.cost,
    cost_today: costTodaySame ? prev.cost_today : next.cost_today,
    remote_hosts: remoteHostsSame ? prev.remote_hosts : next.remote_hosts,
    sessions: sessionsChanged ? reconciledSessions : prev.sessions,
    decisions: decisionsSame ? prev.decisions : next.decisions,
    todos: todosSame ? prev.todos : next.todos,
    reminders: remindersSame ? prev.reminders : next.reminders,
  };
}

function clearPendingReplyTimer(key: string): void {
  const timer = pendingReplyTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingReplyTimers.delete(key);
  }
}

function clearPendingReplyTimersForServer(serverId: string): void {
  const prefix = `${serverId}::`;
  for (const key of Array.from(pendingReplyTimers.keys())) {
    if (key.startsWith(prefix)) {
      clearPendingReplyTimer(key);
    }
  }
}

export function clearAllPendingReplyTimers(): void {
  for (const timer of pendingReplyTimers.values()) {
    clearTimeout(timer);
  }
  pendingReplyTimers.clear();
}

export function getActivePendingReplyTimerCount(): number {
  return pendingReplyTimers.size;
}

function clearPendingOutgoingTimer(clientId: string): void {
  const timer = pendingOutgoingTimers.get(clientId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingOutgoingTimers.delete(clientId);
  }
}

function clearPendingOutgoingTimersForList(
  list: PendingOutgoingMessage[] | undefined,
): void {
  if (!list) return;
  for (const item of list) {
    clearPendingOutgoingTimer(item.clientId);
  }
}

export function clearAllPendingOutgoingTimers(): void {
  for (const timer of pendingOutgoingTimers.values()) {
    clearTimeout(timer);
  }
  pendingOutgoingTimers.clear();
}

export function getActivePendingOutgoingTimerCount(): number {
  return pendingOutgoingTimers.size;
}

function schedulePendingOutgoingStaleTimer(
  key: string,
  clientId: string,
  createdAt: number,
): void {
  clearPendingOutgoingTimer(clientId);
  const remainingMs = Math.max(0, PENDING_OUTGOING_STALE_MS - (Date.now() - createdAt));
  const timer = setTimeout(() => {
    pendingOutgoingTimers.delete(clientId);
    useWorkbenchStore.setState((s) => {
      const cur = s.pendingOutgoingBySession[key];
      if (!cur || !cur.some((item) => item.clientId === clientId)) {
        return s;
      }
      const nextMap = reconcilePendingOutgoingMap(
        s.pendingOutgoingBySession,
        key,
        s.turnsCache[key]?.turns ?? [],
        Date.now(),
      );
      if (nextMap === s.pendingOutgoingBySession) return s;
      return { pendingOutgoingBySession: nextMap };
    });
  }, remainingMs);
  pendingOutgoingTimers.set(clientId, timer);
}

function cancelPendingDialogNotification(key: string): void {
  const existing = pendingDialogNotifTimers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing.timer);
    pendingDialogNotifTimers.delete(key);
  }
}

function clearPendingDialogNotificationsForServer(serverId: string): void {
  const prefix = `${serverId}::`;
  for (const key of Array.from(pendingDialogNotifTimers.keys())) {
    if (key.startsWith(prefix)) {
      cancelPendingDialogNotification(key);
    }
  }
}

export function clearAllPendingDialogNotifications(): void {
  for (const entry of pendingDialogNotifTimers.values()) {
    clearTimeout(entry.timer);
  }
  pendingDialogNotifTimers.clear();
}

export function getActivePendingDialogNotificationCount(): number {
  return pendingDialogNotifTimers.size;
}

const NON_THINKING_SESSION_STATUSES = new Set([
  'done',
  'shelved',
  'exited',
  'closed',
  'archived',
  'failed',
  'error',
  'api_error',
  'blocked',
  'stuck',
  'waiting',
  'waiting_permission',
]);

const NON_THINKING_RAW_STATES = new Set([
  'DONE',
  'SHELVED',
  'EXITED',
  'CLOSED',
  'ARCHIVED',
  'FAILED',
  'ERROR',
  'API_ERROR',
  'BLOCKED',
  'STUCK',
  'WAITING',
  'NEED_DECISION',
  'WAITING_PERMISSION',
]);

const NON_THINKING_TUI_STATUSES = new Set([
  'waiting_permission',
  'error',
  'failed',
  'blocked',
  'done',
  'shelved',
  'exited',
]);

export const ACTIVE_TUI_THINKING_STATUSES = new Set([
  'thinking',
  'tool',
  'tool_running',
  'streaming',
  'running',
  'typing',
  'busy',
]);

export interface ThinkingBubbleInput {
  session?: SessionSummary | null;
  tuiState?: TuiState | null;
  turns?: Turn[];
  pendingReply?: boolean;
}

/**
 * Determine whether the animated "Thinking..." chat bubble should be displayed
 * at the bottom of the message stream for a session.
 *
 * Never shown when the session is idle/done/shelved/failed/blocked or waiting
 * on a permission/prompt dialog. Shown smoothly while the agent is actively
 * thinking/streaming/calling tools, or during the optimistic waiting window
 * right after the user sends a message before the reply arrives.
 */
export function shouldShowThinkingBubble(input: ThinkingBubbleInput): boolean {
  const { session, tuiState, turns, pendingReply } = input;

  if (tuiState?.prompt_dialog || session?.prompt_dialog || session?.pending_dialog) {
    return false;
  }

  const tuiStatus = String(tuiState?.status ?? '').trim().toLowerCase();
  if (tuiStatus && NON_THINKING_TUI_STATUSES.has(tuiStatus)) {
    return false;
  }

  const sessionStatus = String(session?.status ?? '').trim().toLowerCase();
  const rawState = String(session?.raw_state ?? '').trim().toUpperCase();
  if (
    NON_THINKING_SESSION_STATUSES.has(sessionStatus) ||
    NON_THINKING_RAW_STATES.has(rawState)
  ) {
    return false;
  }

  if (ACTIVE_TUI_THINKING_STATUSES.has(tuiStatus)) {
    return true;
  }

  if (pendingReply) {
    return true;
  }

  const tailTurn = turns && turns.length > 0 ? turns[turns.length - 1] : undefined;
  if (
    pendingReply === undefined &&
    tailTurn &&
    tailTurn.role === 'user' &&
    tailTurn.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX)
  ) {
    return true;
  }

  if (sessionStatus === 'running') {
    if (session?.has_pty === false) return true;
    if (!tuiStatus && session?.has_pty !== true) return true;
  }

  return false;
}

function getLastAssistantTurnId(turns: Turn[] | undefined): string | null {
  if (!turns || turns.length === 0) return null;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role === 'assistant') {
      return turns[i].turn_id;
    }
  }
  return null;
}

function hasRunningToolCall(turn: Turn | undefined): boolean {
  if (!turn || turn.role !== 'assistant') return false;
  return (turn.blocks ?? []).some(
    (b) =>
      b.type === 'tool_group' &&
      (b.tool_calls ?? []).some((tc) => tc.status === 'running'),
  );
}

function omitPendingReplyKey(
  map: Record<string, PendingReplyEntry>,
  key: string,
): Record<string, PendingReplyEntry> {
  clearPendingReplyTimer(key);
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

function reconcilePendingReplyAfterTurnsFetch(
  map: Record<string, PendingReplyEntry>,
  key: string,
  resp: SessionTurnsResponse,
): Record<string, PendingReplyEntry> {
  const pending = map[key];
  if (!pending) return map;

  const tuiStatus = String(resp.tui_state?.status ?? '').trim().toLowerCase();
  if (resp.tui_state?.prompt_dialog || NON_THINKING_TUI_STATUSES.has(tuiStatus)) {
    return omitPendingReplyKey(map, key);
  }
  if (ACTIVE_TUI_THINKING_STATUSES.has(tuiStatus)) {
    if (pending.sawActiveTui) return map;
    return {
      ...map,
      [key]: { ...pending, sawActiveTui: true },
    };
  }
  const latestAssistantId = getLastAssistantTurnId(resp.turns);
  const lastTurn = resp.turns.length > 0 ? resp.turns[resp.turns.length - 1] : undefined;
  const hasNewCompletedAssistantReply =
    Boolean(latestAssistantId && latestAssistantId !== pending.baselineAssistantTurnId) &&
    !hasRunningToolCall(lastTurn);
  if (hasNewCompletedAssistantReply || (tuiStatus === 'idle' && pending.sawActiveTui)) {
    return omitPendingReplyKey(map, key);
  }
  return map;
}

export function registerAttachmentPreview(filePath: string, dataUrl?: string): void {
  const p = String(filePath || '').trim();
  const url = String(dataUrl || '').trim();
  if (p && url) {
    attachmentPreviewRegistry.set(p, url);
  }
}

export function getCachedAttachmentPreview(filePath: string): string | undefined {
  return attachmentPreviewRegistry.get(String(filePath || '').trim());
}

function normalizeTurnCoreText(turn: Turn): string {
  const joined = (turn.blocks ?? [])
    .map((b) => b.raw_markdown || '')
    .join('\n')
    .replace(/\n*(?:附图：|\[Attachments\])\s*(?:\n[ \t]*[-*]\s+[^\n]+)+/gi, '')
    .replace(/\n*>\s*附件：[^\n]+/g, '');
  return joined.replace(/\s+/g, ' ').trim();
}

function getTurnRawText(turn: Turn): string {
  return (turn.blocks ?? [])
    .map((b) => b.raw_markdown || '')
    .filter(Boolean)
    .join('\n\n');
}

function parseTurnIsoTimestampMs(rawTimestamp?: string): number | null {
  const s = String(rawTimestamp || '').trim();
  if (!s || /^\d{1,2}:\d{2}(?::\d{2})?$/.test(s)) return null;
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Returns true when an outgoing composer payload is a pure single-line `/` slash control
 * command (e.g. `/compact`, `/clear`, `/model opus`) without attachments. File paths like
 * `/home/dev/file.py` contain `/` in the first token and return false so they still get
 * optimistic chat bubbles.
 */
export function isPureSlashControlCommand(
  text: string,
  attachments?: UploadedAttachment[],
): boolean {
  if (attachments && attachments.length > 0) return false;
  const clean = String(text || '').trim();
  if (!clean || !clean.startsWith('/') || /[\r\n]/.test(clean)) return false;
  return /^\/[a-z][a-z0-9_:-]*(?:$|\s)/i.test(clean);
}

/**
 * Normalize outgoing / incoming user turn text for reliable deduplication:
 * strips BatchReview protocol headers, `[Attachments]` / `附图：` footers, standalone
 * uploaded image paths, and blockquote `>` prefixes, then collapses whitespace.
 */
export function normalizeOutgoingComparisonText(raw: string): string {
  let text = String(raw || '').replace(/\r\n/g, '\n');
  text = text.replace(
    /^\s*\[(?:BatchReview\s+[^\]]+|curia\s+划词批注[^\]]*)\][^\n]*\n?/im,
    '',
  );
  text = text.replace(
    /\n*(?:附图[：:]|\[Attachments\]|\*\*附图\/附件\*\*[：:])\s*(?:\n[ \t]*[-*]\s+[^\n]+)+/gi,
    '',
  );
  text = text.replace(/\n*>\s*附件[：:][^\n]+/g, '');
  text = text.replace(
    /^\s*(?:[-*]\s+)?`?(?:\/|~\/)[^`\n]*\/(?:\.user_uploaded|attachments)\/[^`\n]+\.(?:png|jpe?g|webp|gif)`?\s*$/gim,
    '',
  );
  text = text.replace(/^[ \t]*>[ \t]?/gm, '');
  return text.replace(/\s+/g, ' ').trim();
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1;
  }
  return i;
}

function batchReviewContentMatches(pendingText: string, serverText: string): boolean {
  const pParsed = parseBatchReviewText(pendingText);
  const sParsed = parseBatchReviewText(serverText);
  if (!pParsed || !sParsed) return false;
  if (pParsed.items.length === 0 || sParsed.items.length === 0) return false;

  const isSpilledSummary = Boolean(sParsed.remainingCount && sParsed.remainingCount > 0);
  if (!isSpilledSummary && pParsed.items.length !== sParsed.items.length) {
    return false;
  }

  const compareCount = Math.min(pParsed.items.length, sParsed.items.length);
  for (let i = 0; i < compareCount; i += 1) {
    const pi = pParsed.items[i];
    const si = sParsed.items[i];
    const pComment = pi.comment.replace(/\s+/g, ' ').trim();
    const sComment = si.comment.replace(/\s+/g, ' ').trim();
    const pQuote = pi.quote.replace(/\s+/g, ' ').trim();
    const sQuote = si.quote.replace(/\s+/g, ' ').trim();

    const commentMatch =
      (!pComment && !sComment) ||
      (Boolean(pComment && sComment) &&
        (sComment === pComment ||
          sComment.includes(pComment) ||
          pComment.includes(sComment)));
    const quoteMatch =
      (!pQuote && !sQuote) ||
      (Boolean(pQuote && sQuote) &&
        (sQuote === pQuote || sQuote.includes(pQuote) || pQuote.includes(sQuote)));
    if (!commentMatch || !quoteMatch) {
      return false;
    }
  }
  return true;
}

function pendingMatchesServerTurnText(
  pending: PendingOutgoingMessage,
  serverRawText: string,
): boolean {
  if (batchReviewContentMatches(pending.text, serverRawText)) {
    return true;
  }
  const pNorm = normalizeOutgoingComparisonText(pending.text);
  const sNorm = normalizeOutgoingComparisonText(serverRawText);

  if (pNorm && sNorm) {
    if (sNorm === pNorm) return true;
    const minLen = Math.min(pNorm.length, sNorm.length);
    if (minLen >= 6 && (sNorm.includes(pNorm) || pNorm.includes(sNorm))) {
      return true;
    }
    if (minLen >= 16 && commonPrefixLength(pNorm, sNorm) / minLen >= 0.8) {
      return true;
    }
    return false;
  }

  if (!pNorm && pending.attachments.length > 0) {
    if (!sNorm) return true;
    for (const att of pending.attachments) {
      const needles = [att.remote_path, att.path, att.filename, att.id].filter(
        (v): v is string => Boolean(v && v.trim()),
      );
      if (needles.some((needle) => serverRawText.includes(needle))) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Reconcile optimistic `PendingOutgoingMessage` items against real server turns:
 * 1. Exact BatchReview `rev-...` ID match -> remove immediately.
 * 2. Normalized text / BatchReview structure / high prefix overlap with turn timestamp
 *    `>= createdAt - 5s` (and not a pre-existing baseline turn) -> remove immediately.
 * 3. Safety fallbacks for `'queued'` items:
 *    - Any newly arrived `user` turn created after `pending.createdAt - 5s` that already
 *      has a subsequent new `assistant` reply -> remove to avoid stale duplicates.
 *    - Stale timeout (>= 120s) once the session stream has progressed -> remove safely.
 */
export function reconcilePendingOutgoing(
  serverTurns: Turn[],
  pendingList: PendingOutgoingMessage[] | undefined,
  nowMs = Date.now(),
): PendingOutgoingMessage[] {
  if (!pendingList || pendingList.length === 0) {
    return pendingList ?? [];
  }

  const realTurns = serverTurns
    .filter((t) => !t.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX))
    .map((turn, idx) => {
      const rawText = getTurnRawText(turn);
      return {
        turn,
        idx,
        rawText,
        reviewId: extractBatchReviewId(rawText),
        isoTsMs: parseTurnIsoTimestampMs(turn.timestamp),
      };
    });

  const consumedServerIds = new Set<string>();
  const afterDirectMatch: PendingOutgoingMessage[] = [];

  for (const pending of pendingList) {
    const pendingReviewId = (
      pending.reviewId ||
      extractBatchReviewId(pending.text) ||
      ''
    ).toLowerCase();
    const baselineSet = pending.baselineTurnIds
      ? new Set(pending.baselineTurnIds)
      : null;

    const matched = realTurns.find((cand) => {
      if (cand.turn.role !== 'user') return false;
      if (consumedServerIds.has(cand.turn.turn_id)) return false;

      // 1. Exact BatchReview rev-... ID match (and explicit mismatch guard)
      if (pendingReviewId && cand.reviewId) {
        return cand.reviewId.toLowerCase() === pendingReviewId;
      }

      // Guard against falsely matching historical turns that already existed before send
      if (baselineSet && baselineSet.has(cand.turn.turn_id)) {
        return false;
      }
      if (
        cand.isoTsMs !== null &&
        cand.isoTsMs < pending.createdAt - PENDING_OUTGOING_TIME_SKEW_MS
      ) {
        return false;
      }

      // 2. Normalized text / BatchReview structure / prefix overlap match
      return pendingMatchesServerTurnText(pending, cand.rawText);
    });

    if (matched) {
      consumedServerIds.add(matched.turn.turn_id);
    } else {
      afterDirectMatch.push(pending);
    }
  }

  // 3. Safety fallbacks for queued entries
  const kept: PendingOutgoingMessage[] = [];
  let mutated = afterDirectMatch.length !== pendingList.length;
  for (const pending of afterDirectMatch) {
    if (pending.status !== 'queued') {
      kept.push(pending);
      continue;
    }

    const baselineSet = pending.baselineTurnIds
      ? new Set(pending.baselineTurnIds)
      : null;

    // Fallback A: new user turn created after pending.createdAt - 5s followed by a new assistant reply
    const fallbackUser = realTurns.find((cand) => {
      if (cand.turn.role !== 'user') return false;
      if (consumedServerIds.has(cand.turn.turn_id)) return false;
      if (baselineSet && baselineSet.has(cand.turn.turn_id)) return false;
      if (
        cand.isoTsMs !== null &&
        cand.isoTsMs < pending.createdAt - PENDING_OUTGOING_TIME_SKEW_MS
      ) {
        return false;
      }
      return realTurns.some(
        (later) =>
          later.idx > cand.idx &&
          later.turn.role === 'assistant' &&
          (!baselineSet || !baselineSet.has(later.turn.turn_id)),
      );
    });
    if (fallbackUser) {
      consumedServerIds.add(fallbackUser.turn.turn_id);
      mutated = true;
      continue;
    }

    // Fallback B: stale timeout (>= 120s) unconditionally cleans up queued entries so they never hang forever
    if (nowMs - pending.createdAt >= PENDING_OUTGOING_STALE_MS) {
      mutated = true;
      continue;
    }

    kept.push(pending);
  }

  // Propagate any server turn IDs consumed by reconciled earlier items into remaining
  // pending items' baselineTurnIds so consecutive identical sends (e.g. "继续" x2) or
  // queued follow-ups are never falsely reconciled against an already-consumed turn.
  if (consumedServerIds.size > 0 && kept.length > 0) {
    const consumedList = Array.from(consumedServerIds);
    const updatedKept = kept.map((item) => {
      const existing = item.baselineTurnIds ?? [];
      const existingSet = new Set(existing);
      const additions = consumedList.filter((id) => !existingSet.has(id));
      if (additions.length === 0) return item;
      mutated = true;
      return {
        ...item,
        baselineTurnIds: [...existing, ...additions],
      };
    });
    return mutated ? updatedKept : pendingList;
  }

  if (!mutated) {
    return pendingList;
  }
  return kept;
}

function reconcilePendingOutgoingMap(
  map: Record<string, PendingOutgoingMessage[]>,
  key: string,
  serverTurns: Turn[],
  nowMs = Date.now(),
): Record<string, PendingOutgoingMessage[]> {
  const cur = map[key];
  if (!cur || cur.length === 0) return map;
  const kept = reconcilePendingOutgoing(serverTurns, cur, nowMs);
  if (kept === cur) return map;
  const keptIds = new Set(kept.map((item) => item.clientId));
  for (const prevItem of cur) {
    if (!keptIds.has(prevItem.clientId)) {
      clearPendingOutgoingTimer(prevItem.clientId);
    }
  }
  const next = { ...map };
  if (kept.length === 0) {
    delete next[key];
  } else {
    next[key] = kept;
  }
  return next;
}

function omitPendingOutgoingKey(
  map: Record<string, PendingOutgoingMessage[]>,
  key: string,
): Record<string, PendingOutgoingMessage[]> {
  if (!(key in map)) return map;
  clearPendingOutgoingTimersForList(map[key]);
  const next = { ...map };
  delete next[key];
  return next;
}

function removePendingOutgoingItem(
  map: Record<string, PendingOutgoingMessage[]>,
  key: string,
  clientId: string,
): Record<string, PendingOutgoingMessage[]> {
  clearPendingOutgoingTimer(clientId);
  const cur = map[key];
  if (!cur || cur.length === 0) return map;
  const filtered = cur.filter((item) => item.clientId !== clientId);
  if (filtered.length === cur.length) return map;
  const next = { ...map };
  if (filtered.length === 0) {
    delete next[key];
  } else {
    next[key] = filtered;
  }
  return next;
}

export function reconcileOptimisticTurns(
  serverTurns: Turn[],
  prevTurns: Turn[],
  nowMs = Date.now(),
): Turn[] {
  const pendingOptimistic = prevTurns.filter((t) =>
    t.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX),
  );
  if (pendingOptimistic.length === 0) {
    return serverTurns;
  }
  const recentServerUsers = serverTurns
    .filter((t) => t.role === 'user' && !t.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX))
    .slice(-10);
  const consumedServerIds = new Set<string>();
  const keptOptimistic: Turn[] = [];

  for (const opt of pendingOptimistic) {
    const parts = opt.turn_id.split('-');
    const createdAtMs = Number.parseInt(parts[2] || '0', 10);
    if (createdAtMs > 0 && nowMs - createdAtMs > OPTIMISTIC_TURN_TTL_MS) {
      continue;
    }
    const optText = normalizeTurnCoreText(opt);
    const matched = recentServerUsers.find((st) => {
      if (consumedServerIds.has(st.turn_id)) return false;
      const stText = normalizeTurnCoreText(st);
      if (optText && stText && (stText === optText || stText.includes(optText))) {
        return true;
      }
      if (!optText && !stText) {
        const stTs = Date.parse(st.timestamp || '');
        if (!Number.isNaN(stTs) && createdAtMs > 0 && stTs >= createdAtMs - 3000) {
          return true;
        }
      }
      return false;
    });
    if (matched) {
      consumedServerIds.add(matched.turn_id);
    } else {
      keptOptimistic.push(opt);
    }
  }

  return keptOptimistic.length > 0 ? [...serverTurns, ...keptOptimistic] : serverTurns;
}

interface LiveModeSnapshot {
  savedProfiles: ServerProfile[];
  activeProfile: ServerProfile | null;
  activeServerId: string;
  activeSessionName: string;
}

let previousLiveSnapshot: LiveModeSnapshot | null = null;

export function getDaemonClient(serverId?: string): DaemonClient | undefined {
  if (!singleActiveClient) return undefined;
  if (serverId && serverId !== singleActiveServerId) return undefined;
  return singleActiveClient;
}

export function isRemoteServerProfile(profile?: ServerProfile | null): boolean {
  return Boolean(profile && (profile.kind === 'ssh' || profile.kind === 'direct_url'));
}

export const ACTIVE_SERVER_STORAGE_KEY = 'curia.desktop.active_server_id';

export function loadSavedActiveServerId(): string | null {
  try {
    const raw = (localStorage.getItem(ACTIVE_SERVER_STORAGE_KEY) || '').trim();
    if (raw && raw !== 'all') return raw;
  } catch {
    // ignore storage errors
  }
  return null;
}

export function saveActiveServerId(serverId: string | null): void {
  try {
    const clean = (serverId || '').trim();
    if (!clean || clean === 'all') {
      localStorage.removeItem(ACTIVE_SERVER_STORAGE_KEY);
    } else {
      localStorage.setItem(ACTIVE_SERVER_STORAGE_KEY, clean);
    }
  } catch {
    // ignore storage errors
  }
}

export function resolveStartupProfile(
  profiles: ServerProfile[],
  preferredId?: string | null,
): ServerProfile | null {
  if (profiles.length === 0) return null;
  const cleanPreferred = (preferredId || '').trim();
  if (cleanPreferred && cleanPreferred !== 'all') {
    const exact = profiles.find((p) => p.id === cleanPreferred);
    if (exact) return exact;
  }
  const autoLocal = profiles.find((p) => p.kind === 'local' && p.autoConnect !== false);
  if (autoLocal) return autoLocal;
  const autoAny = profiles.find((p) => p.autoConnect !== false);
  if (autoAny) return autoAny;
  return profiles[0] ?? null;
}

function upsertProfileList(
  profiles: ServerProfile[],
  profile: ServerProfile,
): ServerProfile[] {
  const idx = profiles.findIndex((p) => p.id === profile.id);
  if (idx >= 0) {
    const next = profiles.slice();
    next[idx] = profile;
    return next;
  }
  return [...profiles, profile];
}

export function sessionCacheKey(serverId: string, sessionName: string): string {
  return `${serverId}::${sessionName}`;
}

export function normalizeCatalogEngine(
  engine?: string,
): 'agy' | 'claude' | 'codex' | 'cursor' {
  const key = (engine || 'claude').trim().toLowerCase();
  if (key === 'agy') return 'agy';
  if (key === 'codex') return 'codex';
  if (key === 'cursor') return 'cursor';
  return 'claude';
}

export function modelCatalogCacheKey(serverId: string, engine?: string): string {
  return `${serverId}::${normalizeCatalogEngine(engine)}`;
}

export const SERVER_ALIASES_STORAGE_KEY = 'curia.desktop.server_aliases';
export const SEND_SHORTCUT_STORAGE_KEY = 'curia.desktop.send_shortcut';

export function loadServerAliases(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SERVER_ALIASES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim()) {
          result[k] = v.trim();
        }
      }
      return result;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

export function saveServerAliases(aliases: Record<string, string>): void {
  try {
    localStorage.setItem(SERVER_ALIASES_STORAGE_KEY, JSON.stringify(aliases));
  } catch {
    // ignore storage errors
  }
}

export function getDefaultServerName(profile: ServerProfile): string {
  if (profile.kind === 'local') {
    return 'Local Daemon';
  }
  if (profile.kind === 'demo') {
    const demo = DEMO_SERVER_PROFILES.find((p) => p.id === profile.id);
    if (demo) return demo.name;
  }
  if (profile.kind === 'ssh') {
    const sshLabel = profile.ssh?.alias?.trim() || profile.ssh?.hostName?.trim();
    if (sshLabel) return sshLabel;
  }
  if (profile.url?.trim()) {
    return profile.url.trim();
  }
  return profile.id;
}

export function applyServerAlias(
  profile: ServerProfile,
  aliases?: Record<string, string>,
): ServerProfile {
  const map = aliases ?? loadServerAliases();
  const alias = map[profile.id]?.trim();
  if (alias && alias !== profile.name) {
    return { ...profile, name: alias };
  }
  return profile;
}

export function formatShortServerName(name?: string): string {
  const clean = (name || '').trim();
  if (!clean) return '';
  return clean.replace(/\s*\([^)]*\)\s*$/, '').trim() || clean;
}

function detectSystemTheme(): ThemeMode {
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: light)').matches
    ) {
      return 'light';
    }
  } catch {
    // ignore
  }
  return 'dark';
}

function getInitialThemePreference(): ThemePreference {
  try {
    const saved = localStorage.getItem('curia.desktop.theme');
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    // ignore
  }
  return 'system';
}

function resolveTheme(pref: ThemePreference): ThemeMode {
  return pref === 'system' ? detectSystemTheme() : pref;
}

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    if (v === 'true') return true;
    if (v === 'false') return false;
  } catch {
    // ignore
  }
  return fallback;
}

function writePref(key: string, val: string): void {
  try {
    localStorage.setItem(key, val);
  } catch {
    // ignore
  }
}

function getInitialPreferredTerminalMode(): 'bottom' | 'split' {
  try {
    const saved = localStorage.getItem('curia.desktop.terminal_pref');
    if (saved === 'split' || saved === 'bottom') return saved;
  } catch {
    // ignore
  }
  return 'bottom';
}

export function getInitialSendShortcut(): SendShortcutMode {
  try {
    const saved = localStorage.getItem(SEND_SHORTCUT_STORAGE_KEY);
    if (saved === 'mod_enter' || saved === 'enter') return saved;
  } catch {
    // ignore
  }
  return 'enter';
}

interface WorkbenchState {
  mode: 'demo' | 'live';
  /** Saved connection profiles (local daemon, remote SSH hosts, direct URLs). */
  savedProfiles: ServerProfile[];
  /** Runtime entry map containing at most the single active secretary connection. */
  servers: Record<string, ServerRuntimeEntry>;
  /** At most 1 active server ID (kept as array for selector compatibility). */
  serverOrder: string[];
  /** ID of the single active server (or '' when disconnected). Never 'all'. */
  activeServerId: string;
  /** Mirrors activeServerId for the currently active connection. */
  selectedServerId: string;
  activeSessionName: string;
  navStack: BreadcrumbItem[];
  groupBy: GroupByMode;
  viewTab: ViewTab;
  selectedReportPath: string | null;
  terminalMode: TerminalMode;
  preferredTerminalMode: 'bottom' | 'split';
  shellDrawerOpen: boolean;
  shellDrawerMaximized: boolean;
  shellTabs: ShellTabItem[];
  activeShellTabId: string | null;
  creatingShell: boolean;
  sendShortcut: SendShortcutMode;
  theme: ThemeMode;
  themePreference: ThemePreference;
  outlineOpen: boolean;
  leftSidebarOpen: boolean;
  rightInspectorOpen: boolean;
  focusOnly: boolean;
  memoryInsightsOpen: boolean;
  memoryInsightsTab: MemoryInsightsTab;
  simModalOpen: boolean;
  commandPaletteOpen: boolean;
  addServerModalOpen: boolean;
  spawnModalOpen: boolean;
  modelPickerOpen: boolean;
  settingsModalOpen: boolean;
  settingsTab: SettingsTab;
  helpModalOpen: boolean;
  helpModalTab: HelpModalTab;
  turnsCache: Record<string, SessionTurnsResponse>;
  pendingReplyBySession: Record<string, PendingReplyEntry>;
  pendingOutgoingBySession: Record<string, PendingOutgoingMessage[]>;
  replyTargetBySession: Record<string, ReplyTarget>;
  composerFocusNonce: number;
  inspectorCache: Record<string, SessionInspector>;
  fileCache: Record<string, FileContentResponse>;
  modelsCatalogCache: Record<string, EngineModelCatalog>;
  commandsCache: Record<string, SessionCommandsResponse>;
  voiceSettings: VoiceSettingsPublic;
  voiceActiveBySession: Record<string, boolean>;
  loadingModels: boolean;
  loadingSession: boolean;
  localBootstrap: LocalBootstrapState | null;
  toast: ToastMessage | null;

  bootstrap: (opts?: { forceDemo?: boolean }) => Promise<void>;
  retryLocalBootstrap: () => Promise<boolean>;
  enterDemoMode: () => Promise<void>;
  exitDemoMode: () => Promise<boolean>;
  toggleDemoMode: () => Promise<void>;
  addAndConnectServer: (profile: ServerProfile) => Promise<void>;
  switchServer: (
    profileOrId: string | ServerProfile,
    opts?: { skipAutoBootstrap?: boolean },
  ) => Promise<void>;
  disconnectActiveServer: () => Promise<void>;
  renameServer: (serverId: string, nextName: string) => Promise<void>;
  removeServer: (serverId: string) => Promise<void>;
  selectServer: (serverId: string) => void;
  selectSession: (
    serverId: string,
    sessionName: string,
    opts?: { resetBreadcrumbs?: boolean },
  ) => Promise<void>;
  diveIntoWorker: (serverId: string, workerName: string) => Promise<void>;
  popBreadcrumb: () => Promise<boolean>;
  jumpBreadcrumb: (index: number) => Promise<void>;
  setGroupBy: (mode: GroupByMode) => void;
  setViewTab: (tab: ViewTab) => void;
  selectReport: (filePath: string) => Promise<void>;
  setTerminalMode: (mode: TerminalMode) => void;
  setPreferredTerminalMode: (mode: 'bottom' | 'split') => void;
  setSendShortcut: (mode: SendShortcutMode) => void;
  toggleTerminalDrawer: () => void;
  setShellDrawerOpen: (open: boolean) => void;
  setShellDrawerMaximized: (maximized: boolean) => void;
  toggleShellDrawerMaximized: () => void;
  toggleShellDrawer: () => Promise<void>;
  createShellTab: (opts?: {
    serverId?: string;
    cwd?: string;
    host?: string;
    title?: string;
    cols?: number;
    rows?: number;
  }) => Promise<ShellTabItem | null>;
  selectShellTab: (tabId: string) => void;
  closeShellTab: (tabId: string) => Promise<void>;
  markShellTabExited: (tabId: string, exitCode: number | null) => void;
  toggleTheme: () => void;
  setThemePreference: (pref: ThemePreference) => void;
  toggleOutline: () => void;
  setOutlineOpen: (open: boolean) => void;
  toggleLeftSidebar: () => void;
  setLeftSidebarOpen: (open: boolean) => void;
  toggleRightInspector: () => void;
  setRightInspectorOpen: (open: boolean) => void;
  toggleFocusOnly: () => void;
  setFocusOnly: (focusOnly: boolean) => void;
  openMemoryInsights: (tab?: MemoryInsightsTab) => void;
  setMemoryInsightsOpen: (open: boolean) => void;
  setMemoryInsightsTab: (tab: MemoryInsightsTab) => void;
  setSimModalOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setAddServerModalOpen: (open: boolean) => void;
  setSpawnModalOpen: (open: boolean) => void;
  setModelPickerOpen: (open: boolean) => void;
  openSettingsModal: (tab?: SettingsTab) => void;
  setSettingsModalOpen: (open: boolean) => void;
  closeAllOverlays: () => void;
  setSettingsTab: (tab: SettingsTab) => void;
  openHelpModal: (tab?: HelpModalTab) => void;
  setHelpModalOpen: (open: boolean) => void;
  setHelpModalTab: (tab: HelpModalTab) => void;
  refreshActiveServer: () => Promise<void>;
  refreshAllServers: () => Promise<void>;
  showToast: (message: string, kind?: ToastMessage['kind']) => void;
  clearToast: () => void;
  setReplyTarget: (
    serverId: string,
    sessionName: string,
    target: ReplyTarget | null,
  ) => void;
  clearReplyTarget: (serverId?: string, sessionName?: string) => void;
  requestComposerFocus: () => void;

  // Domain actions
  sendMessage: (
    text: string,
    attachments?: UploadedAttachment[],
    opts?: { force?: boolean },
  ) => Promise<void>;
  submitReview: (
    serverId?: string,
    sessionName?: string,
  ) => Promise<{
    ok: boolean;
    routed_to?: string;
    review_id?: string;
    formatted_text?: string;
    full_markdown?: string;
  }>;
  sendTuiAction: (keys: string[]) => Promise<void>;
  sendTuiActionForSession: (
    serverId: string,
    sessionName: string,
    keys: string[],
  ) => Promise<void>;
  answerDialog: (payload: SessionDialogAnswerRequest) => Promise<void>;
  answerDialogForSession: (
    serverId: string,
    sessionName: string,
    payload: SessionDialogAnswerRequest,
  ) => Promise<void>;
  controlSession: (
    action: WorkerControlAction,
    extra?: { model?: string; force?: boolean; note?: string },
  ) => Promise<void>;
  switchSessionModel: (model: string) => Promise<void>;
  fetchEngineModels: (
    serverId: string,
    engine?: string,
    opts?: { refresh?: boolean },
  ) => Promise<EngineModelCatalog | null>;
  fetchSessionCommands: (
    serverId: string,
    sessionName: string,
  ) => Promise<SessionCommandsResponse | null>;
  loadVoiceSettings: () => Promise<VoiceSettingsPublic>;
  updateVoiceSettings: (update: VoiceSettingsUpdate) => Promise<VoiceSettingsPublic>;
  toggleCliVoice: (opts?: {
    action?: 'start' | 'stop' | 'toggle' | 'mute';
    mode?: 'default' | 'dictate' | 'live';
    force?: boolean;
  }) => Promise<SessionVoiceResponse | null>;
  closeDoneWorkers: () => Promise<number>;
  spawnSession: (req: SpawnSessionRequest) => Promise<void>;
  decideQueueItem: (serverId: string, num: number, answer: string) => Promise<void>;
  completeNotice: (serverId: string, num: number) => Promise<void>;
  createReminder: (serverId: string, req: CreateReminderRequest) => Promise<void>;
  parseReminder: (
    serverId: string,
    req: ParseReminderRequest,
    opts?: { signal?: AbortSignal },
  ) => Promise<ParseReminderResponse>;
  cancelReminder: (serverId: string, rid: string) => Promise<void>;
  uploadAttachment: (req: AttachmentUploadRequest) => Promise<UploadedAttachment>;
  fetchMemory: (serverId: string, params?: MemoryQueryParams) => Promise<MemoryListResponse>;
  fetchMemoryBrief: (
    serverId: string,
    req: MemoryBriefRequest,
  ) => Promise<MemoryBriefResponse>;
  fetchInsights: (serverId: string) => Promise<InsightsResponse>;
  runSimulation: (serverId: string, req: SimRunRequest) => Promise<SimRunResponse>;
  handleWsEvent: (serverId: string, event: WsEventMessage) => void;
  refreshActiveSession: () => Promise<void>;
}

function cleanupActiveConnection(): number {
  singleActiveConnectionGen += 1;
  if (singleActiveWsUnsub) {
    try {
      singleActiveWsUnsub();
    } catch {
      // ignore
    }
    singleActiveWsUnsub = null;
  }
  singleActiveClient = null;
  singleActiveServerId = '';
  clearAllPendingReplyTimers();
  clearAllPendingOutgoingTimers();
  clearAllPendingDialogNotifications();
  return singleActiveConnectionGen;
}

const EMPTY_PER_SERVER_STATE = {
  navStack: [] as BreadcrumbItem[],
  viewTab: 'stream' as ViewTab,
  selectedReportPath: null as string | null,
  terminalMode: 'closed' as TerminalMode,
  shellDrawerOpen: false,
  shellDrawerMaximized: false,
  shellTabs: [] as ShellTabItem[],
  activeShellTabId: null as string | null,
  creatingShell: false,
  turnsCache: {} as Record<string, SessionTurnsResponse>,
  pendingReplyBySession: {} as Record<string, PendingReplyEntry>,
  pendingOutgoingBySession: {} as Record<string, PendingOutgoingMessage[]>,
  replyTargetBySession: {} as Record<string, ReplyTarget>,
  inspectorCache: {} as Record<string, SessionInspector>,
  fileCache: {} as Record<string, FileContentResponse>,
  modelsCatalogCache: {} as Record<string, EngineModelCatalog>,
  commandsCache: {} as Record<string, SessionCommandsResponse>,
  voiceActiveBySession: {} as Record<string, boolean>,
  loadingModels: false,
  loadingSession: false,
};

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  mode: 'demo',
  savedProfiles: [],
  servers: {},
  serverOrder: [],
  activeServerId: '',
  selectedServerId: '',
  activeSessionName: 'secretary',
  navStack: [],
  groupBy: 'project',
  viewTab: 'stream',
  selectedReportPath: null,
  terminalMode: 'closed',
  preferredTerminalMode: getInitialPreferredTerminalMode(),
  shellDrawerOpen: false,
  shellDrawerMaximized: false,
  shellTabs: [],
  activeShellTabId: null,
  creatingShell: false,
  sendShortcut: getInitialSendShortcut(),
  themePreference: getInitialThemePreference(),
  theme: resolveTheme(getInitialThemePreference()),
  outlineOpen: readBoolPref('curia.desktop.outline', true),
  leftSidebarOpen: readBoolPref('curia.desktop.left_sidebar', true),
  rightInspectorOpen: readBoolPref('curia.desktop.right_inspector', true),
  focusOnly: false,
  memoryInsightsOpen: false,
  memoryInsightsTab: 'memory',
  simModalOpen: false,
  commandPaletteOpen: false,
  addServerModalOpen: false,
  spawnModalOpen: false,
  modelPickerOpen: false,
  settingsModalOpen: false,
  settingsTab: 'appearance',
  helpModalOpen: false,
  helpModalTab: 'shortcuts',
  turnsCache: {},
  pendingReplyBySession: {},
  pendingOutgoingBySession: {},
  replyTargetBySession: {},
  composerFocusNonce: 0,
  inspectorCache: {},
  fileCache: {},
  modelsCatalogCache: {},
  commandsCache: {},
  voiceSettings: { ...DEFAULT_VOICE_SETTINGS_PUBLIC },
  voiceActiveBySession: {},
  loadingModels: false,
  loadingSession: false,
  localBootstrap: null,
  toast: null,

  showToast(message, kind = 'info') {
    const id = Date.now();
    set({ toast: { id, message, kind } });
    setTimeout(() => {
      if (get().toast?.id === id) {
        set({ toast: null });
      }
    }, 3600);
  },

  clearToast() {
    set({ toast: null });
  },

  setReplyTarget(serverId, sessionName, target) {
    if (!serverId || !sessionName) return;
    const key = sessionCacheKey(serverId, sessionName);
    set((state) => {
      if (!target) {
        if (!(key in state.replyTargetBySession)) return state;
        const next = { ...state.replyTargetBySession };
        delete next[key];
        return { replyTargetBySession: next };
      }
      return {
        replyTargetBySession: {
          ...state.replyTargetBySession,
          [key]: target,
        },
        composerFocusNonce: state.composerFocusNonce + 1,
      };
    });
  },

  clearReplyTarget(serverId, sessionName) {
    const sId = serverId ?? get().selectedServerId;
    const sName = sessionName ?? get().activeSessionName;
    if (!sId || !sName) return;
    const key = sessionCacheKey(sId, sName);
    set((state) => {
      if (!(key in state.replyTargetBySession)) return state;
      const next = { ...state.replyTargetBySession };
      delete next[key];
      return { replyTargetBySession: next };
    });
  },

  requestComposerFocus() {
    set((state) => ({ composerFocusNonce: state.composerFocusNonce + 1 }));
  },

  async bootstrap(opts) {
    void get().loadVoiceSettings();
    if (opts?.forceDemo) {
      set({ localBootstrap: null });
      await get().enterDemoMode();
      return;
    }

    const bridge = getDesktopBridge();
    navigateBridgeUnsub?.();
    navigateBridgeUnsub = bridge.onNavigate((payload) => {
      if (payload.serverId && payload.sessionName) {
        void get().selectSession(payload.serverId, payload.sessionName, {
          resetBreadcrumbs: true,
        });
      }
    });

    if (bridge.isElectron && typeof bridge.onBootstrapStateChange === 'function') {
      bootstrapBridgeUnsub?.();
      bootstrapBridgeUnsub = bridge.onBootstrapStateChange((bs) => {
        const cur = get();
        if (cur.mode === 'demo') return;
        const activeProf = cur.activeServerId
          ? cur.servers[cur.activeServerId]?.profile
          : undefined;
        if (activeProf && activeProf.kind !== 'local') return;
        set({ localBootstrap: bs });
      });
    }

    try {
      const aliases = loadServerAliases();
      const rawSaved = await bridge.listServers();
      const saved = (rawSaved ?? [])
        .filter((p) => p && typeof p.id === 'string' && p.kind !== 'demo')
        .map((p) => applyServerAlias(p, aliases));

      if (saved.length > 0) {
        set({ savedProfiles: saved });
      }

      if (bridge.isElectron) {
        let preferredId = loadSavedActiveServerId();
        if (!preferredId && typeof bridge.getActiveServerId === 'function') {
          try {
            const persistedId = await bridge.getActiveServerId();
            if (persistedId && persistedId !== 'all') {
              preferredId = persistedId;
            }
          } catch {
            // ignore IPC fallback error
          }
        }
        const initialTarget = resolveStartupProfile(saved, preferredId);
        const wantsLocalBootstrap =
          saved.length === 0 ||
          (initialTarget?.kind === 'local' && initialTarget.autoConnect !== false);

        let localBoot: LocalBootstrapState | null = null;
        if (wantsLocalBootstrap && typeof bridge.bootstrapLocal === 'function') {
          let initialBoot: LocalBootstrapState | null = null;
          if (typeof bridge.getBootstrapState === 'function') {
            try {
              const cur = await bridge.getBootstrapState();
              if (
                cur &&
                (cur.phase === 'checking' ||
                  cur.phase === 'starting_daemon' ||
                  cur.phase === 'starting_secretary')
              ) {
                initialBoot = cur;
              }
            } catch {
              // ignore state query error and fall back to checking
            }
          }
          set({
            mode: 'live',
            localBootstrap: initialBoot ?? {
              phase: 'checking',
              daemonRunning: false,
              secretaryRunning: false,
              daemonUrl: 'http://127.0.0.1:17830',
              daemonPort: 17830,
              token: '',
              updatedAt: Date.now(),
            },
          });
          localBoot = await bridge.bootstrapLocal();
          set({ localBootstrap: localBoot });
        }

        const localInfo = await bridge.detectLocalDaemon();
        const freshLocalUrl = localBoot?.daemonUrl || localInfo.url;
        const freshLocalToken = localBoot?.token || localInfo.token;

        const profiles: ServerProfile[] =
          saved.length > 0
            ? saved.map((p) =>
                p.kind === 'local'
                  ? {
                      ...p,
                      url: freshLocalUrl || p.url,
                      token: freshLocalToken || p.token,
                    }
                  : p,
              )
            : localBoot?.phase === 'ready' || localInfo.found
              ? [
                  applyServerAlias(
                    {
                      id: 'local',
                      name: 'Local Daemon',
                      kind: 'local' as const,
                      url: freshLocalUrl,
                      token: freshLocalToken,
                      color: '#22c55e',
                      autoConnect: true,
                    },
                    aliases,
                  ),
                ]
              : [];

        set({ savedProfiles: profiles });

        // Single active secretary invariant: connect ONLY the single resolved startup target
        const startupTarget = resolveStartupProfile(profiles, preferredId);

        if (startupTarget) {
          if (startupTarget.kind === 'local' && localBoot?.phase === 'error') {
            // Keep calm local bootstrap recovery panel visible (with Retry / Connection Settings / Demo)
            return;
          }

          try {
            await get().switchServer(startupTarget, {
              skipAutoBootstrap: wantsLocalBootstrap,
            });
            set({ localBootstrap: null });
            return;
          } catch {
            // If local bootstrap reported ready yet HTTP connect failed, show recovery panel
            if (startupTarget.kind === 'local' && localBoot && wantsLocalBootstrap) {
              set({
                mode: 'live',
                localBootstrap: {
                  phase: 'error',
                  daemonRunning: Boolean(localBoot?.daemonRunning),
                  secretaryRunning: Boolean(localBoot?.secretaryRunning),
                  daemonUrl: freshLocalUrl,
                  daemonPort: localBoot?.daemonPort || localInfo.port,
                  token: freshLocalToken,
                  error:
                    localBoot?.error ||
                    t('bootstrap.connectAfterReadyFailed'),
                  detail: localBoot?.detail,
                  updatedAt: Date.now(),
                },
              });
              return;
            }
            // Remote startup target failed to connect: stay in live mode showing clear error state
            // so the user can retry or switch connection in Settings -> Connection.
            return;
          }
        }

        // Local bootstrap failed on a fresh install with no saved profiles
        if (localBoot?.phase === 'error') {
          return;
        }
      }
    } catch (err) {
      if (bridge.isElectron) {
        const msg = err instanceof Error ? err.message : String(err);
        set({
          mode: 'live',
          localBootstrap: {
            phase: 'error',
            daemonRunning: false,
            secretaryRunning: false,
            daemonUrl: 'http://127.0.0.1:17830',
            daemonPort: 17830,
            token: '',
            error: msg,
            updatedAt: Date.now(),
          },
        });
        return;
      }
    }

    await get().enterDemoMode();
  },

  async retryLocalBootstrap() {
    const bridge = getDesktopBridge();
    if (!bridge.isElectron || typeof bridge.bootstrapLocal !== 'function') {
      return false;
    }

    set({
      mode: 'live',
      localBootstrap: {
        phase: 'checking',
        daemonRunning: false,
        secretaryRunning: false,
        daemonUrl: get().localBootstrap?.daemonUrl || 'http://127.0.0.1:17830',
        daemonPort: get().localBootstrap?.daemonPort || 17830,
        token: '',
        updatedAt: Date.now(),
      },
    });

    try {
      const bootRes = await bridge.bootstrapLocal();
      set({ localBootstrap: bootRes });
      if (bootRes.phase !== 'ready') {
        return false;
      }

      const saved = await bridge.listServers();
      const localInfo = await bridge.detectLocalDaemon();
      const freshUrl = bootRes.daemonUrl || localInfo.url;
      const freshToken = bootRes.token || localInfo.token;
      const existingLocal = saved.find((p) => p.kind === 'local');
      const localProfile: ServerProfile = existingLocal
        ? {
            ...existingLocal,
            url: freshUrl,
            token: freshToken,
          }
        : {
            id: 'local',
            name: 'Local Daemon',
            kind: 'local',
            url: freshUrl,
            token: freshToken,
            color: '#22c55e',
            autoConnect: true,
          };

      await get().switchServer(localProfile);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set((s) => ({
        localBootstrap: {
          phase: 'error',
          daemonRunning: Boolean(s.localBootstrap?.daemonRunning),
          secretaryRunning: Boolean(s.localBootstrap?.secretaryRunning),
          daemonUrl: s.localBootstrap?.daemonUrl || 'http://127.0.0.1:17830',
          daemonPort: s.localBootstrap?.daemonPort || 17830,
          token: s.localBootstrap?.token || '',
          error: msg,
          detail: s.localBootstrap?.detail,
          updatedAt: Date.now(),
        },
      }));
      return false;
    }
  },

  async enterDemoMode() {
    const prev = get();
    const prevActiveEntry = prev.activeServerId
      ? prev.servers[prev.activeServerId]
      : undefined;
    if (prev.mode === 'live' && (prevActiveEntry || prev.savedProfiles.length > 0)) {
      const activeProfile =
        prevActiveEntry?.profile && prevActiveEntry.profile.kind !== 'demo'
          ? prevActiveEntry.profile
          : prev.savedProfiles.find((p) => p.id === prev.activeServerId) ?? null;
      previousLiveSnapshot = {
        savedProfiles: prev.savedProfiles.filter((p) => p.kind !== 'demo'),
        activeProfile,
        activeServerId: prev.activeServerId,
        activeSessionName: prev.activeSessionName,
      };
    }

    const prevLiveServerId =
      prev.mode === 'live' && prevActiveEntry?.profile.kind !== 'demo'
        ? prev.activeServerId
        : '';

    const myGen = cleanupActiveConnection();
    if (prevLiveServerId) {
      void getDesktopBridge().disconnectServer(prevLiveServerId).catch(() => {});
    }

    const aliases = loadServerAliases();
    const rawDemo = DEMO_SERVER_PROFILES[0];
    const profile = applyServerAlias(rawDemo, aliases);
    const adapter = new MockServerAdapter(profile.id);
    const state = await adapter.getState();
    if (singleActiveConnectionGen !== myGen) {
      return;
    }

    singleActiveClient = adapter;
    singleActiveServerId = profile.id;
    singleActiveWsUnsub = adapter.subscribeEvents((ev) => {
      if (singleActiveConnectionGen !== myGen) return;
      get().handleWsEvent(profile.id, ev);
    });

    set({
      ...EMPTY_PER_SERVER_STATE,
      mode: 'demo',
      localBootstrap: null,
      servers: {
        [profile.id]: {
          profile,
          connectionStatus: 'connected',
          state,
        },
      },
      serverOrder: [profile.id],
      activeServerId: profile.id,
      selectedServerId: profile.id,
      activeSessionName: 'secretary',
      navStack: [{ serverId: profile.id, sessionName: 'secretary' }],
    });

    await get().selectSession(profile.id, 'secretary', { resetBreadcrumbs: true });
  },

  async exitDemoMode() {
    if (get().mode !== 'demo') return false;
    const bridge = getDesktopBridge();
    const snapshot = previousLiveSnapshot;
    const aliases = loadServerAliases();

    let profiles: ServerProfile[] = (
      snapshot?.savedProfiles?.length
        ? snapshot.savedProfiles
        : get().savedProfiles
    ).filter((p) => p.kind !== 'demo');

    if (profiles.length === 0) {
      try {
        const saved = await bridge.listServers();
        profiles = (saved ?? [])
          .filter((p) => p.kind !== 'demo')
          .map((p) => applyServerAlias(p, aliases));
      } catch {
        // ignore
      }
    }

    if (profiles.length === 0) {
      try {
        const localInfo = await bridge.detectLocalDaemon();
        if (localInfo?.found) {
          profiles = [
            applyServerAlias(
              {
                id: 'local',
                name: 'Local Daemon',
                kind: 'local',
                url: localInfo.url,
                token: localInfo.token,
                color: '#22c55e',
                autoConnect: true,
              },
              aliases,
            ),
          ];
        }
      } catch {
        // ignore
      }
    }

    const targetProfile =
      (snapshot?.activeProfile && snapshot.activeProfile.kind !== 'demo'
        ? applyServerAlias(snapshot.activeProfile, aliases)
        : null) ?? resolveStartupProfile(profiles, loadSavedActiveServerId());

    if (!targetProfile) {
      get().showToast(t('toast.exitDemoNoServer'), 'info');
      return false;
    }

    const mergedProfiles = upsertProfileList(profiles, targetProfile);
    set({ savedProfiles: mergedProfiles });

    const startGen = singleActiveConnectionGen;
    let openedConnection = false;
    try {
      const conn = await bridge.connectServer(targetProfile);
      if (conn.connected) {
        openedConnection = true;
      }
      if (singleActiveConnectionGen !== startGen) {
        if (openedConnection && singleActiveServerId !== targetProfile.id) {
          void bridge.disconnectServer(targetProfile.id).catch(() => {});
        }
        return false;
      }
      if (!conn.connected) {
        throw new Error(conn.error || 'Connection failed');
      }
      const client = new HttpDaemonClient({
        serverId: targetProfile.id,
        baseUrl: conn.localUrl,
        wsBaseUrl: conn.wsBaseUrl,
        token: conn.token,
      });
      const daemonState = await client.getState();
      if (singleActiveConnectionGen !== startGen) {
        if (openedConnection && singleActiveServerId !== targetProfile.id) {
          void bridge.disconnectServer(targetProfile.id).catch(() => {});
        }
        return false;
      }

      const myGen = cleanupActiveConnection();
      singleActiveClient = client;
      singleActiveServerId = targetProfile.id;
      singleActiveWsUnsub = client.subscribeEvents(
        (ev) => {
          if (singleActiveConnectionGen !== myGen) return;
          get().handleWsEvent(targetProfile.id, ev);
        },
        (connected) => {
          if (singleActiveConnectionGen !== myGen) return;
          if (!connected) {
            clearPendingDialogNotificationsForServer(targetProfile.id);
          }
          set((s) => {
            const cur = s.servers[targetProfile.id];
            if (!cur) return s;
            return {
              servers: {
                ...s.servers,
                [targetProfile.id]: {
                  ...cur,
                  connectionStatus: connected ? 'connected' : 'disconnected',
                },
              },
            };
          });
        },
      );

      const resolvedProfile: ServerProfile =
        targetProfile.kind === 'local'
          ? {
              ...targetProfile,
              url: conn.localUrl || targetProfile.url,
              token: conn.token || targetProfile.token,
            }
          : targetProfile;

      const targetSessions = daemonState.sessions ?? [];
      const targetSessionName =
        snapshot?.activeSessionName &&
        targetSessions.some((s) => s.name === snapshot.activeSessionName)
          ? snapshot.activeSessionName
          : targetSessions.find((s) => s.name === 'secretary')?.name ||
            targetSessions[0]?.name ||
            'secretary';

      saveActiveServerId(resolvedProfile.id);
      set({
        ...EMPTY_PER_SERVER_STATE,
        mode: 'live',
        localBootstrap: null,
        savedProfiles: upsertProfileList(mergedProfiles, resolvedProfile),
        servers: {
          [resolvedProfile.id]: {
            profile: resolvedProfile,
            connectionStatus: 'connected',
            localUrl: conn.localUrl,
            wsBaseUrl: conn.wsBaseUrl,
            token: conn.token,
            state: daemonState,
          },
        },
        serverOrder: [resolvedProfile.id],
        activeServerId: resolvedProfile.id,
        selectedServerId: resolvedProfile.id,
        activeSessionName: targetSessionName,
        navStack: [{ serverId: resolvedProfile.id, sessionName: targetSessionName }],
      });

      await get().selectSession(resolvedProfile.id, targetSessionName, {
        resetBreadcrumbs: true,
      });
      void useI18nStore.getState().hydrateFromDaemon(client);
      get().showToast(t('toast.exitDemoSuccess'), 'success');
      return true;
    } catch {
      if (openedConnection && singleActiveServerId !== targetProfile.id) {
        void bridge.disconnectServer(targetProfile.id).catch(() => {});
      }
      get().showToast(t('toast.exitDemoFailed'), 'error');
      return false;
    }
  },

  async toggleDemoMode() {
    if (get().mode === 'demo') {
      await get().exitDemoMode();
    } else {
      await get().enterDemoMode();
    }
  },

  async switchServer(profileOrId, opts) {
    const rawProfile =
      typeof profileOrId === 'string'
        ? get().savedProfiles.find((p) => p.id === profileOrId) ??
          get().servers[profileOrId]?.profile
        : profileOrId;

    if (!rawProfile) {
      return;
    }

    const profile = applyServerAlias(rawProfile);
    const bridge = getDesktopBridge();
    const prev = get();
    const prevActiveId = prev.activeServerId;
    const prevWasLive = prev.mode === 'live' && Boolean(prevActiveId);

    // Tear down any previous WebSocket, client, and timers immediately
    const myGen = cleanupActiveConnection();

    // Cleanly disconnect old server/SSH tunnel in Electron main process when changing targets
    if (prevWasLive && prevActiveId !== profile.id) {
      await bridge.disconnectServer(prevActiveId).catch(() => {});
    }

    if (profile.kind !== 'demo') {
      await bridge.saveServer(profile);
    }

    // Atomically reset all per-server caches, shells, nav stack, and active runtime map
    // so zero ghost workers/turns from the previous server can linger.
    set((state) => ({
      ...EMPTY_PER_SERVER_STATE,
      mode: profile.kind === 'demo' ? 'demo' : 'live',
      localBootstrap:
        profile.kind !== 'local'
          ? null
          : state.localBootstrap &&
              (state.localBootstrap.phase === 'error' ||
                state.localBootstrap.phase === 'ready')
            ? null
            : state.localBootstrap,
      savedProfiles:
        profile.kind === 'demo'
          ? state.savedProfiles
          : upsertProfileList(state.savedProfiles, profile),
      servers: {
        [profile.id]: {
          profile,
          connectionStatus: 'connecting',
        },
      },
      serverOrder: [profile.id],
      activeServerId: profile.id,
      selectedServerId: profile.id,
      activeSessionName: 'secretary',
    }));

    let connectProfile = profile;
    let openedConnection = false;
    let didAutoBootstrap = false;

    const runLocalAutoBootstrap = async (): Promise<ServerProfile> => {
      didAutoBootstrap = true;
      set({
        mode: 'live',
        localBootstrap: {
          phase: 'checking',
          daemonRunning: false,
          secretaryRunning: false,
          daemonUrl: connectProfile.url || 'http://127.0.0.1:17830',
          daemonPort: 17830,
          token: connectProfile.token || '',
          updatedAt: Date.now(),
        },
      });
      const bootRes = await bridge.bootstrapLocal!();
      if (singleActiveConnectionGen !== myGen) {
        throw new Error('Server switch was superseded');
      }
      set({ localBootstrap: bootRes });
      if (bootRes.phase !== 'ready') {
        throw new Error(bootRes.error || t('bootstrap.errorFallback'));
      }
      return {
        ...connectProfile,
        url: bootRes.daemonUrl || connectProfile.url,
        token: bootRes.token || connectProfile.token,
      };
    };

    try {
      const canAutoBootstrapLocal =
        profile.kind === 'local' &&
        bridge.isElectron &&
        typeof bridge.bootstrapLocal === 'function' &&
        !opts?.skipAutoBootstrap;

      if (profile.kind === 'local' && bridge.isElectron) {
        let localFound = false;
        try {
          const localInfo = await bridge.detectLocalDaemon();
          if (localInfo.found) {
            localFound = true;
            connectProfile = {
              ...profile,
              url: localInfo.url || profile.url,
              token: localInfo.token || profile.token,
            };
          }
        } catch {
          // fall back to profile URL/token or local auto-bootstrap
        }
        if (singleActiveConnectionGen !== myGen) {
          return;
        }
        if (!localFound && canAutoBootstrapLocal) {
          connectProfile = await runLocalAutoBootstrap();
        }
      }

      let conn = await bridge.connectServer(connectProfile);
      if (conn.connected) {
        openedConnection = true;
      }
      if (singleActiveConnectionGen !== myGen) {
        if (openedConnection && singleActiveServerId !== connectProfile.id) {
          void bridge.disconnectServer(connectProfile.id).catch(() => {});
        }
        return;
      }
      if (!conn.connected) {
        throw new Error(conn.error || 'Connection failed');
      }

      let client = new HttpDaemonClient({
        serverId: connectProfile.id,
        baseUrl: conn.localUrl,
        wsBaseUrl: conn.wsBaseUrl,
        token: conn.token,
      });

      let daemonState: DaemonState;
      try {
        daemonState = await client.getState();
      } catch (firstStateErr) {
        if (canAutoBootstrapLocal && !didAutoBootstrap) {
          connectProfile = await runLocalAutoBootstrap();
          conn = await bridge.connectServer(connectProfile);
          if (conn.connected) {
            openedConnection = true;
          }
          if (singleActiveConnectionGen !== myGen) {
            if (openedConnection && singleActiveServerId !== connectProfile.id) {
              void bridge.disconnectServer(connectProfile.id).catch(() => {});
            }
            return;
          }
          if (!conn.connected) {
            throw new Error(conn.error || 'Connection failed');
          }
          client = new HttpDaemonClient({
            serverId: connectProfile.id,
            baseUrl: conn.localUrl,
            wsBaseUrl: conn.wsBaseUrl,
            token: conn.token,
          });
          daemonState = await client.getState();
        } else {
          throw firstStateErr;
        }
      }

      if (singleActiveConnectionGen !== myGen) {
        if (openedConnection && singleActiveServerId !== connectProfile.id) {
          void bridge.disconnectServer(connectProfile.id).catch(() => {});
        }
        return;
      }

      singleActiveClient = client;
      singleActiveServerId = connectProfile.id;
      singleActiveWsUnsub = client.subscribeEvents(
        (ev) => {
          if (singleActiveConnectionGen !== myGen) return;
          get().handleWsEvent(connectProfile.id, ev);
        },
        (connected) => {
          if (singleActiveConnectionGen !== myGen) return;
          if (!connected) {
            clearPendingDialogNotificationsForServer(connectProfile.id);
          }
          set((s) => {
            const cur = s.servers[connectProfile.id];
            if (!cur) return s;
            return {
              servers: {
                ...s.servers,
                [connectProfile.id]: {
                  ...cur,
                  connectionStatus: connected ? 'connected' : 'disconnected',
                },
              },
            };
          });
        },
      );

      const resolvedProfile: ServerProfile =
        connectProfile.kind === 'local'
          ? {
              ...connectProfile,
              url: conn.localUrl || connectProfile.url,
              token: conn.token || connectProfile.token,
            }
          : connectProfile;

      if (resolvedProfile.kind !== 'demo') {
        saveActiveServerId(resolvedProfile.id);
      }

      set((state) => ({
        mode: 'live',
        localBootstrap:
          state.localBootstrap &&
          (state.localBootstrap.phase === 'error' ||
            state.localBootstrap.phase === 'ready')
            ? null
            : state.localBootstrap,
        savedProfiles:
          resolvedProfile.kind === 'demo'
            ? state.savedProfiles
            : upsertProfileList(state.savedProfiles, resolvedProfile),
        servers: {
          [resolvedProfile.id]: {
            profile: resolvedProfile,
            connectionStatus: 'connected',
            localUrl: conn.localUrl,
            wsBaseUrl: conn.wsBaseUrl,
            token: conn.token,
            state: daemonState,
          },
        },
        serverOrder: [resolvedProfile.id],
        activeServerId: resolvedProfile.id,
        selectedServerId: resolvedProfile.id,
      }));

      const defaultSess =
        daemonState.sessions.find((s) => s.name === 'secretary')?.name ||
        daemonState.sessions[0]?.name ||
        'secretary';
      await get().selectSession(resolvedProfile.id, defaultSess, {
        resetBreadcrumbs: true,
      });
      void useI18nStore.getState().hydrateFromDaemon(client);
      get().showToast(
        t('toast.serverConnected', { name: resolvedProfile.name }),
        'success',
      );
    } catch (err) {
      if (openedConnection && singleActiveServerId !== connectProfile.id) {
        void bridge.disconnectServer(connectProfile.id).catch(() => {});
      }
      if (singleActiveConnectionGen !== myGen) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      set({
        servers: {
          [profile.id]: {
            profile,
            connectionStatus: 'error',
            error: msg,
          },
        },
        serverOrder: [profile.id],
        activeServerId: profile.id,
        selectedServerId: profile.id,
      });
      get().showToast(
        t('toast.serverConnectFailed', { name: profile.name, error: msg }),
        'error',
      );
      throw err;
    }
  },

  async addAndConnectServer(rawProfile) {
    await get().switchServer(rawProfile);
  },

  async disconnectActiveServer() {
    const activeId = get().activeServerId;
    cleanupActiveConnection();
    if (activeId) {
      await getDesktopBridge().disconnectServer(activeId).catch(() => {});
    }
    set({
      ...EMPTY_PER_SERVER_STATE,
      servers: {},
      serverOrder: [],
      activeServerId: '',
      selectedServerId: '',
      activeSessionName: 'secretary',
    });
  },

  async renameServer(serverId, nextName) {
    const activeEntry = get().servers[serverId];
    const savedProfile = get().savedProfiles.find((p) => p.id === serverId);
    const targetProfile = activeEntry?.profile ?? savedProfile;
    if (!targetProfile) return;

    const trimmed = nextName.trim();
    const aliases = loadServerAliases();
    let resolvedName: string;
    let restoredDefault = false;

    if (!trimmed) {
      delete aliases[serverId];
      resolvedName = getDefaultServerName(targetProfile);
      restoredDefault = true;
    } else {
      aliases[serverId] = trimmed;
      resolvedName = trimmed;
    }

    saveServerAliases(aliases);

    const updatedProfile: ServerProfile = {
      ...targetProfile,
      name: resolvedName,
    };

    set((state) => {
      const cur = state.servers[serverId];
      return {
        savedProfiles: state.savedProfiles.map((p) =>
          p.id === serverId ? updatedProfile : p,
        ),
        ...(cur
          ? {
              servers: {
                ...state.servers,
                [serverId]: {
                  ...cur,
                  profile: updatedProfile,
                },
              },
            }
          : {}),
      };
    });

    if (previousLiveSnapshot) {
      previousLiveSnapshot = {
        ...previousLiveSnapshot,
        savedProfiles: previousLiveSnapshot.savedProfiles.map((p) =>
          p.id === serverId ? updatedProfile : p,
        ),
        activeProfile:
          previousLiveSnapshot.activeProfile?.id === serverId
            ? updatedProfile
            : previousLiveSnapshot.activeProfile,
      };
    }

    if (updatedProfile.kind !== 'demo') {
      try {
        await getDesktopBridge().saveServer(updatedProfile);
      } catch {
        // localStorage alias is already persisted; keep UI responsive
      }
    }

    get().showToast(
      restoredDefault
        ? t('toast.serverRenameRestored', { name: resolvedName })
        : t('toast.serverRenamed', { name: resolvedName }),
      'success',
    );
  },

  async removeServer(serverId) {
    const bridge = getDesktopBridge();
    const wasActive =
      get().activeServerId === serverId || get().selectedServerId === serverId;
    if (wasActive || singleActiveServerId === serverId) {
      cleanupActiveConnection();
    } else {
      clearPendingReplyTimersForServer(serverId);
      clearPendingDialogNotificationsForServer(serverId);
    }
    await bridge.disconnectServer(serverId);
    await bridge.removeServer(serverId);
    if (loadSavedActiveServerId() === serverId) {
      saveActiveServerId(null);
    }

    set((state) => {
      const nextSaved = state.savedProfiles.filter((p) => p.id !== serverId);
      if (!wasActive && !state.servers[serverId]) {
        return { savedProfiles: nextSaved };
      }
      const nextServers = { ...state.servers };
      delete nextServers[serverId];
      const nextOrder = state.serverOrder.filter((id) => id !== serverId);
      const prefix = `${serverId}::`;
      let nextPending = state.pendingReplyBySession;
      for (const k of Object.keys(state.pendingReplyBySession)) {
        if (k.startsWith(prefix)) {
          nextPending = omitPendingReplyKey(nextPending, k);
        }
      }
      let nextPendingOutgoing = state.pendingOutgoingBySession;
      for (const k of Object.keys(state.pendingOutgoingBySession)) {
        if (k.startsWith(prefix)) {
          nextPendingOutgoing = omitPendingOutgoingKey(nextPendingOutgoing, k);
        }
      }
      let nextReplyTargets = state.replyTargetBySession;
      for (const k of Object.keys(state.replyTargetBySession)) {
        if (k.startsWith(prefix)) {
          if (nextReplyTargets === state.replyTargetBySession) {
            nextReplyTargets = { ...state.replyTargetBySession };
          }
          delete nextReplyTargets[k];
        }
      }
      const nextActiveId = nextOrder[0] || '';
      return {
        savedProfiles: nextSaved,
        servers: nextServers,
        serverOrder: nextOrder,
        turnsCache: omitServerPrefix(state.turnsCache, serverId),
        inspectorCache: omitServerPrefix(state.inspectorCache, serverId),
        fileCache: omitServerPrefix(state.fileCache, serverId),
        modelsCatalogCache: omitServerPrefix(state.modelsCatalogCache, serverId),
        commandsCache: omitServerPrefix(state.commandsCache, serverId),
        pendingReplyBySession: nextPending,
        pendingOutgoingBySession: nextPendingOutgoing,
        replyTargetBySession: nextReplyTargets,
        ...(wasActive
          ? {
              navStack: [],
              shellTabs: [],
              activeShellTabId: null,
              shellDrawerOpen: false,
              terminalMode: 'closed' as TerminalMode,
              activeServerId: nextActiveId,
              selectedServerId: nextActiveId,
            }
          : {}),
      };
    });
  },

  selectServer(serverId) {
    if (!serverId || serverId === 'all') return;
    const state = get();
    if (
      state.activeServerId === serverId &&
      state.servers[serverId]?.connectionStatus === 'connected'
    ) {
      const firstSession =
        state.servers[serverId]?.state?.sessions.find((s) => s.name === 'secretary')
          ?.name || state.servers[serverId]?.state?.sessions[0]?.name;
      if (firstSession) {
        void get().selectSession(serverId, firstSession, { resetBreadcrumbs: true });
      }
      return;
    }
    void get().switchServer(serverId).catch(() => {});
  },

  async selectSession(serverId, sessionName, opts) {
    const client = getDaemonClient(serverId);
    const reqGen = singleActiveConnectionGen;
    const shouldReset = opts?.resetBreadcrumbs ?? true;

    const selectedKey = sessionCacheKey(serverId, sessionName);
    set((state) => ({
      selectedServerId: serverId,
      activeSessionName: sessionName,
      loadingSession: true,
      selectedReportPath: null,
      turnsCache: touchLruRecord(state.turnsCache, selectedKey),
      inspectorCache: touchLruRecord(state.inspectorCache, selectedKey),
      navStack: shouldReset
        ? [{ serverId, sessionName }]
        : state.navStack.length > 0
          ? state.navStack
          : [{ serverId, sessionName }],
    }));

    if (!client) {
      set({ loadingSession: false });
      return;
    }

    try {
      const [turns, inspector] = await Promise.all([
        client.getSessionTurns(sessionName),
        client.getSessionInspector(sessionName),
      ]);
      if (singleActiveConnectionGen !== reqGen) {
        return;
      }
      const key = sessionCacheKey(serverId, sessionName);
      const mergedInspector: SessionInspector = {
        ...inspector,
        steps:
          inspector.steps && inspector.steps.length > 0
            ? inspector.steps
            : turns.live_steps ?? [],
        subtasks:
          inspector.subtasks && inspector.subtasks.length > 0
            ? inspector.subtasks
            : turns.live_subtasks ?? [],
      };
      set((state) => {
        const activeKey = sessionCacheKey(
          state.selectedServerId,
          state.activeSessionName,
        );
        const prevTurns = state.turnsCache[key]?.turns ?? [];
        const mergedTurns = reconcileOptimisticTurns(turns.turns, prevTurns);
        const nextTurnsResp =
          mergedTurns === turns.turns ? turns : { ...turns, turns: mergedTurns };
        return {
          turnsCache: upsertLruRecord(
            state.turnsCache,
            key,
            nextTurnsResp,
            MAX_CACHED_SESSIONS,
            activeKey,
          ),
          pendingReplyBySession: reconcilePendingReplyAfterTurnsFetch(
            state.pendingReplyBySession,
            key,
            nextTurnsResp,
          ),
          pendingOutgoingBySession: reconcilePendingOutgoingMap(
            state.pendingOutgoingBySession,
            key,
            mergedTurns,
          ),
          inspectorCache: upsertLruRecord(
            state.inspectorCache,
            key,
            mergedInspector,
            MAX_CACHED_SESSIONS,
            activeKey,
          ),
          loadingSession: false,
        };
      });
      void useReviewStore.getState().hydrateFromServer(client, serverId, sessionName);
    } catch {
      if (singleActiveConnectionGen === reqGen) {
        set({ loadingSession: false });
      }
    }
  },

  async diveIntoWorker(serverId, workerName) {
    const state = get();
    const curTop = state.navStack[state.navStack.length - 1];
    const nextStack =
      curTop && curTop.serverId === serverId && curTop.sessionName === workerName
        ? state.navStack
        : [...state.navStack, { serverId, sessionName: workerName }];

    set({ navStack: nextStack, viewTab: 'stream' });
    await get().selectSession(serverId, workerName, { resetBreadcrumbs: false });
  },

  async popBreadcrumb() {
    const stack = get().navStack;
    if (stack.length <= 1) return false;
    const nextStack = stack.slice(0, -1);
    const target = nextStack[nextStack.length - 1];
    set({ navStack: nextStack });
    await get().selectSession(target.serverId, target.sessionName, {
      resetBreadcrumbs: false,
    });
    return true;
  },

  async jumpBreadcrumb(index) {
    const stack = get().navStack;
    if (index < 0 || index >= stack.length) return;
    const nextStack = stack.slice(0, index + 1);
    const target = nextStack[nextStack.length - 1];
    set({ navStack: nextStack });
    await get().selectSession(target.serverId, target.sessionName, {
      resetBreadcrumbs: false,
    });
  },

  setGroupBy(mode) {
    const normalized: GroupByMode = mode === 'status' ? 'status' : 'project';
    set({ groupBy: normalized });
  },

  setViewTab(tab) {
    set({ viewTab: tab });
    if (tab === 'report') {
      const { selectedServerId, activeSessionName, inspectorCache, selectedReportPath } =
        get();
      const insp = inspectorCache[sessionCacheKey(selectedServerId, activeSessionName)];
      if (!selectedReportPath && insp?.reports?.[0]?.path) {
        void get().selectReport(insp.reports[0].path);
      }
    }
  },

  async selectReport(filePath) {
    const { selectedServerId } = get();
    set({ selectedReportPath: filePath, viewTab: 'report' });
    const client = getDaemonClient(selectedServerId);
    if (!client) return;
    const reqGen = singleActiveConnectionGen;
    const cacheKey = `${selectedServerId}::${filePath}`;
    try {
      const content = await client.getFileContent(filePath);
      if (singleActiveConnectionGen !== reqGen) return;
      set((state) => ({
        fileCache: { ...state.fileCache, [cacheKey]: content },
      }));
    } catch (err) {
      if (singleActiveConnectionGen !== reqGen) return;
      get().showToast(
        t('toast.reportLoadFailed', {
          error: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    }
  },

  setTerminalMode(mode) {
    set({ terminalMode: mode });
  },

  setPreferredTerminalMode(mode) {
    writePref('curia.desktop.terminal_pref', mode);
    set((state) => ({
      preferredTerminalMode: mode,
      terminalMode: state.terminalMode === 'closed' ? 'closed' : mode,
    }));
  },

  setSendShortcut(mode) {
    writePref(SEND_SHORTCUT_STORAGE_KEY, mode);
    set({ sendShortcut: mode });
  },

  toggleTerminalDrawer() {
    set((state) => ({
      terminalMode:
        state.terminalMode === 'closed' ? state.preferredTerminalMode : 'closed',
    }));
  },

  setShellDrawerOpen(open) {
    set({ shellDrawerOpen: open });
  },

  setShellDrawerMaximized(maximized) {
    set({ shellDrawerMaximized: maximized });
  },

  toggleShellDrawerMaximized() {
    set((state) => ({ shellDrawerMaximized: !state.shellDrawerMaximized }));
  },

  async toggleShellDrawer() {
    const state = get();
    if (state.shellDrawerOpen) {
      set({ shellDrawerOpen: false });
      return;
    }
    set({ shellDrawerOpen: true });
    if (state.shellTabs.length === 0 && !state.creatingShell) {
      await get().createShellTab();
    }
  },

  async createShellTab(opts) {
    const state = get();
    const targetServerId =
      opts?.serverId || state.selectedServerId || state.serverOrder[0] || '';
    const client = targetServerId ? getDaemonClient(targetServerId) : undefined;
    if (!client || typeof client.createShell !== 'function') {
      get().showToast(t('toast.shellUnavailable'), 'error');
      return null;
    }

    const serverEntry = state.servers[targetServerId];
    const sessionMeta = serverEntry?.state?.sessions.find(
      (s) => s.name === state.activeSessionName,
    );
    const resolvedCwd =
      opts?.cwd !== undefined
        ? opts.cwd
        : sessionMeta?.dir || serverEntry?.state?.server.home || '';
    const resolvedHost =
      opts?.host !== undefined ? opts.host : sessionMeta?.host || '';

    const reqGen = singleActiveConnectionGen;
    set({ creatingShell: true });
    try {
      const resp = await client.createShell({
        cwd: resolvedCwd || undefined,
        host: resolvedHost || undefined,
        title: opts?.title,
        cols: opts?.cols ?? 120,
        rows: opts?.rows ?? 36,
      });
      const sh = resp.shell;
      if (singleActiveConnectionGen !== reqGen) {
        if (typeof client.deleteShell === 'function') {
          void client.deleteShell(sh.id).catch(() => {});
        }
        return null;
      }
      const tab: ShellTabItem = {
        id: sh.id,
        serverId: targetServerId,
        title: sh.title || sh.shell_name || sh.id,
        shellName: sh.shell_name || 'shell',
        cwd: sh.cwd || resolvedCwd,
        host: sh.host || resolvedHost,
        hostAlias: sh.host_alias || '',
        remote: Boolean(sh.remote || sh.host),
        alive: sh.alive !== false,
        exitCode: typeof sh.exit_code === 'number' ? sh.exit_code : null,
      };
      set((cur) => ({
        shellTabs: [...cur.shellTabs, tab],
        activeShellTabId: tab.id,
        shellDrawerOpen: true,
        creatingShell: false,
      }));
      return tab;
    } catch (err) {
      set({ creatingShell: false });
      get().showToast(
        t('toast.shellCreateFailed', {
          error: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
      return null;
    }
  },

  selectShellTab(tabId) {
    set((state) => {
      if (!state.shellTabs.some((tab) => tab.id === tabId)) return state;
      return {
        activeShellTabId: tabId,
        shellDrawerOpen: true,
      };
    });
  },

  async closeShellTab(tabId) {
    const state = get();
    const idx = state.shellTabs.findIndex((tab) => tab.id === tabId);
    if (idx === -1) return;
    const target = state.shellTabs[idx];
    const nextTabs = state.shellTabs.filter((tab) => tab.id !== tabId);
    let nextActive = state.activeShellTabId;
    if (state.activeShellTabId === tabId) {
      const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)] ?? null;
      nextActive = fallback ? fallback.id : null;
    }

    set({
      shellTabs: nextTabs,
      activeShellTabId: nextActive,
      ...(nextTabs.length === 0
        ? { shellDrawerOpen: false, shellDrawerMaximized: false }
        : {}),
    });

    const client = getDaemonClient(target.serverId);
    if (client && typeof client.deleteShell === 'function') {
      try {
        await client.deleteShell(tabId);
      } catch {
        // Ignore 404 or transient close errors when tab already terminated
      }
    }
  },

  markShellTabExited(tabId, exitCode) {
    set((state) => ({
      shellTabs: state.shellTabs.map((tab) =>
        tab.id === tabId ? { ...tab, alive: false, exitCode } : tab,
      ),
    }));
  },

  toggleTheme() {
    set((state) => {
      const next: ThemeMode = state.theme === 'dark' ? 'light' : 'dark';
      writePref('curia.desktop.theme', next);
      return { theme: next, themePreference: next };
    });
  },

  setThemePreference(pref) {
    writePref('curia.desktop.theme', pref);
    set({
      themePreference: pref,
      theme: resolveTheme(pref),
    });
  },

  toggleOutline() {
    set((state) => {
      const next = !state.outlineOpen;
      writePref('curia.desktop.outline', String(next));
      return { outlineOpen: next };
    });
  },

  setOutlineOpen(open) {
    writePref('curia.desktop.outline', String(open));
    set({ outlineOpen: open });
  },

  toggleLeftSidebar() {
    set((state) => {
      const next = !state.leftSidebarOpen;
      writePref('curia.desktop.left_sidebar', String(next));
      return { leftSidebarOpen: next };
    });
  },

  setLeftSidebarOpen(open) {
    writePref('curia.desktop.left_sidebar', String(open));
    set({ leftSidebarOpen: open });
  },

  toggleRightInspector() {
    set((state) => {
      const next = !state.rightInspectorOpen;
      writePref('curia.desktop.right_inspector', String(next));
      return { rightInspectorOpen: next };
    });
  },

  setRightInspectorOpen(open) {
    writePref('curia.desktop.right_inspector', String(open));
    set({ rightInspectorOpen: open });
  },

  toggleFocusOnly() {
    set((state) => ({ focusOnly: !state.focusOnly }));
  },

  setFocusOnly(focusOnly) {
    set({ focusOnly });
  },

  openMemoryInsights(tab = 'memory') {
    set({
      memoryInsightsOpen: true,
      memoryInsightsTab: tab,
      settingsModalOpen: false,
      commandPaletteOpen: false,
      addServerModalOpen: false,
      simModalOpen: false,
      modelPickerOpen: false,
    });
  },

  setMemoryInsightsOpen(open) {
    if (open) {
      set({
        memoryInsightsOpen: true,
        settingsModalOpen: false,
        commandPaletteOpen: false,
        addServerModalOpen: false,
        simModalOpen: false,
        modelPickerOpen: false,
      });
      return;
    }
    set({ memoryInsightsOpen: false });
  },

  setMemoryInsightsTab(tab) {
    set({ memoryInsightsTab: tab });
  },

  setSimModalOpen(open) {
    if (open) {
      set({
        simModalOpen: true,
        settingsModalOpen: false,
        memoryInsightsOpen: false,
        commandPaletteOpen: false,
        addServerModalOpen: false,
        modelPickerOpen: false,
      });
      return;
    }
    set({ simModalOpen: false });
  },

  setCommandPaletteOpen(open) {
    if (open) {
      set({
        commandPaletteOpen: true,
        settingsModalOpen: false,
        memoryInsightsOpen: false,
        addServerModalOpen: false,
        simModalOpen: false,
        modelPickerOpen: false,
      });
      return;
    }
    set({ commandPaletteOpen: false });
  },

  setAddServerModalOpen(open) {
    if (open) {
      set({
        addServerModalOpen: true,
        settingsModalOpen: false,
        memoryInsightsOpen: false,
        commandPaletteOpen: false,
        simModalOpen: false,
        modelPickerOpen: false,
      });
      return;
    }
    set({ addServerModalOpen: false });
  },

  setSpawnModalOpen(open) {
    set({ spawnModalOpen: open });
  },

  setModelPickerOpen(open) {
    if (open) {
      set({
        modelPickerOpen: true,
        settingsModalOpen: false,
        memoryInsightsOpen: false,
        commandPaletteOpen: false,
        addServerModalOpen: false,
        simModalOpen: false,
      });
      return;
    }
    set({ modelPickerOpen: false });
  },

  openSettingsModal(tab = 'appearance') {
    set({
      settingsModalOpen: true,
      settingsTab: tab,
      memoryInsightsOpen: false,
      commandPaletteOpen: false,
      addServerModalOpen: false,
      simModalOpen: false,
      modelPickerOpen: false,
    });
  },

  setSettingsModalOpen(open) {
    if (open) {
      set({
        settingsModalOpen: true,
        memoryInsightsOpen: false,
        commandPaletteOpen: false,
        addServerModalOpen: false,
        simModalOpen: false,
        modelPickerOpen: false,
      });
      return;
    }
    set({ settingsModalOpen: false });
  },

  closeAllOverlays() {
    set({
      settingsModalOpen: false,
      memoryInsightsOpen: false,
      commandPaletteOpen: false,
      addServerModalOpen: false,
      simModalOpen: false,
      modelPickerOpen: false,
    });
  },

  setSettingsTab(tab) {
    set({ settingsTab: tab });
  },

  openHelpModal(tab = 'shortcuts') {
    set({
      settingsModalOpen: true,
      settingsTab: tab === 'about' ? 'about' : 'shortcuts',
      memoryInsightsOpen: false,
      commandPaletteOpen: false,
      addServerModalOpen: false,
      simModalOpen: false,
      modelPickerOpen: false,
      helpModalOpen: false,
      helpModalTab: tab,
    });
  },

  setHelpModalOpen(open) {
    set({ helpModalOpen: open });
  },

  setHelpModalTab(tab) {
    set({ helpModalTab: tab });
  },

  async refreshActiveServer() {
    const sid = get().activeServerId || get().selectedServerId;
    if (sid) {
      const client = getDaemonClient(sid);
      if (client) {
        const fresh = await client.getState().catch(() => null);
        if (fresh) {
          set((s) => {
            const entry = s.servers[sid];
            if (!entry) return s;
            return {
              servers: {
                ...s.servers,
                [sid]: { ...entry, state: fresh },
              },
            };
          });
        }
      }
    }
    await get().refreshActiveSession();
    get().showToast(t('toast.refreshedAll'), 'info');
  },

  async refreshAllServers() {
    await get().refreshActiveServer();
  },

  async sendMessage(text, attachments, opts) {
    const targetServerId = get().selectedServerId;
    const targetSessionName = get().activeSessionName;
    const client = getDaemonClient(targetServerId);
    const cleanText = text.trim();
    const attList = attachments ?? [];
    if (!client || (!cleanText && attList.length === 0)) return;

    for (const att of attList) {
      if (att.preview_data_url) {
        if (att.path) registerAttachmentPreview(att.path, att.preview_data_url);
        if (att.remote_path) registerAttachmentPreview(att.remote_path, att.preview_data_url);
        if (att.id) registerAttachmentPreview(att.id, att.preview_data_url);
      }
    }

    const key = sessionCacheKey(targetServerId, targetSessionName);
    const existingTurnsBeforeSend = get().turnsCache[key]?.turns ?? [];
    const baselineAssistantTurnId = getLastAssistantTurnId(existingTurnsBeforeSend);
    const nowMs = Math.max(Date.now(), lastPendingReplySentAt + 1);
    lastPendingReplySentAt = nowMs;

    const isSlashCmd = isPureSlashControlCommand(cleanText, attList);
    let clientId: string | null = null;
    if (!isSlashCmd) {
      pendingOutgoingCounter += 1;
      clientId = `pending-out-${nowMs}-${pendingOutgoingCounter}`;
      const baselineTurnIds = existingTurnsBeforeSend
        .filter((t) => !t.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX))
        .map((t) => t.turn_id);
      const pendingEntry: PendingOutgoingMessage = {
        clientId,
        text: cleanText,
        attachments: attList,
        createdAt: nowMs,
        status: 'sending',
        reviewId: extractBatchReviewId(cleanText) ?? undefined,
        baselineTurnIds,
        baselineTurnCount: baselineTurnIds.length,
      };
      set((s) => ({
        pendingOutgoingBySession: {
          ...s.pendingOutgoingBySession,
          [key]: [...(s.pendingOutgoingBySession[key] ?? []), pendingEntry],
        },
      }));
    }

    const schedulePendingTimeout = () => {
      clearPendingReplyTimer(key);
      const timer = setTimeout(() => {
        pendingReplyTimers.delete(key);
        set((s) => {
          const cur = s.pendingReplyBySession[key];
          if (!cur || cur.sentAt !== nowMs) return s;
          return {
            pendingReplyBySession: omitPendingReplyKey(s.pendingReplyBySession, key),
          };
        });
      }, PENDING_REPLY_TTL_MS);
      pendingReplyTimers.set(key, timer);
    };

    // Enter optimistic pending-reply state immediately before network round-trip
    // (critical for remote SSH or synchronous DirectSecretary sends)
    if (!isSlashCmd) {
      set((s) => ({
        pendingReplyBySession: {
          ...s.pendingReplyBySession,
          [key]: {
            sentAt: nowMs,
            baselineAssistantTurnId,
            sawActiveTui: false,
          },
        },
      }));
      schedulePendingTimeout();
    }

    let sendRes: {
      ok: boolean;
      via?: string;
      delivery?: string;
      slash_command?: string;
      command?: string;
      attachments?: string[];
      reply?: string;
      reason?: string;
      error?: string;
    };
    try {
      sendRes = await client.sendMessage(targetSessionName, {
        text: cleanText,
        attachments: attList.length > 0 ? attList : undefined,
        force: opts?.force,
      });
    } catch (err) {
      set((s) => {
        const cur = s.pendingReplyBySession[key];
        const nextPendingReply =
          cur && cur.sentAt === nowMs
            ? omitPendingReplyKey(s.pendingReplyBySession, key)
            : s.pendingReplyBySession;
        const nextPendingOutgoing = clientId
          ? removePendingOutgoingItem(s.pendingOutgoingBySession, key, clientId)
          : s.pendingOutgoingBySession;
        return {
          pendingReplyBySession: nextPendingReply,
          pendingOutgoingBySession: nextPendingOutgoing,
        };
      });
      if (
        err instanceof DaemonHttpError &&
        err.status === 409 &&
        (err.reason === 'dialog_active' || /\bdialog_active\b/.test(err.body || err.message))
      ) {
        void get().refreshActiveSession();
      }
      throw err;
    }

    if (sendRes && sendRes.ok === false) {
      set((s) => {
        const cur = s.pendingReplyBySession[key];
        const nextPendingReply =
          cur && cur.sentAt === nowMs
            ? omitPendingReplyKey(s.pendingReplyBySession, key)
            : s.pendingReplyBySession;
        const nextPendingOutgoing = clientId
          ? removePendingOutgoingItem(s.pendingOutgoingBySession, key, clientId)
          : s.pendingOutgoingBySession;
        return {
          pendingReplyBySession: nextPendingReply,
          pendingOutgoingBySession: nextPendingOutgoing,
        };
      });
      if (sendRes.reason === 'dialog_active') {
        void get().refreshActiveSession();
        throw new DaemonHttpError(
          409,
          `/api/sessions/${encodeURIComponent(targetSessionName)}/send`,
          JSON.stringify(sendRes),
        );
      }
      if (sendRes.reason === 'user_draft_present') {
        throw new DaemonHttpError(
          409,
          `/api/sessions/${encodeURIComponent(targetSessionName)}/send`,
          JSON.stringify(sendRes),
        );
      }
      return;
    }

    if (sendRes?.delivery === 'tmux_slash' || sendRes?.delivery === 'model_control') {
      set((s) => {
        const cur = s.pendingReplyBySession[key];
        const nextPendingReply =
          cur && cur.sentAt === nowMs
            ? omitPendingReplyKey(s.pendingReplyBySession, key)
            : s.pendingReplyBySession;
        const nextPendingOutgoing = clientId
          ? removePendingOutgoingItem(s.pendingOutgoingBySession, key, clientId)
          : s.pendingOutgoingBySession;
        return {
          pendingReplyBySession: nextPendingReply,
          pendingOutgoingBySession: nextPendingOutgoing,
        };
      });
      const cmdLabel = sendRes.command || sendRes.slash_command || cleanText;
      get().showToast(t('composer.slashExecutedToast', { command: cmdLabel }), 'success');
      if (sendRes.delivery === 'model_control') {
        void client
          .getState()
          .then((fresh) => {
            set((s) => {
              const entry = s.servers[targetServerId];
              if (!entry) return s;
              return {
                servers: {
                  ...s.servers,
                  [targetServerId]: { ...entry, state: fresh },
                },
              };
            });
          })
          .catch(() => {});
      }
      setTimeout(() => {
        void get().refreshActiveSession();
      }, 450);
      return;
    }

    const resolvedFromServer = Array.isArray(sendRes?.attachments)
      ? sendRes.attachments.filter(Boolean)
      : [];
    resolvedFromServer.forEach((p, idx) => {
      const preview = attList[idx]?.preview_data_url;
      if (preview) registerAttachmentPreview(p, preview);
    });
    const updatedAttachments: UploadedAttachment[] =
      resolvedFromServer.length > 0
        ? attList.map((att, idx) =>
            resolvedFromServer[idx]
              ? { ...att, remote_path: resolvedFromServer[idx] }
              : att,
          )
        : attList;

    const latestAssistantAfterSend = getLastAssistantTurnId(
      get().turnsCache[key]?.turns,
    );
    const hasSyncReply =
      typeof sendRes?.reply === 'string' && sendRes.reply.trim().length > 0;
    const alreadyRepliedDuringSend =
      hasSyncReply ||
      Boolean(
        latestAssistantAfterSend &&
          latestAssistantAfterSend !== baselineAssistantTurnId,
      );

    set((s) => {
      const curPending = s.pendingReplyBySession[key];
      const nextPendingReplyBySession =
        alreadyRepliedDuringSend && curPending?.sentAt === nowMs
          ? omitPendingReplyKey(s.pendingReplyBySession, key)
          : s.pendingReplyBySession;

      let nextPendingOutgoingBySession = s.pendingOutgoingBySession;
      if (clientId && s.pendingOutgoingBySession[key]?.some((p) => p.clientId === clientId)) {
        const updatedList = s.pendingOutgoingBySession[key].map((p) =>
          p.clientId === clientId
            ? {
                ...p,
                status: 'queued' as const,
                attachments: updatedAttachments,
              }
            : p,
        );
        nextPendingOutgoingBySession = reconcilePendingOutgoingMap(
          {
            ...s.pendingOutgoingBySession,
            [key]: updatedList,
          },
          key,
          s.turnsCache[key]?.turns ?? [],
        );
      }

      return {
        pendingReplyBySession: nextPendingReplyBySession,
        pendingOutgoingBySession: nextPendingOutgoingBySession,
      };
    });

    if (clientId) {
      const queuedItem = get().pendingOutgoingBySession[key]?.find(
        (p) => p.clientId === clientId,
      );
      if (queuedItem) {
        schedulePendingOutgoingStaleTimer(key, clientId, queuedItem.createdAt);
      }
      setTimeout(() => {
        const activeClient = getDaemonClient(targetServerId);
        if (!activeClient || activeClient !== client) return;
        void activeClient
          .getSessionTurns(targetSessionName)
          .then((fresh) => {
            set((s) => {
              const activeKey = sessionCacheKey(
                s.selectedServerId,
                s.activeSessionName,
              );
              const prev = s.turnsCache[key]?.turns ?? [];
              const merged = reconcileOptimisticTurns(fresh.turns, prev);
              const nextTurnsResp =
                merged === fresh.turns ? fresh : { ...fresh, turns: merged };
              return {
                turnsCache: upsertLruRecord(
                  s.turnsCache,
                  key,
                  nextTurnsResp,
                  MAX_CACHED_SESSIONS,
                  activeKey,
                ),
                pendingReplyBySession: reconcilePendingReplyAfterTurnsFetch(
                  s.pendingReplyBySession,
                  key,
                  nextTurnsResp,
                ),
                pendingOutgoingBySession: reconcilePendingOutgoingMap(
                  s.pendingOutgoingBySession,
                  key,
                  merged,
                ),
              };
            });
          })
          .catch(() => {});
      }, 650);
    }
  },

  async submitReview(serverIdArg, sessionNameArg) {
    const targetServerId = serverIdArg ?? get().selectedServerId;
    const targetSessionName = sessionNameArg ?? get().activeSessionName;
    const client = getDaemonClient(targetServerId);
    const draft = useReviewStore.getState().getDraft(targetServerId, targetSessionName);
    if (!client || !draft || draft.items.length === 0) {
      return { ok: false };
    }

    const allAttachments: UploadedAttachment[] = [];
    for (const item of draft.items) {
      for (const att of item.attachments ?? []) {
        allAttachments.push(att);
        if (att.preview_data_url) {
          if (att.path) registerAttachmentPreview(att.path, att.preview_data_url);
          if (att.remote_path) registerAttachmentPreview(att.remote_path, att.preview_data_url);
          if (att.id) registerAttachmentPreview(att.id, att.preview_data_url);
        }
      }
    }

    const routedSession =
      draft.route_mode === 'via_secretary' ? 'secretary' : targetSessionName;
    const routedKey = sessionCacheKey(targetServerId, routedSession);
    const existingTurns = get().turnsCache[routedKey]?.turns ?? [];
    const baselineTurnIds = existingTurns
      .filter((t) => !t.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX))
      .map((t) => t.turn_id);
    const nowMs = Math.max(Date.now(), lastPendingReplySentAt + 1);
    lastPendingReplySentAt = nowMs;

    pendingOutgoingCounter += 1;
    const clientId = `pending-out-${nowMs}-${pendingOutgoingCounter}`;
    const optimisticMd = buildOptimisticBatchReviewMarkdown(draft, targetSessionName);
    const pendingEntry: PendingOutgoingMessage = {
      clientId,
      text: optimisticMd,
      attachments: allAttachments,
      createdAt: nowMs,
      status: 'sending',
      baselineTurnIds,
      baselineTurnCount: baselineTurnIds.length,
    };

    set((s) => ({
      pendingOutgoingBySession: {
        ...s.pendingOutgoingBySession,
        [routedKey]: [...(s.pendingOutgoingBySession[routedKey] ?? []), pendingEntry],
      },
    }));

    let res: {
      ok: boolean;
      routed_to?: string;
      review_id?: string;
      formatted_text?: string;
      full_markdown?: string;
    };
    try {
      res = await useReviewStore
        .getState()
        .submitDraft(client, targetServerId, targetSessionName);
    } catch (err) {
      set((s) => ({
        pendingOutgoingBySession: removePendingOutgoingItem(
          s.pendingOutgoingBySession,
          routedKey,
          clientId,
        ),
      }));
      throw err;
    }

    if (!res.ok) {
      set((s) => ({
        pendingOutgoingBySession: removePendingOutgoingItem(
          s.pendingOutgoingBySession,
          routedKey,
          clientId,
        ),
      }));
      return res;
    }

    const finalSession = res.routed_to || routedSession;
    const finalKey = sessionCacheKey(targetServerId, finalSession);
    const resolvedReviewId =
      res.review_id ||
      extractBatchReviewId(res.formatted_text || res.full_markdown || '') ||
      undefined;

    set((s) => {
      const sourceList = s.pendingOutgoingBySession[routedKey] ?? [];
      const found = sourceList.find((p) => p.clientId === clientId);
      if (!found) {
        // Already reconciled by a real turn arriving during the HTTP round-trip
        return s;
      }

      const updatedEntry: PendingOutgoingMessage = {
        ...found,
        status: 'queued',
        ...(resolvedReviewId ? { reviewId: resolvedReviewId } : {}),
      };

      let nextMap = s.pendingOutgoingBySession;
      if (finalKey === routedKey) {
        nextMap = {
          ...nextMap,
          [routedKey]: sourceList.map((p) =>
            p.clientId === clientId ? updatedEntry : p,
          ),
        };
      } else {
        nextMap = removePendingOutgoingItem(nextMap, routedKey, clientId);
        const destExisting = s.turnsCache[finalKey]?.turns ?? [];
        const destBaseline = destExisting
          .filter((t) => !t.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX))
          .map((t) => t.turn_id);
        nextMap = {
          ...nextMap,
          [finalKey]: [
            ...(nextMap[finalKey] ?? []),
            {
              ...updatedEntry,
              baselineTurnIds: destBaseline,
              baselineTurnCount: destBaseline.length,
            },
          ],
        };
      }

      nextMap = reconcilePendingOutgoingMap(
        nextMap,
        finalKey,
        s.turnsCache[finalKey]?.turns ?? [],
      );
      return { pendingOutgoingBySession: nextMap };
    });

    const queuedReviewItem = get().pendingOutgoingBySession[finalKey]?.find(
      (p) => p.clientId === clientId,
    );
    if (queuedReviewItem) {
      schedulePendingOutgoingStaleTimer(finalKey, clientId, queuedReviewItem.createdAt);
    }

    setTimeout(() => {
      const activeClient = getDaemonClient(targetServerId);
      if (!activeClient || activeClient !== client) return;
      void activeClient
        .getSessionTurns(finalSession)
        .then((fresh) => {
          set((s) => {
            const activeKey = sessionCacheKey(
              s.selectedServerId,
              s.activeSessionName,
            );
            const prev = s.turnsCache[finalKey]?.turns ?? [];
            const merged = reconcileOptimisticTurns(fresh.turns, prev);
            const nextTurnsResp =
              merged === fresh.turns ? fresh : { ...fresh, turns: merged };
            return {
              turnsCache: upsertLruRecord(
                s.turnsCache,
                finalKey,
                nextTurnsResp,
                MAX_CACHED_SESSIONS,
                activeKey,
              ),
              pendingReplyBySession: reconcilePendingReplyAfterTurnsFetch(
                s.pendingReplyBySession,
                finalKey,
                nextTurnsResp,
              ),
              pendingOutgoingBySession: reconcilePendingOutgoingMap(
                s.pendingOutgoingBySession,
                finalKey,
                merged,
              ),
            };
          });
        })
        .catch(() => {});
    }, 650);

    return res;
  },

  async sendTuiAction(keys) {
    const { selectedServerId, activeSessionName } = get();
    await get().sendTuiActionForSession(selectedServerId, activeSessionName, keys);
  },

  async sendTuiActionForSession(serverId, sessionName, keys) {
    const client = getDaemonClient(serverId);
    if (!client) return;
    try {
      const res = await client.sendTuiAction(sessionName, keys);
      if (res?.tui_state) {
        const key = sessionCacheKey(serverId, sessionName);
        const nextTui = res.tui_state;
        const effectiveDialog = nextTui.prompt_dialog ?? null;
        const curSess = get().servers[serverId]?.state?.sessions.find(
          (s) => s.name === sessionName,
        );
        const actionableDialog =
          effectiveDialog && !isAutoHandledWorkspaceTrustDialog(effectiveDialog, curSess)
            ? effectiveDialog
            : null;
        if (!actionableDialog) {
          cancelPendingDialogNotification(key);
        }
        set((s) => {
          const existing = s.turnsCache[key];
          const nextTurnsCache = existing
            ? {
                ...s.turnsCache,
                [key]: { ...existing, tui_state: nextTui },
              }
            : s.turnsCache;
          const entry = s.servers[serverId];
          let nextServers = s.servers;
          if (entry?.state) {
            nextServers = {
              ...s.servers,
              [serverId]: {
                ...entry,
                state: {
                  ...entry.state,
                  sessions: entry.state.sessions.map((sess) => {
                    if (sess.name !== sessionName) return sess;
                    const sessActionable =
                      effectiveDialog && !isAutoHandledWorkspaceTrustDialog(effectiveDialog, sess)
                        ? effectiveDialog
                        : null;
                    return {
                      ...sess,
                      pending_dialog: Boolean(sessActionable),
                      prompt_dialog: effectiveDialog,
                      ...(sessActionable
                        ? { needs_user: true }
                        : sess.status === 'waiting_permission'
                          ? { needs_user: false }
                          : {}),
                      status: sessActionable
                        ? ('waiting_permission' as const)
                        : sess.status === 'waiting_permission'
                          ? ('running' as const)
                          : sess.status,
                    };
                  }),
                },
              },
            };
          }
          return { turnsCache: nextTurnsCache, servers: nextServers };
        });
      }
      // Refresh state in case worker status or queue changed
      const fresh = await client.getState().catch(() => null);
      if (fresh) {
        set((s) => {
          const entry = s.servers[serverId];
          if (!entry) return s;
          return {
            servers: {
              ...s.servers,
              [serverId]: { ...entry, state: fresh },
            },
          };
        });
      }
      get().showToast(
        t('toast.tuiActionSent', { session: sessionName, keys: keys.join(' ') }),
        'success',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(t('toast.tuiActionFailed', { error: msg }), 'error');
      throw err;
    }
  },

  async answerDialog(payload) {
    const { selectedServerId, activeSessionName } = get();
    await get().answerDialogForSession(selectedServerId, activeSessionName, payload);
  },

  async answerDialogForSession(serverId, sessionName, payload) {
    const client = getDaemonClient(serverId);
    if (!client) return;
    try {
      let nextTui: TuiState | undefined;
      if (client.answerSessionDialog) {
        const res = await client.answerSessionDialog(sessionName, payload);
        nextTui = res?.tui_state;
      } else if (payload.keys && payload.keys.length > 0) {
        const res = await client.sendTuiAction(sessionName, payload.keys);
        nextTui = res?.tui_state;
      } else if (payload.action === 'skip' || payload.action === 'cancel') {
        const res = await client.sendTuiAction(sessionName, ['Escape']);
        nextTui = res?.tui_state;
      } else {
        throw new Error('Dialog endpoint unavailable on this client');
      }

      if (nextTui) {
        const key = sessionCacheKey(serverId, sessionName);
        const effectiveDialog = nextTui.prompt_dialog ?? null;
        const curSess = get().servers[serverId]?.state?.sessions.find(
          (s) => s.name === sessionName,
        );
        const actionableDialog =
          effectiveDialog && !isAutoHandledWorkspaceTrustDialog(effectiveDialog, curSess)
            ? effectiveDialog
            : null;
        if (!actionableDialog) {
          cancelPendingDialogNotification(key);
        }
        set((s) => {
          const existing = s.turnsCache[key];
          const nextTurnsCache = existing
            ? {
                ...s.turnsCache,
                [key]: { ...existing, tui_state: nextTui },
              }
            : s.turnsCache;
          const entry = s.servers[serverId];
          let nextServers = s.servers;
          if (entry?.state) {
            nextServers = {
              ...s.servers,
              [serverId]: {
                ...entry,
                state: {
                  ...entry.state,
                  sessions: entry.state.sessions.map((sess) => {
                    if (sess.name !== sessionName) return sess;
                    const sessActionable =
                      effectiveDialog && !isAutoHandledWorkspaceTrustDialog(effectiveDialog, sess)
                        ? effectiveDialog
                        : null;
                    return {
                      ...sess,
                      pending_dialog: Boolean(sessActionable),
                      prompt_dialog: effectiveDialog,
                      ...(sessActionable
                        ? { needs_user: true }
                        : sess.status === 'waiting_permission'
                          ? { needs_user: false }
                          : {}),
                      status: sessActionable
                        ? ('waiting_permission' as const)
                        : sess.status === 'waiting_permission'
                          ? ('running' as const)
                          : sess.status,
                    };
                  }),
                },
              },
            };
          }
          return { turnsCache: nextTurnsCache, servers: nextServers };
        });
      }

      const fresh = await client.getState().catch(() => null);
      if (fresh) {
        set((s) => {
          const entry = s.servers[serverId];
          if (!entry) return s;
          return {
            servers: {
              ...s.servers,
              [serverId]: { ...entry, state: fresh },
            },
          };
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(t('toast.tuiActionFailed', { error: msg }), 'error');
      throw err;
    }
  },

  async controlSession(action, extra) {
    const { selectedServerId, activeSessionName } = get();
    const client = getDaemonClient(selectedServerId);
    if (!client) return;
    await client.controlSession(activeSessionName, action, extra);
    if (action === 'interrupt' || action === 'shelve' || action === 'close') {
      const key = sessionCacheKey(selectedServerId, activeSessionName);
      set((s) => ({
        pendingReplyBySession: omitPendingReplyKey(s.pendingReplyBySession, key),
        ...(action === 'shelve' || action === 'close'
          ? {
              pendingOutgoingBySession: omitPendingOutgoingKey(
                s.pendingOutgoingBySession,
                key,
              ),
            }
          : {}),
      }));
    }
    get().showToast(t('toast.controlExecuted', { action }), 'info');
  },

  async switchSessionModel(model) {
    const cleanModel = model.trim();
    if (!cleanModel) return;
    const { selectedServerId, activeSessionName } = get();
    const client = getDaemonClient(selectedServerId);
    if (!client) return;
    try {
      const res = await client.controlSession(activeSessionName, 'model', {
        model: cleanModel,
      });
      if (!res.ok) {
        throw new Error(t('toast.modelSwitchNoEffect'));
      }
      const resolvedModel = (res.model || cleanModel).trim();
      const key = sessionCacheKey(selectedServerId, activeSessionName);
      set((s) => {
        const entry = s.servers[selectedServerId];
        const nextServers = entry?.state
          ? {
              ...s.servers,
              [selectedServerId]: {
                ...entry,
                state: {
                  ...entry.state,
                  sessions: entry.state.sessions.map((sess) =>
                    sess.name === activeSessionName
                      ? { ...sess, model: resolvedModel }
                      : sess,
                  ),
                },
              },
            }
          : s.servers;
        const existingTurns = s.turnsCache[key];
        const nextTurnsCache = existingTurns
          ? {
              ...s.turnsCache,
              [key]: { ...existingTurns, live_model: resolvedModel },
            }
          : s.turnsCache;
        return {
          servers: nextServers,
          turnsCache: nextTurnsCache,
        };
      });
      const fresh = await client.getState().catch(() => null);
      if (fresh) {
        set((s) => {
          const entry = s.servers[selectedServerId];
          if (!entry) return s;
          return {
            servers: {
              ...s.servers,
              [selectedServerId]: { ...entry, state: fresh },
            },
          };
        });
      }
      get().showToast(
        t('toast.modelSwitched', {
          session: activeSessionName,
          model: resolvedModel,
        }),
        'success',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(t('toast.modelSwitchFailed', { error: msg }), 'error');
      throw err;
    }
  },

  async fetchEngineModels(serverId, engine, opts) {
    if (!serverId) return null;
    const normEngine = normalizeCatalogEngine(engine);
    const cacheKey = modelCatalogCacheKey(serverId, normEngine);
    const cached = get().modelsCatalogCache[cacheKey];
    if (cached && !opts?.refresh) {
      return cached;
    }
    const client = getDaemonClient(serverId);
    if (!client || typeof client.getModels !== 'function') {
      return cached ?? null;
    }
    set({ loadingModels: true });
    try {
      const resp = await client.getModels({
        engine: normEngine,
        refresh: opts?.refresh,
      });
      const entry =
        resp.engines?.[normEngine] ??
        (Array.isArray(resp.models)
          ? {
              engine: normEngine,
              installed: Boolean(resp.installed),
              source: String(resp.source || 'api'),
              default_model: String(resp.default_model || 'default'),
              models: resp.models,
            }
          : null);
      if (entry) {
        set((s) => ({
          modelsCatalogCache: {
            ...s.modelsCatalogCache,
            [cacheKey]: entry,
          },
          loadingModels: false,
        }));
        return entry;
      }
      set({ loadingModels: false });
      return cached ?? null;
    } catch {
      set({ loadingModels: false });
      return cached ?? null;
    }
  },

  async fetchSessionCommands(serverId, sessionName) {
    const client = getDaemonClient(serverId);
    const key = sessionCacheKey(serverId, sessionName);
    if (!client || typeof client.getSessionCommands !== 'function') {
      return get().commandsCache[key] ?? null;
    }
    try {
      const resp = await client.getSessionCommands(sessionName);
      set((s) => ({
        commandsCache: {
          ...s.commandsCache,
          [key]: resp,
        },
        voiceActiveBySession: {
          ...s.voiceActiveBySession,
          [key]: Boolean(resp.voice_active),
        },
      }));
      return resp;
    } catch {
      return get().commandsCache[key] ?? null;
    }
  },

  async loadVoiceSettings() {
    const bridge = getDesktopBridge();
    if (typeof bridge.getVoiceSettings !== 'function') {
      return get().voiceSettings;
    }
    try {
      const loaded = await bridge.getVoiceSettings();
      if (loaded) {
        set({ voiceSettings: loaded });
        return loaded;
      }
    } catch {
      // ignore
    }
    return get().voiceSettings;
  },

  async updateVoiceSettings(update) {
    const bridge = getDesktopBridge();
    if (typeof bridge.saveVoiceSettings === 'function') {
      const saved = await bridge.saveVoiceSettings(update);
      set({ voiceSettings: saved });
      return saved;
    }
    const next: VoiceSettingsPublic = {
      ...get().voiceSettings,
      ...(typeof update.enabled === 'boolean' ? { enabled: update.enabled } : {}),
      ...(update.mode ? { mode: update.mode } : {}),
      ...(update.language ? { language: update.language } : {}),
      ...(update.localModel ? { localModel: update.localModel } : {}),
      ...(update.localEndpoint !== undefined ? { localEndpoint: update.localEndpoint } : {}),
      ...(update.localCommand !== undefined ? { localCommand: update.localCommand } : {}),
      ...(update.apiEndpoint ? { apiEndpoint: update.apiEndpoint } : {}),
      ...(update.apiModel ? { apiModel: update.apiModel } : {}),
    };
    set({ voiceSettings: next });
    return next;
  },

  async toggleCliVoice(opts) {
    const { selectedServerId, activeSessionName } = get();
    const client = getDaemonClient(selectedServerId);
    if (!client || typeof client.triggerSessionVoice !== 'function') {
      return null;
    }
    const key = sessionCacheKey(selectedServerId, activeSessionName);
    const res = await client.triggerSessionVoice(activeSessionName, opts);
    if (res && typeof res.active === 'boolean') {
      set((s) => ({
        voiceActiveBySession: {
          ...s.voiceActiveBySession,
          [key]: Boolean(res.active),
        },
      }));
    }
    return res;
  },

  async closeDoneWorkers() {
    const {
      servers,
      serverOrder,
      activeServerId,
      selectedServerId,
      activeSessionName,
      turnsCache,
    } = get();
    const targetSid =
      (activeServerId && activeServerId !== 'all' ? activeServerId : '') ||
      selectedServerId ||
      serverOrder[0] ||
      '';
    const visibleIds = targetSid ? [targetSid] : [];
    const targets: Array<{ serverId: string; sessionName: string }> = [];

    for (const sid of visibleIds) {
      const state = servers[sid]?.state;
      const sessions = state?.sessions ?? [];
      const decisions = state?.decisions ?? [];
      for (const sess of sessions) {
        if (
          isClosableDoneWorker(sess, sessions, {
            serverId: sid,
            turnsCache,
            decisions,
          })
        ) {
          targets.push({ serverId: sid, sessionName: sess.name });
        }
      }
    }

    if (targets.length === 0) {
      get().showToast(t('toast.closeDoneNone'), 'info');
      return 0;
    }

    let closedCount = 0;
    const touchedServers = new Set<string>();
    await Promise.all(
      targets.map(async ({ serverId, sessionName }) => {
        const client = getDaemonClient(serverId);
        if (!client) return;
        try {
          await client.controlSession(sessionName, 'close');
          closedCount += 1;
          touchedServers.add(serverId);
          const closedKey = sessionCacheKey(serverId, sessionName);
          set((s) => ({
            pendingReplyBySession: omitPendingReplyKey(
              s.pendingReplyBySession,
              closedKey,
            ),
            pendingOutgoingBySession: omitPendingOutgoingKey(
              s.pendingOutgoingBySession,
              closedKey,
            ),
          }));
        } catch {
          // continue closing remaining done workers
        }
      }),
    );

    for (const sid of touchedServers) {
      const client = getDaemonClient(sid);
      if (!client) continue;
      const fresh = await client.getState().catch(() => null);
      if (fresh) {
        set((s) => {
          const entry = s.servers[sid];
          if (!entry) return s;
          return {
            servers: {
              ...s.servers,
              [sid]: { ...entry, state: fresh },
            },
          };
        });
      }
    }

    const activeWasClosed = targets.some(
      (t) => t.serverId === selectedServerId && t.sessionName === activeSessionName,
    );
    if (activeWasClosed && selectedServerId) {
      await get().selectSession(selectedServerId, 'secretary', { resetBreadcrumbs: true });
    }

    if (closedCount > 0) {
      get().showToast(t('toast.closeDoneSuccess', { count: closedCount }), 'success');
    } else {
      get().showToast(t('toast.closeDoneFailed'), 'error');
    }
    return closedCount;
  },

  async spawnSession(req) {
    const { selectedServerId } = get();
    const client = getDaemonClient(selectedServerId);
    if (!client) return;
    const res = await client.spawnSession(req);
    if (res.ok) {
      get().showToast(t('toast.spawnedWorker', { name: req.name }), 'success');
      if (res.session) {
        await get().diveIntoWorker(selectedServerId, res.session);
      }
    }
  },

  async decideQueueItem(serverId, num, answer) {
    const client = getDaemonClient(serverId);
    if (!client) return;
    try {
      await client.decideQueueItem(num, answer);
      get().showToast(t('toast.decisionSubmitted', { num }), 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(t('toast.decisionFailed', { num, error: msg }), 'error');
      throw err;
    }
  },

  async completeNotice(serverId, num) {
    const client = getDaemonClient(serverId);
    if (!client) return;
    try {
      await client.completeNotice(num);
      get().showToast(t('toast.todoCompleted', { num }), 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(t('toast.todoFailed', { num, error: msg }), 'error');
      throw err;
    }
  },

  async createReminder(serverId, req) {
    const client = getDaemonClient(serverId);
    if (!client) return;
    try {
      const res = await client.createReminder(req);
      const fresh = await client.getState();
      set((s) => {
        const entry = s.servers[serverId];
        if (!entry) return s;
        return {
          servers: {
            ...s.servers,
            [serverId]: { ...entry, state: fresh },
          },
        };
      });
      const idSuffix = res.id
        ? ` ${res.id}`
        : res.reminder?.id
          ? ` ${res.reminder.id}`
          : '';
      get().showToast(t('toast.reminderCreated', { idSuffix }), 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(t('toast.reminderCreateFailed', { error: msg }), 'error');
      throw err;
    }
  },

  async parseReminder(serverId, req, opts) {
    const client = getDaemonClient(serverId);
    if (!client || typeof client.parseReminder !== 'function') {
      return {
        ok: false,
        reason: t('inspector.reminderNoServerError'),
        error_code: 'client_unavailable',
      };
    }
    return client.parseReminder(req, opts);
  },

  async cancelReminder(serverId, rid) {
    const client = getDaemonClient(serverId);
    if (!client) return;
    try {
      await client.cancelReminder(rid);
      const fresh = await client.getState();
      set((s) => {
        const entry = s.servers[serverId];
        if (!entry) return s;
        return {
          servers: {
            ...s.servers,
            [serverId]: { ...entry, state: fresh },
          },
        };
      });
      get().showToast(t('toast.reminderCancelled', { id: rid }), 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(t('toast.reminderCancelFailed', { error: msg }), 'error');
      throw err;
    }
  },

  async uploadAttachment(req) {
    const { selectedServerId } = get();
    const client = getDaemonClient(selectedServerId);
    if (!client) {
      throw new Error(t('toast.noServerConnected'));
    }
    return client.uploadAttachment(req);
  },

  async fetchMemory(serverId, params) {
    const client = getDaemonClient(serverId);
    if (!client) {
      throw new Error(t('toast.noServerConnected'));
    }
    return client.getMemory(params);
  },

  async fetchMemoryBrief(serverId, req) {
    const client = getDaemonClient(serverId);
    if (!client) {
      throw new Error(t('toast.noServerConnected'));
    }
    return client.getMemoryBrief(req);
  },

  async fetchInsights(serverId) {
    const client = getDaemonClient(serverId);
    if (!client) {
      throw new Error(t('toast.noServerConnected'));
    }
    return client.getInsights();
  },

  async runSimulation(serverId, req) {
    const client = getDaemonClient(serverId);
    if (!client) {
      throw new Error(t('toast.noServerConnected'));
    }
    try {
      const res = await client.runSimulation(req);
      const fresh = await client.getState().catch(() => null);
      if (fresh) {
        set((s) => {
          const entry = s.servers[serverId];
          if (!entry) return s;
          return {
            servers: {
              ...s.servers,
              [serverId]: { ...entry, state: fresh },
            },
          };
        });
      }
      get().showToast(
        t('toast.simStarted', {
          session: res.session,
          engine: res.engine,
          scenario: res.scenario,
        }),
        'success',
      );
      if (res.session) {
        await get().diveIntoWorker(serverId, res.session);
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(t('toast.simFailed', { error: msg }), 'error');
      throw err;
    }
  },

  async refreshActiveSession() {
    const { selectedServerId, activeSessionName } = get();
    if (!selectedServerId || !activeSessionName) return;
    await get().selectSession(selectedServerId, activeSessionName, {
      resetBreadcrumbs: false,
    });
  },

  handleWsEvent(serverId, event) {
    // Ignore stale events from disconnected/non-active servers
    const live = get();
    if (
      live.activeServerId &&
      live.activeServerId !== 'all' &&
      live.activeServerId !== serverId &&
      !live.servers[serverId]
    ) {
      return;
    }
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const sessionName = event.session || String(payload.session || '');

    if (event.type === 'state.updated' && payload.state) {
      const rawNextState = payload.state as DaemonState;
      const nextState: DaemonState = Array.isArray(rawNextState.sessions)
        ? {
            ...rawNextState,
            sessions: rawNextState.sessions.map(normalizeSessionStatus),
          }
        : rawNextState;
      set((s) => {
        const entry = s.servers[serverId];
        if (!entry) return s;
        const reconciledState = reconcileDaemonState(entry.state, nextState);
        // Keep cached inspector children in sync when new delegated sub-workers appear/update
        let nextInspectorCache = s.inspectorCache;
        let nextPendingReplyBySession = s.pendingReplyBySession;
        const sessions = reconciledState.sessions ?? [];
        for (const sess of sessions) {
          const skey = sessionCacheKey(serverId, sess.name);
          const sessStatus = String(sess.status ?? '').trim().toLowerCase();
          const sessRaw = String(sess.raw_state ?? '').trim().toUpperCase();
          if (
            skey in nextPendingReplyBySession &&
            (sess.pending_dialog ||
              Boolean(sess.prompt_dialog) ||
              NON_THINKING_SESSION_STATUSES.has(sessStatus) ||
              NON_THINKING_RAW_STATES.has(sessRaw))
          ) {
            nextPendingReplyBySession = omitPendingReplyKey(
              nextPendingReplyBySession,
              skey,
            );
          }
          if (sess.role === 'secretary' || sess.name === 'secretary') continue;
          const ikey = skey;
          const existingInsp = s.inspectorCache[ikey];
          if (!existingInsp) continue;
          const derivedChildren = sessions
            .filter((cand) => cand.delegated_by === sess.name)
            .map((cand) => ({
              name: cand.name,
              status: cand.status,
              engine: cand.engine,
              summary: cand.summary,
              ...(cand.host ? { host: cand.host } : {}),
              ...(cand.children && cand.children.length > 0
                ? { children_count: cand.children.length }
                : {}),
            }));
          if (
            (derivedChildren.length > 0 || existingInsp.children.length > 0) &&
            !areWorkerChildrenEqual(existingInsp.children, derivedChildren)
          ) {
            if (nextInspectorCache === s.inspectorCache) {
              nextInspectorCache = { ...s.inspectorCache };
            }
            nextInspectorCache[ikey] = {
              ...existingInsp,
              children: derivedChildren,
            };
          }
        }
        if (
          reconciledState === entry.state &&
          nextInspectorCache === s.inspectorCache &&
          nextPendingReplyBySession === s.pendingReplyBySession
        ) {
          return s;
        }
        return {
          servers:
            reconciledState === entry.state
              ? s.servers
              : {
                  ...s.servers,
                  [serverId]: { ...entry, state: reconciledState },
                },
          inspectorCache: nextInspectorCache,
          pendingReplyBySession: nextPendingReplyBySession,
        };
      });
      // Cancel any debounced OS dialog notifications whose session or dialog disappeared
      const nextSessionsByName = new Map(
        (nextState.sessions ?? []).map((sess) => [sess.name, sess]),
      );
      const serverPrefix = `${serverId}::`;
      for (const [pendingKey, pendingEntry] of Array.from(pendingDialogNotifTimers.entries())) {
        if (!pendingKey.startsWith(serverPrefix)) continue;
        const sess = nextSessionsByName.get(pendingEntry.sessionName);
        if (!sess) {
          cancelPendingDialogNotification(pendingKey);
          continue;
        }
        const rawDlg = sess.prompt_dialog ?? null;
        const isAutoHandled = Boolean(rawDlg && isAutoHandledWorkspaceTrustDialog(rawDlg, sess));
        if (isAutoHandled || (!rawDlg && !sess.pending_dialog)) {
          cancelPendingDialogNotification(pendingKey);
        }
      }
      return;
    }

    if (event.type === 'inspector.updated' && sessionName) {
      const key = sessionCacheKey(serverId, sessionName);
      const nextSteps = Array.isArray(payload.steps)
        ? (payload.steps as WorkerStep[])
        : undefined;
      const nextSubtasks = Array.isArray(payload.subtasks)
        ? (payload.subtasks as WorkerSubtask[])
        : undefined;
      const nextChildren = Array.isArray(payload.children)
        ? (payload.children as SessionInspector['children'])
        : undefined;
      set((s) => {
        const activeKey = sessionCacheKey(s.selectedServerId, s.activeSessionName);
        const isActive = key === activeKey;
        const existingInCache = s.inspectorCache[key];
        // Do not allocate unbounded inspectorCache entries for unopened background sessions
        if (!existingInCache && !isActive) {
          return s;
        }
        const sessMeta = s.servers[serverId]?.state?.sessions.find(
          (sess) => sess.name === sessionName,
        );
        const existing: SessionInspector = existingInCache ?? {
          session: sessionName,
          worker_meta: {
            name: sessionName,
            role: sessMeta?.role ?? (sessionName === 'secretary' ? 'secretary' : 'worker'),
            engine: sessMeta?.engine,
            model: sessMeta?.model,
            dir: sessMeta?.dir,
            branch: sessMeta?.branch,
            host: sessMeta?.host,
            delegated_by: sessMeta?.delegated_by,
            discuss: sessMeta?.discuss,
            status: sessMeta?.status,
          },
          steps: [],
          subtasks: [],
          children: [],
          git_diff: { repo_dir: sessMeta?.dir ?? '', files: [] },
          reports: [],
          leftovers: [],
        };
        const stepsSame =
          nextSteps === undefined || areJsonValuesEqual(existing.steps, nextSteps);
        const subtasksSame =
          nextSubtasks === undefined ||
          areJsonValuesEqual(existing.subtasks, nextSubtasks);
        const childrenSame =
          nextChildren === undefined ||
          areWorkerChildrenEqual(existing.children, nextChildren);
        if (existingInCache && stepsSame && subtasksSame && childrenSame) {
          return s;
        }
        const updatedInspector: SessionInspector = {
          ...existing,
          steps: nextSteps !== undefined && !stepsSame ? nextSteps : existing.steps,
          subtasks:
            nextSubtasks !== undefined && !subtasksSame
              ? nextSubtasks
              : existing.subtasks,
          children:
            nextChildren !== undefined && !childrenSame
              ? nextChildren
              : existing.children,
        };
        const existingTurns = s.turnsCache[key];
        const nextTurnsCache = existingTurns
          ? isActive
            ? upsertLruRecord(
                s.turnsCache,
                key,
                {
                  ...existingTurns,
                  ...(nextSteps !== undefined ? { live_steps: nextSteps } : {}),
                  ...(nextSubtasks !== undefined ? { live_subtasks: nextSubtasks } : {}),
                },
                MAX_CACHED_SESSIONS,
                activeKey,
              )
            : updateExistingLruRecord(
                s.turnsCache,
                key,
                {
                  ...existingTurns,
                  ...(nextSteps !== undefined ? { live_steps: nextSteps } : {}),
                  ...(nextSubtasks !== undefined ? { live_subtasks: nextSubtasks } : {}),
                },
                MAX_CACHED_SESSIONS,
                activeKey,
              )
          : s.turnsCache;
        return {
          inspectorCache: isActive
            ? upsertLruRecord(
                s.inspectorCache,
                key,
                updatedInspector,
                MAX_CACHED_SESSIONS,
                activeKey,
              )
            : updateExistingLruRecord(
                s.inspectorCache,
                key,
                updatedInspector,
                MAX_CACHED_SESSIONS,
                activeKey,
              ),
          turnsCache: nextTurnsCache,
        };
      });
      return;
    }

    if (event.type === 'queue.updated' && Array.isArray(payload.decisions)) {
      const incomingDecisions = payload.decisions as DaemonState['decisions'];
      const incomingTodos = Array.isArray(payload.todos)
        ? (payload.todos as DaemonState['todos'])
        : undefined;
      set((s) => {
        const entry = s.servers[serverId];
        if (!entry?.state) return s;
        const decisionsSame = areJsonValuesEqual(
          entry.state.decisions,
          incomingDecisions,
        );
        const todosSame =
          incomingTodos === undefined ||
          areJsonValuesEqual(entry.state.todos, incomingTodos);
        if (decisionsSame && todosSame) return s;
        return {
          servers: {
            ...s.servers,
            [serverId]: {
              ...entry,
              state: {
                ...entry.state,
                decisions: decisionsSame ? entry.state.decisions : incomingDecisions,
                ...(incomingTodos !== undefined && !todosSame
                  ? { todos: incomingTodos }
                  : {}),
              },
            },
          },
        };
      });
      return;
    }

    if (
      (event.type === 'turn.appended' || event.type === 'turn.updated') &&
      sessionName &&
      payload.turn
    ) {
      const turn = payload.turn as Turn;
      const key = sessionCacheKey(serverId, sessionName);
      set((s) => {
        const activeKey = sessionCacheKey(s.selectedServerId, s.activeSessionName);
        const isActive = key === activeKey;
        const cached = s.turnsCache[key];

        let nextPendingReplyBySession = s.pendingReplyBySession;
        const pending = s.pendingReplyBySession[key];
        if (
          pending &&
          turn.role === 'assistant' &&
          turn.turn_id !== pending.baselineAssistantTurnId &&
          !hasRunningToolCall(turn)
        ) {
          nextPendingReplyBySession = omitPendingReplyKey(
            s.pendingReplyBySession,
            key,
          );
        }

        // Unopened background sessions must not create unbounded turnsCache entries;
        // full turns will be fetched on demand when the user selects that session.
        if (!cached && !isActive) {
          const nextPendingOutgoing =
            key in s.pendingOutgoingBySession
              ? reconcilePendingOutgoingMap(
                  s.pendingOutgoingBySession,
                  key,
                  [turn],
                )
              : s.pendingOutgoingBySession;
          if (
            nextPendingReplyBySession === s.pendingReplyBySession &&
            nextPendingOutgoing === s.pendingOutgoingBySession
          ) {
            return s;
          }
          return {
            pendingReplyBySession: nextPendingReplyBySession,
            pendingOutgoingBySession: nextPendingOutgoing,
          };
        }

        const existing = cached ?? {
          session: sessionName,
          engine: 'agy',
          turns: [],
          tui_state: { status: 'idle' as const },
        };
        let baseTurns = existing.turns;
        if (
          turn.role === 'user' &&
          !turn.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX) &&
          baseTurns.some((t) => t.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX))
        ) {
          const incomingCore = normalizeTurnCoreText(turn);
          let removedOne = false;
          baseTurns = baseTurns.filter((t) => {
            if (removedOne || !t.turn_id.startsWith(OPTIMISTIC_TURN_PREFIX)) return true;
            const optCore = normalizeTurnCoreText(t);
            if (!incomingCore || !optCore || incomingCore === optCore || incomingCore.includes(optCore)) {
              removedOne = true;
              return false;
            }
            return true;
          });
        }
        const idx = baseTurns.findIndex((t) => t.turn_id === turn.turn_id);
        if (
          idx >= 0 &&
          baseTurns === existing.turns &&
          areJsonValuesEqual(baseTurns[idx], turn) &&
          nextPendingReplyBySession === s.pendingReplyBySession &&
          !(key in s.pendingOutgoingBySession)
        ) {
          return s;
        }
        const nextTurns =
          idx >= 0
            ? baseTurns.map((t, i) => (i === idx ? turn : t))
            : [...baseTurns, turn];
        const nextEntry: SessionTurnsResponse = { ...existing, turns: nextTurns };
        const nextTurnsCache = isActive
          ? upsertLruRecord(
              s.turnsCache,
              key,
              nextEntry,
              MAX_CACHED_SESSIONS,
              activeKey,
            )
          : updateExistingLruRecord(
              s.turnsCache,
              key,
              nextEntry,
              MAX_CACHED_SESSIONS,
              activeKey,
            );
        return {
          turnsCache: nextTurnsCache,
          pendingReplyBySession: nextPendingReplyBySession,
          pendingOutgoingBySession: reconcilePendingOutgoingMap(
            s.pendingOutgoingBySession,
            key,
            nextTurns,
          ),
        };
      });
      return;
    }

    if ((event.type === 'tui.state' || event.type === 'tui.dialog') && sessionName) {
      const key = sessionCacheKey(serverId, sessionName);
      const nextTui = (payload.tui_state as TuiState | undefined) ?? undefined;
      const dialog = payload.dialog as TuiPromptDialog | undefined;
      set((s) => {
        const activeKey = sessionCacheKey(s.selectedServerId, s.activeSessionName);
        const isActive = key === activeKey;
        const existing = s.turnsCache[key];
        let nextTurnsCache = s.turnsCache;
        if (existing) {
          const resolvedTui: TuiState = nextTui
            ? nextTui
            : {
                ...existing.tui_state,
                status: dialog ? 'waiting_permission' : existing.tui_state.status,
                prompt_dialog: dialog ?? null,
              };
          // For background sessions, ignore noisy spinner/token ticks when status & dialog are unchanged
          const shouldUpdateTurnsCache = isActive
            ? !areTuiStatesEqual(existing.tui_state, resolvedTui)
            : existing.tui_state.status !== resolvedTui.status ||
              !arePromptDialogsEqual(
                existing.tui_state.prompt_dialog,
                resolvedTui.prompt_dialog,
              );
          if (shouldUpdateTurnsCache) {
            nextTurnsCache = {
              ...s.turnsCache,
              [key]: {
                ...existing,
                tui_state: resolvedTui,
              },
            };
          }
        }

        const entry = s.servers[serverId];
        let nextServers = s.servers;
        if (entry?.state) {
          const effectiveDialog =
            nextTui !== undefined ? nextTui.prompt_dialog ?? null : dialog ?? null;
          const sessIdx = entry.state.sessions.findIndex(
            (sess) => sess.name === sessionName,
          );
          if (sessIdx >= 0) {
            const sess = entry.state.sessions[sessIdx];
            const actionableDialog =
              effectiveDialog && !isAutoHandledWorkspaceTrustDialog(effectiveDialog, sess)
                ? effectiveDialog
                : null;
            const nextPendingDialog = Boolean(actionableDialog);
            const nextStatus: SessionStatus = actionableDialog
              ? 'waiting_permission'
              : sess.status === 'waiting_permission'
                ? 'running'
                : sess.status;
            const nextNeedsUser = actionableDialog
              ? true
              : sess.status === 'waiting_permission'
                ? false
                : sess.needs_user;
            const changed =
              nextStatus !== sess.status ||
              nextPendingDialog !== Boolean(sess.pending_dialog) ||
              nextNeedsUser !== sess.needs_user ||
              !arePromptDialogsEqual(sess.prompt_dialog ?? null, effectiveDialog);
            if (changed) {
              const updatedSessions = entry.state.sessions.slice();
              updatedSessions[sessIdx] = {
                ...sess,
                pending_dialog: nextPendingDialog,
                prompt_dialog: effectiveDialog,
                ...(nextNeedsUser !== undefined ? { needs_user: nextNeedsUser } : {}),
                status: nextStatus,
              };
              nextServers = {
                ...s.servers,
                [serverId]: {
                  ...entry,
                  state: { ...entry.state, sessions: updatedSessions },
                },
              };
            }
          }
        }

        let nextPendingReplyBySession = s.pendingReplyBySession;
        const pending = s.pendingReplyBySession[key];
        if (pending) {
          const effStatus = String(
            nextTui?.status ?? (dialog ? 'waiting_permission' : ''),
          )
            .trim()
            .toLowerCase();
          if (
            Boolean(nextTui?.prompt_dialog || dialog) ||
            NON_THINKING_TUI_STATUSES.has(effStatus)
          ) {
            nextPendingReplyBySession = omitPendingReplyKey(
              s.pendingReplyBySession,
              key,
            );
          } else if (ACTIVE_TUI_THINKING_STATUSES.has(effStatus)) {
            if (!pending.sawActiveTui) {
              nextPendingReplyBySession = {
                ...s.pendingReplyBySession,
                [key]: { ...pending, sawActiveTui: true },
              };
            }
          } else if (effStatus === 'idle' && pending.sawActiveTui) {
            nextPendingReplyBySession = omitPendingReplyKey(
              s.pendingReplyBySession,
              key,
            );
          }
        }

        if (
          nextTurnsCache === s.turnsCache &&
          nextServers === s.servers &&
          nextPendingReplyBySession === s.pendingReplyBySession
        ) {
          return s;
        }
        return {
          turnsCache: nextTurnsCache,
          servers: nextServers,
          pendingReplyBySession: nextPendingReplyBySession,
        };
      });

      const currentSession = get().servers[serverId]?.state?.sessions.find(
        (sess) => sess.name === sessionName,
      );
      const effectiveDialogNow =
        nextTui !== undefined ? nextTui.prompt_dialog ?? null : dialog ?? null;
      const isActionableNow = Boolean(
        effectiveDialogNow &&
          !isAutoHandledWorkspaceTrustDialog(effectiveDialogNow, currentSession),
      );

      if (!isActionableNow) {
        cancelPendingDialogNotification(key);
      } else if (event.type === 'tui.dialog' && dialog && !isAutoHandledWorkspaceTrustDialog(dialog, currentSession)) {
        const signature = dialogNotificationSignature(dialog);
        const existingPending = pendingDialogNotifTimers.get(key);
        if (!existingPending || existingPending.signature !== signature) {
          cancelPendingDialogNotification(key);
          const notifyTitle =
            dialog.kind === 'question'
              ? t('notify.questionTitle', { session: sessionName })
              : t('notify.approvalTitle', { session: sessionName });
          const notifPayload: NativeNotificationPayload = {
            title: notifyTitle,
            body: dialog.command_or_detail || dialog.title,
            serverId,
            sessionName,
          };
          const delayMs = getDialogNotificationDebounceMs(dialog);
          const timer = setTimeout(() => {
            pendingDialogNotifTimers.delete(key);
            const liveState = get();
            const liveEntry = liveState.servers[serverId];
            if (
              !liveEntry?.state ||
              liveEntry.connectionStatus === 'disconnected' ||
              liveEntry.connectionStatus === 'error'
            ) {
              return;
            }
            const liveSession = liveEntry.state.sessions.find(
              (sess) => sess.name === sessionName,
            );
            const liveTurns = liveState.turnsCache[key];
            const liveDialog =
              liveTurns?.tui_state?.prompt_dialog ?? liveSession?.prompt_dialog ?? null;
            if (!liveDialog) return;
            if (isAutoHandledWorkspaceTrustDialog(liveDialog, liveSession)) return;
            if (dialogNotificationSignature(liveDialog) !== signature) return;
            void getDesktopBridge().showNotification(notifPayload);
          }, delayMs);
          pendingDialogNotifTimers.set(key, {
            timer,
            signature,
            serverId,
            sessionName,
          });
        }
      }
      return;
    }

    if (event.type === 'voice.state' && sessionName) {
      const key = sessionCacheKey(serverId, sessionName);
      const nextActive = Boolean(payload.active);
      set((s) => {
        if (Boolean(s.voiceActiveBySession[key]) === nextActive) return s;
        return {
          voiceActiveBySession: {
            ...s.voiceActiveBySession,
            [key]: nextActive,
          },
        };
      });
      return;
    }

    if (event.type === 'review.submitted') {
      const routedTo = String(payload.routed_to || sessionName || 'agent');
      const count = Number(payload.count || 0);
      get().showToast(
        t('toast.reviewSubmitted', { count, target: routedTo }),
        'success',
      );
    }
  },
}));

export function getAllVisibleSessions(
  servers: Record<string, ServerRuntimeEntry>,
  serverOrder: string[],
  activeServerId?: string,
): Array<{ serverId: string; serverName: string; session: SessionSummary }> {
  const ids =
    activeServerId && activeServerId !== 'all'
      ? [activeServerId]
      : serverOrder.length > 0
        ? [serverOrder[0]]
        : Object.keys(servers).slice(0, 1);
  const result: Array<{ serverId: string; serverName: string; session: SessionSummary }> = [];
  for (const id of ids) {
    const entry = servers[id];
    if (!entry?.state) continue;
    for (const session of entry.state.sessions) {
      result.push({
        serverId: id,
        serverName: entry.profile.name,
        session,
      });
    }
  }
  return result;
}

export function getSessionPromptDialog(
  session: SessionSummary,
  turnsResp?: SessionTurnsResponse,
): TuiPromptDialog | null {
  const raw = turnsResp?.tui_state?.prompt_dialog ?? session.prompt_dialog ?? null;
  if (!raw || isAutoHandledWorkspaceTrustDialog(raw, session)) {
    return null;
  }
  return raw;
}

export function hasActiveSessionDialog(
  session?: SessionSummary | null,
  turnsResp?: SessionTurnsResponse,
): boolean {
  const rawDialog = turnsResp?.tui_state?.prompt_dialog ?? session?.prompt_dialog ?? null;
  const isAutoHandled = Boolean(
    rawDialog && isAutoHandledWorkspaceTrustDialog(rawDialog, session ?? undefined),
  );
  if (rawDialog && !isAutoHandled) return true;
  if (!isAutoHandled && session?.pending_dialog) return true;
  if (!isAutoHandled && turnsResp?.tui_state?.status === 'waiting_permission') return true;
  if (!isAutoHandled && String(session?.status || '').toLowerCase() === 'waiting_permission') {
    return true;
  }
  return false;
}

/**
 * Resolve the effective UI status for a session, ensuring normal `WAITING`
 * (waiting on a background command / CI / async task) is grouped under `running`
 * rather than `needs_attention` unless a permission/prompt dialog or explicit
 * `needs_user` flag is active.
 */
export function resolveEffectiveSessionStatus(
  session: SessionSummary,
  turnsResp?: SessionTurnsResponse,
): SessionStatus {
  const statusStr = String(session.status || '').trim().toLowerCase();
  const rawUpper = String(session.raw_state || '').trim().toUpperCase();
  const rawDialog = turnsResp?.tui_state?.prompt_dialog ?? session.prompt_dialog ?? null;
  const isAutoHandled = Boolean(rawDialog && isAutoHandledWorkspaceTrustDialog(rawDialog, session));
  const actionableDialog = isAutoHandled ? null : rawDialog;
  const tuiWaitingPerm =
    turnsResp?.tui_state?.status === 'waiting_permission' && !isAutoHandled;
  const hasDialog = Boolean(
    actionableDialog || (!isAutoHandled && session.pending_dialog) || tuiWaitingPerm,
  );
  const needsUser = isAutoHandled ? false : Boolean(session.needs_user);

  if (
    (statusStr === 'waiting' ||
      (statusStr === 'needs_attention' && rawUpper === 'WAITING')) &&
    !hasDialog &&
    !needsUser
  ) {
    return session.discuss ? 'discussing' : 'running';
  }
  const isTerminal = statusStr === 'shelved' || statusStr === 'exited';
  const isAttention =
    statusStr === 'waiting_permission' ||
    statusStr === 'needs_attention' ||
    statusStr === 'blocked';
  if (!isTerminal && !isAttention && (hasDialog || needsUser)) {
    return hasDialog ? 'waiting_permission' : 'needs_attention';
  }
  return session.status;
}

export function isSessionBlockedOrPermission(
  session: SessionSummary,
  turnsResp?: SessionTurnsResponse,
): boolean {
  const rawDialog = turnsResp?.tui_state?.prompt_dialog ?? session.prompt_dialog ?? null;
  const isAutoHandled = Boolean(rawDialog && isAutoHandledWorkspaceTrustDialog(rawDialog, session));
  if (rawDialog && !isAutoHandled) return true;
  if (!isAutoHandled && session.pending_dialog) return true;
  const status = String(resolveEffectiveSessionStatus(session, turnsResp) || '').toLowerCase();
  const raw = String(session.raw_state || '').toUpperCase();
  if (
    status === 'waiting_permission' ||
    status === 'blocked' ||
    raw === 'WAITING_PERMISSION' ||
    raw === 'BLOCKED'
  ) {
    return true;
  }
  return turnsResp?.tui_state?.status === 'waiting_permission' && !isAutoHandled;
}

const UNRESOLVED_DECISION_STATUSES = new Set(['pending', 'todo', 'doing']);

function hasUnresolvedDecisionForWorker(
  workerName: string,
  decisions?: DaemonState['decisions'],
): boolean {
  return Boolean(
    decisions?.some(
      (d) =>
        d.worker === workerName &&
        UNRESOLVED_DECISION_STATUSES.has(String(d.status || '').toLowerCase()),
    ),
  );
}

export function isSessionNeedsFocus(
  session: SessionSummary,
  turnsResp?: SessionTurnsResponse,
  serverState?: DaemonState,
): boolean {
  if (isSessionBlockedOrPermission(session, turnsResp)) return true;
  if (resolveEffectiveSessionStatus(session, turnsResp) === 'needs_attention') {
    return true;
  }
  if (hasUnresolvedDecisionForWorker(session.name, serverState?.decisions)) {
    return true;
  }
  return false;
}

export interface ClosableDoneContext {
  serverId?: string;
  turnsCache?: Record<string, SessionTurnsResponse>;
  sessionTurns?: SessionTurnsResponse;
  decisions?: DaemonState['decisions'];
}

export function isClosableDoneWorker(
  session: SessionSummary,
  allServerSessions: SessionSummary[],
  context?: ClosableDoneContext,
): boolean {
  if (session.role !== 'worker' || session.name === 'secretary') return false;
  const status = String(session.status || '').toLowerCase();
  if (status !== 'done') return false;
  if (session.discuss) return false;
  if (session.pending_dialog || session.prompt_dialog) return false;

  const resolveTurns = (sName: string): SessionTurnsResponse | undefined => {
    if (sName === session.name && context?.sessionTurns) {
      return context.sessionTurns;
    }
    if (context?.turnsCache && context.serverId) {
      return context.turnsCache[sessionCacheKey(context.serverId, sName)];
    }
    return undefined;
  };

  const selfTurns = resolveTurns(session.name);
  if (
    selfTurns?.tui_state?.prompt_dialog ||
    selfTurns?.tui_state?.status === 'waiting_permission'
  ) {
    return false;
  }

  if (hasUnresolvedDecisionForWorker(session.name, context?.decisions)) {
    return false;
  }

  const activeStatuses = new Set([
    'running',
    'discussing',
    'needs_attention',
    'waiting_permission',
    'blocked',
  ]);
  const visited = new Set<string>([session.name]);
  const queue: SessionSummary[] = [session];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const childNames = new Set(current.children ?? []);
    for (const other of allServerSessions) {
      if (visited.has(other.name)) continue;
      const isChild =
        childNames.has(other.name) || other.delegated_by === current.name;
      if (!isChild) continue;
      visited.add(other.name);

      const childTurns = resolveTurns(other.name);
      const childStatus = String(
        resolveEffectiveSessionStatus(other, childTurns) || '',
      ).toLowerCase();
      if (
        activeStatuses.has(childStatus) ||
        other.discuss ||
        other.pending_dialog ||
        Boolean(other.prompt_dialog) ||
        Boolean(childTurns?.tui_state?.prompt_dialog) ||
        childTurns?.tui_state?.status === 'waiting_permission'
      ) {
        return false;
      }
      queue.push(other);
    }
  }
  return true;
}
