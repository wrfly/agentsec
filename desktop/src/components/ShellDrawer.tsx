import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ChevronDown,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  Server,
  TerminalSquare,
  X,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import { isSafeExternalHttpUrl } from '../utils/url';
import {
  getDaemonClient,
  useWorkbenchStore,
  type ShellTabItem,
} from '../store/workbenchStore';

const SHELL_HEIGHT_STORAGE_KEY = 'agentsec.desktop.shell_height';
const DEFAULT_SHELL_HEIGHT = 280;
const MIN_SHELL_HEIGHT = 160;
const MAX_SHELL_HEIGHT = 720;

const SHELL_XTERM_THEME = {
  background: '#0a0c10',
  foreground: '#e6ebf5',
  cursor: '#4f8cff',
  cursorAccent: '#0a0c10',
  selectionBackground: 'rgba(79, 140, 255, 0.34)',
  black: '#1a1f2e',
  red: '#f87171',
  green: '#4ade80',
  yellow: '#facc15',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#e6ebf5',
  brightBlack: '#64748b',
  brightRed: '#fca5a5',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#ffffff',
};

function readInitialShellHeight(): number {
  try {
    const raw = localStorage.getItem(SHELL_HEIGHT_STORAGE_KEY);
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed >= MIN_SHELL_HEIGHT) {
        return Math.min(MAX_SHELL_HEIGHT, parsed);
      }
    }
  } catch {
    // ignore
  }
  return DEFAULT_SHELL_HEIGHT;
}

function clampShellHeight(h: number): number {
  const winCap =
    typeof window !== 'undefined' && window.innerHeight > 300
      ? Math.max(
          MIN_SHELL_HEIGHT,
          Math.min(Math.floor(window.innerHeight * 0.72), window.innerHeight - 150),
        )
      : MAX_SHELL_HEIGHT;
  return Math.max(
    MIN_SHELL_HEIGHT,
    Math.min(Math.min(MAX_SHELL_HEIGHT, winCap), Math.round(h)),
  );
}

export function isShellToggleShortcut(e: {
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  code?: string;
  key?: string;
}): boolean {
  return (
    e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    (e.code === 'Backquote' || e.key === '`')
  );
}

interface ShellTabPaneProps {
  tab: ShellTabItem;
  isActive: boolean;
  drawerVisible: boolean;
  drawerHeight: number;
  maximized: boolean;
}

