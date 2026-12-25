import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Columns2,
  PanelBottom,
  RefreshCw,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import { isSafeExternalHttpUrl } from '../utils/url';
import {
  getDaemonClient,
  useWorkbenchStore,
  type TerminalMode,
} from '../store/workbenchStore';
import { isShellToggleShortcut } from './ShellDrawer';

const HEIGHT_STORAGE_KEY = 'agentsec.desktop.terminal_height';
const DEFAULT_DRAWER_HEIGHT = 320;
const MIN_DRAWER_HEIGHT = 180;
const MAX_DRAWER_HEIGHT = 720;

function readInitialDrawerHeight(): number {
  try {
    const raw = localStorage.getItem(HEIGHT_STORAGE_KEY);
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed >= MIN_DRAWER_HEIGHT) {
        return Math.min(MAX_DRAWER_HEIGHT, parsed);
      }
    }
  } catch {
    // ignore
  }
  return DEFAULT_DRAWER_HEIGHT;
}

function clampDrawerHeight(h: number): number {
  const winCap =
    typeof window !== 'undefined' && window.innerHeight > 300
      ? Math.max(
          MIN_DRAWER_HEIGHT,
          Math.min(Math.floor(window.innerHeight * 0.7), window.innerHeight - 160),
        )
      : MAX_DRAWER_HEIGHT;
  return Math.max(MIN_DRAWER_HEIGHT, Math.min(Math.min(MAX_DRAWER_HEIGHT, winCap), Math.round(h)));
}

interface TerminalDrawerProps {
  serverId: string;
  sessionName: string;
  mode: Exclude<TerminalMode, 'closed'>;
}

