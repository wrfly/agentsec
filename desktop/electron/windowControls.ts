import type { BrowserWindowConstructorOptions } from 'electron';
import type { WindowStateResult } from './types';

export const DEFAULT_WINDOW_WIDTH = 1480;
export const DEFAULT_WINDOW_HEIGHT = 920;
export const MIN_WINDOW_WIDTH = 1024;
export const MIN_WINDOW_HEIGHT = 680;

export interface ControllableWindow {
  isDestroyed(): boolean;
  isMaximizable(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  maximize(): void;
  unmaximize(): void;
  setFullScreen(flag: boolean): void;
}

/**
 * Builds cross-platform BrowserWindow options:
 * - macOS (`darwin`): `titleBarStyle: 'hidden'` + `trafficLightPosition` keeps native traffic lights.
 * - Linux & Windows: explicit `frame: false` with `hasShadow: true` and `roundedCorners: true`.
 *   On Electron 43+ (Chromium 150+), Linux frameless windows render native Wayland CSD drop
 *   shadows, 4-corner rounded corners, and outer resize borders via `ElectronFrameViewLinux`,
 *   while Chromium's `WindowEventFilterLinux` defers `xdg_toplevel_move` until the drag threshold
 *   is crossed so native `HTCAPTION` double-click maximize works reliably on GNOME Wayland.
 */
export function buildMainWindowOptions(
  platform: NodeJS.Platform,
  preloadPath: string,
): BrowserWindowConstructorOptions {
  const frameOptions: Pick<
    BrowserWindowConstructorOptions,
    'frame' | 'titleBarStyle' | 'trafficLightPosition'
  > =
    platform === 'darwin'
      ? {
          titleBarStyle: 'hidden',
          trafficLightPosition: { x: 12, y: 10 },
        }
      : {
          frame: false,
        };

  return {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    resizable: true,
    maximizable: true,
    minimizable: true,
    hasShadow: true,
    roundedCorners: true,
    autoHideMenuBar: true,
    title: 'AgentSec Workbench',
    backgroundColor: '#0c0e13',
    ...frameOptions,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
}

/**
 * Toggles maximize/restore (or exits fullscreen) for the given BrowserWindow.
 * Invoked only by explicit non-drag UI controls (brand/title area, topbar blank
 * area, and the maximize/restore button) — never attached to `-webkit-app-region: drag`.
 */
export function toggleWindowMaximize(
  win: ControllableWindow | null | undefined,
): WindowStateResult {
  if (!win || win.isDestroyed()) {
    return { maximized: false };
  }
  if (!win.isMaximizable()) {
    return { maximized: win.isMaximized() };
  }
  if (win.isFullScreen()) {
    win.setFullScreen(false);
    return { maximized: win.isMaximized() };
  }
  if (win.isMaximized()) {
    win.unmaximize();
    return { maximized: false };
  }
  win.maximize();
  return { maximized: true };
}
