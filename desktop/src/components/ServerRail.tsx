import React from 'react';
import {
  Brain,
  Globe,
  Moon,
  Plus,
  Settings,
  Sun,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkbenchStore } from '../store/workbenchStore';

export const ServerRail: React.FC = () => {
  const { t } = useI18n();
  const {
    servers,
    serverOrder,
    activeServerId,
    theme,
    memoryInsightsOpen,
    settingsModalOpen,
    selectServer,
    setAddServerModalOpen,
    openMemoryInsights,
    setMemoryInsightsOpen,
    openSettingsModal,
    setSettingsModalOpen,
    toggleTheme,
  } = useWorkbenchStore();

  const totalPending = serverOrder.reduce((sum, id) => {
    const st = servers[id]?.state;
    if (!st) return sum;
    const decs = st.decisions.filter((d) => d.status === 'pending').length;
    const dialogs = st.sessions.filter((s) => s.pending_dialog).length;
    return sum + decs + dialogs;
  }, 0);

  return (
    <aside className="server-rail" aria-label={t('rail.ariaLabel')}>
      <button
        type="button"
        className={`rail-btn ${activeServerId === 'all' ? 'active' : ''}`}
        title={t('rail.allServersTitle')}
        aria-label={t('rail.allServersAria')}
        onClick={() => selectServer('all')}
      >
        <Globe size={18} />
        {totalPending > 0 && <span className="rail-badge">{totalPending}</span>}
      </button>

      <div className="rail-divider" />

      {serverOrder.map((id) => {
        const entry = servers[id];
        if (!entry) return null;
        const pendingCount =
          (entry.state?.decisions.filter((d) => d.status === 'pending').length ?? 0) +
          (entry.state?.sessions.filter((s) => s.pending_dialog).length ?? 0);
        const dotColor =
          entry.connectionStatus === 'connected'
            ? entry.profile.color || 'var(--green)'
            : entry.connectionStatus === 'connecting'
              ? 'var(--amber)'
              : 'var(--red)';
        const initials = entry.profile.name.slice(0, 2).toUpperCase();
        const connLabel = t(`conn.${entry.connectionStatus}`);

        return (
          <button
            key={id}
            type="button"
            className={`rail-btn ${activeServerId === id ? 'active' : ''}`}
            title={t('rail.serverTitle', {
              name: entry.profile.name,
              status: connLabel,
            })}
            aria-label={t('rail.serverAria', { name: entry.profile.name })}
            onClick={() => selectServer(id)}
          >
            <span className="mono" style={{ fontSize: 11.5, fontWeight: 700 }}>
              {initials}
            </span>
            <span className="rail-dot" style={{ background: dotColor }} />
            {pendingCount > 0 && <span className="rail-badge">{pendingCount}</span>}
          </button>
        );
      })}

      <button
        type="button"
        className="rail-btn"
        title={t('rail.addServerTitle')}
        aria-label={t('rail.addServerAria')}
        onClick={() => setAddServerModalOpen(true)}
      >
        <Plus size={18} />
      </button>

      <div className="rail-spacer" />

      <button
        type="button"
        className={`rail-btn ${memoryInsightsOpen ? 'active' : ''}`}
        title={
          memoryInsightsOpen
            ? t('rail.memoryCloseTitle')
            : t('rail.memoryOpenTitle')
        }
        aria-label={t('rail.memoryAria')}
        aria-pressed={memoryInsightsOpen}
        onClick={() =>
          memoryInsightsOpen
            ? setMemoryInsightsOpen(false)
            : openMemoryInsights('memory')
        }
      >
        <Brain size={17} />
      </button>

      <button
        type="button"
        className="rail-btn"
        title={theme === 'dark' ? t('rail.switchLightTitle') : t('rail.switchDarkTitle')}
        aria-label={t('rail.toggleThemeAria')}
        onClick={toggleTheme}
      >
        {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
      </button>

      <button
        type="button"
        className={`rail-btn ${settingsModalOpen ? 'active' : ''}`}
        title={settingsModalOpen ? t('rail.settingsCloseTitle') : t('rail.settingsOpenTitle')}
        aria-label={t('rail.settingsAria')}
        aria-pressed={settingsModalOpen}
        onClick={() =>
          settingsModalOpen
            ? setSettingsModalOpen(false)
            : openSettingsModal('appearance')
        }
      >
        <Settings size={16} />
      </button>
    </aside>
  );
};
