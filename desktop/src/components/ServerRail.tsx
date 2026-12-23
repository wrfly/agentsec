import React from 'react';
import {
  Brain,
  Globe,
  Moon,
  Plus,
  Settings,
  Sparkles,
  Sun,
} from 'lucide-react';
import { useWorkbenchStore } from '../store/workbenchStore';

export const ServerRail: React.FC = () => {
  const {
    mode,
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
    toggleDemoMode,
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
    <aside className="server-rail" aria-label="服务器列表">
      <button
        type="button"
        className={`rail-btn ${activeServerId === 'all' ? 'active' : ''}`}
        title="All Servers（全局聚合视图）"
        aria-label="All Servers"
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

        return (
          <button
            key={id}
            type="button"
            className={`rail-btn ${activeServerId === id ? 'active' : ''}`}
            title={`${entry.profile.name} (${entry.connectionStatus})`}
            aria-label={`服务器 ${entry.profile.name}`}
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
        title="添加 / 导入 SSH 服务器"
        aria-label="添加服务器"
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
            ? '关闭记忆与洞察中心'
            : '记忆与洞察中心 (Memory v2 & Insights)'
        }
        aria-label="记忆与洞察"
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
        className={`rail-btn ${mode === 'demo' ? 'active' : ''}`}
        title={
          mode === 'demo'
            ? '退出离线演示模式（恢复真实服务器连接）'
            : '开启离线演示模式 (Demo Mode)'
        }
        aria-label={mode === 'demo' ? '退出离线演示模式' : '开启离线演示模式'}
        aria-pressed={mode === 'demo'}
        onClick={() => void toggleDemoMode()}
      >
        <Sparkles size={17} />
      </button>

      <button
        type="button"
        className="rail-btn"
        title={theme === 'dark' ? '切换为浅色主题' : '切换为深色主题'}
        aria-label="切换主题"
        onClick={toggleTheme}
      >
        {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
      </button>

      <button
        type="button"
        className={`rail-btn ${settingsModalOpen ? 'active' : ''}`}
        title={settingsModalOpen ? '关闭设置 (Ctrl/⌘ + ,)' : '设置 (Ctrl/⌘ + ,)'}
        aria-label="设置"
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
