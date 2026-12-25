import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Command, CornerDownLeft, Server, Terminal } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  getAllVisibleSessions,
  isRemoteServerProfile,
  useWorkbenchStore,
} from '../store/workbenchStore';
import type { ServerRuntimeEntry } from '../types/protocol';

const EMPTY_SERVERS: Record<string, ServerRuntimeEntry> = {};
const EMPTY_SERVER_ORDER: string[] = [];

interface PaletteAction {
  id: string;
  label: string;
  sublabel: string;
  kind: 'session' | 'command';
  run: () => void;
}

function fuzzyMatch(query: string, text: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = text.toLowerCase();
  if (hay.includes(q)) return true;
  let qi = 0;
  for (let i = 0; i < hay.length && qi < q.length; i += 1) {
    if (hay[i] === q[qi]) qi += 1;
  }
  return qi === q.length;
}

export const CommandPalette: React.FC = () => {
  const { t } = useI18n();
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    servers,
    serverOrder,
    activeServerId,
    selectSession,
    toggleTerminalDrawer,
    toggleShellDrawer,
    toggleFocusOnly,
    closeDoneWorkers,
    openMemoryInsights,
    setSimModalOpen,
    setModelPickerOpen,
    setViewTab,
    openSettingsModal,
    setAddServerModalOpen,
    toggleTheme,
  } = useWorkbenchStore(
    useShallow((s) => ({
      commandPaletteOpen: s.commandPaletteOpen,
      setCommandPaletteOpen: s.setCommandPaletteOpen,
      servers: s.commandPaletteOpen ? s.servers : EMPTY_SERVERS,
      serverOrder: s.commandPaletteOpen ? s.serverOrder : EMPTY_SERVER_ORDER,
      activeServerId: s.activeServerId,
      selectSession: s.selectSession,
      toggleTerminalDrawer: s.toggleTerminalDrawer,
      toggleShellDrawer: s.toggleShellDrawer,
      toggleFocusOnly: s.toggleFocusOnly,
      closeDoneWorkers: s.closeDoneWorkers,
      openMemoryInsights: s.openMemoryInsights,
      setSimModalOpen: s.setSimModalOpen,
      setModelPickerOpen: s.setModelPickerOpen,
      setViewTab: s.setViewTab,
      openSettingsModal: s.openSettingsModal,
      setAddServerModalOpen: s.setAddServerModalOpen,
      toggleTheme: s.toggleTheme,
    })),
  );

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (commandPaletteOpen) {
      setQuery('');
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [commandPaletteOpen]);

  const actions = useMemo<PaletteAction[]>(() => {
    const sessions = getAllVisibleSessions(servers, serverOrder, activeServerId).map(
      ({ serverId, serverName, session }): PaletteAction => {
        const entry = servers[serverId];
        const prefix = isRemoteServerProfile(entry?.profile) ? `${serverName} · ` : '';
        return {
          id: `sess-${serverId}-${session.name}`,
          label: `${session.name}${session.host ? ` (--host ${session.host})` : ''}`,
          sublabel: `${prefix}${session.repo_name ? `${session.repo_name} · ` : ''}${session.summary || session.status}`,
          kind: 'session',
          run: () => {
            void selectSession(serverId, session.name, { resetBreadcrumbs: true });
            setCommandPaletteOpen(false);
          },
        };
      },
    );

    const commands: PaletteAction[] = [
      {
        id: 'cmd-focus',
        label: t('palette.cmdFocusLabel'),
        sublabel: t('palette.cmdFocusSub'),
        kind: 'command',
        run: () => {
          toggleFocusOnly();
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-close-done',
        label: t('palette.cmdCloseDoneLabel'),
        sublabel: t('palette.cmdCloseDoneSub'),
        kind: 'command',
        run: () => {
          void closeDoneWorkers().catch(() => {});
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-memory',
        label: t('palette.cmdMemoryLabel'),
        sublabel: t('palette.cmdMemorySub'),
        kind: 'command',
        run: () => {
          openMemoryInsights('memory');
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-insights',
        label: t('palette.cmdInsightsLabel'),
        sublabel: t('palette.cmdInsightsSub'),
        kind: 'command',
        run: () => {
          openMemoryInsights('insights');
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-sim',
        label: t('palette.cmdSimLabel'),
        sublabel: t('palette.cmdSimSub'),
        kind: 'command',
        run: () => {
          setCommandPaletteOpen(false);
          setSimModalOpen(true);
        },
      },
      {
        id: 'cmd-shell',
        label: t('palette.cmdShellLabel'),
        sublabel: t('palette.cmdShellSub'),
        kind: 'command',
        run: () => {
          void toggleShellDrawer();
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-terminal',
        label: t('palette.cmdTerminalLabel'),
        sublabel: t('palette.cmdTerminalSub'),
        kind: 'command',
        run: () => {
          toggleTerminalDrawer();
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-diff',
        label: t('palette.cmdDiffLabel'),
        sublabel: t('palette.cmdDiffSub'),
        kind: 'command',
        run: () => {
          setViewTab('diff');
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-report',
        label: t('palette.cmdReportLabel'),
        sublabel: t('palette.cmdReportSub'),
        kind: 'command',
        run: () => {
          setViewTab('report');
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-connection-settings',
        label: t('palette.cmdConnectionLabel'),
        sublabel: t('palette.cmdConnectionSub'),
        kind: 'command',
        run: () => {
          setCommandPaletteOpen(false);
          openSettingsModal('servers');
        },
      },
      {
        id: 'cmd-add-server',
        label: t('palette.cmdAddServerLabel'),
        sublabel: t('palette.cmdAddServerSub'),
        kind: 'command',
        run: () => {
          setCommandPaletteOpen(false);
          setAddServerModalOpen(true);
        },
      },
      {
        id: 'cmd-switch-model',
        label: t('palette.cmdSwitchModelLabel'),
        sublabel: t('palette.cmdSwitchModelSub'),
        kind: 'command',
        run: () => {
          setCommandPaletteOpen(false);
          setModelPickerOpen(true);
        },
      },
      {
        id: 'cmd-theme',
        label: t('palette.cmdThemeLabel'),
        sublabel: t('palette.cmdThemeSub'),
        kind: 'command',
        run: () => {
          toggleTheme();
          setCommandPaletteOpen(false);
        },
      },
    ];

    return [...sessions, ...commands].filter((a) =>
      fuzzyMatch(query, `${a.label} ${a.sublabel}`),
    );
  }, [
    servers,
    serverOrder,
    activeServerId,
    query,
    t,
    selectSession,
    setCommandPaletteOpen,
    toggleTerminalDrawer,
    toggleShellDrawer,
    toggleFocusOnly,
    closeDoneWorkers,
    openMemoryInsights,
    setSimModalOpen,
    setModelPickerOpen,
    setViewTab,
    openSettingsModal,
    setAddServerModalOpen,
    toggleTheme,
  ]);

  if (!commandPaletteOpen) return null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setCommandPaletteOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(actions.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && actions[selectedIndex]) {
      e.preventDefault();
      actions[selectedIndex].run();
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('palette.dialogAria')}
      onClick={() => setCommandPaletteOpen(false)}
    >
      <div className="modal-card" style={{ padding: 12 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Command size={15} style={{ color: 'var(--text-muted)' }} />
          <input
            ref={inputRef}
            className="input"
            style={{ border: 'none', background: 'transparent', padding: '4px 0' }}
            placeholder={t('palette.placeholder')}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={onKeyDown}
          />
          <span className="kbd">Esc</span>
        </div>

        <div
          style={{
            borderTop: '1px solid var(--border-subtle)',
            paddingTop: 6,
            maxHeight: 340,
            overflowY: 'auto',
          }}
        >
          {actions.length === 0 ? (
            <div style={{ padding: 16, textAlign: 'center', color: 'var(--text-muted)' }}>
              {t('palette.empty')}
            </div>
          ) : (
            actions.map((act, idx) => (
              <button
                key={act.id}
                type="button"
                className={`session-item ${idx === selectedIndex ? 'active' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={act.run}
              >
                <div className="session-item-top">
                  <span className="session-name">
                    {act.kind === 'session' ? (
                      <Server size={13} />
                    ) : (
                      <Terminal size={13} />
                    )}
                    <span>{act.label}</span>
                  </span>
                  {idx === selectedIndex && <CornerDownLeft size={12} />}
                </div>
                <div className="session-summary">{act.sublabel}</div>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
