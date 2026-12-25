import React from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowLeft,
  FileCode2,
  FileText,
  Globe,
  MessageSquare,
  PanelLeftOpen,
  PanelRightOpen,
  Terminal,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  getSessionPromptDialog,
  isRemoteServerProfile,
  sessionCacheKey,
  useWorkbenchStore,
  type ViewTab,
} from '../store/workbenchStore';
import { handleTitlebarDoubleClick } from '../utils/windowTitlebar';
import {
  buildCacheHitTooltip,
  buildContextTooltip,
  formatMetricPct,
  getCacheHitSeverity,
  getContextSeverity,
} from '../utils/metrics';
import { AskQuestionDialog } from './AskQuestionDialog';
import { AttentionTriageBar } from './AttentionTriageBar';
import { BootstrapStatusOverlay } from './BootstrapStatusOverlay';
import { ComposerBar, formatCompactModelChip } from './ComposerBar';
import { GitDiffView } from './GitDiffView';
import { PermissionBanner } from './PermissionBanner';
import { ReportView } from './ReportView';
import {
  hasWorkerInspectorDetails,
  isSecretaryActiveSession,
} from './RightInspector';
import { ReviewDraftTray } from './ReviewDraftTray';
import { SessionMoreMenu } from './SessionMoreMenu';
import { ShellDrawer } from './ShellDrawer';
import { StreamView } from './StreamView';
import { TerminalDrawer } from './TerminalDrawer';
import type { ReportFileMeta, SessionSummary, Turn } from '../types/protocol';

export { formatCompactModelChip };

const EMPTY_TURNS: Turn[] = [];
const EMPTY_REPORTS: ReportFileMeta[] = [];
const EMPTY_SESSIONS: SessionSummary[] = [];

