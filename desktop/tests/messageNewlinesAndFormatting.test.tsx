import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MarkdownRenderer } from '../src/components/MarkdownRenderer';
import { StreamView } from '../src/components/StreamView';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import type { Turn } from '../src/types/protocol';
import {
  formatMessageMarkdown,
  formatStructuredReportMarkdown,
  splitInlineNumberedItems,
} from '../src/utils/messageFormatting';

const SCREENSHOT_REPORT = [
  'TYPE: PROGRESS',
  'DID: 已阅读任务书并挂起消息监听，准备开始全仓更名任务。',
  'NEXT: 1) fetch origin 并创建独立 worktree /tmp/curia-rename-wt (分支 feat/rename-to-curia); 2) 调研全仓结构及历史 claudesec->agentsec 更名提交; 3) 执行全仓 agentsec->curia 更名（CLI、状态目录、env、desktop、文档、脚本）; 4) 实现幂等迁移脚本 scripts/migrate-from-agentsec.sh 与全隔离单测; 5) 运行全量 Python 与 desktop 验证及残留核查; 6) 推分支提 PR 并清理临时 worktree。',
].join('\n');

describe('Desktop message newlines, structured reports, and inline numbered steps', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    useReviewStore.getState().resetAll();
    useWorkbenchStore.setState({
      servers: {},
      serverOrder: [],
      turnsCache: {},
      pendingReplyBySession: {},
      pendingOutgoingBySession: {},
    });
  });

  describe('Single newline preservation (remarkSoftBreaks)', () => {
    it('renders single newlines inside paragraphs as <br> instead of collapsing into spaces', () => {
      const md = '第一行说明\n第二行说明\n第三行说明';
      const { container } = render(<MarkdownRenderer markdown={md} />);

      const paragraphs = container.querySelectorAll('.md-body p');
      expect(paragraphs).toHaveLength(1);
      expect(paragraphs[0].querySelectorAll('br')).toHaveLength(2);
      expect(paragraphs[0].textContent).toBe('第一行说明\n第二行说明\n第三行说明');
    });

    it('preserves blank-line paragraph separation without adding stray extra <br> tags', () => {
      const md = '段落一第一行\n段落一第二行\n\n段落二';
      const { container } = render(<MarkdownRenderer markdown={md} />);

      const paragraphs = container.querySelectorAll('.md-body p');
      expect(paragraphs).toHaveLength(2);
      expect(paragraphs[0].querySelectorAll('br')).toHaveLength(1);
      expect(paragraphs[1].querySelectorAll('br')).toHaveLength(0);
    });

    it('preserves line breaks after inline formatting tokens like bold and inline code', () => {
      const md = '**状态**：已完成\n`pytest` 全部通过';
      const { container } = render(<MarkdownRenderer markdown={md} />);

      const p = container.querySelector('.md-body p')!;
      expect(p.querySelector('strong')?.textContent).toBe('状态');
      expect(p.querySelector('code')?.textContent).toBe('pytest');
      expect(p.querySelectorAll('br')).toHaveLength(1);
    });
  });

  describe('Structured worker report formatting (TYPE/DID/NEXT/RESULT/DECISIONS/TODO)', () => {
    it('formats the reported PROGRESS screenshot message into clear sections and a 6-item ordered list', () => {
      const { container } = render(<MarkdownRenderer markdown={SCREENSHOT_REPORT} />);

      const strongLabels = Array.from(
        container.querySelectorAll('.md-body strong'),
      ).map((el) => el.textContent);
      expect(strongLabels).toEqual(['TYPE:', 'DID:', 'NEXT:']);

      const typeBadge = container.querySelector('.md-body p code');
      expect(typeBadge?.textContent).toBe('PROGRESS');

      const listItems = Array.from(container.querySelectorAll('.md-body ol > li')).map(
        (li) => li.textContent?.trim(),
      );
      expect(listItems).toEqual([
        'fetch origin 并创建独立 worktree /tmp/curia-rename-wt (分支 feat/rename-to-curia)',
        '调研全仓结构及历史 claudesec->agentsec 更名提交',
        '执行全仓 agentsec->curia 更名（CLI、状态目录、env、desktop、文档、脚本）',
        '实现幂等迁移脚本 scripts/migrate-from-agentsec.sh 与全隔离单测',
        '运行全量 Python 与 desktop 验证及残留核查',
        '推分支提 PR 并清理临时 worktree。',
      ]);
    });

    it('also segments single-line collapsed reports where TYPE/DID/NEXT have no newlines between them', () => {
      const collapsed =
        'TYPE: PROGRESS DID: 已阅读任务书。 NEXT: 1) fetch origin; 2) 调研代码; 3) 跑测试。';
      const { container } = render(<MarkdownRenderer markdown={collapsed} />);

      const strongLabels = Array.from(
        container.querySelectorAll('.md-body strong'),
      ).map((el) => el.textContent);
      expect(strongLabels).toEqual(['TYPE:', 'DID:', 'NEXT:']);

      const listItems = Array.from(container.querySelectorAll('.md-body ol > li')).map(
        (li) => li.textContent?.trim(),
      );
      expect(listItems).toEqual(['fetch origin', '调研代码', '跑测试。']);
    });

    it('formats DONE reports with RESULT, DECISIONS, TODO, and multiline lists cleanly', () => {
      const doneReport = [
        'TYPE: DONE',
        'DID: 修复桌面端换行丢失与汇报排版问题。',
        'RESULT:',
        '- 修复 MarkdownRenderer 单换行折叠',
        '- 补齐前后端回归单测',
        'DECISIONS: 选了零依赖 remarkSoftBreaks 而非引入外部依赖，因为保持 lockfile 干净且可控',
        'TODO: 1) 合并 PR；2) 发布桌面端新版本',
      ].join('\n');

      const { container } = render(<MarkdownRenderer markdown={doneReport} />);

      const strongLabels = Array.from(
        container.querySelectorAll('.md-body strong'),
      ).map((el) => el.textContent);
      expect(strongLabels).toEqual([
        'TYPE:',
        'DID:',
        'RESULT:',
        'DECISIONS:',
        'TODO:',
      ]);

      expect(container.querySelectorAll('.md-body ul > li')).toHaveLength(2);
      const todoItems = Array.from(container.querySelectorAll('.md-body ol > li')).map(
        (li) => li.textContent?.trim(),
      );
      expect(todoItems).toEqual(['合并 PR', '发布桌面端新版本']);
    });

    it('renders structured report turns inside StreamView assistant bubbles cleanly', () => {
      const turns: Turn[] = [
        {
          turn_id: 'report-1',
          role: 'assistant',
          timestamp: '02:20:58',
          blocks: [
            {
              block_index: 0,
              type: 'report',
              section_heading: 'worker→secretary (PROGRESS)',
              raw_markdown: SCREENSHOT_REPORT,
              report_type: 'PROGRESS',
              report_fields: {
                TYPE: 'PROGRESS',
                DID: '已阅读任务书并挂起消息监听，准备开始全仓更名任务。',
                NEXT: '1) fetch origin ...',
              },
            },
          ],
        },
      ];

      const { container } = render(
        <StreamView serverId="srv-1" sessionName="curia-rename" turns={turns} />,
      );

      expect(screen.getByText('PROGRESS')).toBeInTheDocument();
      const items = container.querySelectorAll('.turn-card.assistant ol > li');
      expect(items).toHaveLength(6);
      expect(items[0].textContent).toContain('fetch origin');
      expect(items[5].textContent).toContain('清理临时 worktree');
    });

    it('does NOT misclassify ordinary prose mentioning TYPE: as a structured worker report', () => {
      const prose = 'TYPE: string is a TypeScript annotation.\nSecond line of note.';
      expect(formatStructuredReportMarkdown(prose)).toBeNull();
      const { container } = render(<MarkdownRenderer markdown={prose} />);
      expect(container.querySelector('.md-body strong')).toBeNull();
      expect(container.querySelectorAll('.md-body br')).toHaveLength(1);
    });
  });

  describe('Inline numbered list splitting & anti-false-positive protection', () => {
    it('splits semicolon-, Chinese-semicolon-, and space-separated inline numbered steps', () => {
      expect(
        splitInlineNumberedItems('计划：1) 拉代码；2) 跑测试；3) 提 PR'),
      ).toBe('计划：\n\n1) 拉代码\n2) 跑测试\n3) 提 PR');

      expect(
        splitInlineNumberedItems('Steps: 1) fetch origin 2) create worktree 3) push'),
      ).toBe('Steps:\n\n1) fetch origin\n2) create worktree\n3) push');

      expect(
        splitInlineNumberedItems('1. First step; 2. Second step; 3. Third step'),
      ).toBe('1. First step\n2. Second step\n3. Third step');

      expect(
        splitInlineNumberedItems('要点：1、先备份；2、再迁移；3、最后校验'),
      ).toBe('要点：\n\n1、先备份\n2、再迁移\n3、最后校验');
    });

    it('never mutates fenced code blocks (backtick or tilde), inline code, or URLs', () => {
      const md = [
        '说明行一',
        '说明行二',
        '',
        '```python',
        'TYPE: PROGRESS',
        'DID: inside code block',
        'NEXT: 1) do not split; 2) keep exact',
        '```',
        '',
        '~~~bash',
        'echo "1) alpha; 2) beta"',
        '~~~',
        '',
        '运行 `echo "1) a; 2) b"` 并查看 https://example.com/path?a=1);2)foo 详情。',
      ].join('\n');

      const formatted = formatMessageMarkdown(md);
      expect(formatted).toContain(
        '```python\nTYPE: PROGRESS\nDID: inside code block\nNEXT: 1) do not split; 2) keep exact\n```',
      );
      expect(formatted).toContain('~~~bash\necho "1) alpha; 2) beta"\n~~~');
      expect(formatted).toContain(
        '运行 `echo "1) a; 2) b"` 并查看 https://example.com/path?a=1);2)foo 详情。',
      );

      const { container } = render(<MarkdownRenderer markdown={md} />);
      const codeCards = container.querySelectorAll('.code-block-card pre code');
      expect(codeCards).toHaveLength(2);
      expect(codeCards[0].textContent).toBe(
        'TYPE: PROGRESS\nDID: inside code block\nNEXT: 1) do not split; 2) keep exact',
      );
      expect(codeCards[1].textContent).toBe('echo "1) alpha; 2) beta"');
      expect(container.querySelectorAll('.md-body ol')).toHaveLength(0);
    });

    it('never splits fenced code blocks nested inside a structured report RESULT field', () => {
      const reportWithCode = [
        'TYPE: DONE',
        'DID: 完成验证。',
        'RESULT:',
        '```python',
        '# DID: fake key inside code',
        'steps = "1) keep; 2) intact"',
        '```',
        'DECISIONS: 无',
      ].join('\n');

      const { container } = render(<MarkdownRenderer markdown={reportWithCode} />);
      const labels = Array.from(container.querySelectorAll('.md-body strong')).map(
        (el) => el.textContent,
      );
      expect(labels).toEqual(['TYPE:', 'DID:', 'RESULT:', 'DECISIONS:']);
      const code = container.querySelector('.code-block-card pre code');
      expect(code?.textContent).toBe(
        '# DID: fake key inside code\nsteps = "1) keep; 2) intact"',
      );
    });

    it('ignores lone numbers, parenthesized (1)/(2), version numbers, non-consecutive indices, headings, and tables', () => {
      const untouchedCases = [
        '请参考步骤 1) 完成初始化。',
        '支持 (1) 本地模式 与 (2) 远程模式。',
        '升级 Python 1.2.3 到 2.0.1 版本。',
        '只提到 1) 甲; 3) 丙（跳号不拆）。',
        '从 2) 开始; 3) 结束。',
        'On Jan 1. We met 2. times in town.',
        '## 1) 标题一; 2) 标题二',
        '| Col A | Col B |\n| --- | --- |\n| 1) foo; 2) bar | ok |',
      ];

      for (const sample of untouchedCases) {
        expect(splitInlineNumberedItems(sample)).toBe(sample);
      }
    });

    it('preserves parenthesized numbers like (2) inside split numbered items', () => {
      const text = '1) 支持 (2) 种模式; 2) 支持 (3) 个选项';
      expect(splitInlineNumberedItems(text)).toBe(
        '1) 支持 (2) 种模式\n2) 支持 (3) 个选项',
      );
    });

    it('never splits body text or bullet items mentioning report keys in multi-line structured reports', () => {
      const report = [
        'TYPE: DONE',
        'DID: 修复了 ISSUE: #85 的渲染回归问题。',
        'RESULT:',
        '- TODO: 下个 PR 补充更多边界检查',
        '- 保留 NEXT: 文案说明不被拆成顶级字段',
        'DECISIONS: 无',
      ].join('\n');

      const { container } = render(<MarkdownRenderer markdown={report} />);
      const labels = Array.from(container.querySelectorAll('.md-body strong')).map(
        (el) => el.textContent,
      );
      expect(labels).toEqual(['TYPE:', 'DID:', 'RESULT:', 'DECISIONS:']);

      const bullets = Array.from(container.querySelectorAll('.md-body ul > li')).map(
        (li) => li.textContent?.trim(),
      );
      expect(bullets).toEqual([
        'TODO: 下个 PR 补充更多边界检查',
        '保留 NEXT: 文案说明不被拆成顶级字段',
      ]);
      expect(container.textContent).toContain('ISSUE: #85');
    });

    it('never corrupts parenthetical phrases, function calls, Markdown link text, bold spans, URLs with parens, unclosed backticks, indented code, or outer ordered lists', () => {
      const untouchedCases = [
        '参见 (图 1) 和 (图 2) 的对比',
        'Compare (Option 1) vs (Option 2)',
        '调用 foo(a, 1) 和 foo(b, 2)',
        '请按 [步骤 1) 一; 2) 二](https://example.com)',
        '**步骤：1) 拉代码; 2) 跑测试**',
        '参考 https://example.com/foo(x)?a=1)foo;2)bar 详情',
        '流式代码 `echo 1) a; 2) b',
        '    const s = "1) indented; 2) code";',
        '\tconst t = "1) tabbed; 2) code";',
        '2. 外层步骤：1) 子项一; 2) 子项二',
        '1. 外层步骤：1) 子项一; 2) 子项二',
      ];

      for (const sample of untouchedCases) {
        expect(splitInlineNumberedItems(sample)).toBe(sample);
      }

      // Closed bold prefix before the list should still split cleanly
      expect(
        splitInlineNumberedItems('**步骤**：1) 拉代码; 2) 跑测试'),
      ).toBe('**步骤**：\n\n1) 拉代码\n2) 跑测试');

      // URL inside a real numbered list item still allows the outer list to split
      expect(
        splitInlineNumberedItems(
          '1) 查看 https://example.com/foo(x)?a=1; 2) 跑测试',
        ),
      ).toBe('1) 查看 https://example.com/foo(x)?a=1\n2) 跑测试');
    });

    it('handles 50KB whitespace inputs in linear time without ReDoS backtracking', () => {
      const spaces50k = ' '.repeat(50_000);
      const inputs = [
        `TYPE: PROGRESS ${spaces50k}x`,
        `1) ${spaces50k}x; 2) ok`,
        `${spaces50k}x\nsecond line`,
        `${'['.repeat(50_000)}x`,
        `${'`'.repeat(50_000)}x`,
      ];

      const t0 = performance.now();
      for (const sample of inputs) {
        formatMessageMarkdown(sample);
      }
      const { container } = render(
        <MarkdownRenderer markdown={`prefix${spaces50k}x\nnext line`} />,
      );
      const elapsedMs = performance.now() - t0;

      expect(container.querySelectorAll('.md-body br')).toHaveLength(1);
      expect(elapsedMs).toBeLessThan(500);
    });
  });
});
