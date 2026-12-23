import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import {
  StreamView,
  extractMeaningfulOutlineHeadings,
  shouldDisplayOutline,
} from '../src/components/StreamView';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import type { Turn } from '../src/types/protocol';

function makeTurns(count: number, headingPrefix = ''): Turn[] {
  return Array.from({ length: count }, (_, idx) => ({
    turn_id: `t-${idx}`,
    role: idx % 2 === 0 ? 'user' : 'assistant',
    timestamp: `12:${String(idx).padStart(2, '0')}:00`,
    blocks: [
      {
        block_index: 0,
        type: 'markdown',
        section_heading: headingPrefix ? `${headingPrefix}` : '',
        raw_markdown: `Message body #${idx}`,
      },
    ],
  }));
}

describe('StreamView Auto-Scroll, Smart Outline & Modern Chrome-Style Settings UX', () => {
  beforeEach(() => {
    localStorage.clear();
    useReviewStore.getState().resetAll();
    useWorkbenchStore.setState({
      settingsModalOpen: false,
      settingsTab: 'appearance',
      serverRailOpen: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      outlineOpen: true,
      focusOnly: false,
      terminalMode: 'closed',
      preferredTerminalMode: 'bottom',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('auto-scrolls to bottom on initial load & session switch, follows near bottom, and never hijacks when scrolled up or selecting text', () => {
    const initialTurns = makeTurns(6);
    const { rerender } = render(
      <StreamView serverId="srv-1" sessionName="secretary" turns={[]} />,
    );

    const pane = screen.getByTestId('stream-scroll-pane');
    let currentScrollHeight = 1200;
    Object.defineProperty(pane, 'scrollHeight', {
      configurable: true,
      get: () => currentScrollHeight,
    });
    Object.defineProperty(pane, 'clientHeight', {
      configurable: true,
      get: () => 400,
    });
    pane.scrollTop = 0;

    // 1. Initial async turns arrival scrolls straight to the bottom (1200)
    rerender(
      <StreamView serverId="srv-1" sessionName="secretary" turns={initialTurns} />,
    );
    expect(pane.scrollTop).toBe(1200);

    // 2. While near bottom (scrollTop = 760, distance = 1200 - 760 - 400 = 40 <= 96), new turn auto-follows
    pane.scrollTop = 760;
    fireEvent.scroll(pane);
    currentScrollHeight = 1500;
    const moreTurns = [...initialTurns, ...makeTurns(1).map((t) => ({ ...t, turn_id: 't-new-1' }))];
    rerender(
      <StreamView serverId="srv-1" sessionName="secretary" turns={moreTurns} />,
    );
    expect(pane.scrollTop).toBe(1500);

    // 3. User scrolls up to read history (scrollTop = 120, distance = 1500 - 120 - 400 = 980 > 96)
    pane.scrollTop = 120;
    fireEvent.scroll(pane);
    currentScrollHeight = 1800;
    const evenMoreTurns = [...moreTurns, { ...moreTurns[0], turn_id: 't-new-2' }];
    rerender(
      <StreamView serverId="srv-1" sessionName="secretary" turns={evenMoreTurns} />,
    );
    // Scroll position preserved! Floating "最新消息" jump pill appears.
    expect(pane.scrollTop).toBe(120);
    const jumpBtn = screen.getByRole('button', { name: /最新消息/ });
    fireEvent.click(jumpBtn);
    expect(pane.scrollTop).toBe(1800);
    expect(screen.queryByRole('button', { name: /最新消息/ })).not.toBeInTheDocument();

    // 4. Even when near bottom, active text selection prevents auto-scroll interruption
    pane.scrollTop = 1380;
    fireEvent.scroll(pane);
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => 'Selected sentence for inline review',
      removeAllRanges: vi.fn(),
    } as unknown as Selection);
    currentScrollHeight = 2100;
    rerender(
      <StreamView
        serverId="srv-1"
        sessionName="secretary"
        turns={[...evenMoreTurns, { ...evenMoreTurns[0], turn_id: 't-new-3' }]}
      />,
    );
    expect(pane.scrollTop).toBe(1380);

    // 5. Switching to another session scrolls to the bottom of the new session immediately
    vi.restoreAllMocks();
    pane.scrollTop = 50;
    currentScrollHeight = 950;
    rerender(
      <StreamView serverId="srv-1" sessionName="worker-b" turns={makeTurns(4)} />,
    );
    expect(pane.scrollTop).toBe(950);
  });

  it('hides Outline when headings are < 2 or all duplicate words (e.g. reminder x 15), and deduplicates multi-block sections', () => {
    // 15 repeated `reminder` headings -> hidden!
    const repeatedTurns = makeTurns(15, 'reminder');
    const repeatedHeadings = extractMeaningfulOutlineHeadings(repeatedTurns);
    expect(shouldDisplayOutline(repeatedHeadings)).toBe(false);

    const { rerender } = render(
      <StreamView serverId="srv-1" sessionName="secretary" turns={repeatedTurns} />,
    );
    expect(screen.queryByLabelText('章节大纲')).not.toBeInTheDocument();

    // Multi-section structured turn where 3 consecutive blocks share "架构总览" and 2 share "验证结果"
    const structuredTurns: Turn[] = [
      {
        turn_id: 'sec-plan',
        role: 'assistant',
        timestamp: '12:30:00',
        blocks: [
          { block_index: 0, type: 'markdown', section_heading: '架构总览', raw_markdown: '## 架构总览' },
          { block_index: 1, type: 'markdown', section_heading: '架构总览', raw_markdown: '正文第一段' },
          { block_index: 2, type: 'code', section_heading: '架构总览', raw_markdown: '```ts\nconst x = 1;\n```' },
          { block_index: 3, type: 'markdown', section_heading: '验证结果', raw_markdown: '## 验证结果' },
          { block_index: 4, type: 'markdown', section_heading: '验证结果', raw_markdown: '全部单测通过' },
        ],
      },
    ];
    const cleanHeadings = extractMeaningfulOutlineHeadings(structuredTurns);
    expect(cleanHeadings.map((h) => h.label)).toEqual(['架构总览', '验证结果']);
    expect(shouldDisplayOutline(cleanHeadings)).toBe(true);

    rerender(
      <StreamView serverId="srv-1" sessionName="secretary" turns={structuredTurns} />,
    );
    const toc = screen.getByLabelText('章节大纲');
    expect(within(toc).getAllByRole('button', { name: '架构总览' })).toHaveLength(1);
    expect(within(toc).getAllByRole('button', { name: '验证结果' })).toHaveLength(1);

    // Collapsing shows compact `目录 (2)` pill, and clicking pill re-expands
    fireEvent.click(within(toc).getByRole('button', { name: '收起章节目录' }));
    expect(screen.queryByLabelText('章节大纲')).not.toBeInTheDocument();
    const expandPill = screen.getByRole('button', { name: '展开章节目录' });
    expect(expandPill).toHaveTextContent('目录 (2)');
    fireEvent.click(expandPill);
    expect(screen.getByLabelText('章节大纲')).toBeInTheDocument();
  });

  it('provides slim single-row topbar, Chrome-style "⋮" menu, and Ctrl+, Unified Settings Center', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    // Legacy multi-row control-strip is completely gone
    expect(document.querySelector('.control-strip')).toBeNull();

    // Topbar shows compact model chip + Chrome-style "⋮" button
    const topbar = document.querySelector('header.topbar') as HTMLElement;
    expect(within(topbar).getByText(/Gemini 2\.5 Pro/)).toBeInTheDocument();

    const moreBtn = within(topbar).getByRole('button', { name: '更多与设置' });
    fireEvent.click(moreBtn);
    const menu = screen.getByRole('menu', { name: '更多操作与设置菜单' });

    // Inline theme switch inside Chrome "⋮" menu works immediately
    fireEvent.click(within(menu).getByRole('button', { name: '浅色' }));
    expect(useWorkbenchStore.getState().theme).toBe('light');

    // Escape closes "⋮" menu without popping breadcrumb
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(screen.queryByRole('menu', { name: '更多操作与设置菜单' })).not.toBeInTheDocument();

    // Re-open "⋮" menu -> click "设置..." -> opens Unified Settings Center
    fireEvent.click(moreBtn);
    fireEvent.click(
      within(screen.getByRole('menu', { name: '更多操作与设置菜单' })).getByRole(
        'menuitem',
        { name: /设置\.\.\./ },
      ),
    );

    const dialog = await screen.findByRole('dialog', { name: '设置中心' });

    // Toggle Left Session Sidebar visibility inside Settings -> sidebar hides & restores
    expect(screen.getByLabelText('项目与会话列表')).toBeInTheDocument();
    const leftSidebarCheckbox = within(dialog).getByLabelText(/显示左侧项目与会话栏/);
    fireEvent.click(leftSidebarCheckbox);
    expect(screen.queryByLabelText('项目与会话列表')).not.toBeInTheDocument();
    fireEvent.click(leftSidebarCheckbox);
    expect(screen.getByLabelText('项目与会话列表')).toBeInTheDocument();

    // Navigate Settings tabs: 服务器管理 -> 会话与工具 -> 快捷键与关于
    fireEvent.click(within(dialog).getByRole('tab', { name: '服务器管理' }));
    expect(within(dialog).getByText(/已连接服务器/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('tab', { name: '会话与工具' }));
    expect(within(dialog).getByText(/记忆库 v2 \(Memory Engine\)/)).toBeInTheDocument();
    expect(within(dialog).getByText(/零订阅模拟沙箱演练 \(Sim Sandbox\)/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('tab', { name: '快捷键与关于' }));
    expect(within(dialog).getByText(/与 tmux 原生双向协同说明/)).toBeInTheDocument();

    // Close Settings with Escape, then re-open directly via Ctrl+, shortcut
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '设置中心' })).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: '设置中心' })).toBeInTheDocument();
  });
});
