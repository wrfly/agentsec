import React, { useEffect, useState } from 'react';
import { AddServerModal } from './components/AddServerModal';
import { CommandPalette } from './components/CommandPalette';
import { MainWorkspace } from './components/MainWorkspace';
import { MemoryInsightsDrawer } from './components/MemoryInsightsDrawer';
import { RightInspector } from './components/RightInspector';
import { ServerRail } from './components/ServerRail';
import { SessionSidebar } from './components/SessionSidebar';
import { SettingsModal } from './components/SettingsModal';
import { SimSandboxModal } from './components/SimSandboxModal';
import { SpawnWorkerModal } from './components/SpawnWorkerModal';
import { WindowTitleBar } from './components/WindowTitleBar';
import { useWorkbenchStore } from './store/workbenchStore';

export const App: React.FC = () => {
  const [windowMaximized, setWindowMaximized] = useState(false);
  const {
    theme,
    themePreference,
    toast,
    serverRailOpen,
    leftSidebarOpen,
    rightInspectorOpen,
    commandPaletteOpen,
    addServerModalOpen,
    spawnModalOpen,
    memoryInsightsOpen,
    simModalOpen,
    settingsModalOpen,
    bootstrap,
    setThemePreference,
    setCommandPaletteOpen,
    openSettingsModal,
    setSettingsModalOpen,
    toggleTerminalDrawer,
    popBreadcrumb,
  } = useWorkbenchStore();

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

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
        openSettingsModal('help');
        return;
      }
      if (e.key === 'Escape') {
        if (
          commandPaletteOpen ||
          addServerModalOpen ||
          spawnModalOpen ||
          memoryInsightsOpen ||
          simModalOpen ||
          settingsModalOpen
        ) {
          if (settingsModalOpen) {
            setSettingsModalOpen(false);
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
    spawnModalOpen,
    memoryInsightsOpen,
    simModalOpen,
    settingsModalOpen,
    setCommandPaletteOpen,
    openSettingsModal,
    setSettingsModalOpen,
    toggleTerminalDrawer,
    popBreadcrumb,
  ]);

  const gridCols = [
    serverRailOpen ? '56px' : '',
    leftSidebarOpen ? '264px' : '',
    'minmax(0, 1fr)',
    rightInspectorOpen ? '316px' : '',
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
        {serverRailOpen && <ServerRail />}
        {leftSidebarOpen && <SessionSidebar />}
        <MainWorkspace />
        {rightInspectorOpen && <RightInspector />}

        <CommandPalette />
        <AddServerModal />
        <SpawnWorkerModal />
        <MemoryInsightsDrawer />
        <SimSandboxModal />
        <SettingsModal />

        {toast && (
          <div className={`toast ${toast.kind}`} role="status">
            {toast.message}
          </div>
        )}
      </div>
    </div>
  );
};
