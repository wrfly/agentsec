import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  buildMainWindowOptions,
  toggleWindowMaximize,
  type ControllableWindow,
} from '../electron/windowControls';
import { App } from '../src/App';
import { useReviewStore } from '../src/review/reviewStore';
import type { DesktopBridge } from '../src/types/protocol';

interface MockBridgeHandles {
  bridge: DesktopBridge;
  minimizeWindow: ReturnType<typeof vi.fn>;
  toggleMaximizeWindow: ReturnType<typeof vi.fn>;
  closeWindow: ReturnType<typeof vi.fn>;
  isWindowMaximized: ReturnType<typeof vi.fn>;
  emitMaximizedChange: (maximized: boolean) => void;
}

function installElectronBridgeMock(
  platform: 'linux' | 'darwin' | 'win32' = 'linux',
  options?: {
    initialMaximized?: boolean;
    syncPlatform?: boolean;
    hangGetAppInfo?: boolean;
  },
): MockBridgeHandles {
  let currentMaximized = options?.initialMaximized ?? false;
  const listeners = new Set<(maximized: boolean) => void>();

  const minimizeWindow = vi.fn().mockResolvedValue({ ok: true });
  const toggleMaximizeWindow = vi.fn().mockImplementation(async () => {
    currentMaximized = !currentMaximized;
    return { maximized: currentMaximized };
  });
  const closeWindow = vi.fn().mockResolvedValue({ ok: true });
  const isWindowMaximized = vi.fn().mockImplementation(async () => currentMaximized);

  const getAppInfo = options?.hangGetAppInfo
    ? vi.fn(() => new Promise<{ platform: string; version: string; electronVersion: string }>(() => {}))
    : vi.fn().mockResolvedValue({
        platform,
        version: '0.1.0',
        electronVersion: '43.10.1',
      });

  const bridge: DesktopBridge = {
    isElectron: true,
    ...(options?.syncPlatform === false ? {} : { platform }),
    getAppInfo,
    listServers: vi.fn().mockResolvedValue([]),
    saveServer: vi.fn().mockResolvedValue([]),
    removeServer: vi.fn().mockResolvedValue([]),
    detectLocalDaemon: vi.fn().mockResolvedValue({
      found: false,
      url: 'http://127.0.0.1:17830',
      port: 17830,
      token: '',
    }),
    importSshConfig: vi.fn().mockResolvedValue([]),
    connectServer: vi.fn().mockResolvedValue({
      serverId: 'demo',
      connected: false,
      localUrl: '',
      wsBaseUrl: '',
      token: '',
    }),
    disconnectServer: vi.fn().mockResolvedValue({ ok: true }),
    readClipboardImage: vi.fn().mockResolvedValue(null),
    writeClipboardText: vi.fn().mockResolvedValue({ ok: true }),
    pickFiles: vi.fn().mockResolvedValue([]),
    showNotification: vi.fn().mockResolvedValue({ ok: true }),
    openExternal: vi.fn().mockResolvedValue({ ok: true }),
    onNavigate: vi.fn(() => () => {}),
    minimizeWindow,
    toggleMaximizeWindow,
    closeWindow,
    isWindowMaximized,
    onWindowMaximizedChange: vi.fn((listener: (maximized: boolean) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };

  window.desktopBridge = bridge;

  return {
    bridge,
    minimizeWindow,
    toggleMaximizeWindow,
    closeWindow,
    isWindowMaximized,
    emitMaximizedChange(maximized: boolean) {
      currentMaximized = maximized;
      for (const listener of listeners) {
        listener(maximized);
      }
    },
  };
}

function createFakeBrowserWindow(initial?: {
  maximized?: boolean;
  maximizable?: boolean;
  fullScreen?: boolean;
  destroyed?: boolean;
}): ControllableWindow & {
  maximize: ReturnType<typeof vi.fn>;
  unmaximize: ReturnType<typeof vi.fn>;
  setFullScreen: ReturnType<typeof vi.fn>;
  state: {
    maximized: boolean;
    maximizable: boolean;
    fullScreen: boolean;
    destroyed: boolean;
  };
} {
  const state = {
    maximized: initial?.maximized ?? false,
    maximizable: initial?.maximizable ?? true,
    fullScreen: initial?.fullScreen ?? false,
    destroyed: initial?.destroyed ?? false,
  };

  const maximize = vi.fn(() => {
    state.maximized = true;
  });
  const unmaximize = vi.fn(() => {
    state.maximized = false;
  });
  const setFullScreen = vi.fn((flag: boolean) => {
    state.fullScreen = flag;
  });

  return {
    state,
    isDestroyed: () => state.destroyed,
    isMaximizable: () => state.maximizable,
    isMaximized: () => state.maximized,
    isFullScreen: () => state.fullScreen,
    maximize,
    unmaximize,
    setFullScreen,
  };
}

describe('Electron windowControls, Electron 43+ Wayland CSD & frameless config', () => {
  it('uses explicit frame:false on Linux/Windows and titleBarStyle:hidden + trafficLightPosition on macOS', () => {
    const linuxOpts = buildMainWindowOptions('linux', '/app/preload.cjs');
    expect(linuxOpts.frame).toBe(false);
    expect(linuxOpts.titleBarStyle).toBeUndefined();
    expect(linuxOpts.trafficLightPosition).toBeUndefined();
    expect(linuxOpts.resizable).toBe(true);
    expect(linuxOpts.maximizable).toBe(true);
    expect(linuxOpts.minimizable).toBe(true);
    expect(linuxOpts.hasShadow).toBe(true);
    expect(linuxOpts.roundedCorners).toBe(true);
    expect(linuxOpts.autoHideMenuBar).toBe(true);
    expect(linuxOpts.maxWidth).toBeUndefined();
    expect(linuxOpts.maxHeight).toBeUndefined();

    const winOpts = buildMainWindowOptions('win32', '/app/preload.cjs');
    expect(winOpts.frame).toBe(false);
    expect(winOpts.titleBarStyle).toBeUndefined();
    expect(winOpts.resizable).toBe(true);
    expect(winOpts.maximizable).toBe(true);

    const macOpts = buildMainWindowOptions('darwin', '/app/preload.cjs');
    expect(macOpts.frame).toBeUndefined();
    expect(macOpts.titleBarStyle).toBe('hidden');
    expect(macOpts.trafficLightPosition).toEqual({ x: 12, y: 10 });
    expect(macOpts.resizable).toBe(true);
    expect(macOpts.maximizable).toBe(true);
  });

  it('pins Electron >= 43 in desktop/package.json for Chromium 146+ Wayland drag-threshold fix & frameless CSD shadows', () => {
    const pkgPath = path.resolve(__dirname, '../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      devDependencies?: Record<string, string>;
    };
    const electronRange = pkg.devDependencies?.electron ?? '';
    const match = electronRange.match(/(\d+)\./);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(43);
  });

  it('enforces explicit CSS app-region split between no-drag interactive/dblclick zones and pure drag grip', () => {
    const cssPath = path.resolve(__dirname, '../src/styles/theme.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    const getRuleBody = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      return m ? m[1] : '';
    };

    expect(getRuleBody('.window-titlebar-brand')).toContain('-webkit-app-region: no-drag');
    expect(getRuleBody('.window-titlebar-drag')).toContain('-webkit-app-region: drag');
    expect(getRuleBody('.window-titlebar-right')).toContain('-webkit-app-region: no-drag');
    expect(getRuleBody('.window-titlebar-more-btn')).toContain('-webkit-app-region: no-drag');
    expect(getRuleBody('.window-titlebar-controls')).toContain('-webkit-app-region: no-drag');
    const morePopoverRule = getRuleBody('.chrome-more-popover');
    expect(morePopoverRule).toContain('right: 0');
    expect(morePopoverRule).toContain('z-index: 140');
    expect(morePopoverRule).toContain('overflow-y: auto');
    expect(morePopoverRule).toContain('-webkit-app-region: no-drag');
    expect(getRuleBody('.topbar')).toContain('-webkit-app-region: no-drag');
  });

  it('toggles maximize/unmaximize and handles destroyed, non-maximizable, and fullscreen windows safely', () => {
    const win = createFakeBrowserWindow({ maximized: false });
    expect(toggleWindowMaximize(win)).toEqual({ maximized: true });
    expect(win.maximize).toHaveBeenCalledTimes(1);

    expect(toggleWindowMaximize(win)).toEqual({ maximized: false });
    expect(win.unmaximize).toHaveBeenCalledTimes(1);

    expect(toggleWindowMaximize(null)).toEqual({ maximized: false });

    const destroyedWin = createFakeBrowserWindow({ destroyed: true });
    expect(toggleWindowMaximize(destroyedWin)).toEqual({ maximized: false });
    expect(destroyedWin.maximize).not.toHaveBeenCalled();

    const lockedWin = createFakeBrowserWindow({ maximizable: false, maximized: false });
    expect(toggleWindowMaximize(lockedWin)).toEqual({ maximized: false });
    expect(lockedWin.maximize).not.toHaveBeenCalled();

    const fsWin = createFakeBrowserWindow({ fullScreen: true, maximized: false });
    expect(toggleWindowMaximize(fsWin)).toEqual({ maximized: false });
    expect(fsWin.setFullScreen).toHaveBeenCalledWith(false);
  });
});

describe('Titlebar & Topbar double-click maximize and Electron window controls', () => {
  beforeEach(() => {
    localStorage.clear();
    useReviewStore.getState().resetAll();
    delete window.desktopBridge;
  });

  afterEach(() => {
    delete window.desktopBridge;
  });

  it('triggers toggleMaximize on topbar blank area double-click and ignores child interactive buttons/tabs', async () => {
    const mock = installElectronBridgeMock('linux');

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const topbar = document.querySelector('header.topbar') as HTMLElement;
    expect(topbar).not.toBeNull();

    // Double-click blank area of topbar -> toggles maximize
    fireEvent.doubleClick(topbar, { button: 0 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(1);

    // Double-click right-side container blank space -> toggles maximize again (restore)
    const topbarRight = topbar.querySelector('.topbar-right') as HTMLElement;
    fireEvent.doubleClick(topbarRight, { button: 0 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(2);

    // Right-button double-click on topbar -> must NOT trigger
    fireEvent.doubleClick(topbar, { button: 2 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(2);

    // Double-clicking interactive children inside topbar must NOT trigger maximize
    const topbarScope = within(topbar);
    const termBtn = topbarScope.getByRole('button', { name: '切换终端面板' });
    fireEvent.doubleClick(termBtn, { button: 0 });

    // In Electron mode, "⋮" menu lives in WindowTitleBar (far right of window), NOT in MainWorkspace topbar
    expect(topbarScope.queryByRole('button', { name: '更多与设置' })).not.toBeInTheDocument();
    const titlebar = screen.getByTestId('window-titlebar');
    const moreBtn = within(titlebar).getByRole('button', { name: '更多与设置' });
    fireEvent.doubleClick(moreBtn, { button: 0 });

    const diffTab = topbarScope.getByRole('tab', { name: /Diff/ });
    fireEvent.doubleClick(diffTab, { button: 0 });

    const crumbBtn = topbar.querySelector('button.crumb-btn') as HTMLElement;
    expect(crumbBtn).not.toBeNull();
    fireEvent.doubleClick(crumbBtn, { button: 0 });

    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(2);
  });

  it('triggers IPC maximize on non-drag brand region, keeps drag grip free of dead React dblclick, and syncs live state', async () => {
    const mock = installElectronBridgeMock('linux');

    render(<App />);
    const titlebar = await screen.findByTestId('window-titlebar');
    const brandZone = screen.getByTestId('window-titlebar-brand');
    const dragGrip = screen.getByTestId('window-titlebar-drag');

    // Standalone Settings gear button must NOT exist in the window titlebar (lives in BottomStatusBar),
    // while Chrome-style "⋮" menu button sits at the far right of WindowTitleBar immediately left of "- □ ×".
    expect(within(titlebar).queryByRole('button', { name: '设置' })).not.toBeInTheDocument();
    const titlebarMoreBtn = within(titlebar).getByRole('button', { name: '更多与设置' });
    expect(screen.getAllByRole('button', { name: '更多与设置' })).toHaveLength(1);
    const titlebarControls = titlebar.querySelector('.window-titlebar-controls') as HTMLElement;
    expect(
      titlebarMoreBtn.compareDocumentPosition(titlebarControls) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Clicking "⋮" in WindowTitleBar opens the right-aligned menu and stays anchored whether right inspector is open or collapsed
    fireEvent.click(titlebarMoreBtn);
    expect(screen.getByRole('menu', { name: '更多操作与设置菜单' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: '更多操作与设置菜单' })).not.toBeInTheDocument();

    // Architectural invariant: pure `-webkit-app-region: drag` grip has NO dead React onDoubleClick
    // (Chromium 150 handles HTCAPTION double-click natively; jsdom must not rely on drag dblclick).
    expect(dragGrip.children.length).toBe(0);
    fireEvent.doubleClick(dragGrip, { button: 0 });
    expect(mock.toggleMaximizeWindow).not.toHaveBeenCalled();

    // Non-drag brand/session title zone reliably triggers DOM dblclick -> IPC toggleMaximize
    fireEvent.doubleClick(brandZone, { button: 0 });
    await waitFor(() => {
      expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '还原窗口' })).toBeInTheDocument();
    });

    // Double-clicking child title text inside brand zone also toggles maximize
    const titleText = within(brandZone).getByText('AgentSec Workbench');
    fireEvent.doubleClick(titleText, { button: 0 });
    await waitFor(() => {
      expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '最大化窗口' })).toBeInTheDocument();
    });

    const minBtn = screen.getByRole('button', { name: '最小化窗口' });
    const maxBtn = screen.getByRole('button', { name: '最大化窗口' });
    const closeBtn = screen.getByRole('button', { name: '关闭窗口' });

    // Double-clicking minimize/close buttons must NOT invoke toggleMaximizeWindow
    fireEvent.doubleClick(minBtn, { button: 0 });
    fireEvent.doubleClick(closeBtn, { button: 0 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(2);

    // Clicking minimize / maximize-restore / close buttons invokes matching IPCs
    fireEvent.click(minBtn);
    expect(mock.minimizeWindow).toHaveBeenCalledTimes(1);

    fireEvent.click(maxBtn);
    await waitFor(() => {
      expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(3);
    });

    fireEvent.click(closeBtn);
    expect(mock.closeWindow).toHaveBeenCalledTimes(1);

    // Push event from Electron main process updates UI state live
    act(() => {
      mock.emitMaximizedChange(true);
    });
    expect(screen.getByRole('button', { name: '还原窗口' })).toBeInTheDocument();
    expect(titlebar.className).toContain('is-maximized');

    act(() => {
      mock.emitMaximizedChange(false);
    });
    expect(screen.getByRole('button', { name: '最大化窗口' })).toBeInTheDocument();
    expect(titlebar.className).not.toContain('is-maximized');
  });

  it('hides right-side window controls synchronously on macOS first render without waiting for async getAppInfo', async () => {
    const mock = installElectronBridgeMock('darwin', {
      syncPlatform: true,
      hangGetAppInfo: true,
    });

    render(<App />);
    // Assert synchronously on initial paint (before any async effects resolve)
    const titlebar = screen.getByTestId('window-titlebar');
    expect(titlebar.className).toContain('platform-darwin');
    expect(screen.queryByRole('button', { name: '最小化窗口' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '最大化窗口' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '关闭窗口' })).not.toBeInTheDocument();
    // "⋮" menu button remains accessible at the far right of WindowTitleBar on macOS
    expect(within(titlebar).getByRole('button', { name: '更多与设置' })).toBeInTheDocument();

    // Non-drag brand area still toggles maximize via IPC on macOS
    fireEvent.doubleClick(screen.getByTestId('window-titlebar-brand'), { button: 0 });
    await waitFor(() => {
      expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(1);
    });

    // Drag grip does not rely on React dblclick
    fireEvent.doubleClick(screen.getByTestId('window-titlebar-drag'), { button: 0 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(1);

    // Let App bootstrap settle cleanly without React act() warnings
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });
  });

  it('does not render Electron window titlebar in pure browser mode and keeps "⋮" menu at far right of window', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });
    expect(screen.queryByTestId('window-titlebar')).not.toBeInTheDocument();

    // When RightInspector is open in Web mode, "⋮" sits at the top-right of RightInspector (far right of window)
    const rightInspector = screen.getByLabelText('秘书与下钻工作台');
    const topbar = document.querySelector('header.topbar') as HTMLElement;
    expect(screen.getAllByRole('button', { name: '更多与设置' })).toHaveLength(1);
    expect(within(rightInspector).getByRole('button', { name: '更多与设置' })).toBeInTheDocument();
    expect(within(topbar).queryByRole('button', { name: '更多与设置' })).not.toBeInTheDocument();

    // When RightInspector is collapsed in Web mode, "⋮" moves to the far right of MainWorkspace topbar
    expect(within(topbar).queryByRole('button', { name: /右侧信息栏/ })).not.toBeInTheDocument();
    fireEvent.click(within(rightInspector).getByRole('button', { name: '收起右侧信息栏' }));
    expect(screen.queryByLabelText('秘书与下钻工作台')).not.toBeInTheDocument();
    expect(within(topbar).getByRole('button', { name: '展开右侧信息栏' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '更多与设置' })).toHaveLength(1);
    expect(within(topbar).getByRole('button', { name: '更多与设置' })).toBeInTheDocument();
  });
});
