import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DaemonHttpError } from '../src/api/client';
import { ComposerBar } from '../src/components/ComposerBar';
import {
  StreamView,
  extractMeaningfulOutlineHeadings,
  shouldDisplayOutline,
} from '../src/components/StreamView';
import { BUILTIN_MESSAGES, type BuiltinLocaleId } from '../src/i18n';
import {
  buildReplyTargetFromTurn,
  clearReplySourceHints,
  formatReplyQuoteMessage,
  isReplyQuoteHeading,
  parseReplyQuoteText,
  parseReplyQuoteTurn,
  summarizeReplyText,
} from '../src/review/replyQuote';
import { useReviewStore } from '../src/review/reviewStore';
import { sessionCacheKey, useWorkbenchStore } from '../src/store/workbenchStore';
import type { Turn } from '../src/types/protocol';

const SERVER_ID = 'srv-reply-test';

function makeTurn(overrides: Partial<Turn> & Pick<Turn, 'turn_id' | 'role'>): Turn {
  return {
    timestamp: '10:20:30',
    blocks: [
      {
        block_index: 0,
        type: 'markdown',
        section_heading: '',
        raw_markdown: 'Default text',
      },
    ],
    ...overrides,
  };
}

function resetStoreForSession(sessionName = 'secretary') {
  const sendMessageMock = vi.fn<
    (
      text: string,
      attachments?: unknown[],
      opts?: { force?: boolean },
    ) => Promise<void>
  >(async () => {});
  useWorkbenchStore.setState({
    selectedServerId: SERVER_ID,
    activeSessionName: sessionName,
    outlineOpen: true,
    modelPickerOpen: false,
    memoryInsightsOpen: false,
    settingsModalOpen: false,
    commandPaletteOpen: false,
    addServerModalOpen: false,
    simModalOpen: false,
    helpModalOpen: false,
    spawnModalOpen: false,
    sendShortcut: 'enter',
    replyTargetBySession: {},
    composerFocusNonce: 0,
    turnsCache: {},
    servers: {
      [SERVER_ID]: {
        profile: {
          id: SERVER_ID,
          name: 'Local Daemon',
          kind: 'local',
          url: 'http://127.0.0.1:8787',
        },
        connectionStatus: 'connected',
        state: {
          server: {
            server_id: SERVER_ID,
            hostname: 'localhost',
            platform: 'linux',
            version: '0.1.0',
            home: '/home/dev',
            ssh_host_label: 'local',
          },
          sessions: [
            {
              name: 'secretary',
              role: 'secretary',
              engine: 'agy',
              model: 'gemini-4-neon-high',
              status: 'idle',
              dir: '/repo',
            },
            {
              name: 'worker-auth',
              role: 'worker',
              engine: 'claude',
              model: 'opus',
              status: 'idle',
              dir: '/repo',
            },
          ],
          decisions: [],
          todos: [],
          reminders: [],
          cost: {
            today_usd: 0,
            tokens_today: 0,
          },
          updated_at: '2026-12-25T06:00:00Z',
        },
      },
    },
    sendMessage: sendMessageMock,
  });
  return sendMessageMock;
}

