import { create } from 'zustand';
import type { DaemonClient } from '../api/client';
import { t } from '../i18n';
import type {
  AnchorSourceType,
  CommentAnchor,
  ReviewDraft,
  ReviewItem,
  ReviewRouteMode,
  ReviewSubmitPayload,
  TextQuoteSelector,
  UploadedAttachment,
} from '../types/protocol';

const LOCAL_STORAGE_KEY = 'agentsec.review.drafts.v1';

const CIRCLED_NUMBERS = [
  '①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩',
  '⑪', '⑫', '⑬', '⑭', '⑮', '⑯', '⑰', '⑱', '⑲', '⑳',
];

export function formatCircledNumber(index: number): string {
  if (index >= 1 && index <= CIRCLED_NUMBERS.length) {
    return CIRCLED_NUMBERS[index - 1];
  }
  return `#${index}`;
}

export function makeDraftKey(serverId: string, targetSession: string): string {
  return `${serverId}::${targetSession}`;
}

function emptyDraft(targetSession: string): ReviewDraft {
  return {
    target_session: targetSession,
    route_mode: 'direct',
    summary_note: '',
    items: [],
    updated_at: new Date().toISOString(),
  };
}

function normalizeSourceType(raw: unknown): AnchorSourceType {
  if (raw === 'turn' || raw === 'turn_block') return 'turn';
  if (raw === 'report_file' || raw === 'git_diff' || raw === 'tmux_capture_block') {
    return raw;
  }
  return 'turn';
}

export function normalizeCommentAnchor(raw: unknown): CommentAnchor {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawQuote = (obj.quote ?? obj.selector ?? {}) as Partial<TextQuoteSelector>;
  const legacyRange = Array.isArray(obj.line_range) ? obj.line_range : undefined;
  const lineStart =
    typeof obj.line_start === 'number'
      ? obj.line_start
      : typeof legacyRange?.[0] === 'number'
        ? legacyRange[0]
        : undefined;
  const lineEnd =
    typeof obj.line_end === 'number'
      ? obj.line_end
      : typeof legacyRange?.[1] === 'number'
        ? legacyRange[1]
        : lineStart;

  const anchor: CommentAnchor = {
    source_type: normalizeSourceType(obj.source_type),
    quote: {
      exact: String(rawQuote.exact ?? ''),
      prefix: String(rawQuote.prefix ?? ''),
      suffix: String(rawQuote.suffix ?? ''),
    },
  };
  if (typeof obj.source_id === 'string' && obj.source_id) anchor.source_id = obj.source_id;
  if (typeof obj.turn_id === 'string' && obj.turn_id) anchor.turn_id = obj.turn_id;
  if (typeof obj.block_index === 'number') anchor.block_index = obj.block_index;
  if (typeof obj.section_heading === 'string' && obj.section_heading) {
    anchor.section_heading = obj.section_heading;
  }
  if (typeof obj.file_path === 'string' && obj.file_path) anchor.file_path = obj.file_path;
  if (typeof obj.file_sha256 === 'string' && obj.file_sha256) {
    anchor.file_sha256 = obj.file_sha256;
  }
  if (lineStart !== undefined) anchor.line_start = lineStart;
  if (lineEnd !== undefined) anchor.line_end = lineEnd;
  return anchor;
}

function extractAttachmentIds(
  attachmentIds?: string[],
  attachments?: UploadedAttachment[],
): string[] {
  if (Array.isArray(attachmentIds) && attachmentIds.length > 0) {
    return attachmentIds.map((id) => String(id).trim()).filter(Boolean);
  }
  if (Array.isArray(attachments) && attachments.length > 0) {
    return attachments.map((a) => String(a.id).trim()).filter(Boolean);
  }
  return [];
}

function normalizeReviewItem(raw: ReviewItem, idx: number): ReviewItem {
  const attachments = Array.isArray(raw.attachments) && raw.attachments.length > 0
    ? raw.attachments
    : undefined;
  const attachmentIds = extractAttachmentIds(raw.attachment_ids, attachments);
  return {
    ...raw,
    index: idx + 1,
    anchor: normalizeCommentAnchor(raw.anchor),
    ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
    ...(attachments ? { attachments } : {}),
  };
}

function renumberItems(items: ReviewItem[]): ReviewItem[] {
  return items.map((item, idx) => normalizeReviewItem(item, idx));
}

function readStoredDrafts(): Record<string, ReviewDraft> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, ReviewDraft>;
    if (!parsed || typeof parsed !== 'object') return {};
    const normalized: Record<string, ReviewDraft> = {};
    for (const [k, d] of Object.entries(parsed)) {
      if (d && typeof d === 'object') {
        normalized[k] = {
          ...emptyDraft(d.target_session || ''),
          ...d,
          items: renumberItems(Array.isArray(d.items) ? d.items : []),
        };
      }
    }
    return normalized;
  } catch {
    return {};
  }
}

