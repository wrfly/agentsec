import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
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
  TerminalSquare,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  resolveEffectiveSessionStatus,
  sessionCacheKey,
  useWorkbenchStore,
} from '../store/workbenchStore';
import type { ServerRuntimeEntry } from '../types/protocol';
import {
  buildQuotaTooltip,
  computeQuotaRemainingPct,
  formatExactPct,
  formatTokenCount,
  getQuotaRemainingSeverity,
} from '../utils/metrics';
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
    turnsCache,
    theme,
    memoryInsightsOpen,
    settingsModalOpen,
    anyOverlayOpen,
    shellDrawerOpen,
    shellTabs,
    selectServer,
    renameServer,
    refreshAllServers,
    setAddServerModalOpen,
    openMemoryInsights,
    setMemoryInsightsOpen,
    openSettingsModal,
    setSettingsModalOpen,
    toggleShellDrawer,
    closeAllOverlays,
    toggleTheme,
  } = useWorkbenchStore(
    useShallow((s) => ({
      mode: s.mode,
      servers: s.servers,
      serverOrder: s.serverOrder,
      activeServerId: s.activeServerId,
      selectedServerId: s.selectedServerId,
      turnsCache: s.turnsCache,
      theme: s.theme,
      memoryInsightsOpen: s.memoryInsightsOpen,
      settingsModalOpen: s.settingsModalOpen,
      anyOverlayOpen:
        s.memoryInsightsOpen ||
        s.settingsModalOpen ||
        s.commandPaletteOpen ||
        s.addServerModalOpen ||
        s.simModalOpen ||
        s.helpModalOpen ||
        s.spawnModalOpen ||
        s.modelPickerOpen,
      shellDrawerOpen: s.shellDrawerOpen,
      shellTabs: s.shellTabs,
      selectServer: s.selectServer,
      renameServer: s.renameServer,
      refreshAllServers: s.refreshAllServers,
      setAddServerModalOpen: s.setAddServerModalOpen,
      openMemoryInsights: s.openMemoryInsights,
      setMemoryInsightsOpen: s.setMemoryInsightsOpen,
      openSettingsModal: s.openSettingsModal,
      setSettingsModalOpen: s.setSettingsModalOpen,
      toggleShellDrawer: s.toggleShellDrawer,
      closeAllOverlays: s.closeAllOverlays,
      toggleTheme: s.toggleTheme,
    })),
  );

  const [serverMenuOpen, setServerMenuOpen] = useState(false);
  const [renamingServerId, setRenamingServerId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const popoverWrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  // Never keep the upward server popover floating above an open modal/drawer
  useEffect(() => {
    if (anyOverlayOpen && serverMenuOpen) {
      setServerMenuOpen(false);
    }
  }, [anyOverlayOpen, serverMenuOpen]);

  useEffect(() => {
    if (renamingServerId && !servers[renamingServerId]) {
      setRenamingServerId(null);
      setRenameDraft('');
    }
  }, [renamingServerId, servers]);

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
          triggerRef.current?.focus();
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

  const isMultiServerAllView =
    activeServerId === 'all' && serverOrder.length > 1;

  const singleStatusEntry =
    activeServerId === 'all'
      ? servers[serverOrder[0]]
      : currentServerEntry;

  const capsuleDotColor = useMemo(() => {
    if (serverOrder.length === 0) return 'var(--text-muted)';
    if (!isMultiServerAllView) {
      return getServerDotColor(singleStatusEntry);
    }
    if (connectedCount === serverOrder.length) return 'var(--green)';
    if (connectedCount > 0 || connectingCount > 0) return 'var(--amber)';
    return 'var(--red)';
  }, [
    isMultiServerAllView,
    singleStatusEntry,
    serverOrder.length,
    connectedCount,
    connectingCount,
  ]);

  const capsuleLabel = useMemo(() => {
    if (serverOrder.length === 0) {
      return t('statusbar.noServer');
    }
    if (isMultiServerAllView) {
      return t('statusbar.allServersCapsule', { count: serverOrder.length });
    }
    if (singleStatusEntry) {
      return (
        formatShortServerName(singleStatusEntry.profile.name) ||
        singleStatusEntry.profile.name
      );
    }
    return t('statusbar.noServer');
  }, [isMultiServerAllView, singleStatusEntry, serverOrder.length, t]);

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

  const connStatusClass = useMemo(() => {
    if (isMultiServerAllView) {
      if (connectedCount === serverOrder.length) return 'connected';
      if (connectedCount > 0 || connectingCount > 0) return 'connecting';
      return 'disconnected';
    }
    return singleStatusEntry?.connectionStatus ?? 'disconnected';
  }, [
    isMultiServerAllView,
    connectedCount,
    connectingCount,
    serverOrder.length,
    singleStatusEntry?.connectionStatus,
  ]);

  const connStatusText = useMemo(() => {
    if (isMultiServerAllView) {
      if (connectedCount === 0 && connectingCount > 0) {
        return t('statusbar.connConnecting');
      }
      return t('statusbar.connectedRatio', {
        connected: connectedCount,
        total: serverOrder.length,
      });
    }
    return connStatusLabel(singleStatusEntry?.connectionStatus);
  }, [
    isMultiServerAllView,
    connectedCount,
    connectingCount,
    serverOrder.length,
    singleStatusEntry?.connectionStatus,
    t,
  ]);

  const connErrorTooltip = useMemo(() => {
    if (isMultiServerAllView) {
      const errs = serverOrder
        .map((id) => {
          const entry = servers[id];
          return entry?.error ? `${entry.profile.name}: ${entry.error}` : '';
        })
        .filter(Boolean);
      return errs.length > 0 ? errs.join(' · ') : undefined;
    }
    return singleStatusEntry?.error || undefined;
  }, [isMultiServerAllView, serverOrder, servers, singleStatusEntry?.error]);

  const { workerCount, runningCount, attentionCount } = useMemo(() => {
    let totalWorkers = 0;
    let running = 0;
    let attention = 0;
    for (const sid of visibleServerIds) {
      const sessions = servers[sid]?.state?.sessions ?? [];
      for (const s of sessions) {
        if (s.role === 'secretary' || s.name === 'secretary') continue;
        totalWorkers += 1;
        const effStatus = resolveEffectiveSessionStatus(
          s,
          turnsCache[sessionCacheKey(sid, s.name)],
        );
        if (effStatus === 'running') running += 1;
        if (
          effStatus === 'waiting_permission' ||
          effStatus === 'blocked' ||
          effStatus === 'needs_attention'
        ) {
          attention += 1;
        }
      }
    }
    return { workerCount: totalWorkers, runningCount: running, attentionCount: attention };
  }, [visibleServerIds, servers, turnsCache]);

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

  const costSpendTooltip = useMemo(() => {
    if (!cost) return '';
    const parts: string[] = [
      `$${cost.today_usd.toFixed(2)}${
        cost.daily_budget_usd ? ` / $${cost.daily_budget_usd.toFixed(0)}` : ''
      }`,
    ];
    if (
      typeof cost.tokens_today === 'number' &&
      Number.isFinite(cost.tokens_today) &&
      cost.tokens_today > 0
    ) {
      parts.push(
        t('metrics.todayTokens', { total: formatTokenCount(cost.tokens_today) }),
      );
    }
    if (
      typeof cost.cache_hit_rate === 'number' &&
      Number.isFinite(cost.cache_hit_rate)
    ) {
      parts.push(
        t('metrics.todayCacheTooltip', {
          pct: formatExactPct(cost.cache_hit_rate),
        }),
      );
      if (cost.token_breakdown_today) {
        parts.push(
          t('metrics.tokenBreakdown', {
            read: formatTokenCount(cost.token_breakdown_today.cache_read_tokens),
            input: formatTokenCount(cost.token_breakdown_today.input_tokens),
            write: formatTokenCount(cost.token_breakdown_today.cache_creation_tokens),
            output: formatTokenCount(cost.token_breakdown_today.output_tokens),
          }),
        );
      }
    }
    return t('statusbar.costTitle', { detail: parts.join(' · ') });
  }, [cost, t]);

  const quota5h = useMemo(() => {
    const remaining = computeQuotaRemainingPct(cost?.agy_5h_used_pct);
    if (remaining === null || cost?.agy_5h_used_pct === undefined) return null;
    const roundedPct = Math.round(remaining);
    const severity = getQuotaRemainingSeverity(remaining);
    const resetTime = formatQuotaResetTime(cost.agy_5h_reset_at);
    const tooltip = buildQuotaTooltip(t, {
      windowLabel: '5h',
      usedPct: cost.agy_5h_used_pct,
      resetTime,
    });
    return { remaining, roundedPct, severity, tooltip };
  }, [cost?.agy_5h_used_pct, cost?.agy_5h_reset_at, t]);

  const quota7d = useMemo(() => {
    const remaining = computeQuotaRemainingPct(cost?.agy_7d_used_pct);
    if (remaining === null || cost?.agy_7d_used_pct === undefined) return null;
    const roundedPct = Math.round(remaining);
    const severity = getQuotaRemainingSeverity(remaining);
    const resetTime = formatQuotaResetTime(cost.agy_7d_reset_at);
    const tooltip = buildQuotaTooltip(t, {
      windowLabel: '7d',
      usedPct: cost.agy_7d_used_pct,
      resetTime,
    });
    return { remaining, roundedPct, severity, tooltip };
  }, [cost?.agy_7d_used_pct, cost?.agy_7d_reset_at, t]);

  const startRenameServer = (serverId: string, currentName: string) => {
    setRenamingServerId(serverId);
    setRenameDraft(currentName);
  };

  const cancelRenameServer = () => {
    setRenamingServerId(null);
    setRenameDraft('');
  };

  const commitRenameServer = async (serverId: string) => {
    const draft = renameDraft;
    setRenamingServerId(null);
    setRenameDraft('');
    await renameServer(serverId, draft);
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
            ref={triggerRef}
            type="button"
            className={`statusbar-server-trigger ${serverMenuOpen ? 'active' : ''}`}
            data-testid="statusbar-server-trigger"
            aria-label={t('statusbar.serverSwitcherAria')}
            aria-haspopup="dialog"
            aria-expanded={serverMenuOpen}
            aria-controls={serverMenuOpen ? 'statusbar-server-popover' : undefined}
            title={t('statusbar.serverSwitcherTitle', { name: capsuleLabel })}
            onClick={() => {
              if (!serverMenuOpen) {
                if (anyOverlayOpen) {
                  closeAllOverlays();
                }
                setServerMenuOpen(true);
              } else {
                setServerMenuOpen(false);
              }
            }}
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
              id="statusbar-server-popover"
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
                              if (e.nativeEvent.isComposing) return;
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
            className={`statusbar-item conn-${connStatusClass}`}
            data-testid="statusbar-conn-status"
            title={connErrorTooltip}
          >
            <span
              className="statusbar-dot"
              style={{ background: capsuleDotColor }}
              aria-hidden="true"
            />
            <span>{connStatusText}</span>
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
          >
            <span
              className="statusbar-cost-spend"
              data-testid="statusbar-cost-spend"
              title={costSpendTooltip}
            >
              <DollarSign size={11} style={{ color: 'var(--green)' }} aria-hidden="true" />
              <span>
                {cost.today_usd.toFixed(2)}
                {cost.daily_budget_usd ? `/${cost.daily_budget_usd.toFixed(0)}` : ''}
              </span>
            </span>
            {quota5h && (
              <span
                className={`statusbar-quota-sep statusbar-quota-item quota-${quota5h.severity}`}
                data-testid="statusbar-quota-5h"
                data-severity={quota5h.severity}
                data-remaining-pct={quota5h.roundedPct}
                title={quota5h.tooltip}
              >
                <span className="statusbar-quota-label">5h</span>
                {' '}
                <span
                  className="statusbar-quota-track"
                  role="progressbar"
                  aria-label={quota5h.tooltip}
                  aria-valuenow={quota5h.roundedPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <span
                    className="statusbar-quota-fill"
                    data-testid="statusbar-quota-5h-fill"
                    style={{ width: `${quota5h.remaining}%` }}
                  />
                </span>
                <span
                  className="statusbar-quota-pct"
                  data-testid="statusbar-quota-5h-pct"
                >
                  {quota5h.roundedPct}%
                </span>
              </span>
            )}
            {quota7d && (
              <span
                className={`statusbar-quota-sep statusbar-quota-item quota-${quota7d.severity}`}
                data-testid="statusbar-quota-7d"
                data-severity={quota7d.severity}
                data-remaining-pct={quota7d.roundedPct}
                title={quota7d.tooltip}
              >
                <span className="statusbar-quota-label">7d</span>
                {' '}
                <span
                  className="statusbar-quota-track"
                  role="progressbar"
                  aria-label={quota7d.tooltip}
                  aria-valuenow={quota7d.roundedPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <span
                    className="statusbar-quota-fill"
                    data-testid="statusbar-quota-7d-fill"
                    style={{ width: `${quota7d.remaining}%` }}
                  />
                </span>
                <span
                  className="statusbar-quota-pct"
                  data-testid="statusbar-quota-7d-pct"
                >
                  {quota7d.roundedPct}%
                </span>
              </span>
            )}
          </span>
        )}
      </div>

      {/* Right: Integrated Shell, Memory, Theme, Settings Action Buttons */}
      <div className="statusbar-right">
        <button
          type="button"
          className={`statusbar-btn ${shellDrawerOpen ? 'active' : ''}`}
          data-testid="statusbar-shell-btn"
          title={
            shellDrawerOpen
              ? t('statusbar.shellHideTitle')
              : t('statusbar.shellOpenTitle')
          }
          aria-label={t('statusbar.shellAria')}
          aria-pressed={shellDrawerOpen}
          onClick={() => {
            setServerMenuOpen(false);
            void toggleShellDrawer();
          }}
        >
          <TerminalSquare size={13} aria-hidden="true" />
          <span className="statusbar-btn-label">{t('statusbar.shellLabel')}</span>
          {shellTabs.length > 0 && (
            <span className="statusbar-shell-count mono">{shellTabs.length}</span>
          )}
        </button>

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