const ShellTabPane: React.FC<ShellTabPaneProps> = React.memo(({
  tab,
  isActive,
  drawerVisible,
  drawerHeight,
  maximized,
}) => {
  const { t } = useI18n();
  const markShellTabExited = useWorkbenchStore((s) => s.markShellTabExited);
  const closeShellTab = useWorkbenchStore((s) => s.closeShellTab);

  const mountRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const focusRef = useRef<(() => void) | null>(null);
  const syncBlinkRef = useRef<(() => void) | null>(null);
  const isVisibleRef = useRef<boolean>(drawerVisible && isActive);
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'disconnected'>(
    'connecting',
  );
  const [reconnectNonce, setReconnectNonce] = useState(0);

  isVisibleRef.current = drawerVisible && isActive;

  useEffect(() => {
    const container = mountRef.current;
    const client = getDaemonClient(tab.serverId);
    if (!container || !client || typeof client.openShellStream !== 'function') {
      return;
    }

    let cancelled = false;
    let cleanupFn: (() => void) | null = null;
    setConnState('connecting');

    void (async () => {
      const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/addon-web-links'),
      ]);

      if (cancelled || !mountRef.current) return;

      const isDocHidden =
        typeof document !== 'undefined' &&
        (document.visibilityState === 'hidden' || Boolean(document.hidden));

      const term = new Terminal({
        fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, monospace",
        fontSize: 12.5,
        lineHeight: 1.32,
        scrollback: 3000,
        cursorBlink: !isDocHidden && isVisibleRef.current,
        cursorStyle: 'block',
        allowProposedApi: true,
        theme: SHELL_XTERM_THEME,
      });

      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.loadAddon(
        new WebLinksAddon((_ev, uri) => {
          if (isSafeExternalHttpUrl(uri)) {
            void getDesktopBridge().openExternal(uri).catch(() => {});
          }
        }),
      );
      term.open(mountRef.current);

      const safeFit = () => {
        if (cancelled || !mountRef.current || !isVisibleRef.current) return;
        try {
          fitAddon.fit();
        } catch {
          // hidden container / jsdom guard
        }
      };

      const safeFocus = () => {
        if (cancelled || !isVisibleRef.current) return;
        try {
          term.focus();
        } catch {
          // jsdom guard
        }
      };

      fitRef.current = safeFit;
      focusRef.current = safeFocus;
      safeFit();

      const cols = term.cols || 120;
      const rows = term.rows || 24;
      const stream = client.openShellStream!(tab.id, cols, rows, {
        replay: true,
      });

      if (typeof term.attachCustomKeyEventHandler === 'function') {
        term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
          // Let global Ctrl+` toggle shortcut pass through without sending NUL to shell
          if (isShellToggleShortcut(ev)) {
            return false;
          }
          if (
            ev.type === 'keydown' &&
            ev.ctrlKey &&
            ev.shiftKey &&
            !ev.altKey &&
            !ev.metaKey
          ) {
            const k = ev.key.toLowerCase();
            if (k === 'c') {
              const sel =
                typeof term.getSelection === 'function' ? term.getSelection() : '';
              if (sel && navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(sel).catch(() => {});
                ev.preventDefault();
                return false;
              }
            } else if (k === 'v') {
              if (navigator.clipboard?.readText) {
                ev.preventDefault();
                void navigator.clipboard
                  .readText()
                  .then((text) => {
                    if (text && !cancelled) {
                      stream.sendInput(text);
                    }
                  })
                  .catch(() => {});
                return false;
              }
            }
          }
          return true;
        });
      }

      const offOpen = stream.onOpen
        ? stream.onOpen(() => {
            if (!cancelled) {
              setConnState('connected');
              safeFit();
              safeFocus();
            }
          })
        : () => {};

      const offOut = stream.onOutput((chunk) => {
        if (cancelled) return;
        setConnState('connected');
        term.write(chunk);
      });

      const offClose = stream.onClose(() => {
        if (!cancelled) {
          setConnState('disconnected');
        }
      });

      const offExit = stream.onExit
        ? stream.onExit((exitCode) => {
            if (!cancelled) {
              markShellTabExited(tab.id, exitCode);
            }
          })
        : () => {};

      const dataDisposable = term.onData((data) => {
        stream.sendInput(data);
      });

      const resizeDisposable = term.onResize(({ cols: c, rows: r }) => {
        stream.sendResize(c, r);
      });

      const rafId =
        typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(() => {
              safeFit();
              safeFocus();
            })
          : 0;
      const settleTimer = setTimeout(() => {
        safeFit();
        safeFocus();
      }, 50);

      let resizeObserver: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          safeFit();
        });
        resizeObserver.observe(mountRef.current);
      }

      const onWindowResize = () => safeFit();
      window.addEventListener('resize', onWindowResize);

      let windowFocused = true;
      const syncCursorBlink = () => {
        if (cancelled || !term.options) return;
        const docHidden =
          typeof document !== 'undefined' &&
          (document.visibilityState === 'hidden' || Boolean(document.hidden));
        term.options.cursorBlink = !docHidden && windowFocused && isVisibleRef.current;
      };
      const onWindowBlur = () => {
        windowFocused = false;
        syncCursorBlink();
      };
      const onWindowFocus = () => {
        windowFocused = true;
        syncCursorBlink();
      };
      syncBlinkRef.current = syncCursorBlink;
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', syncCursorBlink);
      }
      window.addEventListener('blur', onWindowBlur);
      window.addEventListener('focus', onWindowFocus);

      cleanupFn = () => {
        fitRef.current = null;
        focusRef.current = null;
        syncBlinkRef.current = null;
        if (rafId && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        }
        clearTimeout(settleTimer);
        window.removeEventListener('resize', onWindowResize);
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('focus', onWindowFocus);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', syncCursorBlink);
        }
        resizeObserver?.disconnect();
        offOpen();
        offOut();
        offClose();
        offExit();
        dataDisposable.dispose();
        resizeDisposable.dispose();
        stream.close();
        term.dispose();
      };
    })();

    return () => {
      cancelled = true;
      cleanupFn?.();
    };
  }, [tab.id, tab.serverId, reconnectNonce, markShellTabExited]);

  // Refit, focus & sync cursorBlink whenever drawer visibility, active tab, or size changes
  useEffect(() => {
    syncBlinkRef.current?.();
    if (!drawerVisible || !isActive) return;
    fitRef.current?.();
    focusRef.current?.();
    const rafId =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
            fitRef.current?.();
            focusRef.current?.();
          })
        : 0;
    const timer = setTimeout(() => {
      fitRef.current?.();
      focusRef.current?.();
    }, 45);
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      clearTimeout(timer);
    };
  }, [drawerVisible, isActive, drawerHeight, maximized]);

  return (
    <div
      className={`shell-pane ${isActive ? 'active' : 'inactive'}`}
      data-testid={`shell-pane-${tab.id}`}
      aria-hidden={!isActive}
      style={{ display: isActive ? 'flex' : 'none' }}
    >
      {(!tab.alive || connState === 'disconnected') && (
        <div className="shell-pane-banner" data-testid={`shell-banner-${tab.id}`}>
          {!tab.alive ? (
            <>
              <span className="mono">
                {t('shell.exitedBanner', {
                  code: tab.exitCode !== null ? String(tab.exitCode) : '?',
                })}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ color: '#e6ebf5' }}
                onClick={() => void closeShellTab(tab.id)}
              >
                <X size={12} />
                <span>{t('common.close')}</span>
              </button>
            </>
          ) : (
            <>
              <span className="mono">{t('shell.disconnectedBanner')}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ color: '#e6ebf5' }}
                onClick={() => setReconnectNonce((n) => n + 1)}
              >
                <RefreshCw size={12} />
                <span>{t('terminal.reconnect')}</span>
              </button>
            </>
          )}
        </div>
      )}
      <div
        ref={mountRef}
        className="shell-mount"
        onMouseDown={() => focusRef.current?.()}
      />
    </div>
  );
});
ShellTabPane.displayName = 'ShellTabPane';

