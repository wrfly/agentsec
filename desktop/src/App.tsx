import React, { useEffect, useState } from 'react';
import { AddServerModal } from './components/AddServerModal';
import { BottomStatusBar } from './components/BottomStatusBar';
import { CommandPalette } from './components/CommandPalette';
import { MainWorkspace } from './components/MainWorkspace';
import { MemoryInsightsDrawer } from './components/MemoryInsightsDrawer';
import {
  RightInspector,
  hasWorkerInspectorDetails,
  isSecretaryActiveSession,
} from './components/RightInspector';
import { SessionSidebar } from './components/SessionSidebar';
import { SettingsModal } from './components/SettingsModal';
import { isShellToggleShortcut } from './components/ShellDrawer';
import { SimSandboxModal } from './components/SimSandboxModal';
import { WindowTitleBar } from './components/WindowTitleBar';
import { useI18nStore } from './i18n';
import {
  clearAllPendingDialogNotifications,
  sessionCacheKey,
  useWorkbenchStore,
} from './store/workbenchStore';

export const App: React.FC = () => {
  const [windowMaximized, setWindowMaximized] = useState(false);
  const {
    theme,
    themePreference,
    toast,
    leftSidebarOpen,
    rightInspectorOpen,
    servers,
    selectedServerId,
    activeSessionName,
    turnsCache,
    inspectorCache,
    commandPaletteOpen,
    addServerModalOpen,
    memoryInsightsOpen,
    simModalOpen,
    settingsModalOpen,
    bootstrap,
    setThemePreference,
    setCommandPaletteOpen,
    setAddServerModalOpen,
    openSettingsModal,
    setSettingsModalOpen,
    toggleTerminalDrawer,
    toggleShellDrawer,
    toggleLeftSidebar,
    toggleRightInspector,
    popBreadcrumb,
  } = useWorkbenchStore();

  const locale = useI18nStore((s) => s.locale);

  useEffect(() => {
    void bootstrap();
    return () => {
      clearAllPendingDialogNotifications();
    };
  }, [bootstrap]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    if (
      themePreference !== 'system' ||
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }
    const mql = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = () => setThemePreference('system');
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, [themePreference, setThemePreference]);

  useEffect(() => {
    const onShellShortcutCapture = (e: KeyboardEvent) => {
      if (isShellToggleShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) {
          void toggleShellDrawer();
        }
      }
    };
    window.addEventListener('keydown', onShellShortcutCapture, true);
    return () => window.removeEventListener('keydown', onShellShortcutCapture, true);
  }, [toggleShellDrawer]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(!commandPaletteOpen);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        toggleTerminalDrawer();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        if (e.shiftKey) {
          toggleRightInspector();
        } else {
          toggleLeftSidebar();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        if (settingsModalOpen) {
          setSettingsModalOpen(false);
        } else {
          openSettingsModal('appearance');
        }
        return;
      }
      if (e.key === 'F1') {
        e.preventDefault();
        openSettingsModal('shortcuts');
        return;
      }
      if (e.key === 'Escape') {
        if (e.defaultPrevented) {
          return;
        }
        if (
          commandPaletteOpen ||
          addServerModalOpen ||
          memoryInsightsOpen ||
          simModalOpen ||
          settingsModalOpen
        ) {
          if (settingsModalOpen) {
            setSettingsModalOpen(false);
          } else if (addServerModalOpen) {
            setAddServerModalOpen(false);
          }
          return;
        }
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.isContentEditable)
        ) {
          return;
        }
        void popBreadcrumb();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    commandPaletteOpen,
    addServerModalOpen,
    memoryInsightsOpen,
    simModalOpen,
    settingsModalOpen,
    setCommandPaletteOpen,
    setAddServerModalOpen,
    openSettingsModal,
    setSettingsModalOpen,
    toggleTerminalDrawer,
    toggleLeftSidebar,
    toggleRightInspector,
    popBreadcrumb,
  ]);

  const serverSessions = servers[selectedServerId]?.state?.sessions ?? [];
  const activeSessionMeta = serverSessions.find(
    (s) => s.name === activeSessionName,
  );
  const activeCacheKey = sessionCacheKey(selectedServerId, activeSessionName);
  const activeInspector = inspectorCache[activeCacheKey];
  const activeTurns = turnsCache[activeCacheKey];
  const showRightInspector =
    rightInspectorOpen &&
    (isSecretaryActiveSession(activeSessionName, activeSessionMeta) ||
      hasWorkerInspectorDetails(activeInspector, {
        activeSessionName,
        turnsResp: activeTurns,
        serverSessions,
      }));

  const gridCols = [
    leftSidebarOpen ? '264px' : '',
    'minmax(0, 1fr)',
    showRightInspector ? '316px' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={`app-frame ${windowMaximized ? 'maximized' : ''}`}
      data-theme={theme}
    >
      <WindowTitleBar onMaximizedChange={setWindowMaximized} />
      <div
        className="workbench-shell"
        data-theme={theme}
        style={{ gridTemplateColumns: gridCols }}
      >
        {leftSidebarOpen && <SessionSidebar />}
        <MainWorkspace />
        {showRightInspector && <RightInspector />}

        <CommandPalette />
        <AddServerModal />
        <MemoryInsightsDrawer />
        <SimSandboxModal />
        <SettingsModal />

        {toast && (
          <div className={`toast ${toast.kind}`} role="status">
            {toast.message}
          </div>
        )}
      </div>
      <BottomStatusBar />
    </div>
  );
};
