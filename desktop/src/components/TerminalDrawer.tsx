import React, { useEffect, useRef, useState } from 'react';
import { Columns2, PanelBottom, Terminal as TerminalIcon, X } from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { isSafeExternalHttpUrl } from '../utils/url';
import {
  getDaemonClient,
  useWorkbenchStore,
  type TerminalMode,
} from '../store/workbenchStore';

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
  const { setTerminalMode } = useWorkbenchStore();
  const mountRef = useRef<HTMLDivElement>(null);
  const [rendererKind, setRendererKind] = useState<'webgl2' | 'canvas'>('canvas');

  useEffect(() => {
    const container = mountRef.current;
    const client = getDaemonClient(serverId);
    if (!container || !client) return;

    let cancelled = false;
    let cleanupFn: (() => void) | null = null;

    void (async () => {
      const [{ Terminal }, { FitAddon }, { WebLinksAddon }, { WebglAddon }] =
        await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/addon-fit'),
          import('@xterm/addon-web-links'),
          import('@xterm/addon-webgl'),
        ]);

      if (cancelled || !mountRef.current) return;

      const term = new Terminal({
        fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, monospace",
        fontSize: 12.5,
        lineHeight: 1.35,
        cursorBlink: true,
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

      let webgl: InstanceType<typeof WebglAddon> | null = null;
      try {
        webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          webgl?.dispose();
          setRendererKind('canvas');
        });
        term.loadAddon(webgl);
        setRendererKind('webgl2');
      } catch {
        setRendererKind('canvas');
      }

      try {
        fitAddon.fit();
      } catch {
        // hidden container / jsdom guard
      }

      const cols = term.cols || 110;
      const rows = term.rows || 28;
      const pty = client.openPtyStream(sessionName, cols, rows);

      const offOut = pty.onOutput((chunk) => {
        term.write(chunk);
      });

      const dataDisposable = term.onData((data) => {
        pty.sendInput(data);
      });

      const resizeDisposable = term.onResize(({ cols: c, rows: r }) => {
        pty.sendResize(c, r);
      });

      let resizeObserver: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          try {
            fitAddon.fit();
          } catch {
            // ignore
          }
        });
        resizeObserver.observe(mountRef.current);
      }

      // Immediately close /ws/pty/<name> on drawer close/unmount to trigger backend %output:off
      cleanupFn = () => {
        resizeObserver?.disconnect();
        offOut();
        dataDisposable.dispose();
        resizeDisposable.dispose();
        pty.close();
        webgl?.dispose();
        term.dispose();
      };
    })();

    return () => {
      cancelled = true;
      cleanupFn?.();
    };
  }, [serverId, sessionName]);

  return (
    <section
      className={`terminal-drawer ${mode === 'split' ? 'split' : ''}`}
      aria-label="原生 PTY 终端抽屉"
    >
      <div className="terminal-header">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          <TerminalIcon size={13} style={{ color: '#4f8cff' }} />
          <span className="mono">/ws/pty/{sessionName}</span>
          <span
            className="tag"
            style={{
              background: '#1a2030',
              borderColor: '#2d364a',
              color: '#9aa5ba',
            }}
          >
            {rendererKind.toUpperCase()}
          </span>
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            title={mode === 'split' ? '切回底部抽屉' : '切换并排分屏'}
            onClick={() => setTerminalMode(mode === 'split' ? 'bottom' : 'split')}
          >
            {mode === 'split' ? <PanelBottom size={13} /> : <Columns2 size={13} />}
            <span>{mode === 'split' ? '底部抽屉' : '并排分屏'}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="关闭终端抽屉"
            title="关闭并立即断开 /ws/pty 连接 (Cmd/Ctrl+J)"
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
