import React, { useEffect, useState } from 'react';
import { AddServerModal } from './components/AddServerModal';
import { CommandPalette } from './components/CommandPalette';
import { MainWorkspace } from './components/MainWorkspace';
import { MemoryInsightsDrawer } from './components/MemoryInsightsDrawer';
import { RightInspector } from './components/RightInspector';
import { ServerRail } from './components/ServerRail';
import { SessionSidebar } from './components/SessionSidebar';
import { SimSandboxModal } from './components/SimSandboxModal';
import { SpawnWorkerModal } from './components/SpawnWorkerModal';
import { WindowTitleBar } from './components/WindowTitleBar';
import { useWorkbenchStore } from './store/workbenchStore';

export const App: React.FC = () => {
  const [windowMaximized, setWindowMaximized] = useState(false);
  const {
    theme,
    toast,
    commandPaletteOpen,
    addServerModalOpen,
    spawnModalOpen,
    memoryInsightsOpen,
    simModalOpen,
    bootstrap,
    setCommandPaletteOpen,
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
      if (e.key === 'Escape') {
        if (
          commandPaletteOpen ||
          addServerModalOpen ||
          spawnModalOpen ||
          memoryInsightsOpen ||
          simModalOpen
        ) {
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
    setCommandPaletteOpen,
    toggleTerminalDrawer,
    popBreadcrumb,
  ]);

  return (
    <div
      className={`app-frame ${windowMaximized ? 'maximized' : ''}`}
      data-theme={theme}
    >
      <WindowTitleBar onMaximizedChange={setWindowMaximized} />
      <div className="workbench-shell" data-theme={theme}>
        <ServerRail />
        <SessionSidebar />
        <MainWorkspace />
        <RightInspector />

        <CommandPalette />
        <AddServerModal />
        <SpawnWorkerModal />
        <MemoryInsightsDrawer />
        <SimSandboxModal />

        {toast && (
          <div className={`toast ${toast.kind}`} role="status">
            {toast.message}
          </div>
        )}
      </div>
    </div>
  );
};
