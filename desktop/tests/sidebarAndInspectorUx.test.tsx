import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import { normalizeDaemonState } from '../src/api/client';
import { AttentionTriageBar } from '../src/components/AttentionTriageBar';
import { BottomStatusBar } from '../src/components/BottomStatusBar';
import {
  REPORT_LIST_OPEN_STORAGE_KEY,
  ReportView,
  formatReportMtime,
} from '../src/components/ReportView';
import { RightInspector } from '../src/components/RightInspector';
import {
  COLLAPSED_STATUS_GROUPS_STORAGE_KEY,
  SessionSidebar,
} from '../src/components/SessionSidebar';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import {
  isSessionNeedsFocus,
  resolveEffectiveSessionStatus,
  SERVER_ALIASES_STORAGE_KEY,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { DesktopBridge, SessionSummary } from '../src/types/protocol';

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    name: 'worker-1',
    role: 'worker',
    engine: 'claude',
    status: 'running',
    dir: '/home/dev/repo',
    repo_name: 'agentsec',
    ...overrides,
  };
}

function createLiveBridge(overrides?: Partial<DesktopBridge>): DesktopBridge {
  return {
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
    ...overrides,
  };
}

function getRenderedStatusGroupOrder(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-status-group]')).map(
    (el) => el.dataset.statusGroup || '',
  );
}

