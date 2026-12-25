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
const MAX_IMMEDIATE_BATCH_CHARS = 65536;
const RESIZE_SEND_DEBOUNCE_MS = 60;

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

export const TerminalDrawer: React.FC<TerminalDrawerProps> = React.memo(({
  serverId,
  sessionName,
  mode,
}) => {
  const { t } = useI18n();
  const setTerminalMode = useWorkbenchStore((s) => s.setTerminalMode);
  const mountRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<import('@xterm/xterm').Terminal | null>(null);
  const webglRef = useRef<{ dispose(): void } | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const connStateRef = useRef<'connecting' | 'connected' | 'disconnected'>('connecting');
  // Default to standard Canvas/DOM renderer to prevent Wayland/GPU WebGL2 black-screen quads;
  // allow 1-click opt-in toggle to WebGL2 in header (hot-swapped without reconnecting PTY).
  const [preferWebgl, setPreferWebgl] = useState(false);
  const [rendererKind, setRendererKind] = useState<'webgl2' | 'canvas'>('canvas');
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'disconnected'>(
    'connecting',
  );
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [termReadyNonce, setTermReadyNonce] = useState(0);
  const [drawerHeight, setDrawerHeight] = useState<number>(readInitialDrawerHeight);

  const updateConnState = useCallback(
    (next: 'connecting' | 'connected' | 'disconnected') => {
      if (connStateRef.current !== next) {
        connStateRef.current = next;
        setConnState(next);
      }
    },
    [],
  );

  const triggerFit = useCallback(() => {
    fitRef.current?.();
  }, []);

  useEffect(() => {
    const container = mountRef.current;
    const client = getDaemonClient(serverId);
    if (!container || !client) return;

    let cancelled = false;
    let cleanupFn: (() => void) | null = null;
    updateConnState('connecting');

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
      termRef.current = term;
      setTermReadyNonce((n) => n + 1);

      let fitRafId = 0;
      const runFitNow = () => {
        if (cancelled || !mountRef.current) return;
        try {
          fitAddon.fit();
        } catch {
          // hidden container / jsdom guard
        }
      };
      const scheduleFit = () => {
        if (cancelled || !mountRef.current) return;
        if (typeof requestAnimationFrame !== 'function') {
          runFitNow();
          return;
        }
        if (fitRafId) return;
        fitRafId = requestAnimationFrame(() => {
          fitRafId = 0;
          runFitNow();
        });
      };
      fitRef.current = scheduleFit;
      runFitNow();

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
                      if (typeof term.paste === 'function') {
                        term.paste(text);
                      } else {
                        pty.sendInput(text);
                      }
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

      // Leading-edge + rAF output coalescing:
      // - When idle (interactive typing echo), write synchronously with 0ms added frame delay.
      // - When a high-frequency burst arrives within the same animation frame, coalesce into
      //   a single `term.write()` call to avoid DOM layout/paint thrashing and CPU spikes.
      let writeBuf = '';
      let writeRafId = 0;
      let inBurstWindow = false;
      const flushQueuedWrites = () => {
        writeRafId = 0;
        if (cancelled) {
          writeBuf = '';
          inBurstWindow = false;
          return;
        }
        if (writeBuf) {
          const batch = writeBuf;
          writeBuf = '';
          term.write(batch);
          if (typeof requestAnimationFrame === 'function') {
            writeRafId = requestAnimationFrame(flushQueuedWrites);
          } else {
            inBurstWindow = false;
          }
        } else {
          inBurstWindow = false;
        }
      };

      const enqueueWrite = (chunk: string) => {
        if (cancelled || !chunk) return;
        if (!inBurstWindow) {
          term.write(chunk);
          if (typeof requestAnimationFrame === 'function') {
            inBurstWindow = true;
            writeRafId = requestAnimationFrame(flushQueuedWrites);
          }
          return;
        }
        writeBuf += chunk;
        if (writeBuf.length >= MAX_IMMEDIATE_BATCH_CHARS) {
          if (writeRafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(writeRafId);
            writeRafId = 0;
          }
          flushQueuedWrites();
        }
      };

      const offOpen = pty.onOpen
        ? pty.onOpen(() => {
            if (!cancelled) {
              updateConnState('connected');
              scheduleFit();
            }
          })
        : () => {};

      const offOut = pty.onOutput((chunk) => {
        if (cancelled) return;
        updateConnState('connected');
        enqueueWrite(chunk);
      });

      const offClose = pty.onClose(() => {
        if (!cancelled) {
          updateConnState('disconnected');
        }
      });

      const dataDisposable = term.onData((data) => {
        pty.sendInput(data);
      });

      let resizeSendTimer: ReturnType<typeof setTimeout> | null = null;
      let pendingResizeCols = cols;
      let pendingResizeRows = rows;
      let sentInitialResize = false;
      const resizeDisposable = term.onResize(({ cols: c, rows: r }) => {
        pendingResizeCols = c;
        pendingResizeRows = r;
        if (!sentInitialResize) {
          sentInitialResize = true;
          pty.sendResize(c, r);
          return;
        }
        if (resizeSendTimer !== null) {
          clearTimeout(resizeSendTimer);
        }
        resizeSendTimer = setTimeout(() => {
          resizeSendTimer = null;
          if (!cancelled) {
            pty.sendResize(pendingResizeCols, pendingResizeRows);
          }
        }, RESIZE_SEND_DEBOUNCE_MS);
      });

      // Second-pass layout fit after flex/grid geometry & fonts settle
      const settleTimer = setTimeout(() => scheduleFit(), 60);

      let resizeObserver: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          scheduleFit();
        });
        resizeObserver.observe(mountRef.current);
      }

      const onWindowResize = () => scheduleFit();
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
        if (termRef.current === term) {
          termRef.current = null;
        }
        if (fitRafId && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(fitRafId);
          fitRafId = 0;
        }
        if (writeRafId && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(writeRafId);
          writeRafId = 0;
        }
        writeBuf = '';
        inBurstWindow = false;
        if (resizeSendTimer !== null) {
          clearTimeout(resizeSendTimer);
          resizeSendTimer = null;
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
        webglRef.current?.dispose();
        webglRef.current = null;
        term.dispose();
      };
    })();

    return () => {
      cancelled = true;
      cleanupFn?.();
    };
  }, [serverId, sessionName, reconnectNonce, updateConnState]);

  // Hot-swap WebGL2 addon on the live Terminal without tearing down /ws/pty or scrollback
  useEffect(() => {
    const term = termRef.current;
    if (!term) {
      setRendererKind('canvas');
      return;
    }
    if (!preferWebgl) {
      webglRef.current?.dispose();
      webglRef.current = null;
      setRendererKind('canvas');
      return;
    }
    let cancelled = false;
    void (async () => {
      let createdWebgl: { dispose(): void } | null = null;
      try {
        const { WebglAddon } = await import('@xterm/addon-webgl');
        if (cancelled || termRef.current !== term) return;
        webglRef.current?.dispose();
        webglRef.current = null;
        const webgl = new WebglAddon();
        createdWebgl = webgl;
        webgl.onContextLoss(() => {
          webgl.dispose();
          if (webglRef.current === webgl) {
            webglRef.current = null;
          }
          setRendererKind('canvas');
          setPreferWebgl(false);
        });
        term.loadAddon(webgl);
        webglRef.current = webgl;
        setRendererKind('webgl2');
      } catch {
        if (createdWebgl) {
          try {
            createdWebgl.dispose();
          } catch {
            // ignore dispose errors
          }
        }
        if (!cancelled) {
          setRendererKind('canvas');
          setPreferWebgl(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [preferWebgl, termReadyNonce]);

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
    let latestH = startH;
    let dragRafId = 0;

    const onMouseMove = (ev: MouseEvent) => {
      latestH = clampDrawerHeight(startH + (startY - ev.clientY));
      if (typeof requestAnimationFrame !== 'function') {
        setDrawerHeight(latestH);
        return;
      }
      if (!dragRafId) {
        dragRafId = requestAnimationFrame(() => {
          dragRafId = 0;
          setDrawerHeight(latestH);
        });
      }
    };

    const cleanupDrag = () => {
      if (dragRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(dragRafId);
        dragRafId = 0;
      }
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      if (dragCleanupRef.current === cleanupDrag) {
        dragCleanupRef.current = null;
      }
    };

    const onMouseUp = () => {
      cleanupDrag();
      setDrawerHeight(latestH);
      try {
        localStorage.setItem(HEIGHT_STORAGE_KEY, String(latestH));
      } catch {
        // ignore
      }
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
});
TerminalDrawer.displayName = 'TerminalDrawer';