export const MainWorkspace: React.FC = React.memo(() => {
  const { t } = useI18n();
  const isElectron = getDesktopBridge().isElectron;
  const {
    selectedServerId,
    activeSessionName,
    navStack,
    viewTab,
    terminalMode,
    shellDrawerOpen,
    shellDrawerMaximized,
    leftSidebarOpen,
    rightInspectorOpen,
    serverEntry,
    turnsResp,
    inspector,
    popBreadcrumb,
    jumpBreadcrumb,
    setViewTab,
    toggleTerminalDrawer,
    toggleLeftSidebar,
    toggleRightInspector,
    openSettingsModal,
    sendTuiAction,
    answerDialog,
  } = useWorkbenchStore(
    useShallow((s) => {
      const cacheKey = sessionCacheKey(s.selectedServerId, s.activeSessionName);
      return {
        selectedServerId: s.selectedServerId,
        activeSessionName: s.activeSessionName,
        navStack: s.navStack,
        viewTab: s.viewTab,
        terminalMode: s.terminalMode,
        shellDrawerOpen: s.shellDrawerOpen,
        shellDrawerMaximized: s.shellDrawerMaximized,
        leftSidebarOpen: s.leftSidebarOpen,
        rightInspectorOpen: s.rightInspectorOpen,
        serverEntry: s.servers[s.selectedServerId],
        turnsResp: s.turnsCache[cacheKey],
        inspector: s.inspectorCache[cacheKey],
        popBreadcrumb: s.popBreadcrumb,
        jumpBreadcrumb: s.jumpBreadcrumb,
        setViewTab: s.setViewTab,
        toggleTerminalDrawer: s.toggleTerminalDrawer,
        toggleLeftSidebar: s.toggleLeftSidebar,
        toggleRightInspector: s.toggleRightInspector,
        openSettingsModal: s.openSettingsModal,
        sendTuiAction: s.sendTuiAction,
        answerDialog: s.answerDialog,
      };
    }),
  );

  const sessionMeta = serverEntry?.state?.sessions.find(
    (s) => s.name === activeSessionName,
  );
  const tui = turnsResp?.tui_state;
  const activeDialog = sessionMeta
    ? getSessionPromptDialog(sessionMeta, turnsResp)
    : (tui?.prompt_dialog ?? null);

  const serverSessions = serverEntry?.state?.sessions ?? EMPTY_SESSIONS;
  const isDrilledIn = navStack.length > 1;
  const canShowRightInspector =
    isSecretaryActiveSession(activeSessionName, sessionMeta) ||
    hasWorkerInspectorDetails(inspector, {
      activeSessionName,
      turnsResp,
      serverSessions,
    });
  const rightInspectorShown = rightInspectorOpen && canShowRightInspector;
  const isRemote = isRemoteServerProfile(serverEntry?.profile);
  const remoteLabel = isRemote
    ? formatShortServerName(serverEntry?.profile.name) ||
      serverEntry?.state?.server.ssh_host_label ||
      serverEntry?.profile.ssh?.alias ||
      serverEntry?.profile.ssh?.hostName ||
      selectedServerId
    : '';

  const tuiStatusLabel = (() => {
    if (!tui) return t('topbar.tuiIdle');
    if (tui.status === 'waiting_permission') return t('topbar.tuiWaitingPermission');
    if (tui.status === 'thinking') return t('topbar.tuiThinking');
    if (tui.status === 'tool') return t('topbar.tuiTool');
    if (tui.status === 'streaming') return t('topbar.tuiStreaming');
    if (tui.status === 'error') return t('topbar.tuiError');
    return t('topbar.tuiIdle');
  })();

  const tuiTooltip = (() => {
    const parts: string[] = [tuiStatusLabel];
    if (tui?.active_tool) parts.push(t('topbar.tuiToolDetail', { tool: tui.active_tool }));
    if (tui?.spinner_text) parts.push(tui.spinner_text);
    if (tui?.stream_tokens !== undefined && tui.stream_tokens > 0) {
      parts.push(t('topbar.tuiTokens', { tokens: tui.stream_tokens.toLocaleString() }));
    }
    return parts.join(' · ');
  })();

  const diffCount = inspector?.git_diff?.files?.length ?? 0;
  const reportCount = inspector?.reports?.length ?? 0;
  const activeEngine = sessionMeta?.engine || turnsResp?.engine || 'claude';
  const activeModel = turnsResp?.live_model || sessionMeta?.model || '';

  const sessionDetailsTooltip = [
    remoteLabel,
    sessionMeta?.repo_name,
    activeSessionName,
    activeModel ? `${activeEngine} · ${activeModel}` : activeEngine,
    sessionMeta?.branch ? `branch: ${sessionMeta.branch}` : '',
    sessionMeta?.host ? `--host ${sessionMeta.host}` : '',
  ]
    .filter(Boolean)
    .join(' / ');

  const parentCrumbIdx = navStack.length >= 2 ? navStack.length - 2 : -1;
  const currentCrumbIdx = navStack.length >= 1 ? navStack.length - 1 : -1;
  const parentCrumb = parentCrumbIdx >= 0 ? navStack[parentCrumbIdx] : null;
  const currentCrumb = currentCrumbIdx >= 0 ? navStack[currentCrumbIdx] : null;

  const hasCtxPct =
    typeof sessionMeta?.context_pct === 'number' &&
    Number.isFinite(sessionMeta.context_pct);
  const hasCacheHit =
    typeof sessionMeta?.cache_hit_rate === 'number' &&
    Number.isFinite(sessionMeta.cache_hit_rate);
  const ctxSeverity = hasCtxPct
    ? getContextSeverity(sessionMeta!.context_pct!)
    : 'normal';
  const cacheSeverity = hasCacheHit
    ? getCacheHitSeverity(sessionMeta!.cache_hit_rate!)
    : 'good';
  const ctxTooltip = hasCtxPct ? buildContextTooltip(t, sessionMeta!) : '';
  const cacheTooltip = hasCacheHit ? buildCacheHitTooltip(t, sessionMeta!) : '';

  return (
    <main className="main-workspace" aria-label={t('topbar.workspaceAria')}>
      {/* Slim Modern Single-Row Top Bar (fixed 48px, zero wrap, zero overlap) */}
      <header
        className="topbar"
        onDoubleClick={(e) => handleTitlebarDoubleClick(e)}
      >
        <div className="topbar-left">
          {!leftSidebarOpen && (
            <button
              type="button"
              className="btn btn-sm btn-ghost icon-only-btn"
              aria-label={t('sidebar.expandAria')}
              aria-pressed={false}
              title={t('sidebar.expandTitle')}
              onClick={toggleLeftSidebar}
            >
              <PanelLeftOpen size={14} />
            </button>
          )}

          {isDrilledIn && (
            <button
              type="button"
              className="btn btn-sm topbar-back-btn"
              onClick={() => void popBreadcrumb()}
              aria-label={t('common.back')}
              title={t('topbar.backTitle')}
            >
              <ArrowLeft size={13} />
              <span>{t('common.back')}</span>
            </button>
          )}

          {isRemote && remoteLabel && (
            <button
              type="button"
              className="topbar-remote-badge mono"
              data-testid="topbar-remote-badge"
              title={t('topbar.remoteBadgeTitle', { name: remoteLabel })}
              aria-label={t('topbar.remoteBadgeAria', { name: remoteLabel })}
              onClick={() => openSettingsModal('servers')}
            >
              <Globe size={11} aria-hidden="true" />
              <span>{remoteLabel}</span>
            </button>
          )}

          <nav
            className="breadcrumbs"
            aria-label={t('topbar.breadcrumbsAria')}
            title={sessionDetailsTooltip}
          >
            {isDrilledIn && parentCrumb && currentCrumb ? (
              <>
                <button
                  type="button"
                  className="crumb-btn"
                  onClick={() => void jumpBreadcrumb(parentCrumbIdx)}
                >
                  {parentCrumb.sessionName}
                </button>
                <span className="crumb-sep" aria-hidden="true">
                  /
                </span>
                <button
                  type="button"
                  className="crumb-btn current"
                  onClick={() => void jumpBreadcrumb(currentCrumbIdx)}
                >
                  {currentCrumb.sessionName}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="crumb-btn current"
                onClick={() => {
                  if (currentCrumbIdx >= 0) {
                    void jumpBreadcrumb(currentCrumbIdx);
                  }
                }}
              >
                {currentCrumb?.sessionName || activeSessionName}
              </button>
            )}
          </nav>

          {/* Compact single-line status indicator */}
          <div
            className={`tui-capsule ${tui?.status || 'idle'}`}
            title={tuiTooltip}
          >
            <span className="tui-dot" aria-hidden="true" />
            <span>{tuiStatusLabel}</span>
          </div>

          {(hasCtxPct || hasCacheHit) && (
            <div
              className="topbar-session-metrics"
              data-testid="topbar-session-metrics"
            >
              {hasCtxPct && (
                <span
                  className={`topbar-metric-pill mono ctx-${ctxSeverity}`}
                  data-testid="topbar-ctx-badge"
                  data-severity={ctxSeverity}
                  title={ctxTooltip}
                >
                  {t('metrics.ctxBadge', {
                    pct: formatMetricPct(sessionMeta!.context_pct!),
                  })}
                </span>
              )}
              {hasCacheHit && (
                <span
                  className={`topbar-metric-pill mono cache-${cacheSeverity}`}
                  data-testid="topbar-cache-badge"
                  data-severity={cacheSeverity}
                  title={cacheTooltip}
                >
                  {t('metrics.cacheBadge', {
                    pct: formatMetricPct(sessionMeta!.cache_hit_rate!),
                  })}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="topbar-right">
          <div className="view-tabs" role="tablist" aria-label={t('topbar.viewTabsAria')}>
            {(
              [
                ['stream', t('topbar.tabStream'), MessageSquare, null],
                ['report', t('topbar.tabReport'), FileText, reportCount],
                ['diff', t('topbar.tabDiff'), FileCode2, diffCount],
              ] as Array<[ViewTab, string, typeof MessageSquare, number | null]>
            ).map(([tab, label, Icon, count]) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={viewTab === tab}
                className={viewTab === tab ? 'active' : ''}
                onClick={() => setViewTab(tab)}
              >
                <Icon size={13} />
                <span>{label}</span>
                {count !== null && count > 0 && (
                  <span className="view-tab-count mono">{count}</span>
                )}
              </button>
            ))}
          </div>

          {/* Single compact terminal icon toggle */}
          <button
            type="button"
            className={`btn btn-sm icon-only-btn ${
              terminalMode !== 'closed' ? 'btn-primary' : 'btn-ghost'
            }`}
            aria-label={t('topbar.terminalToggleAria')}
            title={t('topbar.terminalToggleTitle')}
            onClick={toggleTerminalDrawer}
          >
            <Terminal size={14} />
          </button>

          {canShowRightInspector && !rightInspectorOpen && (
            <button
              type="button"
              className="btn btn-sm btn-ghost icon-only-btn"
              aria-label={t('topbar.rightExpandAria')}
              aria-pressed={false}
              title={t('topbar.rightExpandTitle')}
              onClick={toggleRightInspector}
            >
              <PanelRightOpen size={14} />
            </button>
          )}

          {/* In Web mode (no Electron WindowTitleBar), when RightInspector is hidden,
              MainWorkspace topbar reaches the far right edge of the window so "⋮" sits here. */}
          {!isElectron && !rightInspectorShown && <SessionMoreMenu />}
        </div>
      </header>

      {/* Restrained single-row urgent permission bar (hidden when 0 blocked) */}
      <AttentionTriageBar />

      {/* Main Content + Optional Split Terminal */}
      <div className={`workspace-body ${terminalMode === 'split' ? 'split' : ''}`}>
        <div
          className={`content-column ${
            shellDrawerOpen && shellDrawerMaximized ? 'shell-maximized' : ''
          }`}
        >
          <BootstrapStatusOverlay />
          {viewTab === 'stream' && (
            <StreamView
              serverId={selectedServerId}
              sessionName={activeSessionName}
              turns={turnsResp?.turns ?? EMPTY_TURNS}
            />
          )}
          {viewTab === 'report' && (
            <ReportView
              serverId={selectedServerId}
              sessionName={activeSessionName}
              reports={inspector?.reports ?? EMPTY_REPORTS}
            />
          )}
          {viewTab === 'diff' && (
            <GitDiffView
              serverId={selectedServerId}
              sessionName={activeSessionName}
              gitDiff={inspector?.git_diff}
            />
          )}

          {activeDialog && activeDialog.kind === 'question' && (
            <AskQuestionDialog
              sessionName={activeSessionName}
              dialog={activeDialog}
              onAnswer={(payload) => answerDialog(payload).catch(() => {})}
            />
          )}

          {activeDialog && activeDialog.kind !== 'question' && (
            <PermissionBanner
              dialog={activeDialog}
              onAction={(keys) => sendTuiAction(keys).catch(() => {})}
            />
          )}

          <ReviewDraftTray
            serverId={selectedServerId}
            sessionName={activeSessionName}
          />

          <ComposerBar
            sessionName={activeSessionName}
            activeDialog={activeDialog}
          />

          {terminalMode === 'bottom' && selectedServerId && (
            <TerminalDrawer
              serverId={selectedServerId}
              sessionName={activeSessionName}
              mode="bottom"
            />
          )}

          <ShellDrawer />
        </div>

        {terminalMode === 'split' && selectedServerId && (
          <TerminalDrawer
            serverId={selectedServerId}
            sessionName={activeSessionName}
            mode="split"
          />
        )}
      </div>
    </main>
  );
});
MainWorkspace.displayName = 'MainWorkspace';
