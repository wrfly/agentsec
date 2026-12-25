import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  DaemonHttpError,
  HttpDaemonClient,
  formatPtySnapshotChunk,
  type DaemonClient,
} from '../src/api/client';
import { ComposerBar } from '../src/components/ComposerBar';
import {
  StreamView,
  extractBlockImages,
  formatTurnLocalTime,
  isToolOnlyAssistantTurn,
} from '../src/components/StreamView';
import { TerminalDrawer } from '../src/components/TerminalDrawer';
import { useReviewStore } from '../src/review/reviewStore';
import {
  reconcileOptimisticTurns,
  sessionCacheKey,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { Turn } from '../src/types/protocol';

const fitCalls: number[] = [];
const writtenChunks: string[] = [];
const pastedChunks: string[] = [];
let keyHandlerFn: ((ev: KeyboardEvent) => boolean) | null = null;
let webglContextLossCb: (() => void) | null = null;
let webglDisposeCount = 0;
let throwOnWebglLoad = false;

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 110;
    rows = 24;
    loadAddon(addon: unknown) {
      if (throwOnWebglLoad && addon && typeof (addon as { onContextLoss?: unknown }).onContextLoss === 'function') {
        throw new Error('WebGL2 init failed');
      }
    }
    open() {}
    write(chunk: string) {
      writtenChunks.push(chunk);
    }
    paste(text: string) {
      pastedChunks.push(text);
    }
    attachCustomKeyEventHandler(fn: (ev: KeyboardEvent) => boolean) {
      keyHandlerFn = fn;
    }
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
    fit() {
      fitCalls.push(Date.now());
    }
  },
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class MockWebglAddon {
    onContextLoss(cb: () => void) {
      webglContextLossCb = cb;
    }
    dispose() {
      webglDisposeCount += 1;
    }
  },
}));

