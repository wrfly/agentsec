import React, { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Activity,
  AlertCircle,
  Brain,
  DollarSign,
  Globe,
  Moon,
  Settings,
  Sun,
  TerminalSquare,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  isRemoteServerProfile,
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

export const BottomStatusBar: React.FC = () => {
  const { t } = useI18n();
  const {
    mode,
    activeEntry,
    activeServerId,
    turnsCache,
    theme,
    memoryInsightsOpen,
    settingsModalOpen,
    shellDrawerOpen,
    shellTabs,
    openMemoryInsights,
    setMemoryInsightsOpen,
    openSettingsModal,
    setSettingsModalOpen,
    toggleShellDrawer,
    toggleTheme,
  } = useWorkbenchStore(
    useShallow((s) => {
      const sid =
        (s.activeServerId && s.activeServerId !== 'all' ? s.activeServerId : '') ||
        s.selectedServerId ||
        s.serverOrder[0] ||
        '';
      return {
        mode: s.mode,
        activeEntry: sid ? s.servers[sid] : undefined,
        activeServerId: sid,
        turnsCache: s.turnsCache,
        theme: s.theme,
        memoryInsightsOpen: s.memoryInsightsOpen,
        settingsModalOpen: s.settingsModalOpen,
        shellDrawerOpen: s.shellDrawerOpen,
        shellTabs: s.shellTabs,
        openMemoryInsights: s.openMemoryInsights,
        setMemoryInsightsOpen: s.setMemoryInsightsOpen,
        openSettingsModal: s.openSettingsModal,
        setSettingsModalOpen: s.setSettingsModalOpen,
        toggleShellDrawer: s.toggleShellDrawer,
        toggleTheme: s.toggleTheme,
      };
    }),
  );

  const isRemote = isRemoteServerProfile(activeEntry?.profile);
  const remoteLabel = isRemote
    ? formatShortServerName(activeEntry?.profile.name) ||
      activeEntry?.state?.server.ssh_host_label ||
      activeEntry?.profile.ssh?.alias ||
      activeEntry?.profile.ssh?.hostName ||
      activeEntry?.profile.name ||
      ''
    : '';

  const connDotColor = getServerDotColor(activeEntry);

  const connStatusLabel = (status?: ServerRuntimeEntry['connectionStatus']): string => {
    if (status === 'connected') return t('statusbar.connConnected');
    if (status === 'connecting') return t('statusbar.connConnecting');
    if (status === 'error') return t('statusbar.connError');
    return t('statusbar.connDisconnected');
  };

  const connStatusClass = activeEntry?.connectionStatus ?? 'disconnected';
  const connStatusText = connStatusLabel(activeEntry?.connectionStatus);
  const connErrorTooltip = activeEntry?.error || undefined;

  const { workerCount, runningCount, attentionCount } = useMemo(() => {
    let totalWorkers = 0;
    let running = 0;
    let attention = 0;
    const sessions = activeEntry?.state?.sessions ?? [];
    for (const s of sessions) {
      if (s.role === 'secretary' || s.name === 'secretary') continue;
      totalWorkers += 1;
      const effStatus = resolveEffectiveSessionStatus(
        s,
        turnsCache[sessionCacheKey(activeServerId, s.name)],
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
    return { workerCount: totalWorkers, runningCount: running, attentionCount: attention };
  }, [activeEntry?.state?.sessions, activeServerId, turnsCache]);

  const cost = activeEntry?.state?.cost;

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

  return (
    <footer
      className="bottom-statusbar"
      aria-label={t('statusbar.ariaLabel')}
      data-testid="bottom-statusbar"
    >
      {/* Left: Minimal remote secretary badge (hidden completely when on Local Daemon) */}
      <div className="statusbar-left">
        {isRemote && remoteLabel && (
          <button
            type="button"
            className="statusbar-remote-badge"
            data-testid="statusbar-remote-badge"
            aria-label={t('statusbar.remoteBadgeAria', { name: remoteLabel })}
            title={t('statusbar.remoteBadgeTitle', { name: remoteLabel })}
            onClick={() => openSettingsModal('servers')}
          >
            <span
              className="statusbar-dot"
              style={{ background: connDotColor }}
              aria-hidden="true"
            />
            <Globe size={11} aria-hidden="true" />
            <span className="statusbar-remote-label">{remoteLabel}</span>
          </button>
        )}
      </div>

      {/* Center: Compact Connection / Demo, Running Workers, Cost & Quota Glance */}
      <div className="statusbar-center" data-testid="statusbar-center">
        {mode === 'demo' ? (
          <button
            type="button"
            className="statusbar-pill demo statusbar-clickable"
            data-testid="statusbar-demo-badge"
            title={t('statusbar.demoBadgeTitle')}
            onClick={() => openSettingsModal('servers')}
          >
            <span className="statusbar-dot" style={{ background: 'var(--purple)' }} />
            <span>{t('statusbar.demoBadge')}</span>
          </button>
        ) : activeEntry ? (
          <button
            type="button"
            className={`statusbar-item statusbar-clickable conn-${connStatusClass}`}
            data-testid="statusbar-conn-status"
            title={connErrorTooltip || t('statusbar.connOpenSettingsTitle')}
            onClick={() => openSettingsModal('servers')}
          >
            <span
              className="statusbar-dot"
              style={{ background: connDotColor }}
              aria-hidden="true"
            />
            <span>{connStatusText}</span>
          </button>
        ) : (
          <button
            type="button"
            className="statusbar-item statusbar-clickable conn-disconnected"
            data-testid="statusbar-conn-status"
            title={t('statusbar.connOpenSettingsTitle')}
            onClick={() => openSettingsModal('servers')}
          >
            <span
              className="statusbar-dot"
              style={{ background: 'var(--text-muted)' }}
              aria-hidden="true"
            />
            <span>{t('statusbar.noServer')}</span>
          </button>
        )}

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
          onClick={() => void toggleShellDrawer()}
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
          onClick={() => toggleTheme()}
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
