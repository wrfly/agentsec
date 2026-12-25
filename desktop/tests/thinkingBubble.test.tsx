import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { StreamView } from '../src/components/StreamView';
import { useI18nStore, type BuiltinLocaleId } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import {
  OPTIMISTIC_TURN_PREFIX,
  PENDING_REPLY_TTL_MS,
  clearAllPendingReplyTimers,
  getActivePendingReplyTimerCount,
  getDaemonClient,
  sessionCacheKey,
  shouldShowThinkingBubble,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { SessionStatus, SessionSummary, TuiState, Turn } from '../src/types/protocol';

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    name: 'secretary',
    role: 'secretary',
    engine: 'agy',
    status: 'idle',
    dir: '/home/dev/github/claudesec',
    has_pty: true,
    ...overrides,
  };
}

function makeTurns(): Turn[] {
  return [
    {
      turn_id: 'u-1',
      role: 'user',
      timestamp: '14:00:00',
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '帮我检查一下构建状态' }],
    },
    {
      turn_id: 'a-1',
      role: 'assistant',
      author: 'secretary',
      timestamp: '14:00:08',
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '好的，我先看一下最新日志。' }],
    },
  ];
}

function seedSessionStore(opts: {
  serverId?: string;
  session?: SessionSummary;
  tuiState?: TuiState;
  turns?: Turn[];
  pendingReply?: {
    sentAt: number;
    baselineAssistantTurnId: string | null;
    sawActiveTui: boolean;
  };
}) {
  const serverId = opts.serverId ?? 'srv-think';
  const session = opts.session ?? makeSession();
  const turns = opts.turns ?? makeTurns();
  const key = sessionCacheKey(serverId, session.name);

  useWorkbenchStore.setState({
    mode: 'live',
    selectedServerId: serverId,
    activeServerId: serverId,
    activeSessionName: session.name,
    serverOrder: [serverId],
    servers: {
      [serverId]: {
        profile: {
          id: serverId,
          name: 'Local Daemon',
          kind: 'local',
          url: 'http://127.0.0.1:17830',
        },
        connectionStatus: 'connected',
        state: {
          server: {
            server_id: serverId,
            hostname: 'devbox',
            platform: 'linux',
            version: '2.0.0',
            home: '/home/dev/.agentsec',
          },
          sessions: [session],
          decisions: [],
          todos: [],
          reminders: [],
          updated_at: '2026-12-24T14:00:00Z',
        },
      },
    },
    turnsCache: opts.tuiState
      ? {
          [key]: {
            session: session.name,
            engine: session.engine,
            turns,
            tui_state: opts.tuiState,
          },
        }
      : {},
    pendingReplyBySession: opts.pendingReply ? { [key]: opts.pendingReply } : {},
  });

  return { serverId, session, turns, key };
}