export const TerminalDrawer: React.FC<TerminalDrawerProps> = ({
  serverId,
  sessionName,
  mode,
}) => {
  const { t } = useI18n();
  const setTerminalMode = useWorkbenchStore((s) => s.setTerminalMode);
  const mountRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  // Default to standard Canvas/DOM renderer to prevent Wayland/GPU WebGL2 black-screen quads;
  // allow 1-click opt-in toggle to WebGL2 in header.
  const [preferWebgl, setPreferWebgl] = useState(false);
  const [rendererKind, setRendererKind] = useState<'webgl2' | 'canvas'>('canvas');
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'disconnected'>(
    'connecting',
  );
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [drawerHeight, setDrawerHeight] = useState<number>(readInitialDrawerHeight);

  const triggerFit = useCallback(() => {
    fitRef.current?.();
  }, []);

  useEffect(() => {
    const container = mountRef.current;
    const client = getDaemonClient(serverId);
    if (!container || !client) return;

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

      const isHidden =
        typeof document !== 'undefined' &&
        (document.visibilityState === 'hidden' || Boolean(document.hidden));

      const term = new Terminal({
        fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, monospace",
        fontSize: 12.5,
        lineHeight: 1.32,
        scrollback: 1500,
        cursorBlink: !isHidden,
        allowProposedApi: true,
        theme: {
          background: '#0a0c10',
          foreground: '#e6ebf5',
          cursor: '#4f8cff',
          selectionBackground: 'rgba(79, 140, 255, 0.32)',
        },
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

      let webglDisposable: { dispose(): void } | null = null;
      if (preferWebgl) {
        try {
          const { WebglAddon } = await import('@xterm/addon-webgl');
          if (!cancelled) {
            const webgl = new WebglAddon();
            webgl.onContextLoss(() => {
              webgl.dispose();
              webglDisposable = null;
              setRendererKind('canvas');
            });
            term.loadAddon(webgl);
            webglDisposable = webgl;
            setRendererKind('webgl2');
          }
        } catch {
          setRendererKind('canvas');
        }
      } else {
        setRendererKind('canvas');
      }

      const safeFit = () => {
        if (cancelled || !mountRef.current) return;
        try {
          fitAddon.fit();
        } catch {
          // hidden container / jsdom guard
        }
      };
      fitRef.current = safeFit;
      safeFit();

      const cols = term.cols || 110;
      const rows = term.rows || 24;
      const pty = client.openPtyStream(sessionName, cols, rows);

      if (typeof term.attachCustomKeyEventHandler === 'function') {
        term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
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
                      pty.sendInput(text);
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

      const offOpen = pty.onOpen
        ? pty.onOpen(() => {
            if (!cancelled) {
              setConnState('connected');
              safeFit();
            }
          })
        : () => {};

      const offOut = pty.onOutput((chunk) => {
        if (cancelled) return;
        setConnState('connected');
        term.write(chunk);
      });

      const offClose = pty.onClose(() => {
        if (!cancelled) {
          setConnState('disconnected');
        }
      });

      const dataDisposable = term.onData((data) => {
        pty.sendInput(data);
      });

      const resizeDisposable = term.onResize(({ cols: c, rows: r }) => {
        pty.sendResize(c, r);
      });

      // Second-pass layout fit after flex/grid geometry & fonts settle
      const rafId =
        typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(() => safeFit())
          : 0;
      const settleTimer = setTimeout(() => safeFit(), 60);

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
        const hidden =
          document.visibilityState === 'hidden' || Boolean(document.hidden);
        term.options.cursorBlink = !hidden && windowFocused;
      };
      const onWindowBlur = () => {
        windowFocused = false;
        syncCursorBlink();
      };
      const onWindowFocus = () => {
        windowFocused = true;
        syncCursorBlink();
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', syncCursorBlink);
      }
      window.addEventListener('blur', onWindowBlur);
      window.addEventListener('focus', onWindowFocus);

      cleanupFn = () => {
        fitRef.current = null;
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
        dataDisposable.dispose();
        resizeDisposable.dispose();
        pty.close();
        webglDisposable?.dispose();
        term.dispose();
      };
    })();

    return () => {
      cancelled = true;
      cleanupFn?.();
    };
  }, [serverId, sessionName, preferWebgl, reconnectNonce]);

  // Refit terminal immediately whenever drawer switches between bottom & split or changes height
  useEffect(() => {
    triggerFit();
    const timer = setTimeout(() => triggerFit(), 40);
    return () => clearTimeout(timer);
  }, [mode, drawerHeight, triggerFit]);

  // Clean up any active window resize-drag listeners on unmount
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const handleResizeMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (mode !== 'bottom') return;
    e.preventDefault();
    dragCleanupRef.current?.();
    const startY = e.clientY;
    const startH = drawerHeight;

    const onMouseMove = (ev: MouseEvent) => {
      const nextH = clampDrawerHeight(startH + (startY - ev.clientY));
      setDrawerHeight(nextH);
      try {
        localStorage.setItem(HEIGHT_STORAGE_KEY, String(nextH));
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
      triggerFit();
    };

    dragCleanupRef.current = cleanupDrag;
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  return (
    <section
      className={`terminal-drawer ${mode === 'split' ? 'split' : 'bottom'}`}
      aria-label={t('terminal.ariaLabel')}
      style={mode === 'bottom' ? { height: `${drawerHeight}px` } : undefined}
    >
      {mode === 'bottom' && (
        <div
          className="terminal-resize-handle"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('terminal.resizeAria')}
          title={t('terminal.resizeTitle')}
          onMouseDown={handleResizeMouseDown}
        />
      )}

      <div className="terminal-header">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <TerminalIcon size={13} style={{ color: '#4f8cff', flexShrink: 0 }} />
          <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            /ws/pty/{sessionName}
          </span>
          <button
            type="button"
            className="tag mono"
            title={t('terminal.rendererToggleTitle')}
            style={{
              background: '#1a2030',
              borderColor: '#2d364a',
              color: '#9aa5ba',
              cursor: 'pointer',
            }}
            onClick={() => setPreferWebgl((v) => !v)}
          >
            {rendererKind.toUpperCase()}
          </button>
          <span
            className="mono"
            data-testid="pty-conn-status"
            style={{
              fontSize: 10.5,
              color:
                connState === 'connected'
                  ? '#22c55e'
                  : connState === 'disconnected'
                    ? '#f59e0b'
                    : '#9aa5ba',
            }}
          >
            {connState === 'connected'
              ? t('terminal.connected')
              : connState === 'disconnected'
                ? t('terminal.disconnected')
                : t('terminal.connecting')}
          </span>
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {connState === 'disconnected' && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ color: '#e6ebf5' }}
              title={t('terminal.reconnectTitle')}
              onClick={() => setReconnectNonce((n) => n + 1)}
            >
              <RefreshCw size={12} />
              <span>{t('terminal.reconnect')}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ color: '#c5cee0' }}
            title={mode === 'split' ? t('terminal.switchBottomTitle') : t('terminal.switchSplitTitle')}
            onClick={() => setTerminalMode(mode === 'split' ? 'bottom' : 'split')}
          >
            {mode === 'split' ? <PanelBottom size={13} /> : <Columns2 size={13} />}
            <span>{mode === 'split' ? t('terminal.modeBottom') : t('terminal.modeSplit')}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ color: '#c5cee0' }}
            aria-label={t('terminal.closeAria')}
            title={t('terminal.closeTitle')}
            onClick={() => setTerminalMode('closed')}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <div ref={mountRef} className="terminal-mount" />
    </section>
  );
};
