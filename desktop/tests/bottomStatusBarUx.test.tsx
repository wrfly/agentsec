import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';

describe('BottomStatusBar Single-Secretary Minimalist UX', () => {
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

  it('removes ServerRail and statusbar multi-server popover, keeping full-width BottomStatusBar fixed at the bottom of app-frame', async () => {
    const { container } = render(<App />);

    await screen.findByRole('heading', { name: '并行战线总览' });

    // Neither ServerRail nor multi-server switcher popover exists anywhere in the DOM
    expect(container.querySelector('.server-rail')).toBeNull();
    expect(screen.queryByTestId('statusbar-server-trigger')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-server-popover')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('显示极左服务器图标栏 (Server Rail)')).not.toBeInTheDocument();

    const shell = container.querySelector('.workbench-shell') as HTMLElement;
    expect(shell).not.toBeNull();
    expect(shell.style.gridTemplateColumns).toBe('264px minmax(0, 1fr) 316px');

    const appFrame = container.querySelector('.app-frame') as HTMLElement;
    const statusbar = screen.getByTestId('bottom-statusbar');
    expect(statusbar.tagName).toBe('FOOTER');
    expect(appFrame.lastElementChild).toBe(statusbar);

    // Verify CSS layout & stacking invariants
    const cssPath = path.resolve(__dirname, '../src/styles/theme.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    const getRuleBody = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      return m ? m[1] : '';
    };

    expect(getRuleBody('.server-rail')).toBe('');
    expect(getRuleBody('.statusbar-server-popover')).toBe('');
    const barRule = getRuleBody('.bottom-statusbar');
    expect(barRule).toContain('height: 24px');
    expect(barRule).toContain('flex-shrink: 0');
    expect(barRule).toContain('z-index: 115');

    const backdropRule = getRuleBody('.modal-backdrop');
    expect(backdropRule).toContain('bottom: 24px');
    const drawerRule = getRuleBody('.drawer-backdrop');
    expect(drawerRule).toContain('top: var(--titlebar-height, 36px)');
    expect(drawerRule).toContain('bottom: 24px');
    const toastRule = getRuleBody('.toast');
    expect(toastRule).toContain('top: calc(var(--titlebar-height, 36px) + 56px)');
    expect(toastRule).toContain('max-width: min(520px, calc(100vw - 32px))');
    expect(toastRule).toContain('overflow-wrap: anywhere');
  });

  it('hides server chrome for local daemon and shows minimal remote indicator for remote SSH secretary that opens Connection settings', async () => {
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

    // Local Daemon mode: NO remote badge, NO server switcher, clean single connection status
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: ['local'],
      activeServerId: 'local',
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
      },
    });

    await waitFor(() => {
      expect(screen.queryByTestId('statusbar-demo-badge')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('statusbar-remote-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('topbar-remote-badge')).not.toBeInTheDocument();
    expect(screen.getByTestId('statusbar-conn-status')).toHaveTextContent('已连接');
    expect(screen.getByTestId('statusbar-workers-status')).toHaveTextContent('1 运行中');
    expect(screen.queryByTestId('statusbar-cost-glance')).not.toBeInTheDocument();

    // Remote SSH mode: shows compact remote badge in statusbar & topbar; clicking opens Settings -> Connection
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: ['ssh-prod'],
      activeServerId: 'ssh-prod',
      selectedServerId: 'ssh-prod',
      servers: {
        'ssh-prod': {
          profile: {
            id: 'ssh-prod',
            name: 'prod-gpu-01',
            kind: 'ssh',
            ssh: { alias: 'prod-gpu-01', hostName: '10.0.0.9' },
            color: '#3b82f6',
          },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: 'ssh-prod',
              hostname: 'prod-gpu-01',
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
            ],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: '2026-12-24T00:00:00Z',
          },
        },
      },
    });

    await waitFor(() => {
      expect(screen.getByTestId('statusbar-remote-badge')).toHaveTextContent('prod-gpu-01');
      expect(screen.getByTestId('topbar-remote-badge')).toHaveTextContent('prod-gpu-01');
    });

    fireEvent.click(screen.getByTestId('statusbar-remote-badge'));
    const dialog = await screen.findByRole('dialog', { name: '设置中心' });
    expect(within(dialog).getByRole('tab', { name: '连接' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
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

  it('prevents multi-overlay stacking conflicts between modals, drawers, and command palette', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    const statusbar = screen.getByTestId('bottom-statusbar');
    const settingsBtn = within(statusbar).getByRole('button', { name: '设置' });
    const memoryBtn = within(statusbar).getByRole('button', { name: '记忆与洞察' });

    // Settings open -> clicking Memory closes Settings cleanly
    fireEvent.click(settingsBtn);
    expect(await screen.findByRole('dialog', { name: '设置中心' })).toBeInTheDocument();

    fireEvent.click(memoryBtn);
    expect(screen.queryByRole('dialog', { name: '设置中心' })).not.toBeInTheDocument();
    expect(await screen.findByRole('dialog', { name: '记忆与洞察中心' })).toBeInTheDocument();

    // Memory open -> keyboard Ctrl+, closes Memory and opens SettingsModal
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: '记忆与洞察中心' })).not.toBeInTheDocument();
    expect(await screen.findByRole('dialog', { name: '设置中心' })).toBeInTheDocument();

    // SettingsModal open -> keyboard Ctrl+K closes SettingsModal and opens CommandPalette
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: '设置中心' })).not.toBeInTheDocument();
    const paletteDialog = await screen.findByRole('dialog', { name: '全局快速跳转' });
    fireEvent.keyDown(within(paletteDialog).getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '全局快速跳转' })).not.toBeInTheDocument();

    // AddServerModal closes on Escape
    useWorkbenchStore.getState().setAddServerModalOpen(true);
    expect(await screen.findByRole('dialog', { name: /添加|SSH/i })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /添加|SSH/i })).not.toBeInTheDocument();
  });

  it('handles zero-server, connecting, and error tooltip states cleanly without multi-server noise', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    // Zero servers -> shows clean clickable "未连接服务器" status
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: [],
      activeServerId: '',
      selectedServerId: '',
      servers: {},
    });
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-conn-status')).toHaveTextContent('未连接服务器');
    });
    expect(screen.queryByTestId('statusbar-remote-badge')).not.toBeInTheDocument();

    // Single local server connecting -> amber conn-connecting + "连接中"
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: ['local'],
      activeServerId: 'local',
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
      expect(screen.getByTestId('statusbar-conn-status')).toHaveTextContent('连接中');
    });
    expect(screen.getByTestId('statusbar-conn-status').className).toContain('conn-connecting');
    expect(screen.queryByTestId('statusbar-remote-badge')).not.toBeInTheDocument();

    // Single remote server error -> shows remote badge + error tooltip on status
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: ['ssh-prod'],
      activeServerId: 'ssh-prod',
      selectedServerId: 'ssh-prod',
      servers: {
        'ssh-prod': {
          profile: {
            id: 'ssh-prod',
            name: 'prod-box',
            kind: 'ssh',
            ssh: { hostName: '10.0.0.9' },
            color: '#4f8cff',
          },
          connectionStatus: 'error',
          error: 'SSH handshake timeout',
          state: undefined,
        },
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-remote-badge')).toHaveTextContent('prod-box');
    });
    const connStatus = screen.getByTestId('statusbar-conn-status');
    expect(connStatus).toHaveTextContent('连接异常');
    expect(connStatus.className).toContain('conn-error');
    expect(connStatus).toHaveAttribute('title', 'SSH handshake timeout');
  });
});
