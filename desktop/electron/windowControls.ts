import type { BrowserWindowConstructorOptions } from 'electron';
import type { WindowMaximizeOptions, WindowStateResult } from './types';

export const DEFAULT_WINDOW_WIDTH = 1480;
export const DEFAULT_WINDOW_HEIGHT = 920;
export const MIN_WINDOW_WIDTH = 1024;
export const MIN_WINDOW_HEIGHT = 680;
export const LINUX_WAYLAND_FEATURES = [
  'UseOzonePlatform',
  'WaylandWindowDecorations',
] as const;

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
 * Merges required Chromium feature flags into an existing comma-separated
 * `--enable-features` value without duplicates or clobbering user flags.
 */
export function appendFeatureFlags(
  existing: string | undefined,
  required: readonly string[],
): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const part of (existing ?? '').split(',')) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      merged.push(trimmed);
    }
  }
  for (const flag of required) {
    const trimmed = flag.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      merged.push(trimmed);
    }
  }
  return merged.join(',');
}

/**
 * Builds cross-platform BrowserWindow options that guarantee smooth resize,
 * maximize/restore, Wayland CSD border/shadow compatibility, and a clean
 * integrated title bar on Linux (Wayland & X11), macOS, and Windows.
 */
export function buildMainWindowOptions(
  platform: NodeJS.Platform,
  preloadPath: string,
): BrowserWindowConstructorOptions {
  return {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    resizable: true,
    maximizable: true,
    minimizable: true,
    hasShadow: true,
    autoHideMenuBar: true,
    title: 'AgentSec Workbench',
    backgroundColor: '#0c0e13',
    titleBarStyle: 'hidden',
    ...(platform === 'darwin'
      ? { trafficLightPosition: { x: 12, y: 10 } }
      : {}),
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
 * Coordinates programmatic maximize/unmaximize toggles with native WM events.
 * On platforms where both native HTCAPTION and DOM `dblclick` might fire in
 * quick succession, guards against an immediate double-toggle while always
 * honoring explicit button clicks.
 */
export class WindowMaximizeController {
  private readonly externalChangeTimestamps = new WeakMap<ControllableWindow, number>();
  private readonly lastIpcToggleTimestamps = new WeakMap<ControllableWindow, number>();
  private readonly inIpcToggle = new WeakSet<ControllableWindow>();
  private readonly now: () => number;
  private readonly dblclickGuardMs: number;

  constructor(options?: { now?: () => number; dblclickGuardMs?: number }) {
    this.now = options?.now ?? (() => Date.now());
    this.dblclickGuardMs = options?.dblclickGuardMs ?? 220;
  }

  /**
   * Call from BrowserWindow `maximize` / `unmaximize` listeners.
   */
  recordNativeStateChange(win: ControllableWindow): void {
    if (this.inIpcToggle.has(win)) return;
    const lastIpc = this.lastIpcToggleTimestamps.get(win);
    if (lastIpc !== undefined && this.now() - lastIpc <= this.dblclickGuardMs) {
      return;
    }
    this.externalChangeTimestamps.set(win, this.now());
  }

  toggle(
    win: ControllableWindow | null | undefined,
    options?: WindowMaximizeOptions,
  ): WindowStateResult {
    if (!win || win.isDestroyed()) {
      return { maximized: false };
    }
    if (!win.isMaximizable()) {
      return { maximized: win.isMaximized() };
    }

    if (options?.source === 'dblclick') {
      const lastExternal = this.externalChangeTimestamps.get(win);
      if (
        lastExternal !== undefined &&
        this.now() - lastExternal <= this.dblclickGuardMs
      ) {
        return { maximized: win.isMaximized() };
      }
    }

    this.inIpcToggle.add(win);
    this.lastIpcToggleTimestamps.set(win, this.now());
    try {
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
    } finally {
      this.inIpcToggle.delete(win);
    }
  }
}
