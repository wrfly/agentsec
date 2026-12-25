import React, { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Activity,
  Brain,
  Check,
  Columns2,
  Copy,
  Cpu,
  FileText,
  Info,
  Keyboard,
  Link2,
  MessageSquare,
  MoreVertical,
  PauseCircle,
  PlayCircle,
  Search,
  Settings,
  Square,
  Terminal,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  isRemoteServerProfile,
  sessionCacheKey,
  useWorkbenchStore,
  type ThemePreference,
} from '../store/workbenchStore';

interface SessionMoreMenuProps {
  variant?: 'titlebar' | 'toolbar';
}

export const SessionMoreMenu: React.FC<SessionMoreMenuProps> = ({
  variant = 'toolbar',
}) => {
  const { t } = useI18n();
  const {
    terminalMode,
    themePreference,
    outlineOpen,
    focusOnly,
    anyOtherOverlayOpen,
    sshAttachCmd,
    remoteServerName,
    sessionDiscuss,
    sessionStatus,
    setTerminalMode,
    setThemePreference,
    toggleOutline,
    toggleFocusOnly,
    openMemoryInsights,
    setCommandPaletteOpen,
    setModelPickerOpen,
    openSettingsModal,
    closeAllOverlays,
    controlSession,
    closeDoneWorkers,
    showToast,
  } = useWorkbenchStore(
    useShallow((s) => {
      const cacheKey = sessionCacheKey(s.selectedServerId, s.activeSessionName);
      const inspector = s.inspectorCache[cacheKey];
      const serverEntry = s.servers[s.selectedServerId];
      const sessionMeta = serverEntry?.state?.sessions.find(
        (sess) => sess.name === s.activeSessionName,
      );
      const isRemote = isRemoteServerProfile(serverEntry?.profile);
      return {
        terminalMode: s.terminalMode,
        themePreference: s.themePreference,
        outlineOpen: s.outlineOpen,
        focusOnly: s.focusOnly,
        anyOtherOverlayOpen:
          s.memoryInsightsOpen ||
          s.settingsModalOpen ||
          s.commandPaletteOpen ||
          s.addServerModalOpen ||
          s.simModalOpen ||
          s.helpModalOpen ||
          s.spawnModalOpen ||
          s.modelPickerOpen,
        sshAttachCmd:
          inspector?.worker_meta.ssh_attach_cmd ||
          sessionMeta?.ssh_attach_cmd ||
          `tmux attach -t agentsec:${s.activeSessionName}`,
        remoteServerName: isRemote
          ? formatShortServerName(serverEntry?.profile.name) ||
            serverEntry?.profile.ssh?.alias ||
            serverEntry?.profile.ssh?.hostName ||
            ''
          : '',
        sessionDiscuss: Boolean(sessionMeta?.discuss),
        sessionStatus: sessionMeta?.status,
        setTerminalMode: s.setTerminalMode,
        setThemePreference: s.setThemePreference,
        toggleOutline: s.toggleOutline,
        toggleFocusOnly: s.toggleFocusOnly,
        openMemoryInsights: s.openMemoryInsights,
        setCommandPaletteOpen: s.setCommandPaletteOpen,
        setModelPickerOpen: s.setModelPickerOpen,
        openSettingsModal: s.openSettingsModal,
        closeAllOverlays: s.closeAllOverlays,
        controlSession: s.controlSession,
        closeDoneWorkers: s.closeDoneWorkers,
        showToast: s.showToast,
      };
    }),
  );

  const [moreOpen, setMoreOpen] = useState(false);
  const moreWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (anyOtherOverlayOpen && moreOpen) {
      setMoreOpen(false);
    }
  }, [anyOtherOverlayOpen, moreOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (moreWrapRef.current && !moreWrapRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [moreOpen]);

  const handleCopyAttach = async () => {
    await getDesktopBridge().writeClipboardText(sshAttachCmd);
    showToast(t('toast.copiedAttachCmd', { cmd: sshAttachCmd }), 'success');
  };

  const runMenuAction = (fn: () => void) => {
    setMoreOpen(false);
    fn();
  };

  const buttonClassName =
    variant === 'titlebar'
      ? `window-titlebar-more-btn ${moreOpen ? 'active' : ''}`
      : `btn btn-sm icon-only-btn ${moreOpen ? '' : 'btn-ghost'}`;

  return (
    <div
      ref={moreWrapRef}
      className={`chrome-more-wrap ${variant === 'titlebar' ? 'titlebar-more-wrap' : ''}`}
      data-no-window-dblclick="true"
    >
      <button
        type="button"
        className={buttonClassName}
        aria-label={t('topbar.moreAria')}
        aria-haspopup="menu"
        aria-expanded={moreOpen}
        title={t('topbar.moreTitle')}
        onClick={() => {
          if (!moreOpen) {
            if (anyOtherOverlayOpen) {
              closeAllOverlays();
              setModelPickerOpen(false);
            }
            setMoreOpen(true);
          } else {
            setMoreOpen(false);
          }
        }}
      >
        <MoreVertical size={15} />
      </button>

      {moreOpen && (
        <div
          className="chrome-more-popover"
          role="menu"
          aria-label={t('topbar.moreMenuAria')}
        >
          {/* Quick inline theme switcher */}
          <div className="chrome-menu-theme-row">
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {t('topbar.menuAppearance')}
            </span>
            <div className="chrome-theme-pills">
              {(
                [
                  ['dark', t('topbar.themeDarkShort')],
                  ['light', t('topbar.themeLightShort')],
                  ['system', t('topbar.themeSystemShort')],
                ] as Array<[ThemePreference, string]>
              ).map(([pref, label]) => (
                <button
                  key={pref}
                  type="button"
                  className={themePreference === pref ? 'active' : ''}
                  onClick={() => setThemePreference(pref)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="chrome-menu-divider" />

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() =>
              runMenuAction(() =>
                setTerminalMode(terminalMode === 'bottom' ? 'closed' : 'bottom'),
              )
            }
          >
            <span className="chrome-menu-left">
              <Terminal size={13} />
              <span>{t('topbar.menuBottomTerminal')}</span>
            </span>
            <span className="chrome-menu-right">
              {terminalMode === 'bottom' && <Check size={13} />}
              <span className="kbd">⌘J</span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() =>
              runMenuAction(() =>
                setTerminalMode(terminalMode === 'split' ? 'closed' : 'split'),
              )
            }
          >
            <span className="chrome-menu-left">
              <Columns2 size={13} />
              <span>{t('topbar.menuSplitTerminal')}</span>
            </span>
            {terminalMode === 'split' && <Check size={13} />}
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(toggleFocusOnly)}
          >
            <span className="chrome-menu-left">
              <Activity size={13} />
              <span>{t('topbar.menuFocusOnly')}</span>
            </span>
            {focusOnly && <Check size={13} />}
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(toggleOutline)}
          >
            <span className="chrome-menu-left">
              <FileText size={13} />
              <span>{t('topbar.menuOutline')}</span>
            </span>
            {outlineOpen && <Check size={13} />}
          </button>

          <div className="chrome-menu-divider" />

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => setModelPickerOpen(true))}
          >
            <span className="chrome-menu-left">
              <Cpu size={13} />
              <span>{t('topbar.menuSwitchModel')}</span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() =>
              runMenuAction(() =>
                void controlSession(
                  sessionDiscuss ? 'discuss_off' : 'discuss_on',
                ),
              )
            }
          >
            <span className="chrome-menu-left">
              <MessageSquare size={13} />
              <span>
                {sessionDiscuss
                  ? t('topbar.menuDiscussOff')
                  : t('topbar.menuDiscussOn')}
              </span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() =>
              runMenuAction(() =>
                void controlSession(
                  sessionStatus === 'shelved' ? 'wake' : 'shelve',
                ),
              )
            }
          >
            <span className="chrome-menu-left">
              {sessionStatus === 'shelved' ? (
                <PlayCircle size={13} />
              ) : (
                <PauseCircle size={13} />
              )}
              <span>
                {sessionStatus === 'shelved'
                  ? t('topbar.menuWake')
                  : t('topbar.menuShelve')}
              </span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => void controlSession('interrupt'))}
          >
            <span className="chrome-menu-left">
              <Square size={13} />
              <span>{t('topbar.menuInterrupt')}</span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => void closeDoneWorkers())}
          >
            <span className="chrome-menu-left">
              <Check size={13} />
              <span>{t('topbar.menuCloseDone')}</span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => void handleCopyAttach())}
          >
            <span className="chrome-menu-left">
              <Copy size={13} />
              <span>{t('topbar.menuCopyAttach')}</span>
            </span>
          </button>

          <div className="chrome-menu-divider" />

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => openMemoryInsights('memory'))}
          >
            <span className="chrome-menu-left">
              <Brain size={13} />
              <span>{t('topbar.menuMemoryInsights')}</span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => setCommandPaletteOpen(true))}
          >
            <span className="chrome-menu-left">
              <Search size={13} />
              <span>{t('topbar.menuCommandPalette')}</span>
            </span>
            <span className="kbd">⌘K</span>
          </button>

          <div className="chrome-menu-divider" />

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => openSettingsModal('servers'))}
          >
            <span className="chrome-menu-left">
              <Link2 size={13} />
              <span>{t('topbar.menuConnection')}</span>
            </span>
            {remoteServerName && (
              <span className="chrome-menu-right">
                <span className="tag mono">{remoteServerName}</span>
              </span>
            )}
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => openSettingsModal('appearance'))}
          >
            <span className="chrome-menu-left">
              <Settings size={13} />
              <span>{t('topbar.menuSettings')}</span>
            </span>
            <span className="kbd">Ctrl+,</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => openSettingsModal('shortcuts'))}
          >
            <span className="chrome-menu-left">
              <Keyboard size={13} />
              <span>{t('topbar.menuShortcuts')}</span>
            </span>
            <span className="kbd">F1</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="chrome-menu-item"
            onClick={() => runMenuAction(() => openSettingsModal('about'))}
          >
            <span className="chrome-menu-left">
              <Info size={13} />
              <span>{t('topbar.menuAbout')}</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
};
