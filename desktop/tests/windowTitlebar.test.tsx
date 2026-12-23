import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  appendFeatureFlags,
  buildMainWindowOptions,
  LINUX_WAYLAND_FEATURES,
  WindowMaximizeController,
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
  initialMaximized = false,
): MockBridgeHandles {
  let currentMaximized = initialMaximized;
  const listeners = new Set<(maximized: boolean) => void>();

  const minimizeWindow = vi.fn().mockResolvedValue({ ok: true });
  const toggleMaximizeWindow = vi.fn().mockImplementation(async () => {
    currentMaximized = !currentMaximized;
    return { maximized: currentMaximized };
  });
  const closeWindow = vi.fn().mockResolvedValue({ ok: true });
  const isWindowMaximized = vi.fn().mockImplementation(async () => currentMaximized);

  const bridge: DesktopBridge = {
    isElectron: true,
    getAppInfo: vi.fn().mockResolvedValue({
      platform,
      version: '0.1.0',
      electronVersion: '34.2.0',
    }),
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

describe('Electron windowControls & Wayland titlebar configuration', () => {
  it('explicitly enables resizable, maximizable, minimizable, and hidden titlebar across Linux/macOS/Windows', () => {
    const linuxOpts = buildMainWindowOptions('linux', '/app/preload.cjs');
    expect(linuxOpts.resizable).toBe(true);
    expect(linuxOpts.maximizable).toBe(true);
    expect(linuxOpts.minimizable).toBe(true);
    expect(linuxOpts.hasShadow).toBe(true);
    expect(linuxOpts.autoHideMenuBar).toBe(true);
    expect(linuxOpts.titleBarStyle).toBe('hidden');
    expect(linuxOpts.maxWidth).toBeUndefined();
    expect(linuxOpts.maxHeight).toBeUndefined();
    expect(linuxOpts.trafficLightPosition).toBeUndefined();

    const winOpts = buildMainWindowOptions('win32', '/app/preload.cjs');
    expect(winOpts.resizable).toBe(true);
    expect(winOpts.maximizable).toBe(true);
    expect(winOpts.titleBarStyle).toBe('hidden');

    const macOpts = buildMainWindowOptions('darwin', '/app/preload.cjs');
    expect(macOpts.resizable).toBe(true);
    expect(macOpts.maximizable).toBe(true);
    expect(macOpts.titleBarStyle).toBe('hidden');
    expect(macOpts.trafficLightPosition).toEqual({ x: 12, y: 10 });
  });

  it('merges Wayland feature flags without duplicates or clobbering user flags', () => {
    expect(appendFeatureFlags('', LINUX_WAYLAND_FEATURES)).toBe(
      'UseOzonePlatform,WaylandWindowDecorations',
    );
    expect(
      appendFeatureFlags(
        'VaapiVideoDecoder,WaylandWindowDecorations',
        LINUX_WAYLAND_FEATURES,
      ),
    ).toBe('VaapiVideoDecoder,WaylandWindowDecorations,UseOzonePlatform');
  });

  it('toggles maximize/unmaximize cleanly and prevents native+DOM dblclick double-toggle race', () => {
    let clock = 1_000;
    const controller = new WindowMaximizeController({
      now: () => clock,
      dblclickGuardMs: 220,
    });
    const win = createFakeBrowserWindow({ maximized: false });

    // Normal toggle via dblclick: false -> true -> false
    expect(controller.toggle(win, { source: 'dblclick' })).toEqual({ maximized: true });
    expect(win.maximize).toHaveBeenCalledTimes(1);

    clock += 300;
    expect(controller.toggle(win, { source: 'dblclick' })).toEqual({ maximized: false });
    expect(win.unmaximize).toHaveBeenCalledTimes(1);

    // Simulate OS/WM natively maximizing on HTCAPTION double-click, followed 30ms later by DOM dblclick
    clock += 500;
    win.state.maximized = true;
    controller.recordNativeStateChange(win);
    clock += 30;
    expect(controller.toggle(win, { source: 'dblclick' })).toEqual({ maximized: true });
    // Should NOT undo the native maximize
    expect(win.unmaximize).toHaveBeenCalledTimes(1);

    // Explicit maximize/restore button click ALWAYS toggles immediately even within 30ms
    expect(controller.toggle(win, { source: 'button' })).toEqual({ maximized: false });
    expect(win.unmaximize).toHaveBeenCalledTimes(2);

    // Async Wayland compositor confirmation arriving 40ms after our own IPC toggle
    // should not block a subsequent quick dblclick restore
    clock += 500;
    expect(controller.toggle(win, { source: 'dblclick' })).toEqual({ maximized: true });
    clock += 40;
    controller.recordNativeStateChange(win);
    clock += 100;
    expect(controller.toggle(win, { source: 'dblclick' })).toEqual({ maximized: false });
    expect(win.unmaximize).toHaveBeenCalledTimes(3);
  });

  it('handles destroyed, non-maximizable, and fullscreen windows safely', () => {
    const controller = new WindowMaximizeController();

    const destroyedWin = createFakeBrowserWindow({ destroyed: true });
    expect(controller.toggle(destroyedWin)).toEqual({ maximized: false });
    expect(destroyedWin.maximize).not.toHaveBeenCalled();

    const lockedWin = createFakeBrowserWindow({ maximizable: false, maximized: false });
    expect(controller.toggle(lockedWin)).toEqual({ maximized: false });
    expect(lockedWin.maximize).not.toHaveBeenCalled();

    const fsWin = createFakeBrowserWindow({ fullScreen: true, maximized: false });
    expect(controller.toggle(fsWin)).toEqual({ maximized: false });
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
    const mock = installElectronBridgeMock('linux', false);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const topbar = document.querySelector('header.topbar') as HTMLElement;
    expect(topbar).not.toBeNull();

    // Double-click blank area of topbar -> toggles maximize
    fireEvent.doubleClick(topbar, { button: 0 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(1);
    expect(mock.toggleMaximizeWindow).toHaveBeenLastCalledWith({ source: 'dblclick' });

    // Double-click right-side container blank space -> toggles maximize again (restore)
    const topbarRight = topbar.querySelector('.topbar-right') as HTMLElement;
    fireEvent.doubleClick(topbarRight, { button: 0 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(2);

    // Right-button double-click on topbar -> must NOT trigger
    fireEvent.doubleClick(topbar, { button: 2 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(2);

    // Double-clicking interactive children inside topbar must NOT trigger maximize
    const topbarScope = within(topbar);
    const memoryBtn = topbarScope.getByRole('button', { name: /记忆与洞察/ });
    fireEvent.doubleClick(memoryBtn, { button: 0 });
    fireEvent.doubleClick(memoryBtn.querySelector('span')!, { button: 0 });

    const simBtn = topbarScope.getByRole('button', { name: /模拟演练/ });
    fireEvent.doubleClick(simBtn, { button: 0 });

    const diffTab = topbarScope.getByRole('tab', { name: /实时 Git Diff/ });
    fireEvent.doubleClick(diffTab, { button: 0 });

    const crumbBtn = topbar.querySelector('button.crumb-btn') as HTMLElement;
    expect(crumbBtn).not.toBeNull();
    fireEvent.doubleClick(crumbBtn, { button: 0 });

    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(2);
  });

  it('renders Linux/Windows window controls, handles double-click on titlebar drag area, and syncs live maximized state', async () => {
    const mock = installElectronBridgeMock('linux', false);

    render(<App />);
    const titlebar = await screen.findByTestId('window-titlebar');
    expect(titlebar).toBeInTheDocument();

    const minBtn = screen.getByRole('button', { name: '最小化窗口' });
    const maxBtn = screen.getByRole('button', { name: '最大化窗口' });
    const closeBtn = screen.getByRole('button', { name: '关闭窗口' });

    // Double-click titlebar drag area -> triggers dblclick maximize
    const dragRegion = titlebar.querySelector('.window-titlebar-drag') as HTMLElement;
    fireEvent.doubleClick(dragRegion, { button: 0 });
    await waitFor(() => {
      expect(mock.toggleMaximizeWindow).toHaveBeenCalledWith({ source: 'dblclick' });
    });

    // Maximize button label updates to 还原窗口
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '还原窗口' })).toBeInTheDocument();
    });

    // Double-clicking minimize/close buttons must NOT invoke toggleMaximizeWindow
    const callsBeforeCtrlDbl = mock.toggleMaximizeWindow.mock.calls.length;
    fireEvent.doubleClick(minBtn, { button: 0 });
    fireEvent.doubleClick(closeBtn, { button: 0 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledTimes(callsBeforeCtrlDbl);

    // Clicking minimize / maximize-restore / close buttons invokes matching IPCs
    fireEvent.click(minBtn);
    expect(mock.minimizeWindow).toHaveBeenCalledTimes(1);

    fireEvent.click(maxBtn);
    await waitFor(() => {
      expect(mock.toggleMaximizeWindow).toHaveBeenLastCalledWith({ source: 'button' });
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

  it('uses macOS traffic-light inset layout without duplicate right-side buttons on darwin', async () => {
    const mock = installElectronBridgeMock('darwin', false);

    render(<App />);
    const titlebar = await screen.findByTestId('window-titlebar');
    await waitFor(() => {
      expect(titlebar.className).toContain('platform-darwin');
    });

    expect(screen.queryByRole('button', { name: '最小化窗口' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '关闭窗口' })).not.toBeInTheDocument();

    // Double-clicking titlebar still toggles maximize safely
    fireEvent.doubleClick(titlebar.querySelector('.window-titlebar-drag')!, { button: 0 });
    expect(mock.toggleMaximizeWindow).toHaveBeenCalledWith({ source: 'dblclick' });
  });

  it('does not render Electron window titlebar in pure browser mode', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });
    expect(screen.queryByTestId('window-titlebar')).not.toBeInTheDocument();
  });
});
