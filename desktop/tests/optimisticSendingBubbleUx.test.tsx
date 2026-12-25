import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { DaemonHttpError } from '../src/api/client';
import { ReviewDraftTray } from '../src/components/ReviewDraftTray';
import { StreamView } from '../src/components/StreamView';
import { BUILTIN_MESSAGES, useI18nStore } from '../src/i18n';
import { buildCommentAnchor } from '../src/review/anchoring';
import { useReviewStore } from '../src/review/reviewStore';
import {
  PENDING_OUTGOING_STALE_MS,
  clearAllPendingOutgoingTimers,
  clearAllPendingReplyTimers,
  getActivePendingOutgoingTimerCount,
  getDaemonClient,
  isPureSlashControlCommand,
  normalizeOutgoingComparisonText,
  reconcilePendingOutgoing,
  sessionCacheKey,
  useWorkbenchStore,
  type PendingOutgoingMessage,
} from '../src/store/workbenchStore';
import {
  clearReplySourceHints,
  formatReplyQuoteMessage,
  rememberReplySourceHint,
} from '../src/review/replyQuote';
import type { Turn, UploadedAttachment } from '../src/types/protocol';

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Optimistic sending / queued user bubble UX', () => {
  beforeEach(async () => {
    localStorage.clear();
    clearAllPendingReplyTimers();
    clearAllPendingOutgoingTimers();
    clearReplySourceHints();
    useReviewStore.getState().resetAll();
    useI18nStore.getState().resetI18nState();
    await useWorkbenchStore.getState().enterDemoMode();
  });

  afterEach(() => {
    clearAllPendingReplyTimers();
    clearAllPendingOutgoingTimers();
    clearReplySourceHints();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('renders grey dashed sending bubble immediately on sendMessage, transitions to queued on HTTP 200, auto-scrolls, and deduplicates on real turn arrival', async () => {
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const sessionName = 'secretary';
    const key = sessionCacheKey(serverId, sessionName);
    const client = getDaemonClient(serverId)!;

    const deferred = createDeferred<{ ok: boolean; via?: string }>();
    vi.spyOn(client, 'sendMessage').mockReturnValueOnce(deferred.promise);
    vi.spyOn(client, 'getSessionTurns').mockImplementation(async () => ({
      ...(useWorkbenchStore.getState().turnsCache[key] ?? {
        session: sessionName,
        engine: 'agy',
        turns: [],
        tui_state: { status: 'idle' },
      }),
    }));

    const initialTurns = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
    const { rerender } = render(
      <StreamView serverId={serverId} sessionName={sessionName} turns={initialTurns} />,
    );

    const scrollPane = screen.getByTestId('stream-scroll-pane');
    Object.defineProperty(scrollPane, 'scrollHeight', { value: 1400, configurable: true });
    Object.defineProperty(scrollPane, 'clientHeight', { value: 500, configurable: true });
    scrollPane.scrollTop = 120; // user scrolled up earlier

    // Trigger sendMessage -> optimistic bubble MUST appear immediately BEFORE HTTP resolves
    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = useWorkbenchStore
        .getState()
        .sendMessage('帮我检查一下 agy 终端队列状态');
    });

    const pendingBubble = screen.getByTestId('pending-outgoing-bubble');
    expect(pendingBubble).toHaveAttribute('data-pending-status', 'sending');
    expect(pendingBubble).toHaveTextContent('帮我检查一下 agy 终端队列状态');
    expect(within(pendingBubble).getByTestId('pending-outgoing-status')).toHaveTextContent(
      '正在发送…',
    );
    expect(pendingBubble.querySelector('.turn-card.user.turn-card-pending')).not.toBeNull();
    // Auto-scrolled to bottom on new optimistic outgoing message
    expect(scrollPane.scrollTop).toBe(1400);

    // Pending outgoing bubble appears AFTER real turns and BEFORE thinking bubble
    const thinkingBubble = screen.getByTestId('thinking-bubble');
    expect(
      pendingBubble.compareDocumentPosition(thinkingBubble) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // HTTP 200 resolves -> transitions to queued ("排队中，等待处理…")
    await act(async () => {
      deferred.resolve({ ok: true, via: 'tmux' });
      await sendPromise;
    });

    expect(screen.getByTestId('pending-outgoing-bubble')).toHaveAttribute(
      'data-pending-status',
      'queued',
    );
    expect(screen.getByTestId('pending-outgoing-status')).toHaveTextContent(
      '排队中，等待处理…',
    );
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toHaveLength(1);

    // Real transcript user turn arrives via WS -> pending bubble disappears, zero duplicate bubbles!
    const realTurn: Turn = {
      turn_id: 'agy-step-777',
      role: 'user',
      timestamp: new Date().toISOString(),
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: '帮我检查一下 agy 终端队列状态',
        },
      ],
    };
    act(() => {
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        type: 'turn.appended',
        session: sessionName,
        payload: { turn: realTurn },
      });
    });

    const updatedTurns = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
    rerender(
      <StreamView serverId={serverId} sessionName={sessionName} turns={updatedTurns} />,
    );

    expect(screen.queryByTestId('pending-outgoing-bubble')).not.toBeInTheDocument();
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toBeUndefined();
    expect(screen.getAllByText('帮我检查一下 agy 终端队列状态')).toHaveLength(1);
  });

  it('renders image attachment previews and file chips inside pending outgoing bubbles', async () => {
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const sessionName = 'secretary';
    const key = sessionCacheKey(serverId, sessionName);
    const client = getDaemonClient(serverId)!;

    const deferred = createDeferred<{ ok: boolean; attachments?: string[] }>();
    vi.spyOn(client, 'sendMessage').mockReturnValueOnce(deferred.promise);

    const attachments: UploadedAttachment[] = [
      {
        id: 'att-img-1',
        filename: 'sending-state.png',
        mime_type: 'image/png',
        remote_path: '/tmp/.user_uploaded/sending-state.png',
        preview_data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
      },
      {
        id: 'att-log-2',
        filename: 'trace.log',
        mime_type: 'text/plain',
        remote_path: '/tmp/trace.log',
      },
    ];

    const turns = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
    render(<StreamView serverId={serverId} sessionName={sessionName} turns={turns} />);

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = useWorkbenchStore
        .getState()
        .sendMessage('请看附图中的排队画面', attachments);
    });

    const pendingBubble = screen.getByTestId('pending-outgoing-bubble');
    expect(pendingBubble).toHaveTextContent('请看附图中的排队画面');
    const img = within(pendingBubble).getByAltText('sending-state.png');
    expect(img).toHaveAttribute(
      'src',
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
    );
    expect(pendingBubble).toHaveTextContent('trace.log');

    await act(async () => {
      deferred.resolve({ ok: true, attachments: ['/tmp/.user_uploaded/sending-state.png'] });
      await sendPromise;
    });

    // Real user turn arrives with [Attachments] footer -> reconciles cleanly
    const realTurn: Turn = {
      turn_id: 'agy-step-img-1',
      role: 'user',
      timestamp: new Date().toISOString(),
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown:
            '请看附图中的排队画面\n\n[Attachments]\n- /tmp/.user_uploaded/sending-state.png\n- /tmp/trace.log',
        },
      ],
    };
    act(() => {
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        type: 'turn.appended',
        session: sessionName,
        payload: { turn: realTurn },
      });
    });

    expect(screen.queryByTestId('pending-outgoing-bubble')).not.toBeInTheDocument();
  });

  it('immediately removes optimistic bubble on HTTP 409 / network failure / ok:false without leaving ghost bubbles', async () => {
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const sessionName = 'secretary';
    const key = sessionCacheKey(serverId, sessionName);
    const client = getDaemonClient(serverId)!;

    const turns = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
    render(<StreamView serverId={serverId} sessionName={sessionName} turns={turns} />);

    // 1. HTTP 409 draft conflict
    const deferred409 = createDeferred<{ ok: boolean }>();
    vi.spyOn(client, 'sendMessage').mockReturnValueOnce(deferred409.promise);

    let p1!: Promise<void>;
    act(() => {
      p1 = useWorkbenchStore.getState().sendMessage('会触发 409 冲突的消息');
    });
    expect(screen.getByTestId('pending-outgoing-bubble')).toBeInTheDocument();

    await act(async () => {
      deferred409.reject(
        new DaemonHttpError(409, '/api/sessions/secretary/send', '{"reason":"user_draft_present"}'),
      );
      await expect(p1).rejects.toThrow(/HTTP 409/);
    });
    expect(screen.queryByTestId('pending-outgoing-bubble')).not.toBeInTheDocument();
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toBeUndefined();

    // 2. Non-throwing { ok: false } response
    vi.spyOn(client, 'sendMessage').mockResolvedValueOnce({ ok: false, reason: 'busy' });
    await act(async () => {
      await useWorkbenchStore.getState().sendMessage('被拒绝的消息');
    });
    expect(screen.queryByTestId('pending-outgoing-bubble')).not.toBeInTheDocument();
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toBeUndefined();
  });

  it('does not create optimistic chat bubbles for pure / slash control commands, while preserving them for file paths', async () => {
    expect(isPureSlashControlCommand('/compact')).toBe(true);
    expect(isPureSlashControlCommand('/clear')).toBe(true);
    expect(isPureSlashControlCommand('/model opus')).toBe(true);
    expect(isPureSlashControlCommand('/home/dev/src/app.ts')).toBe(false);
    expect(isPureSlashControlCommand('/compact\n第二行补充')).toBe(false);

    const serverId = useWorkbenchStore.getState().selectedServerId;
    const sessionName = 'secretary';
    const key = sessionCacheKey(serverId, sessionName);
    const client = getDaemonClient(serverId)!;

    const slashDeferred = createDeferred<{
      ok: boolean;
      delivery: string;
      slash_command: string;
    }>();
    vi.spyOn(client, 'sendMessage').mockReturnValueOnce(slashDeferred.promise);

    let p!: Promise<void>;
    act(() => {
      p = useWorkbenchStore.getState().sendMessage('/compact');
    });

    // No optimistic bubble created even while /compact is in flight
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toBeUndefined();

    await act(async () => {
      slashDeferred.resolve({ ok: true, delivery: 'tmux_slash', slash_command: '/compact' });
      await p;
    });
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toBeUndefined();
  });

  it('renders optimistic BatchReview bubble via ReviewDraftTray, transitions to queued with rev-... ID, and deduplicates zero-duplicate on real turn', async () => {
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const sessionName = 'secretary';
    const key = sessionCacheKey(serverId, sessionName);
    const client = getDaemonClient(serverId)!;

    const anchor = buildCommentAnchor({
      sourceType: 'turn',
      fullText: '三条正交战线均在独立 git worktree 推进，文件边界零冲突',
      startOffset: 0,
      endOffset: 23,
      turnId: 'sec-t2',
      blockIndex: 1,
    });
    useReviewStore
      .getState()
      .addItem(serverId, sessionName, anchor, '这里补充一下排队态气泡说明');

    const submitDeferred = createDeferred<{
      ok: boolean;
      routed_to: string;
      review_id: string;
    }>();
    vi.spyOn(client, 'submitReview').mockReturnValueOnce(submitDeferred.promise);
    vi.spyOn(client, 'getSessionTurns').mockImplementation(async () => ({
      ...(useWorkbenchStore.getState().turnsCache[key] ?? {
        session: sessionName,
        engine: 'agy',
        turns: [],
        tui_state: { status: 'idle' },
      }),
    }));

    const initialTurns = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
    const { rerender } = render(
      <>
        <StreamView serverId={serverId} sessionName={sessionName} turns={initialTurns} />
        <ReviewDraftTray serverId={serverId} sessionName={sessionName} />
      </>,
    );

    // Click BatchReview submit -> grey dashed BatchReview card appears immediately in StreamView
    fireEvent.click(screen.getByRole('button', { name: /打包发回 \(1\)/ }));

    const pendingBubble = screen.getByTestId('pending-outgoing-bubble');
    expect(pendingBubble).toHaveAttribute('data-pending-status', 'sending');
    const reviewCard = within(pendingBubble).getByTestId('batch-review-bubble');
    expect(within(reviewCard).getByTestId('batch-review-quote')).toHaveTextContent(
      '三条正交战线均在独立 git worktree',
    );
    expect(within(reviewCard).getByTestId('batch-review-comment')).toHaveTextContent(
      '这里补充一下排队态气泡说明',
    );
    expect(within(pendingBubble).getByTestId('pending-outgoing-status')).toHaveTextContent(
      '正在发送…',
    );

    // HTTP 200 returns review_id -> transitions to queued and stores rev-... ID
    const serverReviewId = 'rev-20261225T063000Z-a1b2c3d4';
    await act(async () => {
      submitDeferred.resolve({
        ok: true,
        routed_to: sessionName,
        review_id: serverReviewId,
      });
      await Promise.resolve();
    });

    const queuedList = useWorkbenchStore.getState().pendingOutgoingBySession[key] ?? [];
    expect(queuedList).toHaveLength(1);
    expect(queuedList[0].status).toBe('queued');
    expect(queuedList[0].reviewId).toBe(serverReviewId);
    expect(screen.getByTestId('pending-outgoing-bubble')).toHaveAttribute(
      'data-pending-status',
      'queued',
    );
    expect(screen.getByTestId('pending-outgoing-status')).toHaveTextContent(
      '排队中，等待处理…',
    );

    // Real BatchReview turn (split into multiple blocks by transcript_streamer) arrives with same rev-... ID
    const realBatchTurn: Turn = {
      turn_id: 'agy-step-rev-900',
      role: 'user',
      timestamp: new Date().toISOString(),
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: `[BatchReview ${serverReviewId}] 划词批注反馈（目标：\`secretary\`，共 1 条）`,
        },
        {
          block_index: 1,
          type: 'markdown',
          raw_markdown: '### #1 `turn` · turn `sec-t2` block #1',
        },
        {
          block_index: 2,
          type: 'markdown',
          raw_markdown:
            '> 三条正交战线均在独立 git worktree\n\n**批注/指令**：这里补充一下排队态气泡说明',
        },
      ],
    };

    act(() => {
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        type: 'turn.appended',
        session: sessionName,
        payload: { turn: realBatchTurn },
      });
    });

    const nextTurns = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
    rerender(
      <>
        <StreamView serverId={serverId} sessionName={sessionName} turns={nextTurns} />
        <ReviewDraftTray serverId={serverId} sessionName={sessionName} />
      </>,
    );

    // Optimistic bubble vanished, exactly ONE real BatchReview bubble rendered (zero duplicates!)
    expect(screen.queryByTestId('pending-outgoing-bubble')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('batch-review-bubble')).toHaveLength(1);
    expect(screen.getAllByText('这里补充一下排队态气泡说明')).toHaveLength(1);
  });

  it('removes optimistic BatchReview bubble when submitReview fails with HTTP error', async () => {
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const sessionName = 'secretary';
    const key = sessionCacheKey(serverId, sessionName);
    const client = getDaemonClient(serverId)!;

    const anchor = buildCommentAnchor({
      sourceType: 'turn',
      fullText: '核心架构建议',
      startOffset: 0,
      endOffset: 6,
      turnId: 'sec-t2',
      blockIndex: 2,
    });
    useReviewStore.getState().addItem(serverId, sessionName, anchor, '测试失败回滚');

    const submitDeferred = createDeferred<{ ok: boolean; routed_to?: string }>();
    vi.spyOn(client, 'submitReview').mockReturnValueOnce(submitDeferred.promise);

    let submitPromise!: Promise<{ ok: boolean; routed_to?: string; review_id?: string }>;
    act(() => {
      submitPromise = useWorkbenchStore.getState().submitReview(serverId, sessionName);
    });
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toHaveLength(1);

    await act(async () => {
      submitDeferred.reject(new DaemonHttpError(409, '/api/reviews/submit', 'conflict'));
      await expect(submitPromise).rejects.toThrow(/HTTP 409/);
    });
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toBeUndefined();
  });

  it('isolates pending outgoing bubbles across sessions and servers, and routes via_secretary reviews to secretary', async () => {
    const sydId = 'demo-syd';
    const localId = 'demo-local';
    const workerSession = 'as-stream-review';
    const workerKey = sessionCacheKey(sydId, workerSession);
    const secKey = sessionCacheKey(sydId, 'secretary');

    await useWorkbenchStore.getState().selectSession(sydId, workerSession);
    const sydClient = getDaemonClient(sydId)!;
    const sendDeferred = createDeferred<{ ok: boolean }>();
    vi.spyOn(sydClient, 'sendMessage').mockReturnValueOnce(sendDeferred.promise);

    let pSend!: Promise<void>;
    act(() => {
      pSend = useWorkbenchStore.getState().sendMessage('只属于 as-stream-review 的消息');
    });

    // Visible in (demo-syd, as-stream-review)
    const { rerender } = render(
      <StreamView
        serverId={sydId}
        sessionName={workerSession}
        turns={useWorkbenchStore.getState().turnsCache[workerKey]?.turns ?? []}
      />,
    );
    expect(screen.getByTestId('pending-outgoing-bubble')).toHaveTextContent(
      '只属于 as-stream-review 的消息',
    );

    // NOT visible in (demo-syd, secretary)
    rerender(
      <StreamView
        serverId={sydId}
        sessionName="secretary"
        turns={useWorkbenchStore.getState().turnsCache[secKey]?.turns ?? []}
      />,
    );
    expect(screen.queryByTestId('pending-outgoing-bubble')).not.toBeInTheDocument();

    // NOT visible in (demo-local, as-stream-review)
    rerender(
      <StreamView serverId={localId} sessionName={workerSession} turns={[]} />,
    );
    expect(screen.queryByTestId('pending-outgoing-bubble')).not.toBeInTheDocument();

    // Submitting a via_secretary BatchReview from worker places pending bubble in secretary, not worker
    const anchor = buildCommentAnchor({
      sourceType: 'turn',
      fullText: 'Review Drafts & Submit API',
      startOffset: 0,
      endOffset: 13,
      turnId: 'rev-t1',
      blockIndex: 0,
    });
    useReviewStore.getState().addItem(sydId, workerSession, anchor, '转交秘书统筹这条');
    useReviewStore.getState().setRouteMode(sydId, workerSession, 'via_secretary');

    const reviewDeferred = createDeferred<{
      ok: boolean;
      routed_to: string;
      review_id: string;
    }>();
    vi.spyOn(sydClient, 'submitReview').mockReturnValueOnce(reviewDeferred.promise);

    let pReview!: Promise<{ ok: boolean; routed_to?: string; review_id?: string }>;
    act(() => {
      pReview = useWorkbenchStore.getState().submitReview(sydId, workerSession);
    });

    expect(useWorkbenchStore.getState().pendingOutgoingBySession[secKey]).toHaveLength(1);
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[workerKey]).toHaveLength(1);

    rerender(
      <StreamView
        serverId={sydId}
        sessionName="secretary"
        turns={useWorkbenchStore.getState().turnsCache[secKey]?.turns ?? []}
      />,
    );
    expect(screen.getByTestId('pending-outgoing-bubble')).toHaveTextContent(
      '转交秘书统筹这条',
    );

    await act(async () => {
      sendDeferred.resolve({ ok: true });
      reviewDeferred.resolve({
        ok: true,
        routed_to: 'secretary',
        review_id: 'rev-20261225T064500Z-99887766',
      });
      await Promise.all([pSend, pReview]);
    });
  });

  it('reconciles accurately with time skew, quote prefixes, baseline protection, fallback assistant reply, and 120s stale cleanup', () => {
    const baseMs = Date.parse('2026-12-25T06:30:00Z');
    expect(
      normalizeOutgoingComparisonText(
        '> 引用内容\n你好世界\n\n[Attachments]\n- /tmp/a.png',
      ),
    ).toBe('引用内容 你好世界');

    // 1. Historical identical turn in baselineTurnIds or older than createdAt - 5s must NOT prematurely reconcile
    const pendingRepeat: PendingOutgoingMessage = {
      clientId: 'p-repeat',
      text: '继续',
      attachments: [],
      createdAt: baseMs,
      status: 'queued',
      baselineTurnIds: ['u-old-1'],
      baselineTurnCount: 1,
    };
    const oldHistory: Turn[] = [
      {
        turn_id: 'u-old-1',
        role: 'user',
        timestamp: new Date(baseMs - 2_000).toISOString(),
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '继续' }],
      },
      {
        turn_id: 'u-older-2',
        role: 'user',
        timestamp: new Date(baseMs - 10_000).toISOString(),
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '继续' }],
      },
    ];
    expect(reconcilePendingOutgoing(oldHistory, [pendingRepeat], baseMs + 1_000)).toHaveLength(
      1,
    );

    // Arriving within createdAt - 5s skew window reconciles cleanly
    const freshSkewTurn: Turn = {
      turn_id: 'u-new-1',
      role: 'user',
      timestamp: new Date(baseMs - 3_000).toISOString(),
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '继续' }],
    };
    expect(
      reconcilePendingOutgoing([...oldHistory, freshSkewTurn], [pendingRepeat], baseMs + 2_000),
    ).toHaveLength(0);

    // 2. Fallback A: queued item reconciled when a newer user turn is followed by a newer assistant reply
    const pendingMutated: PendingOutgoingMessage = {
      clientId: 'p-fallback-a',
      text: '原始用户消息',
      attachments: [],
      createdAt: baseMs,
      status: 'queued',
      baselineTurnIds: ['u-old-1'],
      baselineTurnCount: 1,
    };
    const mutatedTurns: Turn[] = [
      oldHistory[0],
      {
        turn_id: 'u-rewritten',
        role: 'user',
        timestamp: new Date(baseMs + 1_000).toISOString(),
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '完全不同格式的改写内容' }],
      },
      {
        turn_id: 'a-reply-after',
        role: 'assistant',
        timestamp: new Date(baseMs + 2_500).toISOString(),
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '收到并处理完毕。' }],
      },
    ];
    expect(
      reconcilePendingOutgoing(mutatedTurns, [pendingMutated], baseMs + 3_000),
    ).toHaveLength(0);

    // 3. Fallback B: 120s stale timeout clears queued item once stream has progressed, but keeps before 120s
    const pendingStale: PendingOutgoingMessage = {
      clientId: 'p-stale',
      text: '长时间排队消息',
      attachments: [],
      createdAt: baseMs,
      status: 'queued',
      baselineTurnIds: ['u-old-1'],
      baselineTurnCount: 1,
    };
    const progressedStream: Turn[] = [
      oldHistory[0],
      {
        turn_id: 'a-stream-moved',
        role: 'assistant',
        timestamp: new Date(baseMs + 60_000).toISOString(),
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '继续执行步骤中…' }],
      },
    ];
    expect(
      reconcilePendingOutgoing(
        progressedStream,
        [pendingStale],
        baseMs + PENDING_OUTGOING_STALE_MS - 1_000,
      ),
    ).toHaveLength(1);
    expect(
      reconcilePendingOutgoing(
        progressedStream,
        [pendingStale],
        baseMs + PENDING_OUTGOING_STALE_MS + 1_000,
      ),
    ).toHaveLength(0);
  });

  it('aligns outgoing sending/queued status copy across zh-CN, en, fr, and ru and defines dashed grey CSS in dark & light themes', () => {
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const sessionName = 'secretary';
    const key = sessionCacheKey(serverId, sessionName);
    const now = Date.now();

    useWorkbenchStore.setState({
      pendingOutgoingBySession: {
        [key]: [
          {
            clientId: 'p-1',
            text: '第一条发送中',
            attachments: [],
            createdAt: now,
            status: 'sending',
          },
          {
            clientId: 'p-2',
            text: '第二条排队中',
            attachments: [],
            createdAt: now + 1,
            status: 'queued',
          },
        ],
      },
    });

    const locales = ['zh-CN', 'en', 'fr', 'ru'] as const;
    const { rerender } = render(
      <StreamView serverId={serverId} sessionName={sessionName} turns={[]} />,
    );

    for (const loc of locales) {
      act(() => {
        useI18nStore.getState().setLocale(loc);
      });
      rerender(<StreamView serverId={serverId} sessionName={sessionName} turns={[]} />);

      const statuses = screen.getAllByTestId('pending-outgoing-status');
      expect(statuses).toHaveLength(2);
      expect(statuses[0]).toHaveTextContent(BUILTIN_MESSAGES[loc]['stream.outgoingSending']);
      expect(statuses[1]).toHaveTextContent(BUILTIN_MESSAGES[loc]['stream.outgoingQueued']);
    }

    // Verify theme.css defines dashed grey styling for both dark & light themes
    const cssPath = path.resolve(__dirname, '../src/styles/theme.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    expect(css).toMatch(/\.turn-card\.user\.turn-card-pending\s*\{[^}]*border:\s*1\.5px\s+dashed\s+var\(--chat-user-pending-border\)/);
    expect(css).toContain('--chat-user-pending-bg:');
    expect(css).toContain('--chat-user-pending-border:');
    expect(css).toMatch(/\[data-theme='light'\]\s+\.chat-scroll-pane\s*\{[^}]*--chat-user-pending-bg:/);
    expect(css).toContain('.turn-card.user.turn-card-pending .reply-quote-ref');
  });

  it('does not mis-reconcile back-to-back identical phrases ("继续" x2) or subsequent queued messages when the first turn + reply arrives', async () => {
    const baseMs = Date.parse('2026-12-25T06:40:00Z');
    const u0: Turn = {
      turn_id: 'u-hist-0',
      role: 'user',
      timestamp: new Date(baseMs - 60_000).toISOString(),
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '继续' }],
    };

    // 1. User sends "继续" twice back-to-back while both are queued
    const p1: PendingOutgoingMessage = {
      clientId: 'p-cont-1',
      text: '继续',
      attachments: [],
      createdAt: baseMs,
      status: 'queued',
      baselineTurnIds: ['u-hist-0'],
      baselineTurnCount: 1,
    };
    const p2: PendingOutgoingMessage = {
      clientId: 'p-cont-2',
      text: '继续',
      attachments: [],
      createdAt: baseMs + 400,
      status: 'queued',
      baselineTurnIds: ['u-hist-0'],
      baselineTurnCount: 1,
    };

    const u1: Turn = {
      turn_id: 'u-real-1',
      role: 'user',
      timestamp: new Date(baseMs + 1_000).toISOString(),
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '继续' }],
    };
    const a1: Turn = {
      turn_id: 'a-real-1',
      role: 'assistant',
      timestamp: new Date(baseMs + 2_000).toISOString(),
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '好的，第一步完成。' }],
    };

    // First "继续" arrives -> ONLY p1 is reconciled; p2 survives AND records u-real-1 as consumed
    const afterU1 = reconcilePendingOutgoing([u0, u1], [p1, p2], baseMs + 1_200);
    expect(afterU1).toHaveLength(1);
    expect(afterU1[0].clientId).toBe('p-cont-2');
    expect(afterU1[0].baselineTurnIds).toContain('u-real-1');

    // Subsequent poll / assistant reply for u1 MUST NOT falsely reconcile p2!
    const afterPoll = reconcilePendingOutgoing([u0, u1], afterU1, baseMs + 1_800);
    expect(afterPoll).toHaveLength(1);
    expect(afterPoll[0].clientId).toBe('p-cont-2');

    const afterA1 = reconcilePendingOutgoing([u0, u1, a1], afterPoll, baseMs + 2_200);
    expect(afterA1).toHaveLength(1);
    expect(afterA1[0].clientId).toBe('p-cont-2');

    // Second real "继续" arrives -> p2 cleanly reconciled
    const u2: Turn = {
      turn_id: 'u-real-2',
      role: 'user',
      timestamp: new Date(baseMs + 3_000).toISOString(),
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '继续' }],
    };
    const afterU2 = reconcilePendingOutgoing([u0, u1, a1, u2], afterA1, baseMs + 3_200);
    expect(afterU2).toHaveLength(0);

    // 2. Two different queued messages: assistant reply to #1 must NOT trigger Fallback A on #2
    const q1: PendingOutgoingMessage = {
      clientId: 'p-msg-1',
      text: '第一条任务',
      attachments: [],
      createdAt: baseMs,
      status: 'queued',
      baselineTurnIds: ['u-hist-0'],
      baselineTurnCount: 1,
    };
    const q2: PendingOutgoingMessage = {
      clientId: 'p-msg-2',
      text: '第二条任务',
      attachments: [],
      createdAt: baseMs + 500,
      status: 'queued',
      baselineTurnIds: ['u-hist-0'],
      baselineTurnCount: 1,
    };
    const uFirst: Turn = {
      turn_id: 'u-first',
      role: 'user',
      timestamp: new Date(baseMs + 1_000).toISOString(),
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '第一条任务' }],
    };
    const aFirst: Turn = {
      turn_id: 'a-first',
      role: 'assistant',
      timestamp: new Date(baseMs + 2_000).toISOString(),
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '第一条处理完了' }],
    };
    const afterQ1 = reconcilePendingOutgoing([u0, uFirst], [q1, q2], baseMs + 1_100);
    expect(afterQ1.map((x) => x.clientId)).toEqual(['p-msg-2']);
    const afterQ1Reply = reconcilePendingOutgoing(
      [u0, uFirst, aFirst],
      afterQ1,
      baseMs + 2_100,
    );
    expect(afterQ1Reply.map((x) => x.clientId)).toEqual(['p-msg-2']);

    // 3. BatchReview exact rev-... mismatch guard: different rev IDs never cross-reconcile
    const revPending: PendingOutgoingMessage = {
      clientId: 'p-rev-b',
      text: '[BatchReview pending] 划词批注反馈（目标：`secretary`，共 1 条）\n\n### #1 `turn`\n> 相同引用\n\n**批注/指令**：相同批注',
      attachments: [],
      createdAt: baseMs,
      status: 'queued',
      reviewId: 'rev-20261225T064000Z-bbbbbbbb',
    };
    const revOtherServerTurn: Turn = {
      turn_id: 'u-rev-a',
      role: 'user',
      timestamp: new Date(baseMs + 1_000).toISOString(),
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown:
            '[BatchReview rev-20261225T064000Z-aaaaaaaa] 划词批注反馈（目标：`secretary`，共 1 条）\n\n### #1 `turn`\n> 相同引用\n\n**批注/指令**：相同批注',
        },
      ],
    };
    expect(
      reconcilePendingOutgoing([revOtherServerTurn], [revPending], baseMs + 1_500),
    ).toHaveLength(1);
  });

  it('renders optimistic ReplyQuote bubble with jump-to-source & attachments and reconciles without duplicate bubbles', async () => {
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const sessionName = 'secretary';
    const key = sessionCacheKey(serverId, sessionName);
    const client = getDaemonClient(serverId)!;

    const existingTurns: Turn[] = [
      {
        turn_id: 'src-a1',
        role: 'assistant',
        timestamp: new Date(Date.now() - 5_000).toISOString(),
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '建议优先合并 ReplyQuote 与乐观发送气泡。',
          },
        ],
      },
    ];
    useWorkbenchStore.setState((s) => ({
      turnsCache: {
        ...s.turnsCache,
        [key]: {
          session: sessionName,
          engine: 'agy',
          turns: existingTurns,
          tui_state: { status: 'idle' },
        },
      },
    }));

    const deferred = createDeferred<{ ok: boolean; via?: string }>();
    vi.spyOn(client, 'sendMessage').mockReturnValueOnce(deferred.promise);
    vi.spyOn(client, 'getSessionTurns').mockImplementation(async () => ({
      ...(useWorkbenchStore.getState().turnsCache[key] ?? {
        session: sessionName,
        engine: 'agy',
        turns: existingTurns,
        tui_state: { status: 'idle' },
      }),
    }));

    const replyText = formatReplyQuoteMessage(
      {
        turnId: 'src-a1',
        role: 'assistant',
        excerpt: '建议优先合并 ReplyQuote 与乐观发送气泡。',
      },
      '同意，顺便看下附件日志',
    );
    rememberReplySourceHint(
      key,
      '建议优先合并 ReplyQuote 与乐观发送气泡。',
      'src-a1',
    );
    const replyAttachments: UploadedAttachment[] = [
      {
        id: 'att-reply-1',
        filename: 'reply-shot.png',
        mime_type: 'image/png',
        remote_path: '/tmp/.user_uploaded/reply-shot.png',
        preview_data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
      },
      {
        id: 'att-reply-2',
        filename: 'diff.patch',
        mime_type: 'text/plain',
        remote_path: '/tmp/diff.patch',
      },
    ];

    const { rerender } = render(
      <StreamView serverId={serverId} sessionName={sessionName} turns={existingTurns} />,
    );

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = useWorkbenchStore
        .getState()
        .sendMessage(replyText, replyAttachments);
    });

    const pendingBubble = screen.getByTestId('pending-outgoing-bubble');
    expect(pendingBubble).toHaveAttribute('data-pending-status', 'sending');
    expect(pendingBubble.querySelector('.turn-card-reply-quote')).not.toBeNull();
    const replyQuoteCard = within(pendingBubble).getByTestId('reply-quote-bubble');
    expect(within(replyQuoteCard).getByTestId('reply-quote-ref')).toHaveTextContent(
      '建议优先合并 ReplyQuote 与乐观发送气泡。',
    );
    expect(within(replyQuoteCard).getByTestId('reply-quote-ref').tagName).toBe('BUTTON');
    expect(within(replyQuoteCard).getByTestId('reply-quote-body')).toHaveTextContent(
      '同意，顺便看下附件日志',
    );
    expect(within(replyQuoteCard).getByAltText('reply-shot.png')).toBeInTheDocument();
    expect(replyQuoteCard).toHaveTextContent('diff.patch');

    await act(async () => {
      deferred.resolve({ ok: true, via: 'tmux' });
      await sendPromise;
    });
    expect(screen.getByTestId('pending-outgoing-bubble')).toHaveAttribute(
      'data-pending-status',
      'queued',
    );

    // Real ReplyQuote turn arrives (split across blocks + [Attachments]) -> zero duplicates
    const realReplyTurn: Turn = {
      turn_id: 'u-reply-real-1',
      role: 'user',
      timestamp: new Date().toISOString(),
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: '> ↩ 回复：建议优先合并 ReplyQuote 与乐观发送气泡。',
        },
        {
          block_index: 1,
          type: 'markdown',
          raw_markdown:
            '同意，顺便看下附件日志\n\n[Attachments]\n- /tmp/.user_uploaded/reply-shot.png\n- /tmp/diff.patch',
        },
      ],
    };
    act(() => {
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        type: 'turn.appended',
        session: sessionName,
        payload: { turn: realReplyTurn },
      });
    });

    const nextTurns = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
    rerender(
      <StreamView serverId={serverId} sessionName={sessionName} turns={nextTurns} />,
    );

    expect(screen.queryByTestId('pending-outgoing-bubble')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('reply-quote-bubble')).toHaveLength(1);
    expect(screen.getAllByText('同意，顺便看下附件日志')).toHaveLength(1);
  });

  it('auto-cleans stale queued bubbles after 120s via timer even when no new turns ever arrive', async () => {
    vi.useFakeTimers();
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const sessionName = 'secretary';
    const key = sessionCacheKey(serverId, sessionName);
    const client = getDaemonClient(serverId)!;

    vi.spyOn(client, 'sendMessage').mockResolvedValueOnce({ ok: true, via: 'tmux' });
    vi.spyOn(client, 'getSessionTurns').mockImplementation(async () => ({
      ...(useWorkbenchStore.getState().turnsCache[key] ?? {
        session: sessionName,
        engine: 'agy',
        turns: [],
        tui_state: { status: 'idle' },
      }),
    }));

    await act(async () => {
      await useWorkbenchStore
        .getState()
        .sendMessage('永远不会出现在 transcript 中的测试消息');
    });

    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toHaveLength(1);
    expect(getActivePendingOutgoingTimerCount()).toBe(1);

    // Still present just before 120s
    await act(async () => {
      vi.advanceTimersByTime(PENDING_OUTGOING_STALE_MS - 1_000);
    });
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toHaveLength(1);

    // Automatically cleaned up at 120s with zero dangling timers
    await act(async () => {
      vi.advanceTimersByTime(1_500);
    });
    expect(useWorkbenchStore.getState().pendingOutgoingBySession[key]).toBeUndefined();
    expect(getActivePendingOutgoingTimerCount()).toBe(0);
  });
});