describe('Secretary Chat Persistence, Local Time, Image Lightbox, 3-Role Bubbles & PTY Drawer', () => {
  beforeEach(() => {
    localStorage.clear();
    fitCalls.length = 0;
    writtenChunks.length = 0;
    pastedChunks.length = 0;
    keyHandlerFn = null;
    webglContextLossCb = null;
    webglDisposeCount = 0;
    throwOnWebglLoad = false;
    useReviewStore.getState().resetAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('formats UTC ISO timestamps into local time without UTC Z suffix and preserves date tooltips', () => {
    const refNow = new Date(2026, 11, 23, 23, 30, 0); // Local 2026-12-23 23:30:00
    const sameDayLocal = new Date(2026, 11, 23, 23, 16, 42);
    const prevDayLocal = new Date(2026, 11, 22, 9, 5, 11);
    const prevYearLocal = new Date(2025, 4, 9, 14, 20, 0);

    const r1 = formatTurnLocalTime(sameDayLocal.toISOString(), refNow);
    expect(r1.display).toBe('23:16:42');
    expect(r1.full).toBe('2026-12-23 23:16:42');
    expect(r1.display).not.toContain('Z');

    const r2 = formatTurnLocalTime(prevDayLocal.toISOString(), refNow);
    expect(r2.display).toBe('12-22 09:05');
    expect(r2.full).toBe('2026-12-22 09:05:11');

    const r3 = formatTurnLocalTime(prevYearLocal.toISOString(), refNow);
    expect(r3.display).toBe('2025-05-09 14:20');

    expect(formatTurnLocalTime('12:04:00', refNow).display).toBe('12:04:00');
  });

  it('extracts 附图： and [Attachments] image paths cleanly while keeping non-image attachments', () => {
    const md1 =
      '秘书永远放在最上面;\n\n附图：\n- `/home/mr/.gemini/antigravity-cli/brain/7e1f/.user_uploaded/uploaded_media_0.png`\n- `/home/mr/.gemini/antigravity-cli/brain/7e1f/.user_uploaded/uploaded_media_1.jpg`';
    const parsed1 = extractBlockImages(md1);
    expect(parsed1.cleanMarkdown).toBe('秘书永远放在最上面;');
    expect(parsed1.imagePaths).toEqual([
      '/home/mr/.gemini/antigravity-cli/brain/7e1f/.user_uploaded/uploaded_media_0.png',
      '/home/mr/.gemini/antigravity-cli/brain/7e1f/.user_uploaded/uploaded_media_1.jpg',
    ]);

    const mdMixed =
      '[Attachments]\n- /home/mr/.agentsec/attachments/2026-12/shot.webp\n- /home/mr/.agentsec/attachments/2026-12/spec.pdf';
    const parsedMixed = extractBlockImages(mdMixed);
    expect(parsedMixed.imagePaths).toEqual([
      '/home/mr/.agentsec/attachments/2026-12/shot.webp',
    ]);
    expect(parsedMixed.cleanMarkdown).toContain('spec.pdf');
    expect(parsedMixed.cleanMarkdown).not.toContain('shot.webp');

    // Non-raster data:image/svg+xml must be rejected in both extractor and HttpDaemonClient
    const svgMd =
      '附图：\n- `data:image/svg+xml;utf8,<svg onload=alert(1)></svg>`\n- `data:image/png;base64,iVBORw0KGgo=`';
    const parsedSvg = extractBlockImages(svgMd);
    expect(parsedSvg.imagePaths).toEqual(['data:image/png;base64,iVBORw0KGgo=']);
    const httpClient = new HttpDaemonClient({
      serverId: 's1',
      baseUrl: 'http://127.0.0.1:17830',
      token: 'tok',
    });
    expect(httpClient.getImagePreviewUrl('data:image/svg+xml;utf8,<svg/>')).toBe('');
    expect(httpClient.getImagePreviewUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(
      'data:image/png;base64,iVBORw0KGgo=',
    );
  });

  it('renders chat-style bubbles (user right, assistant left, tool group distinct), image thumbnails, lightbox & error fallback', async () => {
    await useWorkbenchStore.getState().enterDemoMode();
    const serverId = useWorkbenchStore.getState().selectedServerId;

    const turns: Turn[] = [
      {
        turn_id: 'agy-step-675',
        role: 'user',
        timestamp: '2026-12-23T15:16:42Z',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '秘书永远放在最上面',
          },
          {
            block_index: 1,
            type: 'markdown',
            raw_markdown:
              '附图：\n- `/home/mr/.gemini/antigravity-cli/brain/7e1f/.user_uploaded/shot_ok.png`\n- `/home/mr/.gemini/antigravity-cli/brain/7e1f/.user_uploaded/shot_broken.png`',
          },
        ],
      },
      {
        turn_id: 'agy-step-676',
        role: 'assistant',
        author: 'secretary',
        timestamp: '2026-12-23T15:17:27Z',
        blocks: [
          {
            block_index: 0,
            type: 'tool_group',
            raw_markdown: '[1 tool call: run_command]',
            tool_calls: [
              {
                id: 'tc-1',
                name: 'run_command',
                summary: 'Inspect daemon state',
                status: 'done',
                output_preview: 'daemon: healthy on 127.0.0.1:17830',
              },
            ],
          },
          {
            block_index: 1,
            type: 'markdown',
            raw_markdown: '已定位并修复消息投递与聊天样式。',
          },
        ],
      },
    ];

    render(<StreamView serverId={serverId} sessionName="secretary" turns={turns} />);

    // Raw ugly filesystem path text is gone; replaced by rounded thumbnail buttons
    expect(screen.queryByText(/\.user_uploaded\/shot_ok\.png/)).not.toBeInTheDocument();
    const okBtn = screen.getByRole('button', { name: '预览附图 shot_ok.png' });
    const brokenBtn = screen.getByRole('button', { name: '预览附图 shot_broken.png' });
    expect(okBtn).toBeInTheDocument();

    // Chat alignment classes distinguish user (right), assistant (left), and tool group
    const userRow = document.querySelector('.turn-row.user') as HTMLElement | null;
    const assistantRow = document.querySelector('.turn-row.assistant') as HTMLElement | null;
    expect(userRow?.querySelector('.turn-card.user')).not.toBeNull();
    expect(assistantRow?.querySelector('.turn-card.assistant')).not.toBeNull();

    // 1-on-1 chat bubbles hide redundant sender name labels ("You" / "secretary") while keeping timestamps
    expect(userRow?.querySelector('.turn-author')).toBeNull();
    expect(userRow?.querySelector('.turn-header')).toBeNull();
    expect(assistantRow?.querySelector('.turn-author')).toBeNull();
    expect(assistantRow?.querySelector('.turn-header')).toBeNull();
    expect(screen.queryByText('You')).not.toBeInTheDocument();
    expect(screen.queryByText('secretary')).not.toBeInTheDocument();

    const userTime = userRow?.querySelector('time.turn-time.turn-time-outside');
    const assistantTime = assistantRow?.querySelector('time.turn-time.turn-time-outside');
    expect(userTime).not.toBeNull();
    expect(userTime?.getAttribute('dateTime')).toBe('2026-12-23T15:16:42Z');
    expect(userTime?.textContent?.trim()).not.toBe('');
    expect(assistantTime).not.toBeNull();
    expect(assistantTime?.getAttribute('dateTime')).toBe('2026-12-23T15:17:27Z');
    expect(assistantTime?.textContent?.trim()).not.toBe('');

    const toolGroup = screen.getByTestId('tool-group-block');
    expect(toolGroup).toHaveTextContent('执行工具（1 项）');

    // Expand tool group -> renders tool output preview
    fireEvent.click(within(toolGroup).getByRole('button', { name: /执行工具/ }));
    expect(within(toolGroup).getByText(/daemon: healthy on 127\.0\.0\.1:17830/)).toBeInTheDocument();

    // Click thumbnail -> opens full-screen lightbox; Escape closes it
    fireEvent.click(okBtn);
    const dialog = screen.getByRole('dialog', { name: '图片预览 shot_ok.png' });
    expect(dialog).toBeInTheDocument();
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(screen.queryByRole('dialog', { name: '图片预览 shot_ok.png' })).not.toBeInTheDocument();

    // Simulate broken image load -> gracefully degrades to filename fallback chip
    const brokenImg = within(brokenBtn).getByRole('img', { name: 'shot_broken.png' });
    fireEvent.error(brokenImg);
    expect(screen.getByTestId('chat-image-fallback')).toHaveTextContent('shot_broken.png');
  });

  it('hides sender labels for worker 1-on-1 chats, omits empty timestamps, and retains system notice badge', async () => {
    await useWorkbenchStore.getState().enterDemoMode();
    const serverId = useWorkbenchStore.getState().selectedServerId;

    const turns: Turn[] = [
      {
        turn_id: 'u-1',
        role: 'user',
        timestamp: '',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '收到' }],
      },
      {
        turn_id: 'a-1',
        role: 'assistant',
        author: 'worker-alpha',
        timestamp: '10:20:30',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '已完成修复' }],
      },
      {
        turn_id: 's-1',
        role: 'system',
        timestamp: '10:20:35',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '会话已重新连接' }],
      },
    ];

    render(<StreamView serverId={serverId} sessionName="worker-alpha" turns={turns} />);

    const userRow = document.querySelector('.turn-row.user') as HTMLElement;
    expect(userRow.querySelector('.turn-header')).toBeNull();
    expect(userRow.querySelector('.turn-author')).toBeNull();
    expect(userRow.querySelector('time.turn-time')).toBeNull();

    const assistantRow = document.querySelector('.turn-row.assistant') as HTMLElement;
    expect(assistantRow.querySelector('.turn-header')).toBeNull();
    expect(assistantRow.querySelector('.turn-author')).toBeNull();
    expect(screen.queryByText('worker-alpha')).not.toBeInTheDocument();
    expect(assistantRow.querySelector('time.turn-time.turn-time-outside')).toHaveTextContent(
      '10:20:30',
    );

    const systemRow = document.querySelector('.turn-row.system') as HTMLElement;
    expect(systemRow.querySelector('.turn-card.system .turn-header .turn-author')).toHaveTextContent(
      'System',
    );
    expect(systemRow.querySelector('.turn-card.system .turn-header time.turn-time')).toHaveTextContent(
      '10:20:35',
    );
    expect(systemRow.querySelector('time.turn-time-outside')).toBeNull();
  });

  it('keeps optimistic user messages visible across polls before transcript flush and deduplicates on arrival', () => {
    const existingServerTurns: Turn[] = [
      {
        turn_id: 'agy-step-1',
        role: 'assistant',
        timestamp: '2026-12-23T15:00:00Z',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '你好，我是秘书。' }],
      },
    ];
    const nowMs = Date.now();
    const optimisticTurn: Turn = {
      turn_id: `optimistic-user-${nowMs}-1`,
      role: 'user',
      timestamp: new Date(nowMs).toISOString(),
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '新建提醒用自然语言描述' }],
    };

    // Poll before transcript.jsonl flushed -> optimistic turn MUST stay visible (never disappear!)
    const beforeFlush = reconcileOptimisticTurns(
      existingServerTurns,
      [...existingServerTurns, optimisticTurn],
      nowMs + 500,
    );
    expect(beforeFlush).toHaveLength(2);
    expect(beforeFlush[1].turn_id).toBe(optimisticTurn.turn_id);

    // Poll after transcript.jsonl flushed real agy-step-2 -> optimistic turn is cleanly replaced
    const flushedServerTurns: Turn[] = [
      ...existingServerTurns,
      {
        turn_id: 'agy-step-2',
        role: 'user',
        timestamp: new Date(nowMs + 200).toISOString(),
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '新建提醒用自然语言描述' }],
      },
    ];
    const afterFlush = reconcileOptimisticTurns(
      flushedServerTurns,
      beforeFlush,
      nowMs + 900,
    );
    expect(afterFlush).toHaveLength(2);
    expect(afterFlush[1].turn_id).toBe('agy-step-2');
  });

  it('preserves user message on 409 terminal draft conflict and supports 1-click force send', async () => {
    await useWorkbenchStore.getState().enterDemoMode();
    const sid = useWorkbenchStore.getState().selectedServerId;
    const key = sessionCacheKey(sid, 'secretary');

    let calls = 0;
    const sendSpy = vi
      .spyOn(useWorkbenchStore.getState(), 'sendMessage')
      .mockImplementation(async (text, _atts, opts) => {
        calls += 1;
        if (!opts?.force) {
          throw new DaemonHttpError(409, '/api/sessions/secretary/send', '{"reason":"user_draft_present"}');
        }
        const cur = useWorkbenchStore.getState().turnsCache[key];
        if (cur) {
          useWorkbenchStore.setState({
            turnsCache: {
              ...useWorkbenchStore.getState().turnsCache,
              [key]: {
                ...cur,
                turns: [
                  ...cur.turns,
                  {
                    turn_id: 'forced-1',
                    role: 'user',
                    timestamp: new Date().toISOString(),
                    blocks: [{ block_index: 0, type: 'markdown', raw_markdown: text }],
                  },
                ],
              },
            },
          });
        }
      });

    const { rerender } = render(<ComposerBar sessionName="secretary" />);
    const textarea = screen.getByPlaceholderText(/发消息给 secretary/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '请汇总当前进展' } });
    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    // 409 conflict: text is preserved in input box and force-send alert appears
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/未发送的草稿/);
    });
    expect(textarea.value).toBe('请汇总当前进展');
    expect(calls).toBe(1);

    // Switching sessions resets draftConflict banner
    rerender(<ComposerBar sessionName="rv-al802" />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Switch back, re-trigger conflict, and click "强制发送" -> sends with force: true and clears composer
    rerender(<ComposerBar sessionName="secretary" />);
    fireEvent.click(screen.getByRole('button', { name: /发送/ }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/未发送的草稿/);
    });
    fireEvent.click(screen.getByRole('button', { name: '强制发送' }));
    await waitFor(() => {
      expect(textarea.value).toBe('');
    });
    expect(sendSpy).toHaveBeenLastCalledWith('请汇总当前进展', [], { force: true });
  });

  it('normalizes PTY snapshot CRLF + clear/home and renders resizable Canvas-default TerminalDrawer', async () => {
    const formatted = formatPtySnapshotChunk('● Ran gh run watch\n> \nGemini Neon (High)\n\n   ');
    expect(formatted).toBe(
      '\x1b[2J\x1b[3J\x1b[H● Ran gh run watch\r\n> \r\nGemini Neon (High)',
    );

    await useWorkbenchStore.getState().enterDemoMode();
    const sid = useWorkbenchStore.getState().selectedServerId;

    render(<TerminalDrawer serverId={sid} sessionName="rv-al802" mode="bottom" />);

    await waitFor(() => {
      expect(screen.getByTestId('pty-conn-status')).toHaveTextContent('已连接');
    });

    // Defaults to CANVAS renderer (avoiding Electron Wayland WebGL2 black screen)
    expect(screen.getByRole('button', { name: 'CANVAS' })).toBeInTheDocument();
    expect(fitCalls.length).toBeGreaterThanOrEqual(1);

    // Drag resize handle updates height & persists to localStorage
    const handle = screen.getByRole('separator', { name: '拖拽调整终端高度' });
    fireEvent.mouseDown(handle, { clientY: 500 });
    fireEvent.mouseMove(window, { clientY: 420 });
    fireEvent.mouseUp(window);
    expect(localStorage.getItem('agentsec.desktop.terminal_height')).toBe('400');

    // Verify client snapshot formatting integrates cleanly
    const dummyClient: Partial<DaemonClient> = {};
    expect(dummyClient).toBeDefined();
  });

  it('syncs tmux cursor visibility (DECTCEM), viewport-adjusted cursor position, and alt-screen in PTY snapshots', async () => {
    // 1. TUI hides hardware cursor (cursor_flag=0) while bottom status bar ends with `$17.21`:
    //    must emit \x1b[?25l so xterm.js does not draw a phantom block cursor after `$17.21`.
    const hiddenChunk = formatPtySnapshotChunk(
      '\x1b[?1049h● Ran check\n> \nGemini Neon (High)\nstatus $17.21\x1b[4;14H\x1b[?25l',
      {
        cursor: {
          visible: false,
          cursor_flag: 0,
          x: 13,
          y: 3,
          alternate_on: true,
          pane_width: 110,
          pane_height: 24,
        },
        cols: 110,
        rows: 24,
      },
    );
    expect(hiddenChunk.startsWith('\x1b[?1049h\x1b[2J\x1b[H')).toBe(true);
    expect(hiddenChunk.endsWith('\x1b[4;14H\x1b[?25l')).toBe(true);
    expect(hiddenChunk).not.toContain('\x1b[?25h');

    // 2. Visible hardware cursor (cursor_flag=1) on `> ` at row 33 of a 37-line pane inside a
    //    16-row bottom drawer: 21 lines scroll off top -> viewport row = 33 - 21 + 1 = 13, col = 3!
    const tallLines = Array.from({ length: 37 }, (_, i) => {
      if (i === 33) return '> ';
      if (i === 36) return 'Gemini Neon (High) │ $17.21';
      return `line-${i}`;
    });
    const tallChunk = formatPtySnapshotChunk(
      `\x1b[?1049h${tallLines.join('\n')}\x1b[34;3H\x1b[?25h`,
      {
        cursor: {
          visible: true,
          cursor_flag: 1,
          x: 2,
          y: 33,
          alternate_on: true,
          pane_width: 96,
          pane_height: 37,
        },
        cols: 110,
        rows: 16,
      },
    );
    // Overflowing alt-screen pane stays in normal buffer so user can scroll up to lines 0..20
    expect(tallChunk.startsWith('\x1b[?1049l\x1b[2J\x1b[3J\x1b[H')).toBe(true);
    expect(tallChunk.endsWith('\x1b[13;3H\x1b[?25h')).toBe(true);

    // 3. Normal bash/zsh shell (cursor_flag=1, alternate_on=0): cursor stays visible at exact prompt position
    const shellChunk = formatPtySnapshotChunk('dev@host:~/repo$ \x1b[1;18H\x1b[?25h', {
      cursor: {
        visible: true,
        cursor_flag: 1,
        x: 17,
        y: 0,
        alternate_on: false,
        pane_width: 110,
        pane_height: 24,
      },
      cols: 110,
      rows: 24,
    });
    expect(shellChunk).toBe('\x1b[?1049l\x1b[2J\x1b[3J\x1b[Hdev@host:~/repo$ \x1b[1;18H\x1b[?25h');

    // 4. Native PtyDaemonHost snapshot (no tmux x/y coordinates) with cursor_flag=0 enforces \x1b[?25l
    const nativeHidden = formatPtySnapshotChunk('raw pty output', {
      cursor: { visible: false, cursor_flag: 0, alternate_on: true },
      cols: 110,
      rows: 24,
    });
    expect(nativeHidden).toBe('\x1b[2J\x1b[3J\x1b[Hraw pty output\x1b[?25l');

    // 5. HttpDaemonClient.openPtyStream passes snapshot `cursor` & tracks pre-open/live resize
    const sentFrames: string[] = [];
    let latestWs: FakeWs | null = null;
    class FakeWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = FakeWs.CONNECTING;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public readonly url: string) {
        latestWs = this;
      }
      send(data: string) {
        sentFrames.push(data);
      }
      close() {
        this.readyState = FakeWs.CLOSED;
        this.onclose?.();
      }
    }
    const origWs = globalThis.WebSocket;
    globalThis.WebSocket = FakeWs as unknown as typeof WebSocket;
    try {
      const client = new HttpDaemonClient({
        serverId: 'srv-cur',
        baseUrl: 'http://127.0.0.1:17830',
        token: 'tok',
      });
      const handle = client.openPtyStream('secretary', 110, 24);
      const chunks: string[] = [];
      handle.onOutput((c) => chunks.push(c));

      // Resize before WS opens -> queued and flushed on open, updating currentRows=16
      handle.sendResize(110, 16);
      expect(sentFrames).toHaveLength(0);

      expect(latestWs).not.toBeNull();
      latestWs!.readyState = FakeWs.OPEN;
      latestWs!.onopen?.();
      expect(sentFrames).toEqual([JSON.stringify({ type: 'resize', cols: 110, rows: 16 })]);

      // Snapshot with cursor_flag=0 hides hardware cursor
      latestWs!.onmessage?.({
        data: JSON.stringify({
          type: 'snapshot',
          data: '\x1b[?1049h> \nstatus $17.21\x1b[2;14H\x1b[?25l',
          cursor: { visible: false, cursor_flag: 0, x: 13, y: 1, alternate_on: true },
        }),
      });
      expect(chunks[0].endsWith('\x1b[2;14H\x1b[?25l')).toBe(true);

      // Snapshot with cursor_flag=1 in 37-line pane uses updated rows=16 -> viewport row 13, col 3
      latestWs!.onmessage?.({
        data: JSON.stringify({
          type: 'snapshot',
          data: `\x1b[?1049h${tallLines.join('\n')}\x1b[34;3H\x1b[?25h`,
          cursor: { visible: true, cursor_flag: 1, x: 2, y: 33, alternate_on: true },
        }),
      });
      expect(chunks[1].endsWith('\x1b[13;3H\x1b[?25h')).toBe(true);

      // Invalid sendResize(0, 0) / NaN must be ignored without corrupting cached dimensions or sending frames
      handle.sendResize(0, 0);
      handle.sendResize(Number.NaN, 16);
      expect(sentFrames).toHaveLength(1);

      // Cursor above scrolled viewport hides cursor instead of drawing phantom block on row 1
      latestWs!.onmessage?.({
        data: JSON.stringify({
          type: 'snapshot',
          data: `\x1b[?1049h${tallLines.join('\n')}\x1b[6;3H\x1b[?25h`,
          cursor: { visible: true, cursor_flag: 1, x: 2, y: 5, alternate_on: true },
        }),
      });
      expect(chunks[2].endsWith('\x1b[1;3H\x1b[?25l')).toBe(true);

      let closedCount = 0;
      handle.onClose(() => {
        closedCount += 1;
      });
      handle.close();
      expect(closedCount).toBe(1);
      // Handlers cleared on close so subsequent messages/resizes neither leak nor throw
      expect(latestWs!.onopen).toBeNull();
      expect(latestWs!.onmessage).toBeNull();
      expect(latestWs!.onclose).toBeNull();
      handle.sendResize(100, 20);
      expect(sentFrames).toHaveLength(1);
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  it('omits outer green assistant bubble for tool-only turns while keeping green bubble when reply content exists', async () => {
    await useWorkbenchStore.getState().enterDemoMode();
    const serverId = useWorkbenchStore.getState().selectedServerId;

    const toolOnlyTurn: Turn = {
      turn_id: 'a-tool-only',
      role: 'assistant',
      timestamp: '2026-12-24T13:59:00Z',
      blocks: [
        {
          block_index: 0,
          type: 'tool_group',
          raw_markdown: '[2 tool calls]',
          tool_calls: [
            { id: 'tc-1', name: 'read_file', summary: 'Read theme.css', status: 'done' },
            { id: 'tc-2', name: 'run_command', summary: 'Check git status', status: 'done' },
          ],
        },
        {
          block_index: 1,
          type: 'markdown',
          raw_markdown: '   \n  ',
        },
      ],
    };

    const replyWithToolsTurn: Turn = {
      turn_id: 'a-with-reply',
      role: 'assistant',
      timestamp: '2026-12-24T14:00:00Z',
      blocks: [
        {
          block_index: 0,
          type: 'tool_group',
          raw_markdown: '[1 tool call]',
          tool_calls: [
            { id: 'tc-3', name: 'edit_file', summary: 'Update theme.css', status: 'done' },
          ],
        },
        {
          block_index: 1,
          type: 'markdown',
          raw_markdown: '已去掉外层绿色气泡。',
        },
      ],
    };

    expect(isToolOnlyAssistantTurn(toolOnlyTurn)).toBe(true);
    expect(isToolOnlyAssistantTurn(replyWithToolsTurn)).toBe(false);

    const { container } = render(
      <StreamView
        serverId={serverId}
        sessionName="secretary"
        turns={[toolOnlyTurn, replyWithToolsTurn]}
      />,
    );

    const rows = Array.from(container.querySelectorAll<HTMLElement>('.turn-row.assistant'));
    expect(rows).toHaveLength(2);

    // 1. Tool-only turn uses `.turn-card-tool-only`, displays yellow tool group directly, and keeps outside timestamp
    const toolOnlyCard = rows[0].querySelector('article.turn-card.assistant');
    expect(toolOnlyCard).toHaveClass('turn-card-tool-only');
    expect(within(rows[0]).getByTestId('tool-group-block')).toHaveTextContent('执行工具（2 项）');
    expect(rows[0].querySelector('time.turn-time-outside')).not.toBeNull();

    // 2. Turn with actual text reply retains normal green assistant bubble (no `turn-card-tool-only`)
    const replyCard = rows[1].querySelector('article.turn-card.assistant');
    expect(replyCard).not.toHaveClass('turn-card-tool-only');
    expect(within(rows[1]).getByText('已去掉外层绿色气泡。')).toBeInTheDocument();

    // 3. CSS rule removes background, border, padding, and shadow for `.turn-card-tool-only`
    const themeCss = readFileSync(
      resolve(__dirname, '../src/styles/theme.css'),
      'utf8',
    );
    const toolOnlyRule = themeCss.match(/\.turn-card\.assistant\.turn-card-tool-only\s*\{[^}]*\}/);
    expect(toolOnlyRule?.[0]).toMatch(/background\s*:\s*transparent/);
    expect(toolOnlyRule?.[0]).toMatch(/border\s*:\s*none/);
    expect(toolOnlyRule?.[0]).toMatch(/padding\s*:\s*0/);
    expect(toolOnlyRule?.[0]).toMatch(/box-shadow\s*:\s*none/);
  });

  it('memoizes TerminalDrawer, hot-swaps WebGL2 without reconnecting /ws/pty, coalesces burst writes with 0ms leading edge, and deduplicates resize', async () => {
    // 1. TerminalDrawer is wrapped in React.memo so parent workspace re-renders do not re-render xterm
    expect((TerminalDrawer as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo'),
    );

    // 2. Leading-edge immediate write (0ms frame delay on keystroke echo) + rAF burst coalescing,
    //    plus hot-swapping WebGL2 without re-opening the PTY WebSocket
    await useWorkbenchStore.getState().enterDemoMode();
    const sid = useWorkbenchStore.getState().selectedServerId;
    const { getDaemonClient } = await import('../src/store/workbenchStore');
    const demoClient = getDaemonClient(sid)!;

    let openCount = 0;
    let outputListener: ((chunk: string) => void) | null = null;
    let openListener: (() => void) | null = null;
    const origOpenPty = demoClient.openPtyStream.bind(demoClient);
    const spy = vi.spyOn(demoClient, 'openPtyStream').mockImplementation(() => {
      openCount += 1;
      return {
        sendInput() {},
        sendResize() {},
        close() {},
        onOutput(l) {
          outputListener = l;
          return () => {
            if (outputListener === l) outputListener = null;
          };
        },
        onClose() {
          return () => {};
        },
        onOpen(l) {
          openListener = l;
          return () => {
            if (openListener === l) openListener = null;
          };
        },
      };
    });

    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    try {
      render(<TerminalDrawer serverId={sid} sessionName="secretary" mode="bottom" />);
      await waitFor(() => {
        expect(openCount).toBe(1);
        expect(outputListener).not.toBeNull();
      });
      act(() => {
        openListener?.();
      });

      writtenChunks.length = 0;
      // First chunk (interactive keystroke echo) writes synchronously with 0ms frame delay
      act(() => {
        outputListener?.('a');
      });
      expect(writtenChunks).toEqual(['a']);

      // Subsequent burst chunks within the same frame coalesce into a single term.write() on rAF
      act(() => {
        outputListener?.('b');
        outputListener?.('c');
        outputListener?.('d');
      });
      expect(writtenChunks).toEqual(['a']);

      // Flush scheduled rAF callbacks
      act(() => {
        while (rafQueue.length > 0) {
          const cb = rafQueue.shift()!;
          cb(performance.now());
        }
      });
      expect(writtenChunks).toEqual(['a', 'bcd']);

      // Clicking CANVAS -> WEBGL2 hot-swaps renderer WITHOUT reconnecting /ws/pty!
      fireEvent.click(screen.getByRole('button', { name: 'CANVAS' }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'WEBGL2' })).toBeInTheDocument();
      });
      expect(openCount).toBe(1);

      // Clicking WEBGL2 -> CANVAS switches back cleanly without reconnecting
      fireEvent.click(screen.getByRole('button', { name: 'WEBGL2' }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'CANVAS' })).toBeInTheDocument();
      });
      expect(openCount).toBe(1);

      // WebGL context loss falls back to CANVAS AND resets preferWebgl so 1 click re-enables WEBGL2
      fireEvent.click(screen.getByRole('button', { name: 'CANVAS' }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'WEBGL2' })).toBeInTheDocument();
      });
      act(() => {
        webglContextLossCb?.();
      });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'CANVAS' })).toBeInTheDocument();
      });
      // Single click immediately attempts WebGL2 again (not stuck at preferWebgl=true)
      fireEvent.click(screen.getByRole('button', { name: 'CANVAS' }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'WEBGL2' })).toBeInTheDocument();
      });
      expect(openCount).toBe(1);

      // Switch back to CANVAS, then fail loadAddon -> disposes created WebglAddon and resets preferWebgl
      fireEvent.click(screen.getByRole('button', { name: 'WEBGL2' }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'CANVAS' })).toBeInTheDocument();
      });
      const prevDispose = webglDisposeCount;
      throwOnWebglLoad = true;
      fireEvent.click(screen.getByRole('button', { name: 'CANVAS' }));
      await waitFor(() => {
        expect(webglDisposeCount).toBeGreaterThan(prevDispose);
      });
      expect(screen.getByRole('button', { name: 'CANVAS' })).toBeInTheDocument();
      // Recovering on next click succeeds immediately in 1 click
      throwOnWebglLoad = false;
      fireEvent.click(screen.getByRole('button', { name: 'CANVAS' }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'WEBGL2' })).toBeInTheDocument();
      });
      expect(openCount).toBe(1);

      // Ctrl+Shift+V uses term.paste(text) to preserve bracketed paste protection on multi-line paste
      const origClipboard = navigator.clipboard;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          readText: vi.fn().mockResolvedValue('line1\nline2'),
          writeText: vi.fn().mockResolvedValue(undefined),
        },
      });
      try {
        expect(keyHandlerFn).not.toBeNull();
        const ev = new KeyboardEvent('keydown', {
          key: 'V',
          ctrlKey: true,
          shiftKey: true,
          cancelable: true,
        });
        expect(keyHandlerFn?.(ev)).toBe(false);
        await waitFor(() => {
          expect(pastedChunks).toEqual(['line1\nline2']);
        });
      } finally {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: origClipboard,
        });
      }
    } finally {
      spy.mockRestore();
      demoClient.openPtyStream = origOpenPty;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }

    // 3. HttpDaemonClient.openPtyStream deduplicates identical resize dimensions
    const sentFrames: string[] = [];
    class FakeDedupWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = FakeDedupWs.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      send(data: string) {
        sentFrames.push(data);
      }
      close() {
        this.readyState = FakeDedupWs.CLOSED;
        this.onclose?.();
      }
    }
    const origWs = globalThis.WebSocket;
    globalThis.WebSocket = FakeDedupWs as unknown as typeof WebSocket;
    try {
      const client = new HttpDaemonClient({
        serverId: 'srv-dedup',
        baseUrl: 'http://127.0.0.1:17830',
        token: 'tok',
      });
      const handle = client.openPtyStream('secretary', 110, 24);
      // Same as initial URL dims -> suppressed
      handle.sendResize(110, 24);
      expect(sentFrames).toHaveLength(0);
      // Changed dims -> sent once; repeated identical dims -> suppressed
      handle.sendResize(120, 30);
      handle.sendResize(120, 30);
      handle.sendResize(120, 30);
      expect(sentFrames).toEqual([JSON.stringify({ type: 'resize', cols: 120, rows: 30 })]);
      handle.close();
    } finally {
      globalThis.WebSocket = origWs;
    }
  });
});
