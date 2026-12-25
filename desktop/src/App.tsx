import React, { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { getDesktopBridge } from './api/bridge';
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
import type { SessionSummary } from './types/protocol';

const EMPTY_SESSIONS: SessionSummary[] = [];

function isDocumentHidden(): boolean {
  if (typeof document === 'undefined') return false;
  return document.visibilityState === 'hidden' || Boolean(document.hidden);
}

export const App: React.FC = () => {
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [windowHidden, setWindowHidden] = useState<boolean>(isDocumentHidden);
  const [windowFocused, setWindowFocused] = useState<boolean>(true);
  const [windowMinimized, setWindowMinimized] = useState<boolean>(false);
  const animationsPaused = windowHidden || windowMinimized || !windowFocused;

  const {
    theme,
    themePreference,
    toast,
    leftSidebarOpen,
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
  } = useWorkbenchStore(
    useShallow((s) => ({
      theme: s.theme,
      themePreference: s.themePreference,
      toast: s.toast,
      leftSidebarOpen: s.leftSidebarOpen,
      bootstrap: s.bootstrap,
      setThemePreference: s.setThemePreference,
      setCommandPaletteOpen: s.setCommandPaletteOpen,
      setAddServerModalOpen: s.setAddServerModalOpen,
      openSettingsModal: s.openSettingsModal,
      setSettingsModalOpen: s.setSettingsModalOpen,
      toggleTerminalDrawer: s.toggleTerminalDrawer,
      toggleShellDrawer: s.toggleShellDrawer,
      toggleLeftSidebar: s.toggleLeftSidebar,
      toggleRightInspector: s.toggleRightInspector,
      popBreadcrumb: s.popBreadcrumb,
    })),
  );

  // Derived boolean selector: avoids re-rendering App on every WS event / turnsCache tick
  const showRightInspector = useWorkbenchStore((s) => {
    if (!s.rightInspectorOpen) return false;
    const serverSessions =
      s.servers[s.selectedServerId]?.state?.sessions ?? EMPTY_SESSIONS;
    const activeSessionMeta = serverSessions.find(
      (sess) => sess.name === s.activeSessionName,
    );
    if (isSecretaryActiveSession(s.activeSessionName, activeSessionMeta)) {
      return true;
    }
    const activeCacheKey = sessionCacheKey(s.selectedServerId, s.activeSessionName);
    return hasWorkerInspectorDetails(s.inspectorCache[activeCacheKey], {
      activeSessionName: s.activeSessionName,
      turnsResp: s.turnsCache[activeCacheKey],
      serverSessions,
    });
  });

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
    if (typeof document === 'undefined') return undefined;
    const syncVisibility = () => {
      setWindowHidden(isDocumentHidden());
    };
    const onBlur = () => {
      setWindowFocused(false);
    };
    const onFocus = () => {
      setWindowFocused(true);
      setWindowMinimized(false);
      setWindowHidden(isDocumentHidden());
    };
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', onBlur);
      window.addEventListener('focus', onFocus);
    }
    const bridge = getDesktopBridge();
    const offActivity =
      typeof bridge.onWindowActivityChange === 'function'
        ? bridge.onWindowActivityChange((act) => {
            setWindowFocused(Boolean(act.focused));
            setWindowMinimized(Boolean(act.minimized));
            setWindowHidden(Boolean(act.minimized) || !act.visible || isDocumentHidden());
          })
        : () => {};
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', onBlur);
        window.removeEventListener('focus', onFocus);
      }
      offActivity();
    };
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const root = document.documentElement;
    if (windowHidden) {
      root.setAttribute('data-window-hidden', 'true');
    } else {
      root.removeAttribute('data-window-hidden');
    }
    root.classList.toggle('animations-paused', animationsPaused);
    return () => {
      root.removeAttribute('data-window-hidden');
      root.classList.remove('animations-paused');
    };
  }, [windowHidden, animationsPaused]);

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
      const st = useWorkbenchStore.getState();
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(!st.commandPaletteOpen);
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
        if (st.settingsModalOpen) {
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
          st.commandPaletteOpen ||
          st.addServerModalOpen ||
          st.memoryInsightsOpen ||
          st.simModalOpen ||
          st.settingsModalOpen
        ) {
          if (st.settingsModalOpen) {
            setSettingsModalOpen(false);
          } else if (st.addServerModalOpen) {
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
    setCommandPaletteOpen,
    setAddServerModalOpen,
    openSettingsModal,
    setSettingsModalOpen,
    toggleTerminalDrawer,
    toggleLeftSidebar,
    toggleRightInspector,
    popBreadcrumb,
  ]);

  const gridCols = [
    leftSidebarOpen ? '264px' : '',
    'minmax(0, 1fr)',
    showRightInspector ? '316px' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={`app-frame ${windowMaximized ? 'maximized' : ''} ${animationsPaused ? 'animations-paused' : ''}`.trim()}
      data-theme={theme}
      data-window-hidden={windowHidden ? 'true' : undefined}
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
