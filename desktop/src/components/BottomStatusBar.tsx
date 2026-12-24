import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Brain,
  Check,
  ChevronUp,
  DollarSign,
  Globe,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  useWorkbenchStore,
} from '../store/workbenchStore';
import type { ServerRuntimeEntry } from '../types/protocol';
import { formatQuotaResetTime } from './RightInspector';

function getServerDotColor(entry?: ServerRuntimeEntry): string {
  if (!entry) return 'var(--text-muted)';
  if (entry.connectionStatus === 'connected') {
    return entry.profile.color || 'var(--green)';
  }
  if (entry.connectionStatus === 'connecting') {
    return 'var(--amber)';
  }
  return 'var(--red)';
}

function getPendingCount(entry?: ServerRuntimeEntry): number {
  const st = entry?.state;
  if (!st) return 0;
  const decs = st.decisions.filter((d) => d.status === 'pending').length;
  const dialogs = st.sessions.filter((s) => s.pending_dialog).length;
  return decs + dialogs;
}

export const BottomStatusBar: React.FC = () => {
  const { t } = useI18n();
  const {
    mode,
    servers,
    serverOrder,
    activeServerId,
    selectedServerId,
    theme,
    memoryInsightsOpen,
    settingsModalOpen,
    selectServer,
    renameServer,
    refreshAllServers,
    setAddServerModalOpen,
    openMemoryInsights,
    setMemoryInsightsOpen,
    openSettingsModal,
    setSettingsModalOpen,
    toggleTheme,
  } = useWorkbenchStore();

  const [serverMenuOpen, setServerMenuOpen] = useState(false);
  const [renamingServerId, setRenamingServerId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const popoverWrapRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (renamingServerId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingServerId]);

  useEffect(() => {
    if (!serverMenuOpen) {
      setRenamingServerId(null);
      setRenameDraft('');
      return;
    }

    const onMouseDown = (e: MouseEvent) => {
      if (
        popoverWrapRef.current &&
        !popoverWrapRef.current.contains(e.target as Node)
      ) {
        setServerMenuOpen(false);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (renamingServerId) {
          setRenamingServerId(null);
          setRenameDraft('');
        } else {
          setServerMenuOpen(false);
        }
      }
    };

    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [serverMenuOpen, renamingServerId]);

  const totalPending = useMemo(
    () => serverOrder.reduce((sum, id) => sum + getPendingCount(servers[id]), 0),
    [serverOrder, servers],
  );

  const visibleServerIds = useMemo(
    () => (activeServerId === 'all' ? serverOrder : [activeServerId]),
    [activeServerId, serverOrder],
  );

  const currentServerEntry =
    activeServerId !== 'all'
      ? servers[activeServerId] ?? servers[selectedServerId]
      : undefined;

  const connectedCount = useMemo(
    () =>
      serverOrder.filter((id) => servers[id]?.connectionStatus === 'connected')
        .length,
    [serverOrder, servers],
  );

  const connectingCount = useMemo(
    () =>
      serverOrder.filter((id) => servers[id]?.connectionStatus === 'connecting')
        .length,
    [serverOrder, servers],
  );

  const capsuleDotColor = useMemo(() => {
    if (activeServerId !== 'all') {
      return getServerDotColor(currentServerEntry);
    }
    if (serverOrder.length === 0) return 'var(--text-muted)';
    if (connectedCount === serverOrder.length) return 'var(--green)';
    if (connectedCount > 0 || connectingCount > 0) return 'var(--amber)';
    return 'var(--red)';
  }, [
    activeServerId,
    currentServerEntry,
    serverOrder.length,
    connectedCount,
    connectingCount,
  ]);

  const capsuleLabel = useMemo(() => {
    if (activeServerId === 'all') {
      return t('statusbar.allServersCapsule', { count: serverOrder.length });
    }
    if (currentServerEntry) {
      return (
        formatShortServerName(currentServerEntry.profile.name) ||
        currentServerEntry.profile.name
      );
    }
    return t('statusbar.noServer');
  }, [activeServerId, currentServerEntry, serverOrder.length, t]);

  const capsulePending =
    activeServerId === 'all'
      ? totalPending
      : getPendingCount(currentServerEntry);

  const connStatusLabel = (status?: ServerRuntimeEntry['connectionStatus']): string => {
    if (status === 'connected') return t('statusbar.connConnected');
    if (status === 'connecting') return t('statusbar.connConnecting');
    if (status === 'error') return t('statusbar.connError');
    return t('statusbar.connDisconnected');
  };

  const singleStatusEntry =
    activeServerId === 'all'
      ? servers[serverOrder[0]]
      : currentServerEntry;

  const { workerCount, runningCount, attentionCount } = useMemo(() => {
    let totalWorkers = 0;
    let running = 0;
    let attention = 0;
    for (const sid of visibleServerIds) {
      const sessions = servers[sid]?.state?.sessions ?? [];
      for (const s of sessions) {
        if (s.role === 'secretary' || s.name === 'secretary') continue;
        totalWorkers += 1;
        if (s.status === 'running') running += 1;
        if (
          s.status === 'waiting_permission' ||
          s.status === 'blocked' ||
          s.status === 'needs_attention'
        ) {
          attention += 1;
        }
      }
    }
    return { workerCount: totalWorkers, runningCount: running, attentionCount: attention };
  }, [visibleServerIds, servers]);

  const cost = useMemo(() => {
    if (activeServerId !== 'all' && servers[activeServerId]?.state?.cost) {
      return servers[activeServerId].state?.cost;
    }
    if (servers[selectedServerId]?.state?.cost) {
      return servers[selectedServerId].state?.cost;
    }
    for (const sid of visibleServerIds) {
      if (servers[sid]?.state?.cost) {
        return servers[sid].state?.cost;
      }
    }
    return undefined;
  }, [activeServerId, selectedServerId, visibleServerIds, servers]);

  const costTooltipDetail = useMemo(() => {
    if (!cost) return '';
    const parts: string[] = [
      `$${cost.today_usd.toFixed(2)}${
        cost.daily_budget_usd ? ` / $${cost.daily_budget_usd.toFixed(0)}` : ''
      }`,
    ];
    if (cost.agy_5h_used_pct !== undefined) {
      const reset = formatQuotaResetTime(cost.agy_5h_reset_at);
      parts.push(`5h ${cost.agy_5h_used_pct}%${reset ? ` (${reset})` : ''}`);
    }
    if (cost.agy_7d_used_pct !== undefined) {
      const reset = formatQuotaResetTime(cost.agy_7d_reset_at);
      parts.push(`7d ${cost.agy_7d_used_pct}%${reset ? ` (${reset})` : ''}`);
    }
    return parts.join(' · ');
  }, [cost]);

  const startRenameServer = (serverId: string, currentName: string) => {
    setRenamingServerId(serverId);
    setRenameDraft(currentName);
  };

  const cancelRenameServer = () => {
    setRenamingServerId(null);
    setRenameDraft('');
  };

  const commitRenameServer = async (serverId: string) => {
    await renameServer(serverId, renameDraft);
    setRenamingServerId(null);
    setRenameDraft('');
  };

  const handleSelectServer = (targetId: string) => {
    selectServer(targetId);
    setServerMenuOpen(false);
  };

  return (
    <footer
      className="bottom-statusbar"
      aria-label={t('statusbar.ariaLabel')}
      data-testid="bottom-statusbar"
    >
      {/* Left: Server Switcher Capsule + Upward Popover */}
      <div className="statusbar-left">
        <div ref={popoverWrapRef} className="statusbar-server-wrap">
          <button
            type="button"
            className={`statusbar-server-trigger ${serverMenuOpen ? 'active' : ''}`}
            data-testid="statusbar-server-trigger"
            aria-label={t('statusbar.serverSwitcherAria')}
            aria-haspopup="dialog"
            aria-expanded={serverMenuOpen}
            title={t('statusbar.serverSwitcherTitle', { name: capsuleLabel })}
            onClick={() => setServerMenuOpen((open) => !open)}
          >
            <span
              className="statusbar-dot"
              style={{ background: capsuleDotColor }}
              aria-hidden="true"
            />
            <span className="statusbar-server-label">{capsuleLabel}</span>
            {capsulePending > 0 && (
              <span className="statusbar-badge mono">{capsulePending}</span>
            )}
            <ChevronUp
              size={11}
              className={`statusbar-chevron ${serverMenuOpen ? 'open' : ''}`}
              aria-hidden="true"
            />
          </button>

          {serverMenuOpen && (
            <div
              className="statusbar-server-popover"
              role="dialog"
              aria-label={t('statusbar.serverMenuAria')}
              data-testid="statusbar-server-popover"
            >
              <div className="statusbar-popover-header">
                <span className="statusbar-popover-title">
                  {t('statusbar.serverMenuTitle')}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm statusbar-popover-refresh"
                  aria-label={t('settings.serversRefresh')}
                  title={t('settings.serversRefresh')}
                  onClick={() => void refreshAllServers()}
                >
                  <RefreshCw size={12} />
                </button>
              </div>

              <button
                type="button"
                className={`statusbar-server-row interactive ${
                  activeServerId === 'all' ? 'active' : ''
                }`}
                title={t('statusbar.allServersTitle')}
                aria-label={t('statusbar.allServersAria')}
                onClick={() => handleSelectServer('all')}
              >
                <span className="statusbar-server-row-left">
                  <Globe size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  <span className="statusbar-server-row-name">
                    {t('common.allServers')}
                  </span>
                  <span className="tag mono">{serverOrder.length}</span>
                </span>
                <span className="statusbar-server-row-right">
                  {totalPending > 0 && (
                    <span className="statusbar-badge mono">{totalPending}</span>
                  )}
                  {activeServerId === 'all' && (
                    <Check size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  )}
                </span>
              </button>

              <div className="statusbar-popover-divider" />

              <div className="statusbar-popover-list">
                {serverOrder.map((id) => {
                  const entry = servers[id];
                  if (!entry) return null;
                  const isCurrent = activeServerId === id;
                  const isEditing = renamingServerId === id;
                  const pendingCount = getPendingCount(entry);
                  const dotColor = getServerDotColor(entry);
                  const statusText = connStatusLabel(entry.connectionStatus);

                  if (isEditing) {
                    return (
                      <div
                        key={id}
                        className={`statusbar-server-row editing ${
                          isCurrent ? 'active' : ''
                        }`}
                      >
                        <div className="statusbar-rename-form">
                          <Server
                            size={12}
                            style={{ color: 'var(--text-muted)', flexShrink: 0 }}
                          />
                          <input
                            ref={renameInputRef}
                            className="input statusbar-rename-input"
                            aria-label={t('settings.serversRenameInputAria')}
                            placeholder={t('settings.serversRenamePlaceholder')}
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                e.stopPropagation();
                                void commitRenameServer(id);
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                cancelRenameServer();
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-sm btn-primary statusbar-rename-action"
                            aria-label={t('settings.serversRenameSaveAria')}
                            title={t('settings.serversRenameSaveTitle')}
                            onClick={() => void commitRenameServer(id)}
                          >
                            <Check size={12} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost statusbar-rename-action"
                            aria-label={t('settings.serversRenameCancelAria')}
                            title={t('settings.serversRenameCancelTitle')}
                            onClick={cancelRenameServer}
                          >
                            <X size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={id}
                      className={`statusbar-server-row interactive ${
                        isCurrent ? 'active' : ''
                      }`}
                    >
                      <button
                        type="button"
                        className="statusbar-server-select-btn"
                        title={t('statusbar.serverTitle', {
                          name: entry.profile.name,
                          status: statusText,
                        })}
                        aria-label={t('statusbar.serverAria', {
                          name: entry.profile.name,
                        })}
                        onClick={() => handleSelectServer(id)}
                      >
                        <span className="statusbar-server-row-left">
                          <span
                            className="statusbar-dot"
                            style={{ background: dotColor }}
                            aria-hidden="true"
                          />
                          <span className="statusbar-server-row-name">
                            {entry.profile.name}
                          </span>
                        </span>
                        <span className="statusbar-server-row-right">
                          <span
                            className={`statusbar-conn-pill ${entry.connectionStatus}`}
                          >
                            {statusText}
                          </span>
                          {pendingCount > 0 && (
                            <span className="statusbar-badge mono">
                              {pendingCount}
                            </span>
                          )}
                          {isCurrent && (
                            <Check
                              size={13}
                              style={{ color: 'var(--accent)', flexShrink: 0 }}
                            />
                          )}
                        </span>
                      </button>

                      <button
                        type="button"
                        className="btn btn-ghost btn-sm statusbar-rename-btn"
                        aria-label={t('settings.serversRenameBtnAria', {
                          name: entry.profile.name,
                        })}
                        title={t('settings.serversRenameBtnTitle')}
                        onClick={(e) => {
                          e.stopPropagation();
                          startRenameServer(id, entry.profile.name);
                        }}
                      >
                        <Pencil size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="statusbar-popover-divider" />

              <button
                type="button"
                className="statusbar-add-server-btn"
                title={t('statusbar.addServerTitle')}
                aria-label={t('statusbar.addServerAria')}
                onClick={() => {
                  setServerMenuOpen(false);
                  setAddServerModalOpen(true);
                }}
              >
                <Plus size={13} />
                <span>{t('statusbar.addServerLabel')}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Center: Compact Connection / Demo, Running Workers, Cost & Quota Glance */}
      <div className="statusbar-center" data-testid="statusbar-center">
        {mode === 'demo' ? (
          <span
            className="statusbar-pill demo"
            data-testid="statusbar-demo-badge"
            title={t('statusbar.demoBadgeTitle')}
          >
            <span className="statusbar-dot" style={{ background: 'var(--purple)' }} />
            <span>{t('statusbar.demoBadge')}</span>
          </span>
        ) : serverOrder.length > 0 ? (
          <span
            className={`statusbar-item conn-${
              activeServerId === 'all' && serverOrder.length > 1
                ? connectedCount === serverOrder.length
                  ? 'connected'
                  : connectedCount > 0
                    ? 'connecting'
                    : 'disconnected'
                : singleStatusEntry?.connectionStatus ?? 'disconnected'
            }`}
            data-testid="statusbar-conn-status"
            title={singleStatusEntry?.error || undefined}
          >
            <span
              className="statusbar-dot"
              style={{ background: capsuleDotColor }}
              aria-hidden="true"
            />
            <span>
              {activeServerId === 'all' && serverOrder.length > 1
                ? t('statusbar.connectedRatio', {
                    connected: connectedCount,
                    total: serverOrder.length,
                  })
                : connStatusLabel(singleStatusEntry?.connectionStatus)}
            </span>
          </span>
        ) : null}

        {workerCount > 0 && (
          <span
            className={`statusbar-item ${runningCount > 0 ? 'running' : ''}`}
            data-testid="statusbar-workers-status"
            title={t('statusbar.runningWorkersTitle', { count: runningCount })}
          >
            <Activity size={11} aria-hidden="true" />
            <span>{t('statusbar.runningWorkers', { count: runningCount })}</span>
          </span>
        )}

        {attentionCount > 0 && (
          <span
            className="statusbar-pill warn"
            data-testid="statusbar-attention-status"
          >
            <AlertCircle size={11} aria-hidden="true" />
            <span>{t('statusbar.attentionWorkers', { count: attentionCount })}</span>
          </span>
        )}

        {cost && (
          <span
            className="statusbar-item mono statusbar-cost"
            data-testid="statusbar-cost-glance"
            title={t('statusbar.costTitle', { detail: costTooltipDetail })}
          >
            <DollarSign size={11} style={{ color: 'var(--green)' }} aria-hidden="true" />
            <span>
              {cost.today_usd.toFixed(2)}
              {cost.daily_budget_usd ? `/${cost.daily_budget_usd.toFixed(0)}` : ''}
            </span>
            {cost.agy_5h_used_pct !== undefined && (
              <span className="statusbar-quota-sep">5h {cost.agy_5h_used_pct}%</span>
            )}
            {cost.agy_7d_used_pct !== undefined && (
              <span className="statusbar-quota-sep">7d {cost.agy_7d_used_pct}%</span>
            )}
          </span>
        )}
      </div>

      {/* Right: Memory, Theme, Settings Action Buttons */}
      <div className="statusbar-right">
        <button
          type="button"
          className={`statusbar-btn ${memoryInsightsOpen ? 'active' : ''}`}
          title={
            memoryInsightsOpen
              ? t('statusbar.memoryCloseTitle')
              : t('statusbar.memoryOpenTitle')
          }
          aria-label={t('statusbar.memoryAria')}
          aria-pressed={memoryInsightsOpen}
          onClick={() => {
            setServerMenuOpen(false);
            if (memoryInsightsOpen) {
              setMemoryInsightsOpen(false);
            } else {
              openMemoryInsights('memory');
            }
          }}
        >
          <Brain size={13} aria-hidden="true" />
          <span className="statusbar-btn-label">{t('statusbar.memoryLabel')}</span>
        </button>

        <button
          type="button"
          className="statusbar-btn statusbar-icon-btn"
          title={
            theme === 'dark'
              ? t('statusbar.switchLightTitle')
              : t('statusbar.switchDarkTitle')
          }
          aria-label={t('statusbar.toggleThemeAria')}
          onClick={() => {
            setServerMenuOpen(false);
            toggleTheme();
          }}
        >
          {theme === 'dark' ? (
            <Sun size={13} aria-hidden="true" />
          ) : (
            <Moon size={13} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          className={`statusbar-btn ${settingsModalOpen ? 'active' : ''}`}
          title={
            settingsModalOpen
              ? t('statusbar.settingsCloseTitle')
              : t('statusbar.settingsOpenTitle')
          }
          aria-label={t('statusbar.settingsAria')}
          aria-pressed={settingsModalOpen}
          onClick={() => {
            setServerMenuOpen(false);
            if (settingsModalOpen) {
              setSettingsModalOpen(false);
            } else {
              openSettingsModal('appearance');
            }
          }}
        >
          <Settings size={13} aria-hidden="true" />
          <span className="statusbar-btn-label">{t('statusbar.settingsLabel')}</span>
        </button>
      </div>
    </footer>
  );
};