describe('Dynamic Thinking Chat Bubble', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAllPendingReplyTimers();
    useI18nStore.getState().resetI18nState();
    useReviewStore.getState().resetAll();
    useWorkbenchStore.setState({
      servers: {},
      serverOrder: [],
      turnsCache: {},
      pendingReplyBySession: {},
    });
  });

  afterEach(() => {
    clearAllPendingReplyTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('shouldShowThinkingBubble state classification', () => {
    it('returns true for active thinking, tool, streaming, and optimistic waiting states', () => {
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ status: 'idle' }),
          tuiState: { status: 'thinking' },
        }),
      ).toBe(true);

      expect(
        shouldShowThinkingBubble({
          session: makeSession({ name: 'worker-1', role: 'worker', status: 'running' }),
          tuiState: { status: 'tool', active_tool: 'run_command' },
        }),
      ).toBe(true);

      expect(
        shouldShowThinkingBubble({
          session: makeSession({ name: 'worker-1', role: 'worker', status: 'running' }),
          tuiState: { status: 'streaming' },
        }),
      ).toBe(true);

      // Optimistic post-send waiting window right after sending a message to idle secretary
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ status: 'idle' }),
          tuiState: { status: 'idle' },
          pendingReply: true,
        }),
      ).toBe(true);

      // Optimistic user turn at tail of turns before transcript flushes
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ status: 'idle' }),
          tuiState: { status: 'idle' },
          turns: [
            ...makeTurns(),
            {
              turn_id: `${OPTIMISTIC_TURN_PREFIX}1735000000000-1`,
              role: 'user',
              timestamp: '2026-12-24T14:01:00Z',
              blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '进度如何？' }],
            },
          ],
        }),
      ).toBe(true);

      // Headless DirectSecretary running without PTY capture
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ status: 'running', has_pty: false }),
          tuiState: { status: 'idle' },
        }),
      ).toBe(true);
    });

    it('never returns true for idle, done, shelved, failed, blocked, exited, or permission states', () => {
      // Idle / needs_attention / discussing with idle TUI
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ status: 'idle' }),
          tuiState: { status: 'idle' },
        }),
      ).toBe(false);
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ status: 'needs_attention' }),
          tuiState: { status: 'idle' },
        }),
      ).toBe(false);
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ name: 'w-disc', role: 'worker', status: 'discussing' }),
          tuiState: { status: 'idle' },
        }),
      ).toBe(false);

      // PTY-backed running worker whose TUI is already back at idle prompt
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ name: 'w-run', role: 'worker', status: 'running', has_pty: true }),
          tuiState: { status: 'idle' },
        }),
      ).toBe(false);

      // Terminal / inactive / blocked / WAITING statuses must NEVER show even if stale TUI/pending flags exist
      const blockedOrStopped: string[] = [
        'done',
        'shelved',
        'exited',
        'closed',
        'archived',
        'failed',
        'blocked',
        'stuck',
        'waiting',
        'waiting_permission',
      ];
      for (const st of blockedOrStopped) {
        expect(
          shouldShowThinkingBubble({
            session: makeSession({ status: st as SessionStatus }),
            tuiState: { status: 'thinking' },
            pendingReply: true,
          }),
          `status=${st} must never show thinking bubble`,
        ).toBe(false);
      }

      // WAITING raw_state (e.g. worker waiting on background CI / gh run watch) must NEVER show
      expect(
        shouldShowThinkingBubble({
          session: makeSession({
            name: 'w-ci',
            role: 'worker',
            status: 'running',
            raw_state: 'WAITING',
            has_pty: true,
          }),
          tuiState: { status: 'tool', active_tool: 'gh run watch' },
          pendingReply: false,
        }),
      ).toBe(false);

      // Switching to a PTY-backed running worker before tuiState loads must NOT flash a thinking bubble
      expect(
        shouldShowThinkingBubble({
          session: makeSession({
            name: 'w-pty-loading',
            role: 'worker',
            status: 'running',
            has_pty: true,
          }),
          tuiState: undefined,
          pendingReply: false,
        }),
      ).toBe(false);

      // Once pendingReply is explicitly false (cleared by interrupt / TTL / active->idle),
      // an unflushed optimistic user turn at tail must NOT resurrect the thinking bubble
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ status: 'idle', has_pty: true }),
          tuiState: { status: 'idle' },
          pendingReply: false,
          turns: [
            ...makeTurns(),
            {
              turn_id: `${OPTIMISTIC_TURN_PREFIX}1735000000000-9`,
              role: 'user',
              timestamp: '2026-12-24T14:01:00Z',
              blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '已中断的消息' }],
            },
          ],
        }),
      ).toBe(false);

      // Permission prompt dialog / error TUI state must never show
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ status: 'running' }),
          tuiState: {
            status: 'waiting_permission',
            prompt_dialog: {
              kind: 'permission',
              title: 'Allow command?',
              command_or_detail: 'rm -rf dist',
              options: [],
            },
          },
          pendingReply: true,
        }),
      ).toBe(false);
      expect(
        shouldShowThinkingBubble({
          session: makeSession({ status: 'running' }),
          tuiState: { status: 'error' },
          pendingReply: true,
        }),
      ).toBe(false);
    });
  });

  describe('StreamView rendering, transitions, and auto-scroll', () => {
    it('renders left-aligned animated thinking bubble at the bottom during active thinking and hides immediately when idle', () => {
      const { serverId, turns } = seedSessionStore({
        session: makeSession({ name: 'secretary', status: 'running' }),
        tuiState: { status: 'thinking' },
      });

      render(<StreamView serverId={serverId} sessionName="secretary" turns={turns} />);

      const bubble = screen.getByTestId('thinking-bubble');
      expect(bubble).toBeInTheDocument();
      expect(bubble).toHaveAttribute('role', 'status');
      expect(bubble).toHaveClass('turn-row', 'assistant', 'thinking-bubble-row');
      const card = bubble.querySelector('.turn-card.assistant.thinking-bubble-card');
      expect(card).not.toBeNull();
      const labelEl = card!.querySelector('.thinking-bubble-label');
      const dotsEl = card!.querySelector('.thinking-dots');
      expect(labelEl).not.toBeNull();
      expect(dotsEl).not.toBeNull();
      expect(
        labelEl!.compareDocumentPosition(dotsEl!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(bubble.querySelectorAll('.thinking-dot')).toHaveLength(3);
      expect(bubble).toHaveTextContent('正在思考');
      expect(bubble.textContent).not.toContain('...');

      // Verify bubble is positioned at the very bottom after all turn rows
      const pane = screen.getByTestId('stream-scroll-pane');
      const rows = pane.querySelectorAll('.turn-row');
      expect(rows[rows.length - 1]).toBe(bubble);

      // Transition back to idle via WS event -> bubble disappears immediately
      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'tui.state',
          session: 'secretary',
          payload: { tui_state: { status: 'idle' } },
        });
      });

      expect(screen.queryByTestId('thinking-bubble')).not.toBeInTheDocument();
    });

    it('renders during optimistic post-send waiting window and disappears once assistant reply arrives', () => {
      const turns = makeTurns();
      const { serverId, key } = seedSessionStore({
        session: makeSession({ name: 'secretary', status: 'idle' }),
        tuiState: { status: 'idle' },
        turns,
        pendingReply: {
          sentAt: Date.now(),
          baselineAssistantTurnId: 'a-1',
          sawActiveTui: false,
        },
      });

      const { rerender } = render(
        <StreamView serverId={serverId} sessionName="secretary" turns={turns} />,
      );

      expect(screen.getByTestId('thinking-bubble')).toBeInTheDocument();

      // Assistant reply arrives -> pendingReply clears and bubble disappears immediately
      const replyTurn: Turn = {
        turn_id: 'a-2',
        role: 'assistant',
        author: 'secretary',
        timestamp: '14:00:15',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '构建全部通过。' }],
      };
      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'turn.appended',
          session: 'secretary',
          payload: { turn: replyTurn },
        });
      });

      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeUndefined();
      rerender(
        <StreamView
          serverId={serverId}
          sessionName="secretary"
          turns={[...turns, replyTurn]}
        />,
      );
      expect(screen.queryByTestId('thinking-bubble')).not.toBeInTheDocument();
    });

    it('enters thinking bubble right after sendMessage on an idle session and clears cleanly on active->idle or permission dialog', async () => {
      await useWorkbenchStore.getState().enterDemoMode();
      const serverId = useWorkbenchStore.getState().selectedServerId;
      const key = sessionCacheKey(serverId, 'secretary');
      const client = getDaemonClient(serverId)!;

      // Simulate real daemon sendMessage (acks delivery without instant assistant reply)
      vi.spyOn(client, 'sendMessage').mockResolvedValue({ ok: true, via: 'tmux' });
      vi.spyOn(client, 'getSessionTurns').mockImplementation(async () => ({
        ...(useWorkbenchStore.getState().turnsCache[key] ?? {
          session: 'secretary',
          engine: 'agy',
          turns: [],
          tui_state: { status: 'idle' },
        }),
      }));

      const initialTurns = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
      const { rerender } = render(
        <StreamView serverId={serverId} sessionName="secretary" turns={initialTurns} />,
      );
      expect(screen.queryByTestId('thinking-bubble')).not.toBeInTheDocument();

      // Send a message -> optimistic user turn + pendingReply activate immediately
      await act(async () => {
        await useWorkbenchStore.getState().sendMessage('请帮我汇总今天的 PR 进展');
      });

      const afterSendTurns = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
      rerender(
        <StreamView serverId={serverId} sessionName="secretary" turns={afterSendTurns} />,
      );
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeDefined();
      expect(screen.getByTestId('thinking-bubble')).toBeInTheDocument();

      // Real user turn flushes (reconciling pending outgoing) while still waiting -> stays visible
      const realUserTurn: Turn = {
        turn_id: 'srv-user-99',
        role: 'user',
        timestamp: new Date().toISOString(),
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '请帮我汇总今天的 PR 进展',
          },
        ],
      };
      const flushedTurns = [...afterSendTurns, realUserTurn];
      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'turn.appended',
          session: 'secretary',
          payload: { turn: realUserTurn },
        });
      });
      rerender(
        <StreamView serverId={serverId} sessionName="secretary" turns={flushedTurns} />,
      );
      expect(screen.getByTestId('thinking-bubble')).toBeInTheDocument();

      // TUI enters thinking -> stays visible and marks sawActiveTui
      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'tui.state',
          session: 'secretary',
          payload: { tui_state: { status: 'thinking' } },
        });
      });
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]?.sawActiveTui).toBe(
        true,
      );
      expect(screen.getByTestId('thinking-bubble')).toBeInTheDocument();

      // TUI returns to idle -> pendingReply clears and thinking bubble vanishes immediately
      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'tui.state',
          session: 'secretary',
          payload: { tui_state: { status: 'idle' } },
        });
      });
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeUndefined();
      expect(screen.queryByTestId('thinking-bubble')).not.toBeInTheDocument();

      // Send another message, then receive a permission dialog -> bubble vanishes immediately
      await act(async () => {
        await useWorkbenchStore.getState().sendMessage('帮我跑一下测试');
      });
      const turns2 = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
      rerender(
        <StreamView serverId={serverId} sessionName="secretary" turns={turns2} />,
      );
      expect(screen.getByTestId('thinking-bubble')).toBeInTheDocument();

      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'tui.dialog',
          session: 'secretary',
          payload: {
            dialog: {
              kind: 'permission',
              title: 'Run pytest?',
              command_or_detail: 'pytest -q',
              options: [{ label: 'Allow', keys: ['1'], style: 'primary' }],
            },
          },
        });
      });
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeUndefined();
      expect(screen.queryByTestId('thinking-bubble')).not.toBeInTheDocument();
    });

    it('does not render for idle, done, shelved, failed, or blocked sessions', () => {
      for (const status of ['idle', 'done', 'shelved', 'failed', 'blocked'] as string[]) {
        const { serverId, turns } = seedSessionStore({
          session: makeSession({
            name: `worker-${status}`,
            role: 'worker',
            status: status as SessionStatus,
          }),
          tuiState: { status: 'idle' },
        });

        const { unmount } = render(
          <StreamView
            serverId={serverId}
            sessionName={`worker-${status}`}
            turns={turns}
          />,
        );

        expect(
          screen.queryByTestId('thinking-bubble'),
          `status=${status} should not render thinking bubble`,
        ).not.toBeInTheDocument();
        unmount();
      }
    });

    it('smoothly auto-scrolls to bottom when thinking bubble appears while near bottom, without hijacking when scrolled up', () => {
      const { serverId, turns } = seedSessionStore({
        session: makeSession({ name: 'secretary', status: 'idle' }),
        tuiState: { status: 'idle' },
      });

      render(<StreamView serverId={serverId} sessionName="secretary" turns={turns} />);

      const pane = screen.getByTestId('stream-scroll-pane');
      let currentScrollHeight = 1000;
      Object.defineProperty(pane, 'scrollHeight', {
        configurable: true,
        get: () => currentScrollHeight,
      });
      Object.defineProperty(pane, 'clientHeight', {
        configurable: true,
        get: () => 400,
      });
      const scrollToMock = vi.fn(({ top }: ScrollToOptions) => {
        if (typeof top === 'number') {
          pane.scrollTop = top;
        }
      });
      pane.scrollTo = scrollToMock as unknown as typeof pane.scrollTo;

      // User is sitting at the bottom (1000 - 600 - 400 = 0 <= 96)
      pane.scrollTop = 600;
      fireEvent.scroll(pane);

      // Thinking bubble appears and expands scrollHeight -> smoothly sticks to bottom
      currentScrollHeight = 1064;
      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'tui.state',
          session: 'secretary',
          payload: { tui_state: { status: 'thinking' } },
        });
      });

      expect(screen.getByTestId('thinking-bubble')).toBeInTheDocument();
      expect(scrollToMock).toHaveBeenCalledWith({ top: 1064, behavior: 'smooth' });
      expect(pane.scrollTop).toBe(1064);

      // Return to idle, then user scrolls up to read history
      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'tui.state',
          session: 'secretary',
          payload: { tui_state: { status: 'idle' } },
        });
      });
      scrollToMock.mockClear();
      pane.scrollTop = 100;
      fireEvent.scroll(pane);

      // Thinking bubble re-appears while user is scrolled up -> must NOT hijack scroll
      currentScrollHeight = 1120;
      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'tui.state',
          session: 'secretary',
          payload: { tui_state: { status: 'thinking' } },
        });
      });

      expect(scrollToMock).not.toHaveBeenCalled();
      expect(pane.scrollTop).toBe(100);
    });

    it('renders localized thinking copy across all 4 built-in languages (zh-CN, en, fr, ru)', () => {
      const expectedByLocale: Record<BuiltinLocaleId, string> = {
        'zh-CN': '正在思考',
        en: 'Thinking',
        fr: 'Réflexion en cours',
        ru: 'Думаю',
      };

      const { serverId, turns } = seedSessionStore({
        session: makeSession({ name: 'secretary', status: 'running' }),
        tuiState: { status: 'thinking' },
      });

      render(<StreamView serverId={serverId} sessionName="secretary" turns={turns} />);

      for (const [locale, expectedText] of Object.entries(expectedByLocale) as Array<
        [BuiltinLocaleId, string]
      >) {
        act(() => {
          useI18nStore.getState().setLocale(locale);
        });
        const bubble = screen.getByTestId('thinking-bubble');
        expect(bubble.textContent).toBe(expectedText);
        expect(bubble.textContent).not.toContain('...');
      }
    });

    it('includes prefers-reduced-motion rules for thinking bubble animations in theme.css', () => {
      const css = fs.readFileSync(
        path.resolve(__dirname, '../src/styles/theme.css'),
        'utf8',
      );
      expect(css).toContain('@keyframes thinking-dot-bounce');
      expect(css).toContain('@media (prefers-reduced-motion: reduce)');
      expect(css).toMatch(
        /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.thinking-dot\s*\{[\s\S]*animation:\s*none;/,
      );
    });

    it('clears pendingReplyBySession and cancels its 20s timer on send failure, interrupt, reply, and server removal', async () => {
      await useWorkbenchStore.getState().enterDemoMode();
      const serverId = useWorkbenchStore.getState().selectedServerId;
      const key = sessionCacheKey(serverId, 'secretary');
      const client = getDaemonClient(serverId)!;

      // 1. In-flight send sets pendingReply immediately, and rejection clears it + cancels timer
      let rejectSend!: (err: Error) => void;
      vi.spyOn(client, 'sendMessage').mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          }),
      );

      const failingSendPromise = useWorkbenchStore
        .getState()
        .sendMessage('这条消息会触发 409/网络失败');

      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeDefined();
      expect(getActivePendingReplyTimerCount()).toBe(1);

      rejectSend(new Error('HTTP 409 draft conflict'));
      await expect(failingSendPromise).rejects.toThrow('HTTP 409 draft conflict');
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeUndefined();
      expect(getActivePendingReplyTimerCount()).toBe(0);

      // 2. Non-throwing { ok: false } response also clears pendingReply + timer
      vi.spyOn(client, 'sendMessage').mockResolvedValueOnce({ ok: false, via: 'tmux' });
      await useWorkbenchStore.getState().sendMessage('被拒绝注入的消息');
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeUndefined();
      expect(getActivePendingReplyTimerCount()).toBe(0);

      // 3. Synchronous DirectSecretary reply clears pendingReply + timer immediately
      vi.spyOn(client, 'sendMessage').mockResolvedValueOnce({
        ok: true,
        via: 'direct_secretary',
        reply: '已完成同步回复',
      } as unknown as { ok: boolean; via?: string });
      await useWorkbenchStore.getState().sendMessage('同步回复测试');
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeUndefined();
      expect(getActivePendingReplyTimerCount()).toBe(0);

      // 4. Interrupt clears pendingReply, cancels timer, and hides bubble even if optimistic turn wasn't flushed yet
      vi.spyOn(client, 'sendMessage').mockResolvedValueOnce({ ok: true, via: 'tmux' });
      vi.spyOn(client, 'controlSession').mockResolvedValueOnce({ ok: true });
      await useWorkbenchStore.getState().sendMessage('稍后会被 interrupt');
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeDefined();
      expect(getActivePendingReplyTimerCount()).toBe(1);

      const pendingOut = useWorkbenchStore.getState().pendingOutgoingBySession[key] ?? [];
      expect(
        pendingOut.some(
          (p) => p.text === '稍后会被 interrupt' && p.status === 'queued',
        ),
      ).toBe(true);
      const turnsWithOpt = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];

      const { rerender, unmount } = render(
        <StreamView serverId={serverId} sessionName="secretary" turns={turnsWithOpt} />,
      );
      expect(screen.getByTestId('thinking-bubble')).toBeInTheDocument();

      await act(async () => {
        await useWorkbenchStore.getState().controlSession('interrupt');
      });
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeUndefined();
      expect(getActivePendingReplyTimerCount()).toBe(0);
      rerender(
        <StreamView serverId={serverId} sessionName="secretary" turns={turnsWithOpt} />,
      );
      expect(screen.queryByTestId('thinking-bubble')).not.toBeInTheDocument();
      unmount();

      // 5. Removing a server cleans up both pendingReplyBySession and its timer
      vi.spyOn(client, 'sendMessage').mockResolvedValueOnce({ ok: true, via: 'tmux' });
      await useWorkbenchStore.getState().sendMessage('移除服务器前发送');
      expect(getActivePendingReplyTimerCount()).toBe(1);
      await useWorkbenchStore.getState().removeServer(serverId);
      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeUndefined();
      expect(getActivePendingReplyTimerCount()).toBe(0);
    });

    it('handles agy secretary lifecycle reliably even when session.status stays stale running after TUI returns idle', () => {
      const turns = makeTurns();
      const { serverId } = seedSessionStore({
        session: makeSession({
          name: 'secretary',
          role: 'secretary',
          engine: 'agy',
          status: 'idle',
          has_pty: true,
        }),
        tuiState: { status: 'idle' },
        turns,
      });

      const { rerender } = render(
        <StreamView serverId={serverId} sessionName="secretary" turns={turns} />,
      );
      expect(screen.queryByTestId('thinking-bubble')).not.toBeInTheDocument();

      // agy secretary becomes busy: state.updated reports status='running' and tui.state reports 'thinking'
      act(() => {
        const curState = useWorkbenchStore.getState().servers[serverId].state!;
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'state.updated',
          payload: {
            state: {
              ...curState,
              sessions: curState.sessions.map((s) =>
                s.name === 'secretary' ? { ...s, status: 'running' as const } : s,
              ),
            },
          },
        });
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'tui.state',
          session: 'secretary',
          payload: { tui_state: { status: 'thinking' } },
        });
      });
      expect(screen.getByTestId('thinking-bubble')).toBeInTheDocument();

      // agy finishes turn: reply arrives and tui.state returns idle, while session.status stays stale 'running'
      const replyTurn: Turn = {
        turn_id: 'a-agy-2',
        role: 'assistant',
        author: 'secretary',
        timestamp: '14:00:25',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '已检查完毕。' }],
      };
      act(() => {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'turn.appended',
          session: 'secretary',
          payload: { turn: replyTurn },
        });
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          type: 'tui.state',
          session: 'secretary',
          payload: { tui_state: { status: 'idle' } },
        });
      });
      rerender(
        <StreamView
          serverId={serverId}
          sessionName="secretary"
          turns={[...turns, replyTurn]}
        />,
      );
      expect(screen.queryByTestId('thinking-bubble')).not.toBeInTheDocument();
    });

    it('clears pendingReplyBySession automatically when 20s TTL expires and hides bubble', async () => {
      vi.useFakeTimers();
      await useWorkbenchStore.getState().enterDemoMode();
      const serverId = useWorkbenchStore.getState().selectedServerId;
      const key = sessionCacheKey(serverId, 'secretary');
      const client = getDaemonClient(serverId)!;
      vi.spyOn(client, 'sendMessage').mockResolvedValue({ ok: true, via: 'tmux' });
      vi.spyOn(client, 'getSessionTurns').mockImplementation(async () => ({
        ...(useWorkbenchStore.getState().turnsCache[key] ?? {
          session: 'secretary',
          engine: 'agy',
          turns: [],
          tui_state: { status: 'idle' },
        }),
      }));

      await act(async () => {
        await useWorkbenchStore.getState().sendMessage('测试 20s TTL 超时清理');
      });
      const turnsAfterSend = useWorkbenchStore.getState().turnsCache[key]?.turns ?? [];
      render(
        <StreamView serverId={serverId} sessionName="secretary" turns={turnsAfterSend} />,
      );
      expect(screen.getByTestId('thinking-bubble')).toBeInTheDocument();
      expect(getActivePendingReplyTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(PENDING_REPLY_TTL_MS + 50);
      });

      expect(useWorkbenchStore.getState().pendingReplyBySession[key]).toBeUndefined();
      expect(getActivePendingReplyTimerCount()).toBe(0);
      expect(screen.queryByTestId('thinking-bubble')).not.toBeInTheDocument();
    });
  });
});