export const ShellDrawer: React.FC = () => {
  const { t } = useI18n();
  const {
    shellDrawerOpen,
    shellDrawerMaximized,
    shellTabs,
    activeShellTabId,
    creatingShell,
    setShellDrawerOpen,
    toggleShellDrawerMaximized,
    createShellTab,
    selectShellTab,
    closeShellTab,
  } = useWorkbenchStore(
    useShallow((s) => ({
      shellDrawerOpen: s.shellDrawerOpen,
      shellDrawerMaximized: s.shellDrawerMaximized,
      shellTabs: s.shellTabs,
      activeShellTabId: s.activeShellTabId,
      creatingShell: s.creatingShell,
      setShellDrawerOpen: s.setShellDrawerOpen,
      toggleShellDrawerMaximized: s.toggleShellDrawerMaximized,
      createShellTab: s.createShellTab,
      selectShellTab: s.selectShellTab,
      closeShellTab: s.closeShellTab,
    })),
  );

  const [drawerHeight, setDrawerHeight] = useState<number>(readInitialShellHeight);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const handleResizeMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (shellDrawerMaximized) return;
      e.preventDefault();
      dragCleanupRef.current?.();
      const startY = e.clientY;
      const startH = drawerHeight;

      const onMouseMove = (ev: MouseEvent) => {
        const nextH = clampShellHeight(startH + (startY - ev.clientY));
        setDrawerHeight(nextH);
        try {
          localStorage.setItem(SHELL_HEIGHT_STORAGE_KEY, String(nextH));
        } catch {
          // ignore
        }
      };

      const cleanupDrag = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        if (dragCleanupRef.current === cleanupDrag) {
          dragCleanupRef.current = null;
        }
      };

      const onMouseUp = () => {
        cleanupDrag();
      };

      dragCleanupRef.current = cleanupDrag;
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [drawerHeight, shellDrawerMaximized],
  );

  // Stay mounted whenever there are open tabs OR drawer is open so hiding preserves live PTY + xterm.
  if (!shellDrawerOpen && shellTabs.length === 0) {
    return null;
  }

  const resolvedActiveId =
    activeShellTabId && shellTabs.some((tab) => tab.id === activeShellTabId)
      ? activeShellTabId
      : (shellTabs[0]?.id ?? null);

  return (
    <section
      className={`shell-drawer ${shellDrawerMaximized ? 'maximized' : ''} ${
        shellDrawerOpen ? '' : 'is-hidden'
      }`}
      data-testid="shell-drawer"
      aria-label={t('shell.ariaLabel')}
      aria-hidden={!shellDrawerOpen}
      style={
        shellDrawerOpen
          ? shellDrawerMaximized
            ? undefined
            : { height: `${drawerHeight}px` }
          : { display: 'none' }
      }
    >
      {!shellDrawerMaximized && (
        <div
          className="shell-resize-handle"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('shell.resizeAria')}
          title={t('shell.resizeTitle')}
          onMouseDown={handleResizeMouseDown}
        />
      )}

      <div className="shell-header">
        <div
          className="shell-tabs"
          role="tablist"
          aria-label={t('shell.tabsAria')}
        >
          {shellTabs.map((tab) => {
            const isActive = tab.id === resolvedActiveId;
            const tabTooltip = tab.remote
              ? `${tab.host}${tab.cwd ? ` · ${tab.cwd}` : ''}`
              : tab.cwd || tab.title;
            return (
              <div
                key={tab.id}
                role="tab"
                tabIndex={isActive ? 0 : -1}
                aria-selected={isActive}
                className={`shell-tab ${isActive ? 'active' : ''} ${
                  tab.alive ? 'alive' : 'exited'
                }`}
                data-testid={`shell-tab-${tab.id}`}
                title={tabTooltip}
                onClick={() => selectShellTab(tab.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    selectShellTab(tab.id);
                  }
                }}
              >
                <span
                  className={`shell-tab-dot ${tab.alive ? 'alive' : 'exited'}`}
                  aria-hidden="true"
                />
                {tab.remote ? (
                  <Server size={12} className="shell-tab-icon remote" aria-hidden="true" />
                ) : (
                  <TerminalSquare size={12} className="shell-tab-icon" aria-hidden="true" />
                )}
                <span className="shell-tab-label mono">{tab.title}</span>
                <button
                  type="button"
                  className="shell-tab-close"
                  data-testid={`shell-tab-close-${tab.id}`}
                  aria-label={t('shell.closeTabAria', { title: tab.title })}
                  title={t('shell.closeTabTitle')}
                  onClick={(e) => {
                    e.stopPropagation();
                    void closeShellTab(tab.id);
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            className="shell-new-tab-btn"
            data-testid="shell-new-tab-btn"
            disabled={creatingShell}
            aria-label={t('shell.newTabAria')}
            title={t('shell.newTabTitle')}
            onClick={() => void createShellTab()}
          >
            <Plus size={13} />
          </button>
        </div>

        <div className="shell-header-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm shell-action-btn"
            data-testid="shell-maximize-btn"
            aria-label={
              shellDrawerMaximized ? t('shell.restoreAria') : t('shell.maximizeAria')
            }
            title={
              shellDrawerMaximized ? t('shell.restoreTitle') : t('shell.maximizeTitle')
            }
            onClick={toggleShellDrawerMaximized}
          >
            {shellDrawerMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm shell-action-btn"
            data-testid="shell-hide-btn"
            aria-label={t('shell.hideAria')}
            title={t('shell.hideTitle')}
            onClick={() => setShellDrawerOpen(false)}
          >
            <ChevronDown size={14} />
          </button>
        </div>
      </div>

      <div className="shell-body">
        {shellTabs.length === 0 ? (
          <div className="shell-empty-state" data-testid="shell-empty-state">
            {creatingShell ? (
              <span className="mono">{t('shell.starting')}</span>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void createShellTab()}
              >
                <Plus size={13} />
                <span>{t('shell.createFirst')}</span>
              </button>
            )}
          </div>
        ) : (
          shellTabs.map((tab) => (
            <ShellTabPane
              key={tab.id}
              tab={tab}
              isActive={tab.id === resolvedActiveId}
              drawerVisible={shellDrawerOpen}
              drawerHeight={drawerHeight}
              maximized={shellDrawerMaximized}
            />
          ))
        )}
      </div>
    </section>
  );
};
