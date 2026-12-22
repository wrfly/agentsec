import { create } from 'zustand';
import type { DaemonClient } from '../api/client';
import type {
  CommentAnchor,
  ReviewDraft,
  ReviewItem,
  ReviewRouteMode,
  ReviewSubmitPayload,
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

function renumberItems(items: ReviewItem[]): ReviewItem[] {
  return items.map((item, idx) => ({ ...item, index: idx + 1 }));
}

function readStoredDrafts(): Record<string, ReviewDraft> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, ReviewDraft>;
    return parsed && typeof parsed === 'object' ? parsed : {};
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
    items: draft.items.map((item) => ({
      id: item.id,
      anchor: item.anchor,
      comment: item.comment,
      ...(item.attachments && item.attachments.length > 0
        ? { attachments: item.attachments }
        : {}),
    })),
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
  ) => Promise<{ ok: boolean; routed_to?: string }>;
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
    void client.saveReviewDraft(targetSession, draft).catch(() => {
      // Best-effort remote sync; localStorage always preserves draft
    });
  }, 250);
  syncTimers.set(key, timer);
}

export const useReviewStore = create<ReviewStoreState>((set, get) => ({
  drafts: readStoredDrafts(),
  focusedItemId: null,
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
    const newItem: ReviewItem = {
      id: `rev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      index: current.items.length + 1,
      anchor,
      comment: comment.trim(),
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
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
      items: current.items.map((item) =>
        item.id === itemId
          ? {
              ...item,
              comment: comment.trim(),
              attachments: attachments ?? item.attachments,
              updated_at: now,
            }
          : item,
      ),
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
    set({ focusedItemId: itemId });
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
        set({ submittingKey: null, lastError: '提交批注失败' });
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
    set({ drafts: {}, focusedItemId: null, submittingKey: null, lastError: null });
  },
}));