describe('Message-level reply quote parser, formatter, and UI UX', () => {
  beforeEach(() => {
    localStorage.clear();
    clearReplySourceHints();
    useReviewStore.getState().resetAll();
    resetStoreForSession('secretary');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('strips redundant Markdown formatting cleanly while preserving snake_case identifiers', () => {
    const raw = [
      '## Cache Strategy',
      '',
      'Updated **`max_retry_count`** in [config.ts](https://example.com/config) with:',
      '- **exponential** _backoff_ and ~~old_flag~~',
      '```ts',
      'const max_retry_count = 3;',
      '```',
    ].join('\n');

    const summary = summarizeReplyText(raw);
    expect(summary).toContain('Cache Strategy');
    expect(summary).toContain('max_retry_count');
    expect(summary).toContain('config.ts');
    expect(summary).toContain('exponential backoff');
    expect(summary).not.toContain('##');
    expect(summary).not.toContain('**');
    expect(summary).not.toContain('```');
    expect(summary).not.toContain('https://example.com/config');
  });

  it('shows hover reply button on text turns only (not tool-only or system turns) and focuses composer on click', () => {
    const turns: Turn[] = [
      makeTurn({
        turn_id: 'sys-1',
        role: 'system',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: 'Session resumed.' }],
      }),
      makeTurn({
        turn_id: 'agy-step-101',
        role: 'assistant',
        blocks: [
          {
            block_index: 0,
            type: 'tool_group',
            raw_markdown: '',
            tool_calls: [
              { id: 'tc-1', name: 'read_file', summary: 'read config.ts', status: 'done' },
            ],
          },
        ],
      }),
      makeTurn({
        turn_id: 'agy-step-102',
        role: 'assistant',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '## 接口超时\n\n已将登录接口超时改为 **15s**，需要加 `retry_policy` 吗？',
          },
        ],
      }),
      makeTurn({
        turn_id: 'u-103',
        role: 'user',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '先看看压测结果再决定。',
          },
        ],
      }),
    ];

    render(
      <>
        <StreamView serverId={SERVER_ID} sessionName="secretary" turns={turns} />
        <ComposerBar sessionName="secretary" />
      </>,
    );

    // Only the 2 text-bearing user/assistant turns have reply buttons (not system or tool-only)
    const replyButtons = screen.getAllByTestId('turn-reply-btn');
    expect(replyButtons).toHaveLength(2);
    expect(replyButtons[0]).toHaveAttribute('aria-label');
    expect(replyButtons[0]).toHaveAttribute('title');

    const toolOnlyRow = document.querySelector('[data-turn-id="agy-step-101"]');
    expect(toolOnlyRow?.querySelector('[data-testid="turn-reply-btn"]')).toBeNull();
    const sysRow = document.querySelector('[data-turn-id="sys-1"]');
    expect(sysRow?.querySelector('[data-testid="turn-reply-btn"]')).toBeNull();

    // Clicking reply on the assistant message populates the compact preview bar & focuses textarea
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(document.activeElement).not.toBe(textarea);

    fireEvent.click(replyButtons[0]);

    const replyBar = screen.getByTestId('composer-reply-bar');
    expect(replyBar).toBeInTheDocument();
    expect(screen.getByTestId('composer-reply-excerpt')).toHaveTextContent(
      '接口超时 已将登录接口超时改为 15s，需要加 retry_policy 吗？',
    );
    expect(document.activeElement).toBe(textarea);
  });

  it('unwraps existing reply quotes and BatchReview bubbles so replying never recursively nests quotes', () => {
    const nestedReplyTurn = makeTurn({
      turn_id: 'u-reply-prev',
      role: 'user',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: '> ↩ 回复：最早的旧消息内容',
        },
        {
          block_index: 1,
          type: 'markdown',
          raw_markdown: '这是上一条真正的新回复主体',
        },
      ],
    });

    const batchReviewTurn = makeTurn({
      turn_id: 'u-batch-prev',
      role: 'user',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown:
            '[BatchReview rev-20261225T060000Z-12345678] 划词批注反馈（目标：`secretary`，共 1 条）\n\n### #1 `turn` · turn `agy-step-999` block #0\n> 原文里被划词的旧片段\n\n**批注/指令**：改成事件驱动推送',
        },
      ],
    });

    const replyTargetFromReply = buildReplyTargetFromTurn(nestedReplyTurn);
    expect(replyTargetFromReply).not.toBeNull();
    expect(replyTargetFromReply?.excerpt).toBe('这是上一条真正的新回复主体');
    expect(replyTargetFromReply?.excerpt).not.toContain('最早的旧消息内容');
    expect(replyTargetFromReply?.excerpt).not.toContain('↩');

    const replyTargetFromBatch = buildReplyTargetFromTurn(batchReviewTurn);
    expect(replyTargetFromBatch).not.toBeNull();
    expect(replyTargetFromBatch?.excerpt).toBe('改成事件驱动推送');
    expect(replyTargetFromBatch?.excerpt).not.toContain('原文里被划词的旧片段');
    expect(replyTargetFromBatch?.excerpt).not.toContain('BatchReview');
    expect(replyTargetFromBatch?.excerpt).not.toContain('agy-step-999');
  });

  it('cancels reply bar via × button and Esc when input is empty, while yielding to non-empty input and upper overlays', () => {
    const target = {
      turnId: 'agy-step-200',
      role: 'assistant' as const,
      excerpt: '需要部署到预发环境吗？',
    };
    useWorkbenchStore.getState().setReplyTarget(SERVER_ID, 'secretary', target);

    render(<ComposerBar sessionName="secretary" />);

    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();

    // 1. Cancel via × button
    fireEvent.click(screen.getByTestId('composer-reply-cancel'));
    expect(screen.queryByTestId('composer-reply-bar')).not.toBeInTheDocument();

    // 2. Re-attach and type text: Esc must NOT cancel while input has text
    act(() => {
      useWorkbenchStore.getState().setReplyTarget(SERVER_ID, 'secretary', target);
    });
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '先等等' } });
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();

    // 3. Clear text, open an upper modal: Esc must NOT cancel while modal is open
    fireEvent.change(textarea, { target: { value: '' } });
    act(() => {
      useWorkbenchStore.setState({ settingsModalOpen: true });
    });
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();

    // 4. Close modal, open an AskQuestionDialog: Esc must NOT cancel while interactive dialog is open
    act(() => {
      useWorkbenchStore.setState({
        settingsModalOpen: false,
        turnsCache: {
          [sessionCacheKey(SERVER_ID, 'secretary')]: {
            session: 'secretary',
            engine: 'agy',
            turns: [],
            tui_state: {
              status: 'waiting_permission',
              prompt_dialog: {
                kind: 'question',
                title: 'Choose deploy target',
                command_or_detail: 'Pick an environment',
                options: [{ index: 0, label: 'Staging', keys: ['1'] }],
              },
            },
          },
        },
      });
    });
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();

    // 5. Clear dialog: now input is empty and no upper overlay/dialog is open -> Esc cancels cleanly
    act(() => {
      useWorkbenchStore.setState({ turnsCache: {} });
    });
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.queryByTestId('composer-reply-bar')).not.toBeInTheDocument();
  });

  it('isolates reply targets per session so switching sessions never leaks A quote into B', async () => {
    const sendMessageMock = resetStoreForSession('secretary');
    useWorkbenchStore.getState().setReplyTarget(SERVER_ID, 'secretary', {
      turnId: 'agy-step-sec-1',
      role: 'assistant',
      excerpt: '来自 secretary 会话的引用内容',
    });

    const { rerender } = render(<ComposerBar sessionName="secretary" />);
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();
    expect(screen.getByTestId('composer-reply-excerpt')).toHaveTextContent(
      '来自 secretary 会话的引用内容',
    );

    // Switch to worker-auth: secretary's reply bar must NOT show or attach to messages sent here
    act(() => {
      useWorkbenchStore.setState({ activeSessionName: 'worker-auth' });
    });
    rerender(<ComposerBar sessionName="worker-auth" />);

    expect(screen.queryByTestId('composer-reply-bar')).not.toBeInTheDocument();

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '请跑一下单测' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledTimes(1);
    });
    expect(sendMessageMock).toHaveBeenCalledWith('请跑一下单测', [], undefined);
    expect(String(sendMessageMock.mock.calls[0]?.[0] ?? '')).not.toContain(
      '来自 secretary 会话的引用内容',
    );

    // Switching back to secretary still preserves secretary's isolated reply target
    act(() => {
      useWorkbenchStore.setState({ activeSessionName: 'secretary' });
    });
    rerender(<ComposerBar sessionName="secretary" />);
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();
  });

  it('sends clean CLI-friendly quoted payload without machine IDs and clears the reply bar on success', async () => {
    const sendMessageMock = resetStoreForSession('secretary');
    useWorkbenchStore.getState().setReplyTarget(SERVER_ID, 'secretary', {
      turnId: 'agy-step-777',
      role: 'assistant',
      excerpt: '已经把登录接口的超时改成 15s 了，要不要顺便加上重试？',
    });

    render(<ComposerBar sessionName="secretary" />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '加上指数退避重试，最多 3 次' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledTimes(1);
    });

    const sentText = String(sendMessageMock.mock.calls[0]?.[0] ?? '');
    expect(sentText).toBe(
      '> ↩ 回复：已经把登录接口的超时改成 15s 了，要不要顺便加上重试？\n\n加上指数退避重试，最多 3 次',
    );
    expect(sentText).not.toContain('agy-step-777');
    expect(sentText).not.toContain('turnId');
    expect(screen.queryByTestId('composer-reply-bar')).not.toBeInTheDocument();

    // Slash commands must not be wrapped with a reply quote
    act(() => {
      useWorkbenchStore.getState().setReplyTarget(SERVER_ID, 'secretary', {
        turnId: 'agy-step-778',
        role: 'assistant',
        excerpt: '另一条消息',
      });
    });
    fireEvent.change(textarea, { target: { value: '/compact' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledTimes(2);
    });
    expect(sendMessageMock.mock.calls[1]?.[0]).toBe('/compact');

    // Replying to the user's own earlier message uses the clean self-reply marker
    act(() => {
      useWorkbenchStore.getState().setReplyTarget(SERVER_ID, 'secretary', {
        turnId: 'u-self-1',
        role: 'user',
        excerpt: '明天下午把监控告警也加上',
      });
    });
    fireEvent.change(textarea, { target: { value: '这个延后到下周吧' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledTimes(3);
    });
    expect(sendMessageMock.mock.calls[2]?.[0]).toBe(
      '> ↩ 回复（我的消息）：明天下午把监控告警也加上\n\n这个延后到下周吧',
    );
    expect(screen.queryByTestId('composer-reply-bar')).not.toBeInTheDocument();
  });

  it('renders layered reply quote bubbles, hides internal IDs, excludes from Outline TOC, and keeps normal blockquotes intact', () => {
    const originalAssistant = makeTurn({
      turn_id: 'agy-step-500',
      role: 'assistant',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          section_heading: 'Architecture Overview',
          raw_markdown: '## Architecture Overview\n\n建议使用消息级引用回复而不是重型 Thread。',
        },
        {
          block_index: 1,
          type: 'markdown',
          section_heading: 'Rollout Plan',
          raw_markdown: '## Rollout Plan\n\n先做桌面端再补齐移动端。',
        },
      ],
    });

    // Multi-block echoed reply turn (as split by backend transcript_streamer)
    const replyUserTurn = makeTurn({
      turn_id: 'u-reply-501',
      role: 'user',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          section_heading: '',
          raw_markdown: '> ↩ 回复：Architecture Overview 建议使用消息级引用回复而不是重型 Thread。',
        },
        {
          block_index: 1,
          type: 'markdown',
          section_heading: 'Reply Heading Should Not Enter TOC',
          raw_markdown: '### Reply Heading Should Not Enter TOC\n\n完全同意，直接按这个方案做！',
        },
      ],
    });

    // Normal markdown blockquote from user must NOT be misidentified as a reply quote
    const normalBlockquoteUserTurn = makeTurn({
      turn_id: 'u-normal-quote-502',
      role: 'user',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          section_heading: '',
          raw_markdown: '> 普通用户输入的一段 Markdown 引用\n\n这是普通正文',
        },
      ],
    });

    const turns = [originalAssistant, replyUserTurn, normalBlockquoteUserTurn];

    expect(parseReplyQuoteTurn(replyUserTurn)).toEqual({
      quote: 'Architecture Overview 建议使用消息级引用回复而不是重型 Thread。',
      body: '### Reply Heading Should Not Enter TOC\n\n完全同意，直接按这个方案做！',
      targetRole: 'assistant',
    });
    expect(parseReplyQuoteTurn(normalBlockquoteUserTurn)).toBeNull();
    expect(parseReplyQuoteText('> regular blockquote\n\nhello')).toBeNull();

    // Outline TOC must only include assistant headings and never reply headings/quotes
    const headings = extractMeaningfulOutlineHeadings(turns);
    expect(headings.map((h) => h.label)).toEqual([
      'Architecture Overview',
      'Rollout Plan',
    ]);
    expect(shouldDisplayOutline(headings)).toBe(true);

    render(<StreamView serverId={SERVER_ID} sessionName="secretary" turns={turns} />);

    // Only the actual reply turn renders a reply-quote-bubble
    const replyBubbles = screen.getAllByTestId('reply-quote-bubble');
    expect(replyBubbles).toHaveLength(1);

    const bubble = replyBubbles[0];
    const refEl = within(bubble).getByTestId('reply-quote-ref');
    const bodyEl = within(bubble).getByTestId('reply-quote-body');

    expect(refEl.textContent).toContain('建议使用消息级引用回复而不是重型 Thread');
    expect(bodyEl.textContent).toContain('完全同意，直接按这个方案做！');
    expect(bubble.textContent).not.toContain('agy-step-500');
    expect(bubble.textContent).not.toContain('u-reply-501');

    // TOC sidebar must not contain user reply heading or quote text
    const toc = screen.getByLabelText('章节大纲');
    expect(toc.textContent).toContain('Architecture Overview');
    expect(toc.textContent).toContain('Rollout Plan');
    expect(toc.textContent).not.toContain('Reply Heading Should Not Enter TOC');
    expect(toc.textContent).not.toContain('回复');
  });

  it('jumps smoothly to and briefly highlights the original message when clicking the quote block', () => {
    vi.useFakeTimers();

    const originalTurn = makeTurn({
      turn_id: 'agy-step-801',
      role: 'assistant',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: '数据库迁移脚本已经准备好了，是否立即执行？',
        },
      ],
    });
    const replyTurn = makeTurn({
      turn_id: 'u-reply-802',
      role: 'user',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: formatReplyQuoteMessage(
            {
              turnId: originalTurn.turn_id,
              role: 'assistant',
              excerpt: '数据库迁移脚本已经准备好了，是否立即执行？',
            },
            '等今晚低峰期再执行',
          ),
        },
      ],
    });
    const orphanReplyTurn = makeTurn({
      turn_id: 'u-reply-803',
      role: 'user',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: '> ↩ 回复：这条更早的消息已经不在当前流里了\n\n明白',
        },
      ],
    });

    render(
      <StreamView
        serverId={SERVER_ID}
        sessionName="secretary"
        turns={[originalTurn, replyTurn, orphanReplyTurn]}
      />,
    );

    const origRow = document.querySelector('[data-turn-id="agy-step-801"]') as HTMLElement;
    expect(origRow).not.toBeNull();
    const scrollIntoViewMock = vi.fn();
    origRow.scrollIntoView = scrollIntoViewMock;

    const refs = screen.getAllByTestId('reply-quote-ref');
    expect(refs).toHaveLength(2);
    // In-stream quote is an interactive button; missing-source quote is a static blockquote
    expect(refs[0].tagName).toBe('BUTTON');
    expect(refs[1].tagName).toBe('BLOCKQUOTE');

    fireEvent.click(refs[0]);

    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'center',
    });
    expect(origRow).toHaveClass('is-reply-target-highlight');

    act(() => {
      vi.advanceTimersByTime(1900);
    });
    expect(origRow).not.toHaveClass('is-reply-target-highlight');
  });

  it('aligns all reply-quote i18n keys and placeholders across zh-CN, en, fr, and ru and defines theme styles', () => {
    const replyKeys = [
      'stream.reply',
      'stream.replyTitle',
      'stream.replyAria',
      'stream.replyAuthorSelf',
      'stream.replyJumpTitle',
      'stream.replyJumpAria',
      'composer.replyBarAria',
      'composer.replyingTo',
      'composer.replyCancelAria',
      'composer.replyCancelTitle',
    ];
    const locales: BuiltinLocaleId[] = ['zh-CN', 'en', 'fr', 'ru'];

    const placeholders = (str: string) =>
      Array.from(new Set(str.match(/\{[a-zA-Z0-9_]+\}/g) ?? [])).sort();

    for (const key of replyKeys) {
      const zhVal = BUILTIN_MESSAGES['zh-CN'][key];
      expect(typeof zhVal, `zh-CN missing ${key}`).toBe('string');
      expect(zhVal.trim().length, `zh-CN empty ${key}`).toBeGreaterThan(0);
      const expectedPh = placeholders(zhVal);

      for (const locale of locales) {
        const val = BUILTIN_MESSAGES[locale][key];
        expect(typeof val, `${locale} missing ${key}`).toBe('string');
        expect(val.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0);
        expect(placeholders(val), `${locale} placeholder mismatch on ${key}`).toEqual(
          expectedPh,
        );
      }
    }

    const themeCss = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/theme.css'),
      'utf8',
    );
    expect(themeCss).toContain('.turn-reply-btn');
    expect(themeCss).toContain("[data-theme='light'] .turn-reply-btn");
    expect(themeCss).toContain('.composer-reply-bar');
    expect(themeCss).toContain("[data-theme='light'] .composer-reply-bar");
    expect(themeCss).toContain('.reply-quote-ref');
    expect(themeCss).toContain('.is-reply-target-highlight');
    expect(themeCss).toMatch(/\.turn-bubble-wrap\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;/s);
    expect(themeCss).toMatch(/\.turn-card\s*\{[^}]*flex:\s*0 1 auto;[^}]*min-width:\s*0;/s);
    expect(themeCss).toMatch(/\.reply-quote-bubble\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);
    expect(themeCss).toMatch(/@media\s*\(max-width:\s*1120px\)\s*\{[^}]*\.turn-reply-btn/s);

    // Full 4-locale key parity check (zero orphan keys across all built-in locales)
    const zhKeys = Object.keys(BUILTIN_MESSAGES['zh-CN']).sort();
    for (const locale of locales) {
      expect(Object.keys(BUILTIN_MESSAGES[locale]).sort()).toEqual(zhKeys);
    }
  });

  it('filters Chinese and English reply-quote headings from Outline TOC and resists XSS / selector injection on jump', () => {
    expect(isReplyQuoteHeading('↩ 回复：这是一条引用标题')).toBe(true);
    expect(isReplyQuoteHeading('↩ 回复（我的消息）：旧内容')).toBe(true);
    expect(isReplyQuoteHeading('> ↩ 引用：摘要')).toBe(true);
    expect(isReplyQuoteHeading('↩ Reply: previous text')).toBe(true);
    expect(isReplyQuoteHeading('Architecture Overview')).toBe(false);

    const hostileTurnId = 'turn-"] > *, img[src=x]';
    const xssText = '<img src=x onerror=alert(1)> 安全转义验证';

    const originalTurn = makeTurn({
      turn_id: hostileTurnId,
      role: 'assistant',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          section_heading: '↩ 回复：不应进入大纲的噪声标题',
          raw_markdown: xssText,
        },
        {
          block_index: 1,
          type: 'markdown',
          section_heading: 'Design Summary',
          raw_markdown: '## Design Summary\n\n细节说明',
        },
        {
          block_index: 2,
          type: 'markdown',
          section_heading: 'Next Steps',
          raw_markdown: '## Next Steps\n\n继续验证',
        },
      ],
    });
    const replyTurn = makeTurn({
      turn_id: 'u-xss-reply',
      role: 'user',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: formatReplyQuoteMessage(
            {
              turnId: hostileTurnId,
              role: 'assistant',
              excerpt: xssText,
            },
            '确认无 XSS 注入',
          ),
        },
      ],
    });

    const headings = extractMeaningfulOutlineHeadings([originalTurn, replyTurn]);
    expect(headings.map((h) => h.label)).toEqual(['Design Summary', 'Next Steps']);

    const { container } = render(
      <StreamView
        serverId={SERVER_ID}
        sessionName="secretary"
        turns={[originalTurn, replyTurn]}
      />,
    );

    // No raw <img onerror=...> element injected into DOM
    expect(container.querySelector('img[onerror]')).toBeNull();
    const refBtn = screen.getByTestId('reply-quote-ref');
    expect(refBtn.tagName).toBe('BUTTON');
    expect(refBtn.textContent).toContain('<img src=x onerror=alert(1)>');

    const turnRows = container.querySelectorAll('.turn-row');
    const origRow = turnRows[0] as HTMLElement;
    const scrollMock = vi.fn();
    origRow.scrollIntoView = scrollMock;

    fireEvent.click(refBtn);
    expect(scrollMock).toHaveBeenCalledTimes(1);
    expect(origRow).toHaveClass('is-reply-target-highlight');
  });

  it('preserves reply target and draft text when sendMessage fails (generic error or 409 draft conflict)', async () => {
    const failingSend = vi
      .fn()
      .mockRejectedValueOnce(
        new DaemonHttpError(409, '/api/sessions/secretary/send', 'draft conflict'),
      )
      .mockRejectedValueOnce(new Error('network down'));
    useWorkbenchStore.setState({ sendMessage: failingSend });

    useWorkbenchStore.getState().setReplyTarget(SERVER_ID, 'secretary', {
      turnId: 'agy-step-err-1',
      role: 'assistant',
      excerpt: '请确认发布版本号',
    });

    render(<ComposerBar sessionName="secretary" />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '发 v1.4.2' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => {
      expect(failingSend).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();
    expect(textarea.value).toBe('发 v1.4.2');
    expect(
      useWorkbenchStore.getState().replyTargetBySession[
        sessionCacheKey(SERVER_ID, 'secretary')
      ]?.turnId,
    ).toBe('agy-step-err-1');

    // Second failure (generic network error) still keeps reply target & draft intact
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(failingSend).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();
    expect(textarea.value).toBe('发 v1.4.2');
  });

  it('isolates reply targets across different servers with the same sessionName and enforces full Esc priority', () => {
    const OTHER_SERVER = 'srv-other-host';
    useWorkbenchStore.getState().setReplyTarget(SERVER_ID, 'secretary', {
      turnId: 'agy-s1',
      role: 'assistant',
      excerpt: '来自 srv-reply-test 的引用',
    });
    useWorkbenchStore.getState().setReplyTarget(OTHER_SERVER, 'secretary', {
      turnId: 'agy-s2',
      role: 'assistant',
      excerpt: '来自 srv-other-host 的引用',
    });

    const { rerender } = render(
      <div>
        <select data-testid="external-select">
          <option value="a">A</option>
        </select>
        <ComposerBar sessionName="secretary" />
      </div>,
    );

    expect(screen.getByTestId('composer-reply-excerpt')).toHaveTextContent(
      '来自 srv-reply-test 的引用',
    );

    // Switching serverId with identical sessionName shows the other server's isolated target
    act(() => {
      useWorkbenchStore.setState({ selectedServerId: OTHER_SERVER });
    });
    rerender(
      <div>
        <select data-testid="external-select">
          <option value="a">A</option>
        </select>
        <ComposerBar sessionName="secretary" />
      </div>,
    );
    expect(screen.getByTestId('composer-reply-excerpt')).toHaveTextContent(
      '来自 srv-other-host 的引用',
    );

    // Switch back to SERVER_ID to verify Esc priority against overlays, popovers, recording, and <select>
    act(() => {
      useWorkbenchStore.setState({ selectedServerId: SERVER_ID });
    });
    rerender(
      <div>
        <select data-testid="external-select">
          <option value="a">A</option>
        </select>
        <ComposerBar sessionName="secretary" />
      </div>,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    // 1. Memory drawer open -> Esc must yield
    act(() => {
      useWorkbenchStore.setState({ memoryInsightsOpen: true });
    });
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();

    // 2. CLI voice active -> Esc must yield
    act(() => {
      useWorkbenchStore.setState({
        memoryInsightsOpen: false,
        voiceActiveBySession: { [sessionCacheKey(SERVER_ID, 'secretary')]: true },
      });
    });
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();

    // 3. Selection annotation popover (.selection-popover) open -> Esc must yield
    act(() => {
      useWorkbenchStore.setState({ voiceActiveBySession: {} });
    });
    const fakePopover = document.createElement('div');
    fakePopover.className = 'selection-popover selection-popover-composer';
    fakePopover.setAttribute('role', 'dialog');
    document.body.appendChild(fakePopover);
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();
    fakePopover.remove();

    // 4. Esc pressed while focused on a native <select> -> must yield
    const externalSelect = screen.getByTestId('external-select');
    fireEvent.keyDown(externalSelect, { key: 'Escape' });
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();

    // 5. When no upper overlay is active and Esc is pressed outside textarea, reply bar cancels
    //    AND stops propagation so a bubble-phase window listener (like App.tsx popBreadcrumb) does NOT fire
    const bubbleEscapeSpy = vi.fn();
    window.addEventListener('keydown', bubbleEscapeSpy);
    try {
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByTestId('composer-reply-bar')).not.toBeInTheDocument();
      expect(bubbleEscapeSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', bubbleEscapeSpy);
    }
  });
});