describe('Sidebar Status Collapse, Pinned Secretary, Server Rename & Non-Secretary Right Inspector', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    useReviewStore.getState().resetAll();
    delete window.desktopBridge;
    useWorkbenchStore.setState({
      groupBy: 'status',
      focusOnly: false,
      settingsModalOpen: false,
      settingsTab: 'appearance',
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      memoryInsightsOpen: false,
      simModalOpen: false,
    });
  });

  afterEach(() => {
    useI18nStore.getState().resetI18nState();
    vi.restoreAllMocks();
    delete window.desktopBridge;
  });

  it('pins secretary at the very top outside status groups, omits empty idle group, supports collapsible bottom-pinned groups, persistence, and search auto-expand', () => {
    useWorkbenchStore.setState({
      mode: 'live',
      activeServerId: 'srv-1',
      selectedServerId: 'srv-1',
      activeSessionName: 'secretary',
      serverOrder: ['srv-1'],
      groupBy: 'status',
      servers: {
        'srv-1': {
          profile: {
            id: 'srv-1',
            name: 'syd',
            kind: 'local',
          },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: 'srv-1',
              hostname: 'syd-box',
              platform: 'linux',
              version: 'v1',
              home: '/home/dev/.agentsec',
            },
            sessions: [
              // Secretary is idle and the ONLY idle session -> must NOT create "待命 0" group
              makeSession({
                name: 'secretary',
                role: 'secretary',
                status: 'idle',
                summary: '主秘书在线待命',
              }),
              makeSession({ name: 'w-perm', status: 'waiting_permission' }),
              makeSession({ name: 'w-blocked', status: 'blocked' }),
              makeSession({ name: 'w-attn', status: 'needs_attention' }),
              makeSession({ name: 'w-run', status: 'running' }),
              makeSession({ name: 'w-discuss', status: 'discussing' }),
              makeSession({ name: 'w-done', status: 'done' }),
              makeSession({ name: 'w-shelved-1', status: 'shelved', summary: 'ipad 草稿' }),
              makeSession({ name: 'w-shelved-2', status: 'shelved', summary: 'ccsync 备忘' }),
              makeSession({ name: 'w-exited', status: 'exited' }),
            ],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: '2026-12-23T15:00:00Z',
          },
        },
      },
    });

    const { container, unmount } = render(<SessionSidebar />);

    // 1. Secretary is pinned at the very top outside status groups, and empty 待命 group is NOT rendered
    const pinned = screen.getByTestId('pinned-secretary-section');
    expect(within(pinned).getByText('secretary')).toBeInTheDocument();
    expect(container.querySelector('[data-status-group="idle"]')).toBeNull();
    const sidebarList = container.querySelector('.sidebar-list')!;
    expect(sidebarList.firstElementChild).toBe(pinned);

    // 2. Default state: shelved is collapsed & placed at the very bottom; all other status groups expanded in priority order
    expect(getRenderedStatusGroupOrder(container)).toEqual([
      'waiting_permission',
      'blocked',
      'needs_attention',
      'running',
      'discussing',
      'done',
      'exited',
      'shelved',
    ]);
    const shelvedHeader = screen.getByRole('button', { name: /已搁置 2/ });
    expect(shelvedHeader).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('w-shelved-1')).not.toBeInTheDocument();
    expect(screen.queryByText('w-shelved-2')).not.toBeInTheDocument();

    // 3. Collapse 'running' and 'waiting_permission' -> both sink to the bottom in original relative priority order
    fireEvent.click(screen.getByRole('button', { name: /运行中 1/ }));
    expect(screen.queryByText('w-run')).not.toBeInTheDocument();
    expect(getRenderedStatusGroupOrder(container)).toEqual([
      'waiting_permission',
      'blocked',
      'needs_attention',
      'discussing',
      'done',
      'exited',
      'running',
      'shelved',
    ]);

    fireEvent.click(screen.getByRole('button', { name: /等待审批 1/ }));
    expect(screen.queryByText('w-perm')).not.toBeInTheDocument();
    expect(getRenderedStatusGroupOrder(container)).toEqual([
      'blocked',
      'needs_attention',
      'discussing',
      'done',
      'exited',
      'waiting_permission',
      'running',
      'shelved',
    ]);

    // Every collapsed group sits inside the bottom collapsed container
    const collapsedContainer = screen.getByLabelText('已折叠状态分组');
    expect(
      Array.from(
        collapsedContainer.querySelectorAll<HTMLElement>('[data-status-group]'),
      ).map((el) => el.dataset.statusGroup),
    ).toEqual(['waiting_permission', 'running', 'shelved']);

    // 4. Search filter auto-expands matching collapsed group without losing persisted preference
    const filterInput = screen.getByLabelText('筛选会话');
    fireEvent.change(filterInput, { target: { value: 'ipad' } });
    expect(screen.getByText('w-shelved-1')).toBeInTheDocument();
    expect(screen.getByText('搜索命中')).toBeInTheDocument();
    expect(screen.queryByText('w-blocked')).not.toBeInTheDocument();

    // Clear search -> shelved returns to collapsed at the bottom
    fireEvent.click(screen.getByRole('button', { name: '清空筛选' }));
    expect(screen.queryByText('w-shelved-1')).not.toBeInTheDocument();
    expect(getRenderedStatusGroupOrder(container)).toEqual([
      'blocked',
      'needs_attention',
      'discussing',
      'done',
      'exited',
      'waiting_permission',
      'running',
      'shelved',
    ]);

    // 5. Expand 'running' from bottom -> returns to its exact original priority position (between needs_attention & discussing)
    fireEvent.click(screen.getByRole('button', { name: /运行中 1/ }));
    expect(screen.getByText('w-run')).toBeInTheDocument();
    expect(getRenderedStatusGroupOrder(container)).toEqual([
      'blocked',
      'needs_attention',
      'running',
      'discussing',
      'done',
      'exited',
      'waiting_permission',
      'shelved',
    ]);

    // Also expand 'shelved' so localStorage explicitly records it as NOT collapsed
    fireEvent.click(screen.getByRole('button', { name: /已搁置 2/ }));
    expect(screen.getByText('w-shelved-1')).toBeInTheDocument();
    expect(getRenderedStatusGroupOrder(container)).toEqual([
      'blocked',
      'needs_attention',
      'running',
      'discussing',
      'done',
      'shelved',
      'exited',
      'waiting_permission',
    ]);
    expect(
      JSON.parse(localStorage.getItem(COLLAPSED_STATUS_GROUPS_STORAGE_KEY) || '[]'),
    ).toEqual(['waiting_permission']);

    // 6. Simulate desktop reload (unmount + remount) -> persisted collapse preferences restored cleanly
    unmount();
    const { container: reloadedContainer } = render(<SessionSidebar />);
    expect(getRenderedStatusGroupOrder(reloadedContainer)).toEqual([
      'blocked',
      'needs_attention',
      'running',
      'discussing',
      'done',
      'shelved',
      'exited',
      'waiting_permission',
    ]);
    expect(screen.getByText('w-shelved-1')).toBeInTheDocument();
    expect(screen.queryByText('w-perm')).not.toBeInTheDocument();
  });

  it('hides Decision Queue, Reminders, Todos, and Cost in RightInspector on non-secretary workers and collapses empty worker inspector cleanly', async () => {
    render(<App />);

    // On secretary window: all 4 global panels are visible, and steps/sub-worker tree is removed
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });
    expect(screen.getByText('决策队列')).toBeInTheDocument();
    expect(screen.getByText('待办事项')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '定时任务' })).toBeInTheDocument();
    expect(screen.getByText(/今日花费 & agy 额度/)).toBeInTheDocument();
    expect(screen.queryByTestId('worker-subtasks-inspector')).not.toBeInTheDocument();
    expect(screen.queryByText('步骤与子 Worker 树')).not.toBeInTheDocument();

    // Switch to worker WITH steps/children (as-tmux-core) via sidebar
    const sidebar = screen.getByLabelText('项目与会话列表');
    fireEvent.click(within(sidebar).getByRole('button', { name: /^as-tmux-core\b/ }));
    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeSessionName).toBe('as-tmux-core');
    });

    // Global secretary panels MUST be hidden
    expect(screen.queryByText('决策队列')).not.toBeInTheDocument();
    expect(screen.queryByText('待办事项')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '定时任务' })).not.toBeInTheDocument();
    expect(screen.queryByText(/今日花费 & agy 额度/)).not.toBeInTheDocument();

    // Worker's own steps/children inspector remains visible
    expect(screen.getByLabelText('Worker 检查器')).toBeInTheDocument();
    expect(screen.getByTestId('worker-subtasks-inspector')).toBeInTheDocument();
    expect(screen.getByText('步骤与子 Worker 树')).toBeInTheDocument();
    expect(screen.getByText(/封装 tmux -CC 控制通道状态机/)).toBeInTheDocument();

    // Switch to worker WITHOUT any steps/children/leftovers -> RightInspector collapses cleanly (no empty shell!)
    fireEvent.click(within(sidebar).getByRole('tab', { name: '项目仓库' }));
    fireEvent.click(within(sidebar).getByRole('button', { name: /docs-cleanup/ }));
    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeSessionName).toBe('docs-cleanup');
    });
    // Ensure docs-cleanup inspector has no steps/children/leftovers
    act(() => {
      useWorkbenchStore.setState((s) => ({
        inspectorCache: {
          ...s.inspectorCache,
          'demo-syd::docs-cleanup': {
            session: 'docs-cleanup',
            worker_meta: { name: 'docs-cleanup', role: 'worker', engine: 'claude' },
            steps: [],
            children: [],
            leftovers: [],
            reports: [],
            git_diff: { repo_dir: '/home/dev/github/claudesec', branch: 'main', files: [] },
          },
        },
      }));
    });
    await waitFor(() => {
      expect(screen.queryByLabelText('Worker 检查器')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('秘书与下钻工作台')).not.toBeInTheDocument();
    });

    // Return to pinned secretary -> all 4 global panels immediately reappear, while worker tree stays hidden
    const pinned = screen.getByTestId('pinned-secretary-section');
    fireEvent.click(within(pinned).getAllByRole('button', { name: /secretary/ })[0]);
    await waitFor(() => {
      expect(screen.getByText('决策队列')).toBeInTheDocument();
      expect(screen.getByRole('region', { name: '定时任务' })).toBeInTheDocument();
      expect(screen.getByText('待办事项')).toBeInTheDocument();
      expect(screen.getByText(/今日花费 & agy 额度/)).toBeInTheDocument();
    });
    expect(screen.queryByTestId('worker-subtasks-inspector')).not.toBeInTheDocument();
    expect(screen.queryByText('步骤与子 Worker 树')).not.toBeInTheDocument();
  });

  it('supports inline server renaming for Local Daemon and SSH servers with persistence, Esc cancel, default restore, and live sync across UI', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: string) => {
      const url = String(input);
      if (url.endsWith('/api/state')) {
        return {
          ok: true,
          json: async () => ({
            server: { hostname: 'local-host', version: 'v1' },
            sessions: [
              {
                name: 'secretary',
                role: 'secretary',
                engine: 'agy',
                status: 'idle',
                dir: '/home/dev/repo',
              },
              {
                name: 'w-build',
                role: 'worker',
                engine: 'claude',
                status: 'running',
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

    const saveServerSpy = vi.fn().mockResolvedValue([]);
    window.desktopBridge = createLiveBridge({
      saveServer: saveServerSpy,
      listServers: vi.fn().mockResolvedValue([
        {
          id: 'local',
          name: 'Local Daemon',
          kind: 'local',
          url: 'http://127.0.0.1:17830',
          token: 'tok-local',
          autoConnect: true,
        },
        {
          id: 'ssh-tokyo',
          name: 'tokyo-gpu',
          kind: 'ssh',
          ssh: { alias: 'tokyo-gpu', hostName: '10.0.0.8' },
          autoConnect: true,
        },
      ]),
      connectServer: vi.fn().mockImplementation(async (p) => ({
        serverId: p.id,
        connected: true,
        localUrl: 'http://127.0.0.1:17830',
        wsBaseUrl: 'ws://127.0.0.1:17830',
        token: 'tok-local',
      })),
    });

    const { unmount } = render(<App />);
    await waitFor(() => {
      expect(useWorkbenchStore.getState().mode).toBe('live');
      expect(useWorkbenchStore.getState().serverOrder).toEqual(['local', 'ssh-tokyo']);
    });

    // Open Settings -> 服务器管理
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: '设置中心' });
    fireEvent.click(within(dialog).getByRole('tab', { name: '服务器管理' }));

    // Press Esc during rename -> cancels rename WITHOUT closing Settings dialog
    fireEvent.click(within(dialog).getByRole('button', { name: '重命名服务器 Local Daemon' }));
    const cancelInput = within(dialog).getByLabelText('编辑服务器名称');
    fireEvent.change(cancelInput, { target: { value: 'Temp Name' } });
    fireEvent.keyDown(cancelInput, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: '设置中心' })).toBeInTheDocument();
    expect(useWorkbenchStore.getState().servers.local.profile.name).toBe('Local Daemon');

    // Rename Local Daemon -> "我的主力本" via Enter
    fireEvent.click(within(dialog).getByRole('button', { name: '重命名服务器 Local Daemon' }));
    const localInput = within(dialog).getByLabelText('编辑服务器名称');
    fireEvent.change(localInput, { target: { value: '我的主力本' } });
    fireEvent.keyDown(localInput, { key: 'Enter' });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().servers.local.profile.name).toBe('我的主力本');
    });
    expect(useWorkbenchStore.getState().servers.local.profile.id).toBe('local');
    expect(saveServerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'local', name: '我的主力本' }),
    );
    expect(
      JSON.parse(localStorage.getItem(SERVER_ALIASES_STORAGE_KEY) || '{}'),
    ).toMatchObject({ local: '我的主力本' });

    // Rename SSH server tokyo-gpu -> "东京训练机"
    fireEvent.click(within(dialog).getByRole('button', { name: '重命名服务器 tokyo-gpu' }));
    const sshInput = within(dialog).getByLabelText('编辑服务器名称');
    fireEvent.change(sshInput, { target: { value: '东京训练机' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存服务器名称' }));

    await waitFor(() => {
      expect(useWorkbenchStore.getState().servers['ssh-tokyo'].profile.name).toBe(
        '东京训练机',
      );
    });

    // BottomStatusBar server popover, Sidebar, and Topbar reflect renamed servers immediately
    const serverTrigger = screen.getByTestId('statusbar-server-trigger');
    fireEvent.click(serverTrigger);
    const serverPopover = screen.getByTestId('statusbar-server-popover');
    expect(within(serverPopover).getByRole('button', { name: '服务器 我的主力本' })).toBeInTheDocument();
    expect(within(serverPopover).getByRole('button', { name: '服务器 东京训练机' })).toBeInTheDocument();

    // Select "我的主力本" -> sidebar title, topbar breadcrumb & bottom status bar capsule sync live
    fireEvent.click(within(serverPopover).getByRole('button', { name: '服务器 我的主力本' }));
    expect(screen.getByTestId('statusbar-server-trigger')).toHaveTextContent('我的主力本');
    const sidebar = screen.getByLabelText('项目与会话列表');
    expect(within(sidebar).getByText('我的主力本')).toBeInTheDocument();
    const topbar = document.querySelector('header.topbar') as HTMLElement;
    expect(within(topbar).getByText('我的主力本')).toBeInTheDocument();

    // Reopen Settings -> Servers and clear rename input -> restores default name ("Local Daemon")
    fireEvent.click(within(screen.getByTestId('bottom-statusbar')).getByRole('button', { name: '设置' }));
    const reopenedDialog = await screen.findByRole('dialog', { name: '设置中心' });
    fireEvent.click(within(reopenedDialog).getByRole('tab', { name: '服务器管理' }));
    fireEvent.click(within(reopenedDialog).getByRole('button', { name: '重命名服务器 我的主力本' }));
    const resetInput = within(reopenedDialog).getByLabelText('编辑服务器名称');
    fireEvent.change(resetInput, { target: { value: '   ' } });
    fireEvent.keyDown(resetInput, { key: 'Enter' });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().servers.local.profile.name).toBe('Local Daemon');
    });
    expect(
      JSON.parse(localStorage.getItem(SERVER_ALIASES_STORAGE_KEY) || '{}'),
    ).toEqual({ 'ssh-tokyo': '东京训练机' });

    // Unmount and remount -> alias for ssh-tokyo persists from localStorage
    unmount();
    render(<App />);
    await waitFor(() => {
      expect(useWorkbenchStore.getState().servers['ssh-tokyo']?.profile.name).toBe(
        '东京训练机',
      );
    });
  });

  it('creates a natural-language reminder in RightInspector with live preview and gracefully falls back to AI parse when local regex cannot match', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('region', { name: '定时任务' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '新建提醒' }));
    const nlInput = screen.getByLabelText('自然语言提醒');
    const submitBtn = screen.getByRole('button', { name: '创建提醒' });

    // Input not matched locally -> enters non-blocking AI fallback pending state, then shows error after AI parse fails
    fireEvent.change(nlInput, { target: { value: '记得买咖啡' } });
    expect(screen.getByTestId('reminder-parse-pending')).toBeInTheDocument();
    expect(submitBtn).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '智能解析' }));
    await waitFor(() => {
      expect(screen.getByTestId('reminder-parse-error')).toHaveTextContent(/未能识别触发时间/);
    });
    expect(submitBtn).toBeDisabled();

    // Valid natural-language input -> shows live parse preview immediately (Tier 1) and enables submit
    fireEvent.change(nlInput, {
      target: { value: '明早9点半提醒我给支付宝打电话' },
    });
    expect(screen.getByTestId('reminder-parse-preview')).toHaveTextContent(
      '解析结果：明天 09:30 · 仅一次 · 提醒 secretary：给支付宝打电话',
    );
    expect(submitBtn).toBeEnabled();

    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByText('给支付宝打电话')).toBeInTheDocument();
    });
    expect(screen.queryByLabelText('自然语言提醒')).not.toBeInTheDocument();
  });

  it('supports collapsing/expanding left sidebar, right inspector, and report list sidebar with localStorage persistence and local-time mtime formatting', async () => {
    // 1. Report UTC +00:00 / Z timestamps format cleanly to local time without raw +00:00 or Z
    const formattedUtcOffset = formatReportMtime('2026-12-23T06:00:12+00:00');
    expect(formattedUtcOffset).not.toContain('+00:00');
    expect(formattedUtcOffset).not.toContain('T');
    expect(formattedUtcOffset).toMatch(/^\d{2,4}-\d{2}(?:-\d{2})?\s\d{2}:\d{2}$/);
    expect(formatReportMtime('2026-12-23T06:00:12Z')).toBe(formattedUtcOffset);
    expect(formatReportMtime('14:01')).toBe('14:01');

    // 2. Left sidebar & right inspector collapse/expand via topbar buttons + Ctrl+B / Ctrl+Shift+B and persist to localStorage
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const topbar = document.querySelector('header.topbar') as HTMLElement;
    const sidebar = screen.getByLabelText('项目与会话列表');
    const rightInspector = screen.getByLabelText('秘书与下钻工作台');
    expect(sidebar).toBeInTheDocument();
    expect(rightInspector).toBeInTheDocument();

    // Left sidebar expanded: strictly 1 collapse button total (inside SessionSidebar, 0 in MainWorkspace topbar)
    expect(screen.getAllByRole('button', { name: '收起左侧会话栏' })).toHaveLength(1);
    expect(within(sidebar).getByRole('button', { name: '收起左侧会话栏' })).toBeInTheDocument();
    expect(within(topbar).queryByRole('button', { name: '收起左侧会话栏' })).not.toBeInTheDocument();
    expect(within(topbar).queryByRole('button', { name: '展开左侧会话栏' })).not.toBeInTheDocument();

    // Right inspector expanded: strictly 1 collapse button total (inside RightInspector, 0 in MainWorkspace topbar - symmetric with left sidebar)
    expect(screen.getAllByRole('button', { name: '收起右侧信息栏' })).toHaveLength(1);
    expect(within(rightInspector).getByRole('button', { name: '收起右侧信息栏' })).toBeInTheDocument();
    expect(within(topbar).queryByRole('button', { name: /右侧信息栏/ })).not.toBeInTheDocument();

    // Collapse left sidebar via sidebar header button -> persisted, and topbar now reveals single expand button
    fireEvent.click(within(sidebar).getByRole('button', { name: '收起左侧会话栏' }));
    expect(screen.queryByLabelText('项目与会话列表')).not.toBeInTheDocument();
    expect(localStorage.getItem('agentsec.desktop.left_sidebar')).toBe('false');
    expect(screen.queryByRole('button', { name: '收起左侧会话栏' })).not.toBeInTheDocument();
    const expandLeftBtn = within(topbar).getByRole('button', { name: '展开左侧会话栏' });
    expect(expandLeftBtn).toBeInTheDocument();

    // Clicking topbar expand button restores SessionSidebar and removes topbar button again (no duplicate!)
    fireEvent.click(expandLeftBtn);
    expect(screen.getByLabelText('项目与会话列表')).toBeInTheDocument();
    expect(localStorage.getItem('agentsec.desktop.left_sidebar')).toBe('true');
    expect(screen.getAllByRole('button', { name: '收起左侧会话栏' })).toHaveLength(1);
    expect(within(topbar).queryByRole('button', { name: /左侧会话栏/ })).not.toBeInTheDocument();

    // Collapse & re-expand left sidebar via Ctrl+B shortcut -> persisted
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(screen.queryByLabelText('项目与会话列表')).not.toBeInTheDocument();
    expect(within(topbar).getByRole('button', { name: '展开左侧会话栏' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(screen.getByLabelText('项目与会话列表')).toBeInTheDocument();
    expect(localStorage.getItem('agentsec.desktop.left_sidebar')).toBe('true');

    // Collapse right inspector via RightInspector topbar button -> persisted, topbar reveals single expand button
    fireEvent.click(within(rightInspector).getByRole('button', { name: '收起右侧信息栏' }));
    expect(screen.queryByLabelText('秘书与下钻工作台')).not.toBeInTheDocument();
    expect(localStorage.getItem('agentsec.desktop.right_inspector')).toBe('false');
    expect(screen.queryByRole('button', { name: '收起右侧信息栏' })).not.toBeInTheDocument();
    const expandRightBtn = within(topbar).getByRole('button', { name: '展开右侧信息栏' });
    expect(expandRightBtn).toBeInTheDocument();

    // Clicking topbar expand button restores RightInspector and moves collapse button back inside RightInspector
    fireEvent.click(expandRightBtn);
    const restoredInspector = screen.getByLabelText('秘书与下钻工作台');
    expect(restoredInspector).toBeInTheDocument();
    expect(localStorage.getItem('agentsec.desktop.right_inspector')).toBe('true');
    expect(within(restoredInspector).getByRole('button', { name: '收起右侧信息栏' })).toBeInTheDocument();
    expect(within(topbar).queryByRole('button', { name: /右侧信息栏/ })).not.toBeInTheDocument();

    // Collapse & re-expand right inspector via Ctrl+Shift+B shortcut -> persisted
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true, shiftKey: true });
    expect(screen.queryByLabelText('秘书与下钻工作台')).not.toBeInTheDocument();
    expect(within(topbar).getByRole('button', { name: '展开右侧信息栏' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true, shiftKey: true });
    const reexpandedInspector = screen.getByLabelText('秘书与下钻工作台');
    expect(reexpandedInspector).toBeInTheDocument();
    expect(localStorage.getItem('agentsec.desktop.right_inspector')).toBe('true');
    expect(screen.getAllByRole('button', { name: '收起右侧信息栏' })).toHaveLength(1);
    expect(within(reexpandedInspector).getByRole('button', { name: '收起右侧信息栏' })).toBeInTheDocument();
    expect(within(topbar).queryByRole('button', { name: /右侧信息栏/ })).not.toBeInTheDocument();

    // 3. Report list sidebar collapses/expands and persists across remount
    fireEvent.click(within(topbar).getByRole('tab', { name: /报告/ }));
    await waitFor(() => {
      expect(screen.getByLabelText('关联报告列表')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '收起关联报告栏' }));
    expect(screen.queryByLabelText('关联报告列表')).not.toBeInTheDocument();
    expect(localStorage.getItem(REPORT_LIST_OPEN_STORAGE_KEY)).toBe('false');

    // Expand button appears in report header bar
    const expandReportBtn = screen.getByRole('button', { name: '展开关联报告栏' });
    expect(expandReportBtn).toHaveTextContent(/关联报告 \(\d+\)/);

    // Remounting ReportView restores collapsed state from localStorage
    const { unmount } = render(
      <ReportView
        serverId="demo-syd"
        sessionName="secretary"
        reports={[
          {
            path: '/tmp/sample.md',
            title: 'Sample Report',
            mtime: '2026-12-23T06:00:12+00:00',
          },
        ]}
      />,
    );
    expect(screen.queryByLabelText('关联报告列表')).not.toBeInTheDocument();

    // Expand report list -> persists 'true' and renders formatted local mtime (no +00:00)
    fireEvent.click(screen.getAllByRole('button', { name: '展开关联报告栏' })[1]);
    expect(screen.getByLabelText('关联报告列表')).toBeInTheDocument();
    expect(localStorage.getItem(REPORT_LIST_OPEN_STORAGE_KEY)).toBe('true');
    expect(screen.queryByText(/\+00:00/)).not.toBeInTheDocument();
    unmount();
  });

  it('localizes the SessionSidebar "All Servers" heading across all 4 built-in locales', () => {
    useWorkbenchStore.setState({
      mode: 'live',
      activeServerId: 'all',
      selectedServerId: 'srv-1',
      activeSessionName: 'secretary',
      serverOrder: ['srv-1'],
      servers: {
        'srv-1': {
          profile: { id: 'srv-1', name: 'syd', kind: 'local' },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: 'srv-1',
              hostname: 'syd-box',
              platform: 'linux',
              version: 'v1',
              home: '/home/dev/.agentsec',
            },
            sessions: [makeSession({ name: 'secretary', role: 'secretary', status: 'idle' })],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: '2026-12-24T00:00:00Z',
          },
        },
      },
    });

    const { container } = render(<SessionSidebar />);
    const titleEl = () => container.querySelector('.sidebar-title') as HTMLElement;

    // Default zh-CN renders localized Chinese instead of hardcoded English "All Servers"
    expect(titleEl()).toHaveTextContent('全部服务器');
    expect(titleEl().textContent).not.toContain('All Servers');

    act(() => {
      useI18nStore.getState().setLocale('en');
    });
    expect(titleEl()).toHaveTextContent('All Servers');

    act(() => {
      useI18nStore.getState().setLocale('fr');
    });
    expect(titleEl()).toHaveTextContent('Tous les serveurs');

    act(() => {
      useI18nStore.getState().setLocale('ru');
    });
    expect(titleEl()).toHaveTextContent('Все серверы');
  });

  it('preserves original case for server/project/session names and keeps subtask kind badge single-line without uppercase CSS transforms', () => {
    useWorkbenchStore.setState({
      mode: 'live',
      activeServerId: 'all',
      selectedServerId: 'srv-ubuntu',
      activeSessionName: 'w-AgentLodge',
      serverOrder: ['srv-ubuntu'],
      groupBy: 'server',
      servers: {
        'srv-ubuntu': {
          profile: { id: 'srv-ubuntu', name: 'Ubuntu', kind: 'local' },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: 'srv-ubuntu',
              hostname: 'Ubuntu',
              platform: 'linux',
              version: 'v1',
              home: '/home/dev/.agentsec',
            },
            sessions: [
              makeSession({ name: 'secretary', role: 'secretary', status: 'idle', repo_name: 'claudesec' }),
              makeSession({ name: 'w-AgentLodge', status: 'running', repo_name: 'AgentLodge' }),
              makeSession({ name: 'w-claudesec', status: 'running', repo_name: 'claudesec' }),
              makeSession({ name: 'w-ipad', status: 'running', repo_name: 'ipad' }),
            ],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: '2026-12-24T14:00:00Z',
          },
        },
      },
      inspectorCache: {
        'srv-ubuntu::w-AgentLodge': {
          session: 'w-AgentLodge',
          worker_meta: { name: 'w-AgentLodge', role: 'worker', engine: 'agy' },
          steps: [{ title: '校验大小写保留', status: 'done' }],
          subtasks: [
            {
              id: 'bg-1',
              kind: 'background_task',
              title: 'watch-worker-events-long-command-name',
              status: 'running',
            },
          ],
          children: [],
          leftovers: [],
          reports: [],
          git_diff: { repo_dir: '/home/dev/github/claudesec', branch: 'main', files: [] },
        },
      },
    });

    // 1. Sidebar server & project group headings preserve exact case (Ubuntu / AgentLodge / claudesec / ipad)
    const { container: sidebarContainer } = render(<SessionSidebar />);
    const serverHeadings = Array.from(
      sidebarContainer.querySelectorAll('.group-heading'),
    ).map((el) => el.textContent || '');
    expect(serverHeadings.some((t) => t.includes('Ubuntu'))).toBe(true);
    expect(serverHeadings.some((t) => t.includes('UBUNTU'))).toBe(false);

    fireEvent.click(within(sidebarContainer).getByRole('tab', { name: '项目仓库' }));
    const projectHeadings = Array.from(
      sidebarContainer.querySelectorAll('.group-heading'),
    ).map((el) => el.textContent || '');
    expect(projectHeadings.some((t) => t.includes('AgentLodge'))).toBe(true);
    expect(projectHeadings.some((t) => t.includes('claudesec'))).toBe(true);
    expect(projectHeadings.some((t) => t.includes('ipad'))).toBe(true);
    expect(projectHeadings.some((t) => /AGENTLODGE|CLAUDESEC|IPAD/.test(t))).toBe(false);

    // 2. RightInspector preserves exact worker session name case ("w-AgentLodge") and gives "后台任务" badge nowrap class
    const { container: inspectorContainer } = render(<RightInspector />);
    const workerSection = within(inspectorContainer).getByTestId('worker-subtasks-inspector');
    const headingEl = workerSection.querySelector('.inspector-heading') as HTMLElement;
    expect(headingEl.textContent).toContain('w-AgentLodge');
    expect(headingEl.textContent).not.toContain('W-AGENTLODGE');
    const bgTag = within(workerSection).getByText('后台任务');
    expect(bgTag).toHaveClass('tag', 'subtask-kind-tag');

    // 3. theme.css must NOT apply `text-transform: uppercase` to group/inspector headings
    //    and must keep `.subtask-kind-tag` single-line (`white-space: nowrap; flex-shrink: 0;`)
    const themeCss = readFileSync(
      resolve(__dirname, '../src/styles/theme.css'),
      'utf8',
    );
    expect(themeCss).not.toMatch(/text-transform\s*:\s*uppercase/i);
    const subtaskTagRule = themeCss.match(/\.subtask-kind-tag\s*\{[^}]*\}/);
    expect(subtaskTagRule?.[0]).toMatch(/white-space\s*:\s*nowrap/);
    expect(subtaskTagRule?.[0]).toMatch(/flex-shrink\s*:\s*0/);
  });

  it('classifies normal WAITING workers under Running rather than Needs Attention across sidebar, focus filter, triage bar, status bar, and daemon state normalization', () => {
    const waitingBgWorker = makeSession({
      name: 'install-wowtype',
      status: 'running',
      raw_state: 'WAITING',
      summary: '等待后台任务：TMPDIR=$(mktemp -d)',
    });
    // Defensive case: older daemon payload sending status='needs_attention' with raw_state='WAITING' and no dialog/needs_user
    const legacyWaitingWorker = makeSession({
      name: 'ci-watch-worker',
      status: 'needs_attention',
      raw_state: 'WAITING',
      summary: '等待 CI 完成',
    });
    // WAITING worker that genuinely hits a permission dialog MUST stay in attention/triage
    const waitingWithDialog = makeSession({
      name: 'waiting-dialog-worker',
      status: 'waiting_permission',
      raw_state: 'WAITING',
      pending_dialog: true,
      summary: '等待批准写入',
    });
    // WAITING worker with explicit needs_user=true MUST stay in needs_attention
    const waitingNeedsUser = makeSession({
      name: 'waiting-needs-user',
      status: 'needs_attention',
      raw_state: 'WAITING',
      needs_user: true,
      summary: '需要用户拍板',
    });
    const blockedWorker = makeSession({
      name: 'blocked-worker',
      status: 'blocked',
      raw_state: 'BLOCKED',
      summary: '缺少生产凭据',
    });

    expect(resolveEffectiveSessionStatus(waitingBgWorker)).toBe('running');
    expect(resolveEffectiveSessionStatus(legacyWaitingWorker)).toBe('running');
    expect(resolveEffectiveSessionStatus(waitingWithDialog)).toBe('waiting_permission');
    expect(resolveEffectiveSessionStatus(waitingNeedsUser)).toBe('needs_attention');
    expect(isSessionNeedsFocus(waitingBgWorker)).toBe(false);
    expect(isSessionNeedsFocus(legacyWaitingWorker)).toBe(false);
    expect(isSessionNeedsFocus(waitingWithDialog)).toBe(true);
    expect(isSessionNeedsFocus(waitingNeedsUser)).toBe(true);
    expect(isSessionNeedsFocus(blockedWorker)).toBe(true);

    // normalizeDaemonState normalizes both v1 and legacy payloads for WAITING
    const normalizedV1 = normalizeDaemonState(
      {
        server: { server_id: 'srv-1', hostname: 'box', platform: 'linux', version: 'v1', home: '/tmp' },
        sessions: [legacyWaitingWorker, waitingNeedsUser],
        decisions: [],
        todos: [],
        reminders: [],
        updated_at: '2026-12-24T00:00:00Z',
      },
      'srv-1',
    );
    expect(normalizedV1.sessions[0].status).toBe('running');
    expect(normalizedV1.sessions[1].status).toBe('needs_attention');

    const normalizedLegacy = normalizeDaemonState(
      {
        daemon: { host: 'box', home: '/tmp' },
        workers: [
          { name: 'w-wait', state: 'WAITING', alive: false, dir: '/repo' },
          { name: 'w-fail', state: 'FAILED', alive: false, dir: '/repo' },
        ],
      },
      'srv-1',
    );
    const byNameLegacy = Object.fromEntries(normalizedLegacy.sessions.map((s) => [s.name, s]));
    expect(byNameLegacy['w-wait'].status).toBe('running');
    expect(byNameLegacy['w-fail'].status).toBe('needs_attention');

    useWorkbenchStore.setState({
      mode: 'live',
      activeServerId: 'srv-1',
      selectedServerId: 'srv-1',
      activeSessionName: 'secretary',
      serverOrder: ['srv-1'],
      groupBy: 'status',
      focusOnly: false,
      servers: {
        'srv-1': {
          profile: { id: 'srv-1', name: 'syd', kind: 'local' },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: 'srv-1',
              hostname: 'syd-box',
              platform: 'linux',
              version: 'v1',
              home: '/home/dev/.agentsec',
            },
            sessions: [
              makeSession({ name: 'secretary', role: 'secretary', status: 'idle' }),
              waitingBgWorker,
              legacyWaitingWorker,
              waitingNeedsUser,
              blockedWorker,
            ],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: '2026-12-24T00:00:00Z',
          },
        },
      },
    });

    const { container } = render(
      <>
        <SessionSidebar />
        <AttentionTriageBar />
        <BottomStatusBar />
      </>,
    );

    // Status grouping: BOTH normal WAITING workers land inside `running` (运行中), NOT `needs_attention` (等你处理)
    const runningGroup = container.querySelector('[data-status-group="running"]') as HTMLElement;
    const attentionGroup = container.querySelector('[data-status-group="needs_attention"]') as HTMLElement;
    const blockedGroup = container.querySelector('[data-status-group="blocked"]') as HTMLElement;
    expect(runningGroup).toBeTruthy();
    expect(within(runningGroup).getByText('install-wowtype')).toBeInTheDocument();
    expect(within(runningGroup).getByText('ci-watch-worker')).toBeInTheDocument();
    expect(within(attentionGroup).queryByText('install-wowtype')).not.toBeInTheDocument();
    expect(within(attentionGroup).queryByText('ci-watch-worker')).not.toBeInTheDocument();
    expect(within(attentionGroup).getByText('waiting-needs-user')).toBeInTheDocument();
    expect(within(blockedGroup).getByText('blocked-worker')).toBeInTheDocument();

    // BottomStatusBar counts the 2 WAITING workers under 运行中 (2) and only blocked + waitingNeedsUser under 待处理 (2)
    expect(screen.getByTestId('statusbar-workers-status')).toHaveTextContent('2 运行中');
    expect(screen.getByTestId('statusbar-attention-status')).toHaveTextContent('2 待处理');

    // AttentionTriageBar shows only blocked-worker, NEVER install-wowtype or ci-watch-worker
    const triage = screen.getByLabelText('注意力焦点栏');
    expect(triage).toHaveTextContent('blocked-worker');
    expect(triage).not.toHaveTextContent('install-wowtype');
    expect(triage).not.toHaveTextContent('ci-watch-worker');

    // Focus-only filter hides normal WAITING workers while keeping blocked & needs_user workers
    const sidebar = screen.getByLabelText('项目与会话列表');
    fireEvent.click(within(sidebar).getByRole('button', { name: /仅看需我介入/ }));
    expect(within(sidebar).queryByText('install-wowtype')).not.toBeInTheDocument();
    expect(within(sidebar).queryByText('ci-watch-worker')).not.toBeInTheDocument();
    expect(within(sidebar).getByText('blocked-worker')).toBeInTheDocument();
    expect(within(sidebar).getByText('waiting-needs-user')).toBeInTheDocument();

    // WAITING worker reported as running that later hits a live turnsResp permission dialog or needs_user flag
    const runningWaitingWithDialog = makeSession({
      name: 'running-waiting-dialog',
      status: 'running',
      raw_state: 'WAITING',
    });
    const runningWaitingNeedsUser = makeSession({
      name: 'running-waiting-needs-user',
      status: 'running',
      raw_state: 'WAITING',
      needs_user: true,
    });
    expect(
      resolveEffectiveSessionStatus(runningWaitingWithDialog, {
        session: 'running-waiting-dialog',
        engine: 'agy',
        turns: [],
        tui_state: { status: 'waiting_permission', prompt_dialog: null },
      }),
    ).toBe('waiting_permission');
    expect(resolveEffectiveSessionStatus(runningWaitingNeedsUser)).toBe('needs_attention');
    expect(isSessionNeedsFocus(runningWaitingNeedsUser)).toBe(true);

    // WS state.updated event normalizes legacy needs_attention + raw_state=WAITING into running
    act(() => {
      useWorkbenchStore.getState().handleWsEvent('srv-1', {
        type: 'state.updated',
        payload: {
          state: {
            server: {
              server_id: 'srv-1',
              hostname: 'syd-box',
              platform: 'linux',
              version: 'v1',
              home: '/home/dev/.agentsec',
            },
            sessions: [
              makeSession({ name: 'secretary', role: 'secretary', status: 'idle' }),
              legacyWaitingWorker,
              runningWaitingNeedsUser,
            ],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: '2026-12-24T00:01:00Z',
          },
        },
      });
    });
    const updatedSessions = useWorkbenchStore.getState().servers['srv-1']?.state?.sessions ?? [];
    expect(updatedSessions.find((s) => s.name === 'ci-watch-worker')?.status).toBe('running');
    expect(
      updatedSessions.find((s) => s.name === 'running-waiting-needs-user')?.status,
    ).toBe('needs_attention');
  });
});
