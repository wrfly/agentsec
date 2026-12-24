import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import { formatQuotaResetTime } from '../src/components/RightInspector';
import { SelectionAnnotationOverlay } from '../src/components/SelectionAnnotationOverlay';
import {
  StreamView,
  extractMeaningfulOutlineHeadings,
  shouldDisplayOutline,
} from '../src/components/StreamView';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import type { DesktopBridge, Turn } from '../src/types/protocol';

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
    delete window.desktopBridge;
    useWorkbenchStore.setState({
      settingsModalOpen: false,
      settingsTab: 'appearance',
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      outlineOpen: true,
      focusOnly: false,
      memoryInsightsOpen: false,
      simModalOpen: false,
      terminalMode: 'closed',
      preferredTerminalMode: 'bottom',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete window.desktopBridge;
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
    const repeatedTurns = makeTurns(15, 'reminder');
    const repeatedHeadings = extractMeaningfulOutlineHeadings(repeatedTurns);
    expect(shouldDisplayOutline(repeatedHeadings)).toBe(false);

    const { rerender } = render(
      <StreamView serverId="srv-1" sessionName="secretary" turns={repeatedTurns} />,
    );
    expect(screen.queryByLabelText('章节大纲')).not.toBeInTheDocument();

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

    fireEvent.click(within(toc).getByRole('button', { name: '收起章节目录' }));
    expect(screen.queryByLabelText('章节大纲')).not.toBeInTheDocument();
    const expandPill = screen.getByRole('button', { name: '展开章节目录' });
    expect(expandPill).toHaveTextContent('目录 (2)');
    fireEvent.click(expandPill);
    expect(screen.getByLabelText('章节大纲')).toBeInTheDocument();
  });

  it('provides streamlined single-row topbar, 4-tab Settings (split 快捷键 & 关于, no 会话与工具), F1 shortcut & no manual spawn entry', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    // Legacy multi-row control-strip & manual spawn button are completely gone
    expect(document.querySelector('.control-strip')).toBeNull();
    expect(screen.queryByRole('button', { name: '派发新 Worker' })).not.toBeInTheDocument();

    // Topbar shows concise 2-level breadcrumbs, short view tabs (对话 / 报告 / Diff), compact model switcher chip, and no cluttered token pills
    const topbar = document.querySelector('header.topbar') as HTMLElement;
    expect(within(topbar).getByRole('tab', { name: '对话' })).toBeInTheDocument();
    expect(within(topbar).getByRole('tab', { name: /报告/ })).toBeInTheDocument();
    expect(within(topbar).getByRole('tab', { name: /Diff/ })).toBeInTheDocument();
    expect(within(topbar).queryByText(/tok/)).not.toBeInTheDocument();

    // Compact model switcher chip opens engine-aware model picker and switches model
    const modelBtn = within(topbar).getByRole('button', { name: '切换模型' });
    fireEvent.click(modelBtn);
    const modelMenu = screen.getByRole('menu', { name: '切换模型菜单' });
    fireEvent.click(within(modelMenu).getByRole('menuitem', { name: 'Gemini Carbon (High)' }));
    await waitFor(() => {
      expect(within(topbar).getByRole('button', { name: '切换模型' })).toHaveTextContent(
        'Carbon (High)',
      );
    });

    // Also supports custom model input fallback inside model switcher
    fireEvent.click(within(topbar).getByRole('button', { name: '切换模型' }));
    const modelMenu2 = screen.getByRole('menu', { name: '切换模型菜单' });
    fireEvent.change(within(modelMenu2).getByLabelText('自定义模型名'), {
      target: { value: 'gemini-4-neon-high' },
    });
    fireEvent.click(within(modelMenu2).getByRole('button', { name: '切换' }));
    await waitFor(() => {
      expect(within(topbar).getByRole('button', { name: '切换模型' })).toHaveTextContent(
        'Neon (High)',
      );
    });

    const moreBtn = screen.getByRole('button', { name: '更多与设置' });
    fireEvent.click(moreBtn);
    const menu = screen.getByRole('menu', { name: '更多操作与设置菜单' });
    expect(within(menu).queryByRole('menuitem', { name: /派发新 Worker/ })).not.toBeInTheDocument();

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

    // Settings nav has exactly 4 tabs in order: 外观与显示, 服务器管理, 快捷键, 关于 (at the very bottom)
    const nav = within(dialog).getByRole('tablist', { name: '设置分类' });
    const tabs = within(nav).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent?.trim())).toEqual([
      '外观与显示',
      '服务器管理',
      '快捷键',
      '关于',
    ]);
    expect(within(nav).queryByRole('tab', { name: '会话与工具' })).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('settings-center-content')).toBeInTheDocument();

    // Toggle Left Session Sidebar visibility inside Settings -> sidebar hides & restores
    expect(screen.getByLabelText('项目与会话列表')).toBeInTheDocument();
    const leftSidebarCheckbox = within(dialog).getByLabelText(/显示左侧项目与会话栏/);
    fireEvent.click(leftSidebarCheckbox);
    expect(screen.queryByLabelText('项目与会话列表')).not.toBeInTheDocument();
    fireEvent.click(leftSidebarCheckbox);
    expect(screen.getByLabelText('项目与会话列表')).toBeInTheDocument();

    // Navigate Settings tabs: 服务器管理 -> 快捷键 -> 关于
    fireEvent.click(within(dialog).getByRole('tab', { name: '服务器管理' }));
    expect(within(dialog).getByText(/已连接服务器/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('tab', { name: '快捷键' }));
    expect(within(dialog).getByText('全局与界面控制')).toBeInTheDocument();
    expect(within(dialog).queryByText(/关于版本与连接节点/)).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('tab', { name: '关于' }));
    expect(within(dialog).getByText(/关于版本与连接节点/)).toBeInTheDocument();
    expect(within(dialog).getByText(/与 tmux 原生双向协同说明/)).toBeInTheDocument();
    expect(within(dialog).queryByText('全局与界面控制')).not.toBeInTheDocument();

    // Close Settings with Escape, then F1 directly opens 快捷键 tab
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '设置中心' })).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'F1' });
    const f1Dialog = await screen.findByRole('dialog', { name: '设置中心' });
    expect(within(f1Dialog).getByRole('tab', { name: '快捷键' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(f1Dialog).getByText('全局与界面控制')).toBeInTheDocument();

    // Close and re-open directly via Ctrl+, shortcut
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: '设置中心' })).toBeInTheDocument();
  });

  it('keeps Settings and Memory buttons in BottomStatusBar, supports toggle-closing them, and exits Demo Mode back to Local Daemon', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: string) => {
      const url = String(input);
      if (url.endsWith('/api/state')) {
        return {
          ok: true,
          json: async () => ({
            server: { hostname: 'my-local-box', version: 'v1' },
            sessions: [
              {
                name: 'secretary',
                role: 'secretary',
                engine: 'agy',
                status: 'idle',
                dir: '/home/dev/repo',
              },
            ],
            decisions: [],
            todos: [],
            reminders: [],
          }),
        };
      }
      if (url.includes('/turns')) {
        return {
          ok: true,
          json: async () => ({
            session: 'secretary',
            engine: 'agy',
            turns: [],
            tui_state: { status: 'idle', prompt_dialog: null },
          }),
        };
      }
      if (url.includes('/inspector')) {
        return {
          ok: true,
          json: async () => ({
            session: 'secretary',
            worker_meta: {},
            steps: [],
            children: [],
            leftovers: [],
            reports: [],
            git_diff: { repo_dir: '/home/dev/repo', branch: 'main', files: [] },
          }),
        };
      }
      return { ok: true, json: async () => ({ items: [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const bridge: DesktopBridge = {
      isElectron: true,
      platform: 'linux',
      getAppInfo: vi.fn().mockResolvedValue({
        platform: 'linux',
        version: '0.1.0',
        electronVersion: '43.10.1',
      }),
      listServers: vi.fn().mockResolvedValue([]),
      saveServer: vi.fn().mockResolvedValue([]),
      removeServer: vi.fn().mockResolvedValue([]),
      detectLocalDaemon: vi.fn().mockResolvedValue({
        found: true,
        url: 'http://127.0.0.1:17830',
        port: 17830,
        token: 'tok-local',
      }),
      importSshConfig: vi.fn().mockResolvedValue([]),
      connectServer: vi.fn().mockResolvedValue({
        serverId: 'local',
        connected: true,
        localUrl: 'http://127.0.0.1:17830',
        wsBaseUrl: 'ws://127.0.0.1:17830',
        token: 'tok-local',
      }),
      disconnectServer: vi.fn().mockResolvedValue({ ok: true }),
      readClipboardImage: vi.fn().mockResolvedValue(null),
      writeClipboardText: vi.fn().mockResolvedValue({ ok: true }),
      pickFiles: vi.fn().mockResolvedValue([]),
      showNotification: vi.fn().mockResolvedValue({ ok: true }),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      onNavigate: vi.fn(() => () => {}),
      minimizeWindow: vi.fn().mockResolvedValue({ ok: true }),
      toggleMaximizeWindow: vi.fn().mockResolvedValue({ maximized: false }),
      closeWindow: vi.fn().mockResolvedValue({ ok: true }),
      isWindowMaximized: vi.fn().mockResolvedValue(false),
      onWindowMaximizedChange: vi.fn(() => () => {}),
    };
    window.desktopBridge = bridge;

    render(<App />);
    await waitFor(() => {
      expect(useWorkbenchStore.getState().mode).toBe('live');
    });

    // Left vertical ServerRail is removed; Settings & Memory live in BottomStatusBar (not as standalone buttons in WindowTitleBar),
    // while "⋮" menu button sits at the far right of WindowTitleBar.
    expect(document.querySelector('.server-rail')).toBeNull();
    const statusbar = screen.getByTestId('bottom-statusbar');
    const titlebar = screen.getByTestId('window-titlebar');
    expect(within(titlebar).queryByRole('button', { name: '设置' })).not.toBeInTheDocument();
    expect(within(titlebar).getByRole('button', { name: '更多与设置' })).toBeInTheDocument();
    expect(within(statusbar).getByRole('button', { name: '设置' })).toBeInTheDocument();
    expect(within(statusbar).queryByRole('button', { name: '模拟演练' })).not.toBeInTheDocument();

    // Clicking bottom-right Settings button toggles Settings modal open & closed
    const settingsBtn = within(statusbar).getByRole('button', { name: '设置' });
    fireEvent.click(settingsBtn);
    expect(await screen.findByRole('dialog', { name: '设置中心' })).toBeInTheDocument();
    fireEvent.click(settingsBtn);
    expect(screen.queryByRole('dialog', { name: '设置中心' })).not.toBeInTheDocument();

    // Clicking bottom-right Memory & Insights button toggles drawer open & closed
    const memoryBtn = within(statusbar).getByRole('button', { name: '记忆与洞察' });
    fireEvent.click(memoryBtn);
    expect(await screen.findByRole('dialog', { name: '记忆与洞察中心' })).toBeInTheDocument();
    fireEvent.click(memoryBtn);
    expect(screen.queryByRole('dialog', { name: '记忆与洞察中心' })).not.toBeInTheDocument();

    // Demo Mode toggle lives inside Settings -> 服务器管理 (not as a button in BottomStatusBar)
    expect(within(statusbar).queryByRole('button', { name: /离线演示模式/ })).not.toBeInTheDocument();

    // Open Settings -> 服务器管理 -> toggle Demo Mode switch ON and OFF back to live Local Daemon!
    fireEvent.click(settingsBtn);
    const settingsDialog = await screen.findByRole('dialog', { name: '设置中心' });
    fireEvent.click(within(settingsDialog).getByRole('tab', { name: '服务器管理' }));

    const demoSwitch = within(settingsDialog).getByRole('switch', {
      name: /离线演示模式/,
    });
    expect(demoSwitch).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(demoSwitch);
    await waitFor(() => {
      expect(useWorkbenchStore.getState().mode).toBe('demo');
    });
    expect(
      within(settingsDialog).getByRole('switch', { name: /离线演示模式/ }),
    ).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(
      within(settingsDialog).getByRole('switch', { name: /离线演示模式/ }),
    );
    await waitFor(() => {
      expect(useWorkbenchStore.getState().mode).toBe('live');
    });
    expect(useWorkbenchStore.getState().serverOrder).toEqual(['local']);
  });

  it('enforces flex scroll chain on SettingsModal and nowrap single-row rules on topbar & view-tabs in theme.css', () => {
    const cssPath = path.resolve(__dirname, '../src/styles/theme.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    const getRuleBody = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      return m ? m[1] : '';
    };

    const cardRule = getRuleBody('.settings-center-card');
    expect(cardRule).toContain('display: flex');
    expect(cardRule).toContain('flex-direction: column');
    expect(cardRule).toContain('max-height:');
    expect(cardRule).toContain('overflow: hidden');

    const bodyRule = getRuleBody('.settings-center-body');
    expect(bodyRule).toContain('display: flex');
    expect(bodyRule).toContain('min-height: 0');
    expect(bodyRule).toContain('overflow: hidden');

    const contentRule = getRuleBody('.settings-center-content');
    expect(contentRule).toContain('min-height: 0');
    expect(contentRule).toContain('overflow-y: auto');
    expect(contentRule).toContain('overscroll-behavior: contain');

    const topbarRule = getRuleBody('.topbar');
    expect(topbarRule).toContain('height: 48px');
    expect(topbarRule).toContain('flex-wrap: nowrap');

    const viewTabBtnRule = getRuleBody('.view-tabs button');
    expect(viewTabBtnRule).toContain('white-space: nowrap');
    expect(viewTabBtnRule).toContain('flex-shrink: 0');

    const modelBtnRule = getRuleBody('.topbar-model-btn');
    expect(modelBtnRule).toContain('max-width: 112px');
    expect(modelBtnRule).toContain('white-space: nowrap');
    expect(modelBtnRule).toContain('flex-shrink: 0');

    // BottomStatusBar must stack above modal/drawer backdrops so bottom action icons remain clickable in real browsers
    const statusBarRule = getRuleBody('.bottom-statusbar');
    expect(statusBarRule).toContain('position: relative');
    expect(statusBarRule).toContain('z-index: 115');
    expect(getRuleBody('.server-rail')).toBe('');
  });

  it('formats agy quota UTC ISO reset_time into readable local time without raw Z suffix', () => {
    const iso = '2026-12-23T06:00:12Z';
    const formatted = formatQuotaResetTime(iso);
    expect(formatted).not.toContain('Z');
    expect(formatted).not.toContain('T');
    expect(formatted).toMatch(/^\d{2,4}-\d{2}(?:-\d{2})?\s\d{2}:\d{2}$/);

    // Relative demo durations pass through unchanged
    expect(formatQuotaResetTime('2h 14m')).toBe('2h 14m');
    expect(formatQuotaResetTime('')).toBe('');
  });

  it('shows only a single "批注" button in SelectionAnnotationOverlay and dismisses it immediately on scroll/resize', () => {
    const onDismiss = vi.fn();
    const onAddAnnotation = vi.fn();
    const pending = {
      anchor: {
        source_type: 'turn' as const,
        quote: { exact: 'selected snippet', prefix: '', suffix: '' },
      },
      rect: { top: 200, left: 300 },
    };

    const { rerender } = render(
      <SelectionAnnotationOverlay
        pending={pending}
        onDismiss={onDismiss}
        onAddAnnotation={onAddAnnotation}
        onUploadAttachment={vi.fn()}
      />,
    );

    const toolbar = screen.getByRole('toolbar', { name: '划词批注工具栏' });
    const buttons = within(toolbar).getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent('批注');
    expect(within(toolbar).queryByText(/立即单问/)).not.toBeInTheDocument();
    expect(within(toolbar).queryByText(/复制引用/)).not.toBeInTheDocument();

    // Capture-phase scroll on any scrollable child immediately dismisses the floating button
    const scrollTarget = document.createElement('div');
    document.body.appendChild(scrollTarget);
    fireEvent.scroll(scrollTarget);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Resize also dismisses the floating button
    fireEvent(window, new Event('resize'));
    expect(onDismiss).toHaveBeenCalledTimes(2);

    // Once user clicks "批注" to enter composing mode, scroll must NOT dismiss the open comment composer
    onDismiss.mockClear();
    rerender(
      <SelectionAnnotationOverlay
        pending={{ ...pending }}
        onDismiss={onDismiss}
        onAddAnnotation={onAddAnnotation}
        onUploadAttachment={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '批注' }));
    expect(screen.getByPlaceholderText(/输入批注意见/)).toBeInTheDocument();
    fireEvent.scroll(scrollTarget);
    expect(onDismiss).not.toHaveBeenCalled();

    document.body.removeChild(scrollTarget);
  });

  it('dynamically loads engine model catalog from GET /api/models, supports live filter & refresh, and switches session model', async () => {
    const requestedUrls: string[] = [];
    let controlBody: Record<string, unknown> | null = null;
    let refreshCount = 0;

    const fetchMock = vi.fn().mockImplementation(async (input: string, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.endsWith('/api/state')) {
        return {
          ok: true,
          json: async () => ({
            server: { hostname: 'live-agy-host', version: 'v1' },
            sessions: [
              {
                name: 'secretary',
                role: 'secretary',
                engine: 'agy',
                model: 'Gemini Neon (High)',
                status: 'idle',
                dir: '/home/mr/.agentsec',
              },
            ],
            decisions: [],
            todos: [],
            reminders: [],
          }),
        };
      }
      if (url.includes('/api/models')) {
        if (url.includes('refresh=1')) {
          refreshCount += 1;
        }
        const models = [
          { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', is_default: true },
          { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)', is_default: false },
          {
            id: 'gemini-pro-orchestrator-neon',
            label: 'Orchestrator (Neon)',
            is_default: false,
          },
          ...(refreshCount > 0
            ? [
                {
                  id: 'claude-sonnet-5-5-high',
                  label: 'Claude Sonnet 5.5 (High)',
                  is_default: false,
                },
              ]
            : []),
          { id: 'default', label: '默认 (default)', is_default: false },
        ];
        return {
          ok: true,
          json: async () => ({
            ok: true,
            engine: 'agy',
            installed: true,
            source: 'cli',
            default_model: 'gemini-4-neon-high',
            models,
            engines: {
              agy: {
                engine: 'agy',
                installed: true,
                source: 'cli',
                default_model: 'gemini-4-neon-high',
                models,
              },
            },
          }),
        };
      }
      if (url.endsWith('/api/sessions/secretary/control')) {
        controlBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        return {
          ok: true,
          json: async () => ({
            ok: true,
            session: 'secretary',
            action: 'model',
            model: 'Gemini Helium (XHigh)',
            raw_model: controlBody?.model,
          }),
        };
      }
      if (url.includes('/turns')) {
        return {
          ok: true,
          json: async () => ({
            session: 'secretary',
            engine: 'agy',
            turns: [],
            live_model: controlBody ? 'Gemini Helium (XHigh)' : 'Gemini Neon (High)',
            tui_state: { status: 'idle', prompt_dialog: null },
          }),
        };
      }
      if (url.includes('/inspector')) {
        return {
          ok: true,
          json: async () => ({
            session: 'secretary',
            worker_meta: {},
            steps: [],
            children: [],
            leftovers: [],
            reports: [],
            git_diff: { repo_dir: '/home/mr/.agentsec', branch: 'main', files: [] },
          }),
        };
      }
      return { ok: true, json: async () => ({ items: [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    window.desktopBridge = {
      isElectron: true,
      platform: 'linux',
      getAppInfo: vi.fn().mockResolvedValue({
        platform: 'linux',
        version: '0.1.0',
        electronVersion: '43.10.1',
      }),
      listServers: vi.fn().mockResolvedValue([]),
      saveServer: vi.fn().mockResolvedValue([]),
      removeServer: vi.fn().mockResolvedValue([]),
      detectLocalDaemon: vi.fn().mockResolvedValue({
        found: true,
        url: 'http://127.0.0.1:17830',
        port: 17830,
        token: 'tok-local',
      }),
      importSshConfig: vi.fn().mockResolvedValue([]),
      connectServer: vi.fn().mockResolvedValue({
        serverId: 'local',
        connected: true,
        localUrl: 'http://127.0.0.1:17830',
        wsBaseUrl: 'ws://127.0.0.1:17830',
        token: 'tok-local',
      }),
      disconnectServer: vi.fn().mockResolvedValue({ ok: true }),
      readClipboardImage: vi.fn().mockResolvedValue(null),
      writeClipboardText: vi.fn().mockResolvedValue({ ok: true }),
      pickFiles: vi.fn().mockResolvedValue([]),
      showNotification: vi.fn().mockResolvedValue({ ok: true }),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      onNavigate: vi.fn(() => () => {}),
      minimizeWindow: vi.fn().mockResolvedValue({ ok: true }),
      toggleMaximizeWindow: vi.fn().mockResolvedValue({ maximized: false }),
      closeWindow: vi.fn().mockResolvedValue({ ok: true }),
      isWindowMaximized: vi.fn().mockResolvedValue(false),
      onWindowMaximizedChange: vi.fn(() => () => {}),
    };

    render(<App />);
    await waitFor(() => {
      expect(useWorkbenchStore.getState().mode).toBe('live');
    });

    const topbar = document.querySelector('header.topbar') as HTMLElement;
    fireEvent.click(within(topbar).getByRole('button', { name: '切换模型' }));

    const menu = await screen.findByRole('menu', { name: '切换模型菜单' });
    await waitFor(() => {
      expect(
        within(menu).getByRole('menuitem', { name: /Orchestrator \(Neon\)/ }),
      ).toBeInTheDocument();
    });
    expect(requestedUrls.some((u) => u.endsWith('/api/models?engine=agy'))).toBe(true);

    // Click refresh button -> triggers GET /api/models?engine=agy&refresh=1 and shows newly discovered model
    fireEvent.click(within(menu).getByRole('button', { name: '刷新模型列表' }));
    await waitFor(() => {
      expect(
        within(menu).getByRole('menuitem', { name: /Claude Sonnet 5\.5 \(High\)/ }),
      ).toBeInTheDocument();
    });
    expect(
      requestedUrls.some((u) => u.endsWith('/api/models?engine=agy&refresh=1')),
    ).toBe(true);

    // Live filter via input -> select Gemini Helium (XHigh)
    fireEvent.change(within(menu).getByLabelText('自定义模型名'), {
      target: { value: 'Helium' },
    });
    expect(
      within(menu).queryByRole('menuitem', { name: /Orchestrator \(Neon\)/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(menu).getByRole('menuitem', { name: /Gemini Helium \(XHigh\)/ }),
    );

    await waitFor(() => {
      expect(controlBody).toEqual({
        action: 'model',
        model: 'gemini-helium-xhigh',
      });
      expect(within(topbar).getByRole('button', { name: '切换模型' })).toHaveTextContent(
        'Helium (XHigh)',
      );
    });
  });
});
