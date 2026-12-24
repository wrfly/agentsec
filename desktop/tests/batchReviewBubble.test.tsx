import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  StreamView,
  extractMeaningfulOutlineHeadings,
  shouldDisplayOutline,
} from '../src/components/StreamView';
import {
  parseBatchReviewText,
  parseBatchReviewTurn,
} from '../src/review/batchReviewParser';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import type { Turn } from '../src/types/protocol';

describe('BatchReview parser and StreamView bubble rendering', () => {
  beforeEach(() => {
    localStorage.clear();
    useReviewStore.getState().resetAll();
    useWorkbenchStore.setState({
      outlineOpen: true,
    });
  });

  it('splits legacy no-blank-line quote & comment cleanly and hides internal protocol IDs', () => {
    // Exact reproduction of the legacy format split into multiple blocks by transcript_streamer
    const legacyTurn: Turn = {
      turn_id: 'u-batch-legacy',
      role: 'user',
      timestamp: '15:17:04',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          section_heading: '',
          raw_markdown:
            '[BatchReview rev-20261224T151704Z-ac2f884b] 划词批注反馈（目标：`secretary`，共 1 条）',
        },
        {
          block_index: 1,
          type: 'markdown',
          section_heading: '#1 `turn` · turn `agy-step-625` block #1',
          raw_markdown: '### #1 `turn` · turn `agy-step-625` block #1',
        },
        {
          block_index: 2,
          type: 'markdown',
          section_heading: '#1 `turn` · turn `agy-step-625` block #1',
          raw_markdown:
            '> 原定周二下午三点开评审会\n**批注/指令**：啊？如果我说下周三呢？',
        },
      ],
    };

    const parsed = parseBatchReviewTurn(legacyTurn);
    expect(parsed).not.toBeNull();
    expect(parsed?.items).toHaveLength(1);
    expect(parsed?.items[0].quote).toBe('原定周二下午三点开评审会');
    expect(parsed?.items[0].comment).toBe('啊？如果我说下周三呢？');
    expect(parsed?.items[0].fileName).toBeUndefined();

    render(
      <StreamView serverId="srv-1" sessionName="secretary" turns={[legacyTurn]} />,
    );

    const bubble = screen.getByTestId('batch-review-bubble');
    const quoteEl = within(bubble).getByTestId('batch-review-quote');
    const commentEl = within(bubble).getByTestId('batch-review-comment');

    // Quote and user comment are strictly separated (never merged into the blockquote)
    expect(quoteEl.textContent).toContain('原定周二下午三点开评审会');
    expect(quoteEl.textContent).not.toContain('啊？如果我说下周三呢？');
    expect(quoteEl.textContent).not.toContain('批注/指令');

    expect(commentEl.textContent).toContain('啊？如果我说下周三呢？');
    expect(commentEl.textContent).not.toContain('批注/指令');

    // Internal protocol noise is completely hidden
    const fullText = bubble.textContent || '';
    expect(fullText).not.toContain('BatchReview');
    expect(fullText).not.toContain('rev-20261224T151704Z-ac2f884b');
    expect(fullText).not.toContain('agy-step-625');
    expect(fullText).not.toContain('block #1');
    expect(fullText).not.toContain('划词批注反馈');
    // Single-item turn annotation does not show noisy #1 chip
    expect(within(bubble).queryByTestId('batch-review-index')).not.toBeInTheDocument();
  });

  it('parses new blank-line-separated format with multi-line quote and markdown comment', () => {
    const newFormatText = [
      '[BatchReview rev-20261224T160000Z-11223344] 划词批注反馈（目标：`worker-a`，共 1 条）',
      '',
      '### #1 `turn` · turn `agy-step-900` block #3 · 节「Cache Strategy」',
      '> 第一行引用原文',
      '> 第二行引用原文',
      '',
      '**批注/指令**：改成 `300s` 并补测试：',
      '',
      '> 用户自己在批注里写的引用',
    ].join('\n');

    const turn: Turn = {
      turn_id: 'u-batch-new',
      role: 'user',
      timestamp: '16:00:00',
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: newFormatText }],
    };

    const parsed = parseBatchReviewTurn(turn);
    expect(parsed).not.toBeNull();
    expect(parsed?.items).toHaveLength(1);
    expect(parsed?.items[0].quote).toBe('第一行引用原文\n第二行引用原文');
    expect(parsed?.items[0].comment).toContain('改成 `300s` 并补测试：');
    expect(parsed?.items[0].comment).toContain('> 用户自己在批注里写的引用');

    render(<StreamView serverId="srv-1" sessionName="worker-a" turns={[turn]} />);
    const bubble = screen.getByTestId('batch-review-bubble');
    expect(within(bubble).getByTestId('batch-review-quote').textContent).toContain(
      '第二行引用原文',
    );
    expect(within(bubble).getByTestId('batch-review-comment').textContent).toContain(
      '用户自己在批注里写的引用',
    );
    expect(bubble.textContent).not.toContain('rev-20261224T160000Z-11223344');
    expect(bubble.textContent).not.toContain('agy-step-900');
  });

  it('renders multi-item BatchReview across turn, report_file, and git_diff with clean filenames and summary', () => {
    const multiText = [
      '[BatchReview rev-20261224T170000Z-deadbeef] 用户批注转交秘书统筹（共 3 条）',
      '- 原会话：`worker-audit`',
      '- 涉及文件：',
      '  - `/repo/docs/audit.md`',
      '  - `/repo/core/daemon.py`',
      '- 处理要求：请根据下方批注统筹处理，可直接回复、转交原会话或派新 Worker 落地。',
      '',
      '### #1 `turn` · turn `agy-step-12` block #0',
      '> Use polling every 5s',
      '',
      '**批注/指令**：改为事件驱动推送',
      '',
      '### #2 `report_file` · `/repo/docs/audit.md` L10-L15 · 节「Risk」 · sha256:abcdef123456',
      '> Risk level: low',
      '',
      '**批注/指令**：这里应该是 High 风险',
      '',
      '### #3 `git_diff` · `/repo/core/daemon.py` L45-L50 · sha256:1234567890ab',
      '> os.system(cmd)',
      '',
      '**批注/指令**：禁止 os.system，改为 subprocess.run',
      '',
      '**附图/附件**：',
      '- `/tmp/evidence/trace.log`',
      '',
      '### 总体补充',
      '修完后请补齐回归测试',
    ].join('\n');

    const turn: Turn = {
      turn_id: 'u-batch-multi',
      role: 'user',
      timestamp: '17:00:00',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          section_heading: '#1 `turn` · turn `agy-step-12` block #0',
          raw_markdown: multiText,
        },
        {
          block_index: 1,
          type: 'markdown',
          section_heading: '#2 `report_file` · `/repo/docs/audit.md` L10-L15',
          raw_markdown: '',
        },
      ],
    };

    // BatchReview internal headings must not leak into Outline sidebar
    expect(extractMeaningfulOutlineHeadings([turn])).toEqual([]);

    render(<StreamView serverId="srv-1" sessionName="secretary" turns={[turn]} />);

    const bubble = screen.getByTestId('batch-review-bubble');
    expect(within(bubble).getByTestId('batch-review-origin').textContent).toBe(
      '来自 worker-audit',
    );

    const items = within(bubble).getAllByTestId('batch-review-item');
    expect(items).toHaveLength(3);

    // Compact #1, #2, #3 badges shown for multi-item batch
    expect(
      within(bubble)
        .getAllByTestId('batch-review-index')
        .map((el) => el.textContent),
    ).toEqual(['#1', '#2', '#3']);

    // Item 1 (turn): no file badge, no internal IDs
    expect(within(items[0]).queryByTestId('batch-review-source-file')).not.toBeInTheDocument();
    expect(within(items[0]).getByTestId('batch-review-quote').textContent).toBe(
      'Use polling every 5s',
    );
    expect(within(items[0]).getByTestId('batch-review-comment').textContent).toContain(
      '改为事件驱动推送',
    );

    // Item 2 (report_file): clean filename + line range, full path only in tooltip
    const file2 = within(items[1]).getByTestId('batch-review-source-file');
    expect(file2.textContent).toBe('audit.md L10-L15');
    expect(file2.getAttribute('title')).toBe('/repo/docs/audit.md');

    // Item 3 (git_diff): clean filename + line range + attachment basename
    const file3 = within(items[2]).getByTestId('batch-review-source-file');
    expect(file3.textContent).toBe('daemon.py L45-L50');
    expect(file3.getAttribute('title')).toBe('/repo/core/daemon.py');
    expect(items[2].textContent).toContain('trace.log');
    expect(items[2].textContent).not.toContain('/tmp/evidence/trace.log');

    // Summary note rendered cleanly
    expect(within(bubble).getByTestId('batch-review-summary').textContent).toContain(
      '修完后请补齐回归测试',
    );

    // No protocol IDs or boilerplate leak anywhere in the bubble
    const text = bubble.textContent || '';
    expect(text).not.toContain('rev-20261224T170000Z-deadbeef');
    expect(text).not.toContain('agy-step-12');
    expect(text).not.toContain('block #0');
    expect(text).not.toContain('sha256:');
    expect(text).not.toContain('report_file');
    expect(text).not.toContain('git_diff');
    expect(text).not.toContain('/repo/docs/');
    expect(text).not.toContain('处理要求');
  });

  it('supports spilled >32 KiB compact pointer summaries and long quote collapse toggle', () => {
    const longQuote = '这是一个非常长的引用原文片段，用来测试当用户划选整段文字时气泡不会撑爆整个对话流。'.repeat(8);
    const longTurn: Turn = {
      turn_id: 'u-batch-long',
      role: 'user',
      timestamp: '17:05:00',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: [
            '[BatchReview rev-20261224T170500Z-aabbccdd] 划词批注反馈（目标：`secretary`，共 1 条）',
            '',
            '### #1 `turn` · turn `agy-step-99` block #1',
            `> ${longQuote}`,
            '',
            '**批注/指令**：精简这一段',
          ].join('\n'),
        },
      ],
    };

    const spilledText = [
      '[BatchReview rev-20261224T170600Z-eeff0011] 划词批注反馈（目标：`worker-huge`，共 5 条）',
      '',
      '> 完整批注单共 40960 bytes（超过终端内联上限），已落盘至：`/state/reviews-inline/rev-20261224T170600Z-eeff0011.md`',
      '> 请务必先完整读取上述文件再逐条处理（原始 JSON：`/state/reviews-inline/rev-20261224T170600Z-eeff0011.json`）。',
      '',
      '#### 前 2 条摘要（共 5 条）',
      '- #1 `report_file` · `/repo/report_1.md` L1-L10 | 引用: "Section one quote" | 指令: Fix typo',
      '- #2 `tmux_capture_block` · `pane-%3` | 引用: "Error line" | 指令: Handle timeout',
      '- … 以及其余 3 条批注，详见 `/state/reviews-inline/rev-20261224T170600Z-eeff0011.md`',
      '',
      '**总体补充**：全部按优先级处理',
    ].join('\n');

    const spilledParsed = parseBatchReviewText(spilledText);
    expect(spilledParsed).not.toBeNull();
    expect(spilledParsed?.items).toHaveLength(2);
    expect(spilledParsed?.items[0].fileName).toBe('report_1.md');
    expect(spilledParsed?.items[0].lineRange).toBe('L1-L10');
    expect(spilledParsed?.items[1].fileName).toBeUndefined();
    expect(spilledParsed?.remainingCount).toBe(3);
    expect(spilledParsed?.summaryNote).toBe('全部按优先级处理');

    render(<StreamView serverId="srv-1" sessionName="secretary" turns={[longTurn]} />);
    const toggleBtn = screen.getByRole('button', { name: '展开引用' });
    fireEvent.click(toggleBtn);
    expect(screen.getByRole('button', { name: '收起引用' })).toBeInTheDocument();
  });

  it('never populates or shows Section Outline (章节目录) for multiple BatchReview messages', () => {
    const batchReviewTurns: Turn[] = [
      {
        turn_id: 'u-br-1',
        role: 'user',
        timestamp: '15:10:00',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            section_heading: '',
            raw_markdown:
              '[BatchReview rev-20261224T151000Z-11111111] 划词批注反馈（目标：`secretary`，共 1 条）',
          },
          {
            block_index: 1,
            type: 'markdown',
            section_heading: '#1 `turn` · turn `agy-step-285` block #1',
            raw_markdown: '### #1 `turn` · turn `agy-step-285` block #1',
          },
          {
            block_index: 2,
            type: 'markdown',
            section_heading: '#1 `turn` · turn `agy-step-285` block #1',
            raw_markdown: '> 旧格式引用一\n**批注/指令**：第一条批注',
          },
        ],
      },
      {
        turn_id: 'u-br-2',
        role: 'user',
        timestamp: '15:12:00',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            section_heading: '',
            raw_markdown:
              '[BatchReview rev-20261224T151200Z-22222222] 划词批注反馈（目标：`secretary`，共 2 条）',
          },
          {
            block_index: 1,
            type: 'markdown',
            section_heading: '#1 `turn` · turn `agy-step-290` block #1',
            raw_markdown: '### #1 `turn` · turn `agy-step-290` block #1',
          },
          {
            block_index: 2,
            type: 'markdown',
            section_heading: '#1 `turn` · turn `agy-step-290` block #1',
            raw_markdown: '> 新格式引用一',
          },
          {
            block_index: 3,
            type: 'markdown',
            section_heading: '#1 `turn` · turn `agy-step-290` block #1',
            raw_markdown: '**批注/指令**：第二条批注',
          },
          {
            block_index: 4,
            type: 'markdown',
            section_heading: '#2 `report_file` · `/repo/spec.md` L10-L20',
            raw_markdown: '### #2 `report_file` · `/repo/spec.md` L10-L20',
          },
          {
            block_index: 5,
            type: 'markdown',
            section_heading: '#2 `report_file` · `/repo/spec.md` L10-L20',
            raw_markdown: '> Spec quote\n\n**批注/指令**：第三条批注',
          },
          {
            block_index: 6,
            type: 'markdown',
            section_heading: '总体补充',
            raw_markdown: '### 总体补充\n\n请一起处理',
          },
        ],
      },
      {
        // Even a malformed/partial BatchReview user turn with heading must never enter TOC
        turn_id: 'u-br-partial',
        role: 'user',
        timestamp: '15:13:00',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            section_heading: '#1 `turn` · turn `agy-step-300` block #2',
            raw_markdown: '[BatchReview rev-partial]\n\n### #1 `turn` · turn `agy-step-300` block #2',
          },
        ],
      },
    ];

    const extracted = extractMeaningfulOutlineHeadings(batchReviewTurns);
    expect(extracted).toEqual([]);
    expect(shouldDisplayOutline(extracted)).toBe(false);

    const { rerender } = render(
      <StreamView serverId="srv-1" sessionName="secretary" turns={batchReviewTurns} />,
    );
    expect(screen.queryByLabelText('章节大纲')).not.toBeInTheDocument();
    expect(screen.queryByText('章节目录')).not.toBeInTheDocument();

    // When an assistant reply DOES have real section headings, TOC only lists assistant headings
    const withAssistantTurn: Turn[] = [
      ...batchReviewTurns,
      {
        turn_id: 'a-structured',
        role: 'assistant',
        timestamp: '15:14:00',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            section_heading: '修订方案',
            raw_markdown: '## 修订方案\n\n已按批注调整。',
          },
          {
            block_index: 1,
            type: 'markdown',
            section_heading: '验证结果',
            raw_markdown: '## 验证结果\n\n全部通过。',
          },
        ],
      },
    ];
    const mixedHeadings = extractMeaningfulOutlineHeadings(withAssistantTurn);
    expect(mixedHeadings.map((h) => h.label)).toEqual(['修订方案', '验证结果']);
    expect(shouldDisplayOutline(mixedHeadings)).toBe(true);

    rerender(
      <StreamView serverId="srv-1" sessionName="secretary" turns={withAssistantTurn} />,
    );
    const toc = screen.getByLabelText('章节大纲');
    expect(toc.textContent).toContain('修订方案');
    expect(toc.textContent).toContain('验证结果');
    expect(toc.textContent).not.toContain('agy-step-');
    expect(toc.textContent).not.toContain('#1');
  });

  it('leaves ordinary user messages and assistant turns completely untouched', () => {
    const turns: Turn[] = [
      {
        turn_id: 'u-normal-1',
        role: 'user',
        timestamp: '17:10:00',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '> 普通引用\n\n这是普通用户消息，提到 [BatchReview rev-123] 但不是批注包。',
          },
        ],
      },
      {
        turn_id: 'a-normal-1',
        role: 'assistant',
        timestamp: '17:10:05',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown:
              '[BatchReview rev-20261224T171000Z-12345678] 划词批注反馈（目标：`secretary`，共 1 条）\n\n### #1 `turn`\n> quote\n\n**批注/指令**：assistant echo',
          },
        ],
      },
    ];

    expect(parseBatchReviewTurn(turns[0])).toBeNull();
    expect(parseBatchReviewTurn(turns[1])).toBeNull();

    render(<StreamView serverId="srv-1" sessionName="secretary" turns={turns} />);
    expect(screen.queryByTestId('batch-review-bubble')).not.toBeInTheDocument();
    expect(screen.getByText(/这是普通用户消息/)).toBeInTheDocument();
  });

  it('safely renders special Markdown/HTML characters without XSS or misparsing', () => {
    const xssTurn: Turn = {
      turn_id: 'u-batch-xss',
      role: 'user',
      timestamp: '17:20:00',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: [
            '[BatchReview rev-20261224T172000Z-feedface] 划词批注反馈（目标：`worker-sec`，共 1 条）',
            '',
            '### #1 `report_file` · `/repo/sec.md` L1-L5 · sha256:nonhex.token',
            '> <script>alert(1)</script> & <img src=x onerror=alert(1)>',
            '> **批注/指令**：quoted literal not a comment',
            '>',
            '> ### #2 quoted heading not a split',
            '',
            '**批注/指令**：过滤 `<img src=x onerror=alert(2)>` 与 [bad](javascript:alert(3))，参考：',
            '```ts',
            '### #2 fake heading inside fenced code',
            'const html = "<script>evil()</script>";',
            '```',
          ].join('\n'),
        },
      ],
    };

    const parsed = parseBatchReviewTurn(xssTurn);
    expect(parsed).not.toBeNull();
    expect(parsed?.items).toHaveLength(1);
    expect(parsed?.items[0].fileName).toBe('sec.md');
    expect(parsed?.items[0].quote).toContain('<script>alert(1)</script>');
    expect(parsed?.items[0].quote).toContain('**批注/指令**：quoted literal not a comment');
    expect(parsed?.items[0].quote).toContain('### #2 quoted heading not a split');
    expect(parsed?.items[0].comment).toContain('### #2 fake heading inside fenced code');

    const { container } = render(
      <StreamView serverId="srv-1" sessionName="worker-sec" turns={[xssTurn]} />,
    );
    const bubble = screen.getByTestId('batch-review-bubble');
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(within(bubble).getByTestId('batch-review-quote').textContent).toContain(
      '<script>alert(1)</script>',
    );
    expect(bubble.textContent).not.toContain('sha256:');
    expect(bubble.textContent).not.toContain('nonhex.token');
  });

  it('preserves pipe characters in spilled >32 KiB compact summaries and renders via_secretary spill cleanly', () => {
    const spilledViaSecTurn: Turn = {
      turn_id: 'u-batch-spilled-sec',
      role: 'user',
      timestamp: '17:25:00',
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: [
            '[BatchReview rev-20261224T172500Z-1234abcd] 用户批注转交秘书统筹（共 5 条）',
            '- 原会话：`worker-pipe`',
            '- 涉及文件：',
            '  - `/repo/pipeline.sh`',
            '- 处理要求：请根据下方批注统筹处理。',
          ].join('\n'),
        },
        {
          block_index: 1,
          type: 'markdown',
          raw_markdown:
            '> 完整批注单共 42000 bytes（超过终端内联上限），已落盘至：`/state/reviews-inline/rev-20261224T172500Z-1234abcd.md`',
        },
        {
          block_index: 2,
          type: 'markdown',
          section_heading: '前 2 条摘要（共 5 条）',
          raw_markdown: '#### 前 2 条摘要（共 5 条）',
        },
        {
          block_index: 3,
          type: 'markdown',
          section_heading: '前 2 条摘要（共 5 条）',
          raw_markdown: [
            '- #1 `git_diff` · `/repo/pipeline.sh` L8-L12 | 引用: "cat a.txt | grep foo | wc -l" | 指令: 改成 grep -c foo a.txt | 保持简洁',
            '- #2 `turn` · turn `agy-step-77` block #2 | 引用: "col1 | col2" | 指令: 补全表头',
            '- … 以及其余 3 条批注，详见 `/state/reviews-inline/rev-20261224T172500Z-1234abcd.md`',
          ].join('\n'),
        },
        {
          block_index: 4,
          type: 'markdown',
          section_heading: '前 2 条摘要（共 5 条）',
          raw_markdown: '**总体补充**：请统筹分派',
        },
      ],
    };

    const parsed = parseBatchReviewTurn(spilledViaSecTurn);
    expect(parsed).not.toBeNull();
    expect(parsed?.routeMode).toBe('via_secretary');
    expect(parsed?.originSession).toBe('worker-pipe');
    expect(parsed?.items).toHaveLength(2);
    expect(parsed?.items[0].quote).toBe('cat a.txt | grep foo | wc -l');
    expect(parsed?.items[0].comment).toBe('改成 grep -c foo a.txt | 保持简洁');
    expect(parsed?.items[1].quote).toBe('col1 | col2');
    expect(parsed?.remainingCount).toBe(3);
    expect(parsed?.summaryNote).toBe('请统筹分派');

    expect(extractMeaningfulOutlineHeadings([spilledViaSecTurn])).toEqual([]);

    render(
      <StreamView serverId="srv-1" sessionName="secretary" turns={[spilledViaSecTurn]} />,
    );
    const bubble = screen.getByTestId('batch-review-bubble');
    expect(within(bubble).getByTestId('batch-review-origin').textContent).toBe(
      '来自 worker-pipe',
    );
    expect(within(bubble).getByTestId('batch-review-more').textContent).toBe('另有 3 条批注');
    expect(bubble.textContent).not.toContain('rev-20261224T172500Z-1234abcd');
    expect(bubble.textContent).not.toContain('agy-step-77');
    expect(bubble.textContent).not.toContain('block #2');
  });
});