function writeStoredDrafts(drafts: Record<string, ReviewDraft>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(drafts));
  } catch {
    // ignore storage quota errors
  }
}

export function buildReviewSubmitPayload(
  draft: ReviewDraft,
  originSession?: string,
): ReviewSubmitPayload {
  const payload: ReviewSubmitPayload = {
    target_session: draft.target_session,
    route_mode: draft.route_mode,
    items: draft.items.map((item) => {
      const attachmentIds = extractAttachmentIds(item.attachment_ids, item.attachments);
      return {
        id: item.id,
        anchor: normalizeCommentAnchor(item.anchor),
        comment: item.comment,
        ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
      };
    }),
  };
  if (draft.summary_note.trim()) {
    payload.summary_note = draft.summary_note.trim();
  }
  if (draft.route_mode === 'via_secretary') {
    payload.origin_session = originSession || draft.origin_session || draft.target_session;
  }
  return payload;
}

interface ReviewStoreState {
  drafts: Record<string, ReviewDraft>;
  focusedItemId: string | null;
  focusNonce: number;
  submittingKey: string | null;
  lastError: string | null;

  getDraft: (serverId: string, targetSession: string) => ReviewDraft;
  hydrateFromServer: (
    client: DaemonClient,
    serverId: string,
    targetSession: string,
  ) => Promise<void>;
  addItem: (
    serverId: string,
    targetSession: string,
    anchor: CommentAnchor,
    comment: string,
    attachments?: UploadedAttachment[],
    client?: DaemonClient,
  ) => ReviewItem;
  updateItem: (
    serverId: string,
    targetSession: string,
    itemId: string,
    comment: string,
    attachments?: UploadedAttachment[],
    client?: DaemonClient,
  ) => void;
  removeItem: (
    serverId: string,
    targetSession: string,
    itemId: string,
    client?: DaemonClient,
  ) => void;
  setSummaryNote: (
    serverId: string,
    targetSession: string,
    summaryNote: string,
    client?: DaemonClient,
  ) => void;
  setRouteMode: (
    serverId: string,
    targetSession: string,
    routeMode: ReviewRouteMode,
    client?: DaemonClient,
  ) => void;
  clearDraft: (
    serverId: string,
    targetSession: string,
    client?: DaemonClient,
  ) => void;
  setFocusedItemId: (itemId: string | null) => void;
  submitDraft: (
    client: DaemonClient,
    serverId: string,
    targetSession: string,
  ) => Promise<{
    ok: boolean;
    routed_to?: string;
    review_id?: string;
    formatted_text?: string;
    full_markdown?: string;
  }>;
  resetAll: () => void;
}

const syncTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleRemoteSync(
  key: string,
  targetSession: string,
  draft: ReviewDraft,
  client?: DaemonClient,
): void {
  if (!client) return;
  const prev = syncTimers.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    syncTimers.delete(key);
    const wireDraft: ReviewDraft = {
      ...draft,
      items: draft.items.map(({ attachments: _localPreviews, ...rest }) => rest),
    };
    void client.saveReviewDraft(targetSession, wireDraft).catch(() => {
      // Best-effort remote sync; localStorage always preserves draft
    });
  }, 250);
  syncTimers.set(key, timer);
}

