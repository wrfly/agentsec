import React, { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Globe, Minus, Square, X } from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  isRemoteServerProfile,
  useWorkbenchStore,
} from '../store/workbenchStore';
import { handleTitlebarDoubleClick } from '../utils/windowTitlebar';
import { SessionMoreMenu } from './SessionMoreMenu';

interface WindowTitleBarProps {
  onMaximizedChange?: (maximized: boolean) => void;
}

const RestoreIcon: React.FC = () => (
  <svg
    width="12"
    height="12"
    viewBox="0 0 12 12"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.25"
    aria-hidden="true"
  >
    <rect x="2" y="3.5" width="6.5" height="6.5" rx="0.8" />
    <path d="M3.8 3.5V2.3c0-.44.36-.8.8-.8h5.1c.44 0 .8.36.8.8v5.1c0 .44-.36.8-.8.8H8.5" />
  </svg>
);

export const WindowTitleBar: React.FC<WindowTitleBarProps> = React.memo(({
  onMaximizedChange,
}) => {
  const bridge = getDesktopBridge();
  const isElectron = bridge.isElectron;
  const { t } = useI18n();
  const { remoteLabel, activeSessionName, openSettingsModal } = useWorkbenchStore(
    useShallow((s) => {
      const entry = s.servers[s.selectedServerId];
      const isRemote = isRemoteServerProfile(entry?.profile);
      return {
        remoteLabel: isRemote
          ? formatShortServerName(entry?.profile.name) ||
            entry?.state?.server.ssh_host_label ||
            entry?.profile.ssh?.alias ||
            entry?.profile.ssh?.hostName ||
            ''
          : '',
        activeSessionName: s.activeSessionName,
        openSettingsModal: s.openSettingsModal,
      };
    }),
  );

  // Synchronous platform from preload avoids flashing right-side window controls on macOS first paint.
  const [platform, setPlatform] = useState<string>(() => bridge.platform ?? '');
  const [maximized, setMaximized] = useState<boolean>(false);

  const updateMaximized = (next: boolean) => {
    setMaximized(next);
    onMaximizedChange?.(next);
  };

  useEffect(() => {
    if (!isElectron) return;
    let active = true;

    if (!bridge.platform && typeof bridge.getAppInfo === 'function') {
      void Promise.resolve(bridge.getAppInfo())
        .then((info) => {
          if (active && info?.platform) {
            setPlatform(info.platform);
          }
        })
        .catch(() => {});
    }

    if (typeof bridge.isWindowMaximized === 'function') {
      void Promise.resolve(bridge.isWindowMaximized())
        .then((state) => {
          if (active && typeof state === 'boolean') {
            setMaximized(state);
            onMaximizedChange?.(state);
          }
        })
        .catch(() => {});
    }

    const unsubscribe =
      typeof bridge.onWindowMaximizedChange === 'function'
        ? bridge.onWindowMaximizedChange((next) => {
            if (active) {
              setMaximized(next);
              onMaximizedChange?.(next);
            }
          })
        : undefined;

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [bridge, isElectron, onMaximizedChange]);

  if (!isElectron) {
    return null;
  }

  const isMac = platform === 'darwin';

  const handleMinimize = () => {
    if (typeof bridge.minimizeWindow === 'function') {
      void Promise.resolve(bridge.minimizeWindow()).catch(() => {});
    }
  };

  const handleToggleMaximizeButton = () => {
    if (typeof bridge.toggleMaximizeWindow === 'function') {
      void Promise.resolve(bridge.toggleMaximizeWindow())
        .then((res) => {
          if (res && typeof res.maximized === 'boolean') {
            updateMaximized(res.maximized);
          }
        })
        .catch(() => {});
    }
  };

  const handleClose = () => {
    if (typeof bridge.closeWindow === 'function') {
      void Promise.resolve(bridge.closeWindow()).catch(() => {});
    }
  };

  return (
    <div
      className={`window-titlebar ${isMac ? 'platform-darwin' : ''} ${maximized ? 'is-maximized' : ''}`}
      role="banner"
      aria-label={t('titlebar.ariaLabel')}
      data-testid="window-titlebar"
    >
      {/* Non-drag brand & session context zone: reliably receives DOM dblclick -> IPC toggleMaximize */}
      <div
        className="window-titlebar-brand"
        data-testid="window-titlebar-brand"
        onDoubleClick={(e) => handleTitlebarDoubleClick(e, updateMaximized)}
      >
        <span className="window-titlebar-dot" aria-hidden="true" />
        <span className="window-titlebar-title">{t('titlebar.brand')}</span>
        {remoteLabel && (
          <button
            type="button"
            className="window-titlebar-remote-badge mono"
            data-testid="titlebar-remote-badge"
            data-no-window-dblclick="true"
            title={t('topbar.remoteBadgeTitle', { name: remoteLabel })}
            aria-label={t('topbar.remoteBadgeAria', { name: remoteLabel })}
            onClick={(e) => {
              e.stopPropagation();
              openSettingsModal('servers');
            }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <Globe size={10} aria-hidden="true" />
            <span>{remoteLabel}</span>
          </button>
        )}
        {activeSessionName && (
          <span className="window-titlebar-context mono">
            {activeSessionName}
          </span>
        )}
      </div>

      {/* Pure OS drag grip (-webkit-app-region: drag): Chromium 150+ (Electron 43+) natively handles
          both Wayland xdg_toplevel_move (after drag threshold) and HTCAPTION double-click maximize.
          Intentionally has NO React onDoubleClick handler because draggable regions intercept pointer
          events in NativeWindowViews::ShouldDescendIntoChildForEventHandling. */}
      <div
        className="window-titlebar-drag"
        data-testid="window-titlebar-drag"
        aria-hidden="true"
      />

      <div
        className="window-titlebar-right"
        data-no-window-dblclick="true"
      >
        <SessionMoreMenu variant="titlebar" />

        {!isMac && (
          <div
            className="window-titlebar-controls"
            data-no-window-dblclick="true"
          >
            <button
              type="button"
              className="window-ctrl-btn"
              aria-label={t('titlebar.minimizeAria')}
              title={t('titlebar.minimize')}
              onClick={handleMinimize}
            >
              <Minus size={13} />
            </button>
            <button
              type="button"
              className="window-ctrl-btn"
              aria-label={maximized ? t('titlebar.restoreAria') : t('titlebar.maximizeAria')}
              title={maximized ? t('titlebar.restore') : t('titlebar.maximize')}
              onClick={handleToggleMaximizeButton}
            >
              {maximized ? <RestoreIcon /> : <Square size={11} />}
            </button>
            <button
              type="button"
              className="window-ctrl-btn close"
              aria-label={t('titlebar.closeAria')}
              title={t('titlebar.close')}
              onClick={handleClose}
            >
              <X size={13} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
});
WindowTitleBar.displayName = 'WindowTitleBar';
