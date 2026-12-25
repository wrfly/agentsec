import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import {
  SERVER_ALIASES_STORAGE_KEY,
  useWorkbenchStore,
} from '../src/store/workbenchStore';

describe('BottomStatusBar & Left ServerRail Removal UX', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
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
      addServerModalOpen: false,
      terminalMode: 'closed',
      preferredTerminalMode: 'bottom',
      themePreference: 'dark',
      theme: 'dark',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete window.desktopBridge;
  });

  it('removes far-left vertical ServerRail and renders full-width BottomStatusBar fixed at the bottom of app-frame', async () => {
    const { container } = render(<App />);

    await screen.findByRole('heading', { name: '并行战线总览' });

    // No left vertical ServerRail anywhere in the DOM
    expect(container.querySelector('.server-rail')).toBeNull();
    expect(screen.queryByLabelText('显示极左服务器图标栏 (Server Rail)')).not.toBeInTheDocument();

    // workbench-shell has no 56px ServerRail column
    const shell = container.querySelector('.workbench-shell') as HTMLElement;
    expect(shell).not.toBeNull();
    expect(shell.style.gridTemplateColumns).not.toContain('56px');
    expect(shell.style.gridTemplateColumns).toBe('264px minmax(0, 1fr) 316px');

    // BottomStatusBar sits directly at the bottom of .app-frame after .workbench-shell
    const appFrame = container.querySelector('.app-frame') as HTMLElement;
    const statusbar = screen.getByTestId('bottom-statusbar');
    expect(statusbar.tagName).toBe('FOOTER');
    expect(appFrame.lastElementChild).toBe(statusbar);

    // Verify CSS layout & stacking invariants for both dark and light modes
    const cssPath = path.resolve(__dirname, '../src/styles/theme.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    const getRuleBody = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      return m ? m[1] : '';
    };

    expect(getRuleBody('.server-rail')).toBe('');
    const barRule = getRuleBody('.bottom-statusbar');
    expect(barRule).toContain('height: 24px');
    expect(barRule).toContain('flex-shrink: 0');
    expect(barRule).toContain('z-index: 115');

    const backdropRule = getRuleBody('.modal-backdrop');
    expect(backdropRule).toContain('bottom: 24px');
    const drawerRule = getRuleBody('.drawer-backdrop');
    expect(drawerRule).toContain('top: var(--titlebar-height, 36px)');
    expect(drawerRule).toContain('bottom: 24px');
    const popoverRule = getRuleBody('.statusbar-server-popover');
    expect(popoverRule).toContain('overflow: hidden');
    expect(popoverRule).toContain('max-width: calc(100vw - 16px)');
    const popoverListRule = getRuleBody('.statusbar-popover-list');
    expect(popoverListRule).toContain('flex: 1 1 auto');
    expect(popoverListRule).toContain('overscroll-behavior: contain');
    const toastRule = getRuleBody('.toast');
    expect(toastRule).toContain('top: calc(var(--titlebar-height, 36px) + 56px)');
    expect(toastRule).toContain('max-width: min(520px, calc(100vw - 32px))');
    expect(toastRule).toContain('overflow-wrap: anywhere');
  });

  it('opens upward server switcher popover with all-servers/single-server switch, inline rename, add remote server, and outside/Esc close', async () => {
    render(<App />);

    await screen.findByRole('heading', { name: '并行战线总览' });

    const trigger = screen.getByTestId('statusbar-server-trigger');
    expect(trigger).toHaveTextContent(/全部 \(2\)/);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    // Open upward server popover
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const popover = screen.getByTestId('statusbar-server-popover');
    expect(popover).toBeInTheDocument();

    // Lists All Servers (localized) + individual demo servers with connection statuses
    expect(within(popover).getByRole('button', { name: '全部服务器' })).toBeInTheDocument();
    expect(within(popover).getAllByText('已连接').length).toBeGreaterThanOrEqual(2);

    const firstServerId = useWorkbenchStore.getState().serverOrder[0];
    const firstServerName = useWorkbenchStore.getState().servers[firstServerId].profile.name;

    // Inline rename inside popover: Esc cancels rename without closing popover
    fireEvent.click(
      within(popover).getByRole('button', { name: `重命名服务器 ${firstServerName}` }),
    );
    const renameInput = within(popover).getByLabelText('编辑服务器名称');
    fireEvent.change(renameInput, { target: { value: '临时取消名' } });
    fireEvent.keyDown(renameInput, { key: 'Escape' });
    expect(screen.getByTestId('statusbar-server-popover')).toBeInTheDocument();
    expect(useWorkbenchStore.getState().servers[firstServerId].profile.name).toBe(firstServerName);

    // Inline rename inside popover: Enter saves new name immediately
    fireEvent.click(
      within(popover).getByRole('button', { name: `重命名服务器 ${firstServerName}` }),
    );
    const renameInput2 = within(popover).getByLabelText('编辑服务器名称');
    fireEvent.change(renameInput2, { target: { value: '悉尼主力机' } });
    fireEvent.keyDown(renameInput2, { key: 'Enter' });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().servers[firstServerId].profile.name).toBe('悉尼主力机');
    });
    expect(
      JSON.parse(localStorage.getItem(SERVER_ALIASES_STORAGE_KEY) || '{}'),
    ).toMatchObject({ [firstServerId]: '悉尼主力机' });

    // Select renamed server -> closes popover and updates bottom capsule
    fireEvent.click(within(popover).getByRole('button', { name: '服务器 悉尼主力机' }));
    expect(screen.queryByTestId('statusbar-server-popover')).not.toBeInTheDocument();
    expect(useWorkbenchStore.getState().activeServerId).toBe(firstServerId);
    expect(screen.getByTestId('statusbar-server-trigger')).toHaveTextContent('悉尼主力机');

    // Reopen popover and switch back to All Servers
    fireEvent.click(screen.getByTestId('statusbar-server-trigger'));
    const popover2 = screen.getByTestId('statusbar-server-popover');
    fireEvent.click(within(popover2).getByRole('button', { name: '全部服务器' }));
    expect(useWorkbenchStore.getState().activeServerId).toBe('all');
    expect(screen.getByTestId('statusbar-server-trigger')).toHaveTextContent(/全部 \(2\)/);

    // Reopen and close with Escape key
    fireEvent.click(screen.getByTestId('statusbar-server-trigger'));
    expect(screen.getByTestId('statusbar-server-popover')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('statusbar-server-popover')).not.toBeInTheDocument();

    // Reopen and close via outside click
    fireEvent.click(screen.getByTestId('statusbar-server-trigger'));
    expect(screen.getByTestId('statusbar-server-popover')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('statusbar-server-popover')).not.toBeInTheDocument();

    // Reopen and click "+ 连接远程服务器" -> opens AddServerModal
    fireEvent.click(screen.getByTestId('statusbar-server-trigger'));
    const popover3 = screen.getByTestId('statusbar-server-popover');
    fireEvent.click(within(popover3).getByRole('button', { name: '连接远程服务器' }));
    expect(screen.queryByTestId('statusbar-server-popover')).not.toBeInTheDocument();
    expect(useWorkbenchStore.getState().addServerModalOpen).toBe(true);
    expect(await screen.findByRole('dialog', { name: /添加|SSH/i })).toBeInTheDocument();
  });

  it('shows demo badge, running worker count, and cost/quota glance when present, and stays clean without cost in live mode', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    // Demo mode center status items
    expect(screen.getByTestId('statusbar-demo-badge')).toHaveTextContent('离线演示');
    expect(screen.getByTestId('statusbar-workers-status')).toHaveTextContent(/\d+ 运行中/);
    const costGlance = screen.getByTestId('statusbar-cost-glance');
    expect(costGlance).toHaveTextContent(/\d+\.\d{2}/);
    expect(costGlance).toHaveTextContent(/5h \d+%/);
    expect(costGlance).toHaveTextContent(/7d \d+%/);
    expect(screen.getByTestId('statusbar-quota-5h')).toHaveAttribute('data-remaining-pct', '62');
    expect(screen.getByTestId('statusbar-quota-7d')).toHaveAttribute('data-remaining-pct', '76');
    expect(screen.queryByTestId('statusbar-session-metrics')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-today-cache')).not.toBeInTheDocument();

    // Live mode without cost data -> shows live connection status, hides demo badge & cost glance cleanly
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: ['local', 'ssh-prod'],
      activeServerId: 'all',
      selectedServerId: 'local',
      servers: {
        local: {
          profile: {
            id: 'local',
            name: 'Local Daemon',
            kind: 'local',
            url: 'http://127.0.0.1:17830',
            color: '#22c55e',
          },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: 'local',
              hostname: 'devbox',
              platform: 'linux',
              version: 'v1',
              home: '/home/dev',
            },
            sessions: [
              {
                name: 'secretary',
                role: 'secretary',
                engine: 'agy',
                status: 'idle',
                dir: '/repo',
              },
              {
                name: 'worker-a',
                role: 'worker',
                engine: 'claude',
                status: 'running',
                dir: '/repo',
              },
            ],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: '2026-12-24T00:00:00Z',
          },
        },
        'ssh-prod': {
          profile: {
            id: 'ssh-prod',
            name: 'prod-box',
            kind: 'ssh',
            color: '#4f8cff',
          },
          connectionStatus: 'disconnected',
          error: 'SSH timeout',
          state: undefined,
        },
      },
    });

    await waitFor(() => {
      expect(screen.queryByTestId('statusbar-demo-badge')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('statusbar-conn-status')).toHaveTextContent('1/2 已连接');
    expect(screen.getByTestId('statusbar-workers-status')).toHaveTextContent('1 运行中');
    expect(screen.queryByTestId('statusbar-cost-glance')).not.toBeInTheDocument();
  });

  it('triggers Memory, Theme toggle, and Settings from bottom-right buttons and keeps bottom TerminalDrawer above BottomStatusBar', async () => {
    const { container } = render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    const statusbar = screen.getByTestId('bottom-statusbar');

    // Theme toggle switches dark <-> light
    const themeBtn = within(statusbar).getByRole('button', { name: '切换主题' });
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    fireEvent.click(themeBtn);
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    fireEvent.click(themeBtn);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    // Memory button toggles drawer open & closed
    const memoryBtn = within(statusbar).getByRole('button', { name: '记忆与洞察' });
    expect(memoryBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(memoryBtn);
    expect(memoryBtn).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByRole('dialog', { name: '记忆与洞察中心' })).toBeInTheDocument();
    fireEvent.click(memoryBtn);
    expect(screen.queryByRole('dialog', { name: '记忆与洞察中心' })).not.toBeInTheDocument();

    // Settings button toggles modal open & closed and has no obsolete ServerRail layout toggle
    const settingsBtn = within(statusbar).getByRole('button', { name: '设置' });
    fireEvent.click(settingsBtn);
    const settingsDialog = await screen.findByRole('dialog', { name: '设置中心' });
    expect(within(settingsDialog).queryByText(/Server Rail/)).not.toBeInTheDocument();
    fireEvent.click(settingsBtn);
    expect(screen.queryByRole('dialog', { name: '设置中心' })).not.toBeInTheDocument();

    // Open Bottom Terminal Drawer via Ctrl+J -> renders inside workbench-shell ABOVE bottom-statusbar
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    await waitFor(() => {
      expect(container.querySelector('.terminal-drawer')).not.toBeNull();
    });
    const shell = container.querySelector('.workbench-shell') as HTMLElement;
    const termDrawer = container.querySelector('.terminal-drawer') as HTMLElement;
    expect(shell.contains(termDrawer)).toBe(true);
    expect(statusbar.contains(termDrawer)).toBe(false);
    expect(
      shell.compareDocumentPosition(statusbar) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('prevents multi-overlay stacking conflicts between modals, drawers, and the statusbar server popover', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    const statusbar = screen.getByTestId('bottom-statusbar');
    const serverTrigger = screen.getByTestId('statusbar-server-trigger');
    const settingsBtn = within(statusbar).getByRole('button', { name: '设置' });
    const memoryBtn = within(statusbar).getByRole('button', { name: '记忆与洞察' });

    // 1. Settings open -> clicking server switcher closes Settings before opening popover (no stacked modal + popover)
    fireEvent.click(settingsBtn);
    expect(await screen.findByRole('dialog', { name: '设置中心' })).toBeInTheDocument();

    fireEvent.click(serverTrigger);
    expect(screen.queryByRole('dialog', { name: '设置中心' })).not.toBeInTheDocument();
    expect(screen.getByTestId('statusbar-server-popover')).toBeInTheDocument();

    // 2. Clicking "+ 连接远程服务器" opens AddServerModal cleanly with no competing modal behind it
    fireEvent.click(
      within(screen.getByTestId('statusbar-server-popover')).getByRole('button', {
        name: '连接远程服务器',
      }),
    );
    expect(screen.queryByTestId('statusbar-server-popover')).not.toBeInTheDocument();
    expect(await screen.findByRole('dialog', { name: /添加|SSH/i })).toBeInTheDocument();
    expect(useWorkbenchStore.getState().settingsModalOpen).toBe(false);

    // 3. AddServerModal open -> clicking Memory closes AddServerModal cleanly (no double backdrop)
    fireEvent.click(memoryBtn);
    expect(screen.queryByRole('dialog', { name: /添加|SSH/i })).not.toBeInTheDocument();
    expect(await screen.findByRole('dialog', { name: '记忆与洞察中心' })).toBeInTheDocument();
    expect(useWorkbenchStore.getState().addServerModalOpen).toBe(false);

    // 4. Memory drawer open -> clicking server switcher closes Memory drawer before opening popover
    fireEvent.click(serverTrigger);
    expect(screen.queryByRole('dialog', { name: '记忆与洞察中心' })).not.toBeInTheDocument();
    expect(screen.getByTestId('statusbar-server-popover')).toBeInTheDocument();

    // 5. Server popover open -> keyboard Ctrl+, closes popover and opens SettingsModal
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(screen.queryByTestId('statusbar-server-popover')).not.toBeInTheDocument();
    expect(await screen.findByRole('dialog', { name: '设置中心' })).toBeInTheDocument();

    // 6. SettingsModal open -> keyboard Ctrl+K closes SettingsModal and opens CommandPalette
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: '设置中心' })).not.toBeInTheDocument();
    const paletteDialog = await screen.findByRole('dialog', { name: '全局快速跳转' });
    fireEvent.keyDown(within(paletteDialog).getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '全局快速跳转' })).not.toBeInTheDocument();

    // 7. AddServerModal closes on Escape
    useWorkbenchStore.getState().setAddServerModalOpen(true);
    expect(await screen.findByRole('dialog', { name: /添加|SSH/i })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /添加|SSH/i })).not.toBeInTheDocument();
  });

  it('handles zero-server, single-server, reconnecting, multi-server error tooltip, and empty-name rename restore cleanly', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    // Empty inline rename restores default server name & Esc returns focus to trigger
    const firstId = useWorkbenchStore.getState().serverOrder[0];
    const defaultName = useWorkbenchStore.getState().servers[firstId].profile.name;
    const trigger = screen.getByTestId('statusbar-server-trigger');

    fireEvent.click(trigger);
    const pop = screen.getByTestId('statusbar-server-popover');
    fireEvent.click(within(pop).getByRole('button', { name: `重命名服务器 ${defaultName}` }));
    const input = within(pop).getByLabelText('编辑服务器名称');
    fireEvent.change(input, { target: { value: '自定义别名' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(useWorkbenchStore.getState().servers[firstId].profile.name).toBe('自定义别名');
    });

    fireEvent.click(within(pop).getByRole('button', { name: '重命名服务器 自定义别名' }));
    const inputEmpty = within(pop).getByLabelText('编辑服务器名称');
    fireEvent.change(inputEmpty, { target: { value: '   ' } });
    fireEvent.keyDown(inputEmpty, { key: 'Enter' });
    await waitFor(() => {
      expect(useWorkbenchStore.getState().servers[firstId].profile.name).toBe(defaultName);
    });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('statusbar-server-popover')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    // Zero servers -> displays "未连接服务器" instead of "全部 (0)"
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: [],
      activeServerId: 'all',
      selectedServerId: '',
      servers: {},
    });
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-server-trigger')).toHaveTextContent('未连接服务器');
    });
    expect(screen.queryByTestId('statusbar-conn-status')).not.toBeInTheDocument();

    // Single server in default activeServerId='all' -> displays short server name & single status
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: ['local'],
      activeServerId: 'all',
      selectedServerId: 'local',
      servers: {
        local: {
          profile: {
            id: 'local',
            name: 'Local Daemon',
            kind: 'local',
            url: 'http://127.0.0.1:17830',
            color: '#22c55e',
          },
          connectionStatus: 'connecting',
          state: undefined,
        },
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-server-trigger')).toHaveTextContent('Local');
    });
    expect(screen.getByTestId('statusbar-conn-status')).toHaveTextContent('连接中');
    expect(screen.getByTestId('statusbar-conn-status').className).toContain('conn-connecting');

    // Multi-server all-reconnecting -> amber conn-connecting + "连接中" (not red 0/2)
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: ['local', 'ssh-prod'],
      activeServerId: 'all',
      selectedServerId: 'local',
      servers: {
        local: {
          profile: {
            id: 'local',
            name: 'Local Daemon',
            kind: 'local',
            url: 'http://127.0.0.1:17830',
            color: '#22c55e',
          },
          connectionStatus: 'connecting',
          state: undefined,
        },
        'ssh-prod': {
          profile: {
            id: 'ssh-prod',
            name: 'prod-box',
            kind: 'ssh',
            color: '#4f8cff',
          },
          connectionStatus: 'connecting',
          error: 'Reconnecting tunnel',
          state: undefined,
        },
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-server-trigger')).toHaveTextContent(/全部 \(2\)/);
    });
    const connStatus = screen.getByTestId('statusbar-conn-status');
    expect(connStatus).toHaveTextContent('连接中');
    expect(connStatus.className).toContain('conn-connecting');
    expect(connStatus).toHaveAttribute('title', 'prod-box: Reconnecting tunnel');
  });
});
