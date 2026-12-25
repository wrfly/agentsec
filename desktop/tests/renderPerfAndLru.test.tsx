import fs from 'node:fs';
import path from 'node:path';
import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../src/App';
import { BottomStatusBar } from '../src/components/BottomStatusBar';
import { MainWorkspace } from '../src/components/MainWorkspace';
import { HighlightedCodeBlock, MarkdownRenderer } from '../src/components/MarkdownRenderer';
import { RightInspector } from '../src/components/RightInspector';
import { SessionSidebar } from '../src/components/SessionSidebar';
import {
  STREAM_INITIAL_WINDOW,
  STREAM_LOAD_MORE_STEP,
  STREAM_WINDOW_THRESHOLD,
  StreamView,
} from '../src/components/StreamView';
import { TerminalDrawer } from '../src/components/TerminalDrawer';
import * as batchReviewParser from '../src/review/batchReviewParser';
import { useReviewStore } from '../src/review/reviewStore';
import {
  MAX_CACHED_SESSIONS,
  clearAllPendingReplyTimers,
  getDaemonClient,
  sessionCacheKey,
  upsertLruRecord,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import { useI18nStore } from '../src/i18n';
import type { SessionInspector, SessionSummary, Turn } from '../src/types/protocol';

const mockTermInstances: Array<{
  options: { cursorBlink?: boolean };
  dispose: () => void;
}> = [];

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 110;
    rows = 24;
    options: { cursorBlink?: boolean };
    constructor(opts?: { cursorBlink?: boolean }) {
      this.options = { cursorBlink: opts?.cursorBlink ?? true };
      mockTermInstances.push(this);
    }
    loadAddon() {}
    open() {}
    write() {}
    onData() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    dispose() {}
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit() {}
  },
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class MockWebglAddon {
    onContextLoss() {}
    dispose() {}
  },
}));

function makeTurn(index: number, overrides: Partial<Turn> = {}): Turn {
  const isUser = index % 2 === 1;
  return {
    turn_id: `turn-${index}`,
    role: isUser ? 'user' : 'assistant',
    timestamp: `14:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`,
    blocks: [
      {
        block_index: 0,
        type: 'markdown',
        section_heading: '',
        raw_markdown: isUser
          ? `User prompt message #${index}`
          : `Assistant reply message #${index} with **markdown** content.`,
      },
    ],
    ...overrides,
  };
}

function makeSession(name: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    name,
    role: name === 'secretary' ? 'secretary' : 'worker',
    engine: 'agy',
    status: 'running',
    dir: '/home/dev/github/claudesec',
    has_pty: true,
    ...overrides,
  };
}