export const useReviewStore = create<ReviewStoreState>((set, get) => ({
  drafts: readStoredDrafts(),
  focusedItemId: null,
  focusNonce: 0,
  submittingKey: null,
  lastError: null,

  getDraft(serverId, targetSession) {
    const key = makeDraftKey(serverId, targetSession);
    return get().drafts[key] ?? emptyDraft(targetSession);
  },

  async hydrateFromServer(client, serverId, targetSession) {
    const key = makeDraftKey(serverId, targetSession);
    const local = get().drafts[key];
    const remote = await client.getReviewDraft(targetSession);
    if (!remote) return;
    const localTime = local ? Date.parse(local.updated_at || '0') : 0;
    const remoteTime = Date.parse(remote.updated_at || '0');
    if (!local || (remote.items.length > 0 && remoteTime > localTime)) {
      const normalized: ReviewDraft = {
        ...emptyDraft(targetSession),
        ...remote,
        items: renumberItems(remote.items ?? []),
      };
      const nextDrafts = { ...get().drafts, [key]: normalized };
      writeStoredDrafts(nextDrafts);
      set({ drafts: nextDrafts });
    }
  },

  addItem(serverId, targetSession, anchor, comment, attachments, client) {
    const key = makeDraftKey(serverId, targetSession);
    const current = get().drafts[key] ?? emptyDraft(targetSession);
    const now = new Date().toISOString();
    const attachmentIds = extractAttachmentIds(undefined, attachments);
    const newItem: ReviewItem = {
      id: `rev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      index: current.items.length + 1,
      anchor: normalizeCommentAnchor(anchor),
      comment: comment.trim(),
      ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      created_at: now,
      updated_at: now,
    };
    const nextDraft: ReviewDraft = {
      ...current,
      items: renumberItems([...current.items, newItem]),
      updated_at: now,
    };
    const nextDrafts = { ...get().drafts, [key]: nextDraft };
    writeStoredDrafts(nextDrafts);
    set({ drafts: nextDrafts, focusedItemId: newItem.id, lastError: null });
    scheduleRemoteSync(key, targetSession, nextDraft, client);
    return newItem;
  },

  updateItem(serverId, targetSession, itemId, comment, attachments, client) {
    const key = makeDraftKey(serverId, targetSession);
    const current = get().drafts[key];
    if (!current) return;
    const now = new Date().toISOString();
    const nextDraft: ReviewDraft = {
      ...current,
      items: current.items.map((item) => {
        if (item.id !== itemId) return item;
        const nextAttachments = attachments ?? item.attachments;
        const nextAttachmentIds = extractAttachmentIds(
          attachments ? undefined : item.attachment_ids,
          nextAttachments,
        );
        return {
          ...item,
          comment: comment.trim(),
          attachment_ids: nextAttachmentIds.length > 0 ? nextAttachmentIds : undefined,
          attachments: nextAttachments,
          updated_at: now,
        };
      }),
      updated_at: now,
    };
    const nextDrafts = { ...get().drafts, [key]: nextDraft };
    writeStoredDrafts(nextDrafts);
    set({ drafts: nextDrafts });
    scheduleRemoteSync(key, targetSession, nextDraft, client);
  },

  removeItem(serverId, targetSession, itemId, client) {
    const key = makeDraftKey(serverId, targetSession);
    const current = get().drafts[key];
    if (!current) return;
    const now = new Date().toISOString();
    const nextDraft: ReviewDraft = {
      ...current,
      items: renumberItems(current.items.filter((i) => i.id !== itemId)),
      updated_at: now,
    };
    const nextDrafts = { ...get().drafts, [key]: nextDraft };
    writeStoredDrafts(nextDrafts);
    set((state) => ({
      drafts: nextDrafts,
      focusedItemId: state.focusedItemId === itemId ? null : state.focusedItemId,
    }));
    scheduleRemoteSync(key, targetSession, nextDraft, client);
  },

  setSummaryNote(serverId, targetSession, summaryNote, client) {
    const key = makeDraftKey(serverId, targetSession);
    const current = get().drafts[key] ?? emptyDraft(targetSession);
    const nextDraft: ReviewDraft = {
      ...current,
      summary_note: summaryNote,
      updated_at: new Date().toISOString(),
    };
    const nextDrafts = { ...get().drafts, [key]: nextDraft };
    writeStoredDrafts(nextDrafts);
    set({ drafts: nextDrafts });
    scheduleRemoteSync(key, targetSession, nextDraft, client);
  },

  setRouteMode(serverId, targetSession, routeMode, client) {
    const key = makeDraftKey(serverId, targetSession);
    const current = get().drafts[key] ?? emptyDraft(targetSession);
    const nextDraft: ReviewDraft = {
      ...current,
      route_mode: routeMode,
      updated_at: new Date().toISOString(),
    };
    const nextDrafts = { ...get().drafts, [key]: nextDraft };
    writeStoredDrafts(nextDrafts);
    set({ drafts: nextDrafts });
    scheduleRemoteSync(key, targetSession, nextDraft, client);
  },

  clearDraft(serverId, targetSession, client) {
    const key = makeDraftKey(serverId, targetSession);
    const cleared = emptyDraft(targetSession);
    const nextDrafts = { ...get().drafts, [key]: cleared };
    writeStoredDrafts(nextDrafts);
    set({ drafts: nextDrafts, focusedItemId: null });
    scheduleRemoteSync(key, targetSession, cleared, client);
  },

  setFocusedItemId(itemId) {
    set((state) => ({ focusedItemId: itemId, focusNonce: state.focusNonce + 1 }));
  },

  async submitDraft(client, serverId, targetSession) {
    const key = makeDraftKey(serverId, targetSession);
    const draft = get().drafts[key];
    if (!draft || draft.items.length === 0) {
      return { ok: false };
    }
    set({ submittingKey: key, lastError: null });
    try {
      const payload = buildReviewSubmitPayload(draft, targetSession);
      const res = await client.submitReview(payload);
      if (res.ok) {
        const cleared = emptyDraft(targetSession);
        const nextDrafts = { ...get().drafts, [key]: cleared };
        writeStoredDrafts(nextDrafts);
        set({ drafts: nextDrafts, submittingKey: null, focusedItemId: null });
      } else {
        set({ submittingKey: null, lastError: t('review.submitFailed') });
      }
      return res;
    } catch (err) {
      set({
        submittingKey: null,
        lastError: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  resetAll() {
    for (const timer of syncTimers.values()) {
      clearTimeout(timer);
    }
    syncTimers.clear();
    writeStoredDrafts({});
    set({ drafts: {}, focusedItemId: null, focusNonce: 0, submittingKey: null, lastError: null });
  },
}));