function makeInspector(session: string): SessionInspector {
  return {
    session,
    worker_meta: { name: session, role: session === 'secretary' ? 'secretary' : 'worker' },
    steps: [],
    subtasks: [],
    children: [],
    git_diff: { repo_dir: '/home/dev/github/claudesec', files: [] },
    reports: [],
    leftovers: [],
  };
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function setDocumentVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    value: state === 'hidden',
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('Frontend Render Performance, Zustand Selectors, GPU Pause & LRU Cache', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAllPendingReplyTimers();
    mockTermInstances.length = 0;
    useI18nStore.getState().resetI18nState();
    useReviewStore.getState().resetAll();
    setDocumentVisibility('visible');
    useWorkbenchStore.setState({
      mode: 'live',
      servers: {},
      serverOrder: [],
      activeServerId: 'all',
      selectedServerId: '',
      activeSessionName: 'secretary',
      navStack: [],
      viewTab: 'stream',
      terminalMode: 'closed',
      outlineOpen: true,
      turnsCache: {},
      inspectorCache: {},
      pendingReplyBySession: {},
      localBootstrap: null,
      toast: null,
    });
  });

  afterEach(() => {
    setDocumentVisibility('visible');
    vi.restoreAllMocks();
  });

  it('has zero bare useWorkbenchStore() calls anywhere in desktop/src and wraps MarkdownRenderer/HighlightedCodeBlock in React.memo', () => {
    const srcRoot = path.resolve(__dirname, '../src');
    const files = walkTsFiles(srcRoot);
    const bareCalls: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (/\buseWorkbenchStore\(\s*\)/.test(content)) {
        bareCalls.push(path.relative(srcRoot, file));
      }
    }
    expect(bareCalls).toEqual([]);

    // React.memo components carry React's memo $$typeof symbol
    expect((MarkdownRenderer as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo'),
    );
    expect((HighlightedCodeBlock as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo'),
    );
    expect((StreamView as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo'),
    );
  });

  it('does NOT re-render StreamView or MainWorkspace on background unrelated session tui.state ticks', () => {
    const serverId = 'srv-perf';
    const secKey = sessionCacheKey(serverId, 'secretary');
    const bgKey = sessionCacheKey(serverId, 'worker-bg');
    const initialTurns = [makeTurn(1), makeTurn(2), makeTurn(3), makeTurn(4)];

    useWorkbenchStore.setState({
      mode: 'live',
      selectedServerId: serverId,
      activeServerId: serverId,
      activeSessionName: 'secretary',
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
            sessions: [
              makeSession('secretary', { status: 'idle' }),
              makeSession('worker-bg', { status: 'running' }),
            ],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: '2026-12-25T06:00:00Z',
          },
        },
      },
      turnsCache: {
        [secKey]: {
          session: 'secretary',
          engine: 'agy',
          turns: initialTurns,
          tui_state: { status: 'idle' },
        },
        [bgKey]: {
          session: 'worker-bg',
          engine: 'agy',
          turns: [makeTurn(10)],
          tui_state: { status: 'thinking', spinner_text: 'tick 0', stream_tokens: 10 },
        },
      },
      inspectorCache: {
        [secKey]: makeInspector('secretary'),
      },
    });

    const streamRenderSpy = vi.fn();
    const workspaceRenderSpy = vi.fn();
    const parseSpy = vi.spyOn(batchReviewParser, 'parseBatchReviewTurn');

    render(
      <Profiler id="workspace" onRender={workspaceRenderSpy}>
        <MainWorkspace />
      </Profiler>,
    );
    const { rerender } = render(
      <Profiler id="stream" onRender={streamRenderSpy}>
        <StreamView serverId={serverId} sessionName="secretary" turns={initialTurns} />
      </Profiler>,
    );

    const streamCallsBefore = streamRenderSpy.mock.calls.length;
    const workspaceCallsBefore = workspaceRenderSpy.mock.calls.length;
    const parseCallsBefore = parseSpy.mock.calls.length;
    const serversRefBefore = useWorkbenchStore.getState().servers;
    const turnsCacheRefBefore = useWorkbenchStore.getState().turnsCache;

    // Emit 15 rapid background tui.state events (same status='thinking', ticking spinner/tokens)
    act(() => {
      for (let i = 1; i <= 15; i += 1) {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          id: 500 + i,
          type: 'tui.state',
          session: 'worker-bg',
          payload: {
            tui_state: {
              status: 'thinking',
              spinner_text: `tick ${i}`,
              stream_tokens: 10 + i * 25,
              prompt_dialog: null,
            },
          },
        });
      }
    });

    // Store object references must remain strictly identical -> zero subscriber churn
    expect(useWorkbenchStore.getState().servers).toBe(serversRefBefore);
    expect(useWorkbenchStore.getState().turnsCache).toBe(turnsCacheRefBefore);
    expect(streamRenderSpy.mock.calls.length).toBe(streamCallsBefore);
    expect(workspaceRenderSpy.mock.calls.length).toBe(workspaceCallsBefore);
    expect(parseSpy.mock.calls.length).toBe(parseCallsBefore);

    // Appending 1 new turn to active session must NOT re-parse older memoized user TurnRows
    const nextTurns = [...initialTurns, makeTurn(5)];
    rerender(
      <Profiler id="stream" onRender={streamRenderSpy}>
        <StreamView serverId={serverId} sessionName="secretary" turns={nextTurns} />
      </Profiler>,
    );
    // Only the 1 newly added user turn (turn-5) should invoke parseBatchReviewTurn, not turns 1 & 3
    expect(parseSpy.mock.calls.length - parseCallsBefore).toBe(1);
  });

  it('enforces LRU capacity on turnsCache and inspectorCache, pins active session, and ignores unopened background turns', () => {
    const serverId = 'srv-lru';
    const activeName = 'session-active';
    const activeKey = sessionCacheKey(serverId, activeName);

    // 1. Direct LRU helper check: active pinned key is never evicted even when oldest
    let rec: Record<string, number> = { [activeKey]: 0 };
    for (let i = 1; i <= MAX_CACHED_SESSIONS + 4; i += 1) {
      rec = upsertLruRecord(rec, `${serverId}::w-${i}`, i, MAX_CACHED_SESSIONS, activeKey);
    }
    expect(Object.keys(rec).length).toBe(MAX_CACHED_SESSIONS);
    expect(rec[activeKey]).toBe(0);
    expect(rec[`${serverId}::w-1`]).toBeUndefined();
    expect(rec[`${serverId}::w-${MAX_CACHED_SESSIONS + 4}`]).toBe(MAX_CACHED_SESSIONS + 4);

    // 2. Store integration check: unopened background sessions must NOT create cache entries
    useWorkbenchStore.setState({
      selectedServerId: serverId,
      activeSessionName: activeName,
      turnsCache: {
        [activeKey]: {
          session: activeName,
          engine: 'agy',
          turns: [makeTurn(1)],
          tui_state: { status: 'idle' },
        },
      },
      inspectorCache: {
        [activeKey]: makeInspector(activeName),
      },
    });

    act(() => {
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        id: 1,
        type: 'turn.appended',
        session: 'bg-never-opened',
        payload: { turn: makeTurn(99) },
      });
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        id: 2,
        type: 'turn.updated',
        session: 'bg-never-opened',
        payload: { turn: makeTurn(99) },
      });
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        id: 3,
        type: 'inspector.updated',
        session: 'bg-never-opened',
        payload: { steps: [{ id: 's1', title: 'step', status: 'running' }] },
      });
    });

    expect(
      useWorkbenchStore.getState().turnsCache[sessionCacheKey(serverId, 'bg-never-opened')],
    ).toBeUndefined();
    expect(
      useWorkbenchStore.getState().inspectorCache[sessionCacheKey(serverId, 'bg-never-opened')],
    ).toBeUndefined();

    // 3. Cached background session DOES receive live updates while respecting structural sharing & LRU bound
    const preSeededTurnsCache: Record<string, ReturnType<typeof useWorkbenchStore.getState>['turnsCache'][string]> = {
      [activeKey]: {
        session: activeName,
        engine: 'agy',
        turns: [makeTurn(1)],
        tui_state: { status: 'idle' },
      },
    };
    for (let i = 1; i <= MAX_CACHED_SESSIONS + 2; i += 1) {
      const k = sessionCacheKey(serverId, `cached-${i}`);
      preSeededTurnsCache[k] = {
        session: `cached-${i}`,
        engine: 'agy',
        turns: [makeTurn(i)],
        tui_state: { status: 'idle' },
      };
    }
    useWorkbenchStore.setState({ turnsCache: preSeededTurnsCache });

    const targetBgKey = sessionCacheKey(serverId, `cached-${MAX_CACHED_SESSIONS + 2}`);
    const firstTurnBefore = useWorkbenchStore.getState().turnsCache[targetBgKey].turns[0];

    act(() => {
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        id: 4,
        type: 'turn.appended',
        session: `cached-${MAX_CACHED_SESSIONS + 2}`,
        payload: { turn: makeTurn(200) },
      });
    });

    const finalCache = useWorkbenchStore.getState().turnsCache;
    expect(Object.keys(finalCache).length).toBeLessThanOrEqual(MAX_CACHED_SESSIONS);
    expect(finalCache[activeKey]).toBeDefined();
    expect(finalCache[targetBgKey].turns[0]).toBe(firstTurnBefore);
    expect(finalCache[targetBgKey].turns).toHaveLength(2);
  });

  it('pauses animations via data-window-hidden="true", toggles TerminalDrawer cursorBlink, and tracks ThinkingBubble viewport visibility', async () => {
    // 1. Verify theme.css defines animation-play-state: paused rules for hidden window & off-screen thinking bubble
    const cssText = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/theme.css'),
      'utf8',
    );
    expect(cssText).toContain("[data-window-hidden='true']");
    expect(cssText).toContain('animation-play-state: paused');
    expect(cssText).toContain(".thinking-bubble-row[data-in-view='false'] .thinking-dot");

    // 2. App sets data-window-hidden="true" on root container & documentElement when document becomes hidden
    await useWorkbenchStore.getState().enterDemoMode();
    const { container, unmount: unmountApp } = render(<App />);
    const frame = container.querySelector('.app-frame');
    expect(frame).toBeTruthy();
    expect(frame?.getAttribute('data-window-hidden')).toBeNull();
    expect(document.documentElement.getAttribute('data-window-hidden')).toBeNull();

    act(() => {
      setDocumentVisibility('hidden');
    });
    expect(frame?.getAttribute('data-window-hidden')).toBe('true');
    expect(document.documentElement.getAttribute('data-window-hidden')).toBe('true');

    act(() => {
      setDocumentVisibility('visible');
    });
    expect(frame?.getAttribute('data-window-hidden')).toBeNull();
    expect(document.documentElement.getAttribute('data-window-hidden')).toBeNull();
    unmountApp();

    // 3. TerminalDrawer pauses cursorBlink when document becomes hidden and restores when visible
    const { unmount: unmountTerminal } = render(
      <TerminalDrawer
        serverId="demo-syd"
        sessionName="secretary"
        mode="bottom"
      />,
    );
    await waitFor(() => {
      expect(mockTermInstances.length).toBeGreaterThan(0);
    });
    const term = mockTermInstances[mockTermInstances.length - 1];
    expect(term.options.cursorBlink).toBe(true);

    act(() => {
      setDocumentVisibility('hidden');
    });
    expect(term.options.cursorBlink).toBe(false);

    act(() => {
      setDocumentVisibility('visible');
    });
    expect(term.options.cursorBlink).toBe(true);
    unmountTerminal();

    // 4. ThinkingBubble sets data-in-view="false" when scrolled out of viewport
    let ioCallback: IntersectionObserverCallback | null = null;
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    const thinkServer = 'srv-vis';
    const thinkKey = sessionCacheKey(thinkServer, 'secretary');
    useWorkbenchStore.setState({
      selectedServerId: thinkServer,
      activeSessionName: 'secretary',
      servers: {
        [thinkServer]: {
          profile: { id: thinkServer, name: 'Local', kind: 'local', url: 'http://127.0.0.1:17830' },
          connectionStatus: 'connected',
          state: {
            server: { server_id: thinkServer, hostname: 'h', platform: 'linux', version: '1', home: '/' },
            sessions: [makeSession('secretary', { status: 'running' })],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: '2026-12-25T06:00:00Z',
          },
        },
      },
      turnsCache: {
        [thinkKey]: {
          session: 'secretary',
          engine: 'agy',
          turns: [makeTurn(1)],
          tui_state: { status: 'thinking' },
        },
      },
    });

    const { getByTestId } = render(
      <StreamView serverId={thinkServer} sessionName="secretary" turns={[makeTurn(1)]} />,
    );
    const bubble = getByTestId('thinking-bubble');
    expect(bubble.getAttribute('data-in-view')).toBe('true');

    act(() => {
      ioCallback?.(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(bubble.getAttribute('data-in-view')).toBe('false');

    act(() => {
      ioCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(bubble.getAttribute('data-in-view')).toBe('true');
  });

  it('windows long conversations (> 80 turns), expands earlier batches without losing messages, and preserves TOC & annotation jump', () => {
    const totalTurns = 150;
    expect(totalTurns).toBeGreaterThan(STREAM_WINDOW_THRESHOLD);
    const longTurns: Turn[] = Array.from({ length: totalTurns }, (_, idx) => {
      const n = idx + 1;
      if (n === 2) {
        return makeTurn(n, {
          role: 'assistant',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: 'Early Architecture Section',
              raw_markdown: '## Early Architecture Section\n\nEarly turn #2 content for TOC jump.',
            },
          ],
        });
      }
      if (n === totalTurns) {
        return makeTurn(n, {
          role: 'assistant',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: 'Final Summary Section',
              raw_markdown: `## Final Summary Section\n\nLatest turn #${totalTurns} content.`,
            },
          ],
        });
      }
      return makeTurn(n);
    });

    const scrollIntoViewMock = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');

    const { container, unmount: unmount1 } = render(
      <StreamView
        serverId="srv-long"
        sessionName="secretary"
        turns={longTurns}
      />,
    );

    // Initially renders only the latest STREAM_INITIAL_WINDOW (60) turns
    expect(container.querySelectorAll('.turn-row')).toHaveLength(STREAM_INITIAL_WINDOW);
    expect(screen.getByTestId('stream-load-earlier-btn')).toBeTruthy();
    expect(screen.getByTestId('stream-show-all-btn')).toBeTruthy();
    expect(screen.getByText(/Latest turn #150 content/)).toBeTruthy();
    expect(screen.queryByText(/User prompt message #1\b/)).toBeNull();

    // Outline TOC still lists both early and late headings
    const earlyTocBtn = screen.getByRole('button', { name: 'Early Architecture Section' });
    expect(earlyTocBtn).toBeTruthy();

    // Clicking "Load earlier" expands by STREAM_LOAD_MORE_STEP (60 -> 120)
    fireEvent.click(screen.getByTestId('stream-load-earlier-btn'));
    expect(container.querySelectorAll('.turn-row')).toHaveLength(
      STREAM_INITIAL_WINDOW + STREAM_LOAD_MORE_STEP,
    );

    // Clicking "Load earlier" again reveals all remaining turns (120 -> 150) with zero message loss
    fireEvent.click(screen.getByTestId('stream-load-earlier-btn'));
    expect(container.querySelectorAll('.turn-row')).toHaveLength(totalTurns);
    expect(screen.queryByTestId('stream-load-earlier-btn')).toBeNull();
    expect(screen.getByText('User prompt message #1')).toBeTruthy();
    expect(screen.getByText(/Latest turn #150 content/)).toBeTruthy();
    unmount1();

    // Separate render verifying clicking an early TOC heading auto-expands the window and scrolls
    const { container: container2, unmount: unmount2 } = render(
      <StreamView
        serverId="srv-long-toc"
        sessionName="secretary"
        turns={longTurns}
      />,
    );
    expect(container2.querySelectorAll('.turn-row')).toHaveLength(STREAM_INITIAL_WINDOW);
    const tocBtn = screen.getByRole('button', { name: 'Early Architecture Section' });
    fireEvent.click(tocBtn);
    expect(container2.querySelectorAll('.turn-row').length).toBeGreaterThanOrEqual(totalTurns - 1);
    expect(document.getElementById('block-turn-2-0')).toBeTruthy();
    expect(scrollIntoViewMock).toHaveBeenCalled();
    unmount2();

    // Separate render verifying focusing a review annotation on an early hidden turn auto-expands the window
    const { container: container3 } = render(
      <StreamView
        serverId="srv-long-ann"
        sessionName="secretary"
        turns={longTurns}
      />,
    );
    expect(container3.querySelectorAll('.turn-row')).toHaveLength(STREAM_INITIAL_WINDOW);
    act(() => {
      const added = useReviewStore.getState().addItem(
        'srv-long-ann',
        'secretary',
        {
          source_type: 'turn',
          turn_id: 'turn-3',
          block_index: 0,
          quote: {
            exact: 'User prompt message #3',
            prefix: '',
            suffix: '',
          },
        },
        'Check early turn #3',
      );
      useReviewStore.getState().setFocusedItemId(added.id);
    });
    expect(container3.querySelectorAll('.turn-row').length).toBeGreaterThanOrEqual(totalTurns - 2);
    expect(screen.getAllByText('User prompt message #3').length).toBeGreaterThan(0);
  });

  it('auto-expands windowed long conversation when clicking a ReplyQuoteBubble targeting an earlier hidden turn', () => {
    const totalTurns = 120;
    const earlySourceText = 'Original early architecture decision #4';
    const turns: Turn[] = Array.from({ length: totalTurns }, (_, idx) => {
      const n = idx + 1;
      if (n === 4) {
        return makeTurn(n, {
          role: 'assistant',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: '',
              raw_markdown: earlySourceText,
            },
          ],
        });
      }
      if (n === totalTurns) {
        return makeTurn(n, {
          role: 'user',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: '',
              raw_markdown: `> ↩ 回复：${earlySourceText}\n\nPlease revisit this early decision.`,
            },
          ],
        });
      }
      return makeTurn(n);
    });

    const scrollIntoViewMock = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');

    const { container } = render(
      <StreamView serverId="srv-reply-win" sessionName="secretary" turns={turns} />,
    );

    // Initially windowed to STREAM_INITIAL_WINDOW (60); turn-4 is hidden
    expect(container.querySelectorAll('.turn-row')).toHaveLength(STREAM_INITIAL_WINDOW);
    expect(container.querySelector('[data-turn-id="turn-4"]')).toBeNull();

    // Clicking the clickable quote ref on turn-120 expands the window, mounts turn-4, scrolls & highlights it
    const quoteRef = screen.getByTestId('reply-quote-ref');
    expect(quoteRef.tagName.toLowerCase()).toBe('button');
    fireEvent.click(quoteRef);

    const sourceRow = container.querySelector('[data-turn-id="turn-4"]');
    expect(sourceRow).toBeTruthy();
    expect(sourceRow?.classList.contains('is-reply-target-highlight')).toBe(true);
    expect(scrollIntoViewMock).toHaveBeenCalled();
  });

  it('automatically re-fetches turns & inspector when switching back to an LRU-evicted session', async () => {
    await useWorkbenchStore.getState().enterDemoMode();
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const secKey = sessionCacheKey(serverId, 'secretary');
    expect(useWorkbenchStore.getState().turnsCache[secKey]?.turns.length).toBeGreaterThan(0);

    // Switch active session away and fill LRU cache past MAX_CACHED_SESSIONS so 'secretary' is evicted
    const otherActiveKey = sessionCacheKey(serverId, 'worker-pinned');
    let nextTurns = useWorkbenchStore.getState().turnsCache;
    let nextInsp = useWorkbenchStore.getState().inspectorCache;
    for (let i = 1; i <= MAX_CACHED_SESSIONS + 2; i += 1) {
      const k = sessionCacheKey(serverId, `worker-fill-${i}`);
      nextTurns = upsertLruRecord(
        nextTurns,
        k,
        {
          session: `worker-fill-${i}`,
          engine: 'agy',
          turns: [makeTurn(i)],
          tui_state: { status: 'idle' },
        },
        MAX_CACHED_SESSIONS,
        otherActiveKey,
      );
      nextInsp = upsertLruRecord(
        nextInsp,
        k,
        makeInspector(`worker-fill-${i}`),
        MAX_CACHED_SESSIONS,
        otherActiveKey,
      );
    }
    useWorkbenchStore.setState({
      activeSessionName: 'worker-pinned',
      turnsCache: nextTurns,
      inspectorCache: nextInsp,
    });

    // Confirm 'secretary' was evicted from both caches
    expect(useWorkbenchStore.getState().turnsCache[secKey]).toBeUndefined();
    expect(useWorkbenchStore.getState().inspectorCache[secKey]).toBeUndefined();

    const client = getDaemonClient(serverId);
    expect(client).toBeTruthy();
    const turnsSpy = vi.spyOn(client!, 'getSessionTurns');
    const inspSpy = vi.spyOn(client!, 'getSessionInspector');

    // Switching back to the evicted session must auto-refetch and restore non-blank data
    await useWorkbenchStore.getState().selectSession(serverId, 'secretary');

    expect(turnsSpy).toHaveBeenCalledWith('secretary');
    expect(inspSpy).toHaveBeenCalledWith('secretary');
    expect(useWorkbenchStore.getState().turnsCache[secKey]?.turns.length).toBeGreaterThan(0);
    expect(useWorkbenchStore.getState().inspectorCache[secKey]).toBeDefined();
    expect(Object.keys(useWorkbenchStore.getState().turnsCache).length).toBeLessThanOrEqual(
      MAX_CACHED_SESSIONS,
    );
  });

  it('refreshes UI state live across fine-grained selectors (theme, language, modals, reply quote, queue/todos/reminders)', async () => {
    await useWorkbenchStore.getState().enterDemoMode();
    const serverId = useWorkbenchStore.getState().selectedServerId;
    const { container } = render(<App />);

    // 1. Theme switch updates data-theme immediately
    const frame = container.querySelector('.app-frame');
    expect(frame?.getAttribute('data-theme')).toBe('dark');
    act(() => {
      useWorkbenchStore.getState().setThemePreference('light');
    });
    expect(frame?.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    // 2. Language switch updates documentElement.lang immediately
    act(() => {
      useI18nStore.getState().setLocale('en');
    });
    expect(document.documentElement.lang).toBe('en');
    act(() => {
      useI18nStore.getState().setLocale('fr');
    });
    expect(document.documentElement.lang).toBe('fr');

    // 3. Modals (Settings & CommandPalette) open and close cleanly
    act(() => {
      useWorkbenchStore.getState().openSettingsModal('appearance');
    });
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => {
      useWorkbenchStore.getState().setSettingsModalOpen(false);
    });

    act(() => {
      useWorkbenchStore.getState().setCommandPaletteOpen(true);
    });
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => {
      useWorkbenchStore.getState().setCommandPaletteOpen(false);
    });
    expect(screen.queryByRole('dialog')).toBeNull();

    // 4. Reply target renders ComposerBar reply bar immediately
    act(() => {
      useWorkbenchStore.getState().setReplyTarget(serverId, 'secretary', {
        turnId: 'turn-live-reply',
        role: 'assistant',
        excerpt: 'Live selector reply excerpt check',
      });
    });
    expect(screen.getByTestId('composer-reply-bar')).toBeTruthy();
    expect(screen.getByTestId('composer-reply-excerpt').textContent).toContain(
      'Live selector reply excerpt check',
    );
    act(() => {
      useWorkbenchStore.getState().clearReplyTarget(serverId, 'secretary');
    });
    expect(screen.queryByTestId('composer-reply-bar')).toBeNull();

    // 5. Pending outgoing bubble refreshes live in StreamView
    const secKey = sessionCacheKey(serverId, 'secretary');
    act(() => {
      useWorkbenchStore.setState((s) => ({
        pendingOutgoingBySession: {
          ...s.pendingOutgoingBySession,
          [secKey]: [
            {
              clientId: 'pending-live-selector-check',
              text: 'Live pending outgoing bubble check',
              attachments: [],
              createdAt: Date.now(),
              status: 'sending',
              baselineTurnIds: [],
              baselineTurnCount: 0,
            },
          ],
        },
      }));
    });
    expect(screen.getByTestId('pending-outgoing-bubble')).toBeTruthy();
    expect(screen.getByText('Live pending outgoing bubble check')).toBeTruthy();
    act(() => {
      useWorkbenchStore.setState({ pendingOutgoingBySession: {} });
    });
    expect(screen.queryByTestId('pending-outgoing-bubble')).toBeNull();

    // 6. Secretary inspector queue/todos/reminders refresh live when servers[id].state updates
    const currentEntry = useWorkbenchStore.getState().servers[serverId];
    expect(currentEntry?.state).toBeTruthy();
    act(() => {
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        id: 9001,
        type: 'state.updated',
        payload: {
          state: {
            ...currentEntry.state!,
            decisions: [
              ...(currentEntry.state!.decisions ?? []),
              {
                id: 'dec-live-check',
                number: 77,
                status: 'pending',
                question: 'Live decision queue selector check?',
                details: [],
                options: [],
              },
            ],
            todos: [
              ...(currentEntry.state!.todos ?? []),
              {
                id: 'todo-live-check',
                number: 88,
                text: 'Verify fine-grained selector live todo refresh',
                status: 'open',
              },
            ],
            reminders: [
              ...(currentEntry.state!.reminders ?? []),
              {
                id: 'rem-live-check',
                when: '2026-12-25T08:00:00Z',
                target: 'secretary',
                text: 'Live reminder selector check',
                status: 'active',
              },
            ],
          },
        },
      });
    });
    expect(screen.getByText('Live decision queue selector check?')).toBeTruthy();
    expect(screen.getByText(/Verify fine-grained selector live todo refresh/)).toBeTruthy();
    expect(screen.getByText('Live reminder selector check')).toBeTruthy();
  });

  it('toggles animations-paused on window blur/focus and Electron activity events, pauses TerminalDrawer cursorBlink on blur, and uses stepped GPU-contained animations', async () => {
    const cssText = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/theme.css'),
      'utf8',
    );
    expect(cssText).toContain('.animations-paused');
    expect(cssText).toContain('.animations-paused .pending-outgoing-status-icon.is-spinning');
    expect(cssText).toContain('.animations-paused .thinking-dot');
    expect(cssText).toContain('contain: layout style paint');

    await useWorkbenchStore.getState().enterDemoMode();
    const { container, unmount: unmountApp } = render(<App />);
    const frame = container.querySelector('.app-frame');
    expect(frame).toBeTruthy();
    expect(document.documentElement.classList.contains('animations-paused')).toBe(false);
    expect(frame?.classList.contains('animations-paused')).toBe(false);

    // Unfocus / blur pauses all infinite animations even while document remains visible
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(document.documentElement.classList.contains('animations-paused')).toBe(true);
    expect(frame?.classList.contains('animations-paused')).toBe(true);

    // Focus restores animations
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(document.documentElement.classList.contains('animations-paused')).toBe(false);
    expect(frame?.classList.contains('animations-paused')).toBe(false);
    unmountApp();

    // TerminalDrawer pauses cursorBlink on window blur and restores on focus
    const { unmount: unmountTerminal } = render(
      <TerminalDrawer serverId="demo-syd" sessionName="secretary" mode="bottom" />,
    );
    await waitFor(() => {
      expect(mockTermInstances.length).toBeGreaterThan(0);
    });
    const term = mockTermInstances[mockTermInstances.length - 1];
    expect(term.options.cursorBlink).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(term.options.cursorBlink).toBe(false);

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(term.options.cursorBlink).toBe(true);
    unmountTerminal();
  });

  it('skips React state churn and re-renders on unchanged state.updated/queue.updated/turn.updated/inspector.updated WS payloads and isolates BottomStatusBar from turnsCache churn', () => {
    const serverId = 'srv-dedup';
    const secKey = sessionCacheKey(serverId, 'secretary');
    const baseState = {
      server: {
        server_id: serverId,
        hostname: 'devbox',
        platform: 'linux',
        version: '2.0.0',
        home: '/home/dev/.agentsec',
      },
      sessions: [
        makeSession('secretary', { status: 'idle' }),
        makeSession('w-1', { status: 'running' }),
      ],
      decisions: [],
      todos: [],
      reminders: [],
      updated_at: '2026-12-25T10:00:00Z',
    };
    const initialTurn = makeTurn(1);
    const initialInsp = makeInspector('secretary');

    useWorkbenchStore.setState({
      mode: 'live',
      selectedServerId: serverId,
      activeServerId: serverId,
      activeSessionName: 'secretary',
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
          state: baseState,
        },
      },
      turnsCache: {
        [secKey]: {
          session: 'secretary',
          engine: 'agy',
          turns: [initialTurn],
          tui_state: { status: 'idle' },
        },
      },
      inspectorCache: {
        [secKey]: initialInsp,
      },
    });

    const workspaceSpy = vi.fn();
    const sidebarSpy = vi.fn();
    const statusBarSpy = vi.fn();
    const inspectorSpy = vi.fn();

    render(
      <>
        <Profiler id="sb" onRender={sidebarSpy}>
          <SessionSidebar />
        </Profiler>
        <Profiler id="mw" onRender={workspaceSpy}>
          <MainWorkspace />
        </Profiler>
        <Profiler id="ri" onRender={inspectorSpy}>
          <RightInspector />
        </Profiler>
        <Profiler id="bsb" onRender={statusBarSpy}>
          <BottomStatusBar />
        </Profiler>
      </>,
    );

    const before = {
      sb: sidebarSpy.mock.calls.length,
      mw: workspaceSpy.mock.calls.length,
      ri: inspectorSpy.mock.calls.length,
      bsb: statusBarSpy.mock.calls.length,
      servers: useWorkbenchStore.getState().servers,
      turnsCache: useWorkbenchStore.getState().turnsCache,
      inspectorCache: useWorkbenchStore.getState().inspectorCache,
    };

    // Emit repeated identical WS payloads (different updated_at, cloned arrays/objects)
    act(() => {
      for (let i = 1; i <= 5; i += 1) {
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          id: i,
          type: 'state.updated',
          payload: {
            state: {
              ...JSON.parse(JSON.stringify(baseState)),
              updated_at: `2026-12-25T10:00:0${i}Z`,
            },
          },
        });
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          id: 100 + i,
          type: 'queue.updated',
          payload: { decisions: [], todos: [] },
        });
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          id: 200 + i,
          type: 'turn.updated',
          session: 'secretary',
          payload: { turn: JSON.parse(JSON.stringify(initialTurn)) },
        });
        useWorkbenchStore.getState().handleWsEvent(serverId, {
          id: 300 + i,
          type: 'inspector.updated',
          session: 'secretary',
          payload: { steps: [], subtasks: [], children: [] },
        });
      }
    });

    expect(useWorkbenchStore.getState().servers).toBe(before.servers);
    expect(useWorkbenchStore.getState().turnsCache).toBe(before.turnsCache);
    expect(useWorkbenchStore.getState().inspectorCache).toBe(before.inspectorCache);
    expect(sidebarSpy.mock.calls.length).toBe(before.sb);
    expect(workspaceSpy.mock.calls.length).toBe(before.mw);
    expect(inspectorSpy.mock.calls.length).toBe(before.ri);
    expect(statusBarSpy.mock.calls.length).toBe(before.bsb);

    // Appending a new turn to active session must NOT re-render BottomStatusBar
    const bsbBeforeTurn = statusBarSpy.mock.calls.length;
    act(() => {
      useWorkbenchStore.getState().handleWsEvent(serverId, {
        id: 400,
        type: 'turn.appended',
        session: 'secretary',
        payload: { turn: makeTurn(2) },
      });
    });
    expect(statusBarSpy.mock.calls.length).toBe(bsbBeforeTurn);
  });
});
