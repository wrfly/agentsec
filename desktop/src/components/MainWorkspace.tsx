import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Brain,
  Check,
  ChevronDown,
  Columns2,
  Copy,
  Cpu,
  FileCode2,
  FileText,
  Info,
  Keyboard,
  Loader2,
  MessageSquare,
  MoreVertical,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Search,
  Settings,
  Square,
  Terminal,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  modelCatalogCacheKey,
  normalizeCatalogEngine,
  sessionCacheKey,
  useWorkbenchStore,
  type ThemePreference,
  type ViewTab,
} from '../store/workbenchStore';
import type { ModelCatalogItem } from '../types/protocol';
import { handleTitlebarDoubleClick } from '../utils/windowTitlebar';
import { AttentionTriageBar } from './AttentionTriageBar';
import { BootstrapStatusOverlay } from './BootstrapStatusOverlay';
import { ComposerBar } from './ComposerBar';
import { GitDiffView } from './GitDiffView';
import { PermissionBanner } from './PermissionBanner';
import { ReportView } from './ReportView';
import {
  hasWorkerInspectorDetails,
  isSecretaryActiveSession,
} from './RightInspector';
import { ReviewDraftTray } from './ReviewDraftTray';
import { StreamView } from './StreamView';
import { TerminalDrawer } from './TerminalDrawer';

const LEGACY_FALLBACK_MODELS: Record<string, ModelCatalogItem[]> = {
  agy: [
    { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
    { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
    { id: 'default', label: '默认 (default)' },
  ],
  claude: [
    { id: 'opus', label: 'Claude Opus' },
    { id: 'sonnet', label: 'Claude Sonnet' },
    { id: 'haiku', label: 'Claude Haiku' },
    { id: 'default', label: '默认 (default)' },
  ],
  codex: [
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
    { id: 'gpt-5.4', label: 'GPT-5.4' },
    { id: 'default', label: '默认 (default)' },
  ],
  cursor: [
    { id: 'auto', label: 'Auto (default)' },
    {
      id: 'gemini-4-neon[context=1m,reasoning_effort=high]',
      label: 'Gemini 4 Neon (1M High)',
    },
    { id: 'gpt-5.6-sol-high', label: 'GPT-5.6 Sol 1M High' },
    { id: 'default', label: '默认 (default)' },
  ],
};

export function formatCompactModelChip(rawModel?: string): string {
  const m = (rawModel || '').trim();
  if (!m) return 'default';
  const low = m.toLowerCase();
  if (low === 'gemini-pro-orchestrator-neon') return 'Orchestrator (Neon)';
  if (low === 'gemini-pro-orchestrator') return 'Orchestrator (Carbon)';
  const gemMatch = m.match(/^Gemini(?:\s+\d+)?\s+([A-Za-z]+)(?:\s*\(([^)]+)\))?$/i);
  if (gemMatch) {
    return gemMatch[2] ? `${gemMatch[1]} (${gemMatch[2]})` : gemMatch[1];
  }
  const slugMatch = m.match(/^gemini-(?:\d+-)?([a-z]+)-([a-z]+)$/i);
  if (slugMatch) {
    const fam = slugMatch[1][0].toUpperCase() + slugMatch[1].slice(1).toLowerCase();
    const tier =
      slugMatch[2].toLowerCase() === 'xhigh'
        ? 'XHigh'
        : slugMatch[2][0].toUpperCase() + slugMatch[2].slice(1).toLowerCase();
    return `${fam} (${tier})`;
  }
  const agyClaudeMatch = m.match(
    /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)-(xhigh|high|medium|low)$/i,
  );
  if (agyClaudeMatch) {
    const fam =
      agyClaudeMatch[1][0].toUpperCase() + agyClaudeMatch[1].slice(1).toLowerCase();
    const tier =
      agyClaudeMatch[4].toLowerCase() === 'xhigh'
        ? 'XHigh'
        : agyClaudeMatch[4][0].toUpperCase() +
          agyClaudeMatch[4].slice(1).toLowerCase();
    return `${fam} ${agyClaudeMatch[2]}.${agyClaudeMatch[3]} (${tier})`;
  }
  return m;
}

export const MainWorkspace: React.FC = () => {
  const { t } = useI18n();
  const {
    servers,
    selectedServerId,
    activeSessionName,
    navStack,
    viewTab,
    terminalMode,
    themePreference,
    outlineOpen,
    leftSidebarOpen,
    rightInspectorOpen,
    focusOnly,
    modelPickerOpen,
    turnsCache,
    inspectorCache,
    modelsCatalogCache,
    loadingModels,
    popBreadcrumb,
    jumpBreadcrumb,
    setViewTab,
    setTerminalMode,
    toggleTerminalDrawer,
    toggleLeftSidebar,
    toggleRightInspector,
    setThemePreference,
    toggleOutline,
    toggleFocusOnly,
    openMemoryInsights,
    setCommandPaletteOpen,
    setModelPickerOpen,
    openSettingsModal,
    sendTuiAction,
    controlSession,
    switchSessionModel,
    fetchEngineModels,
    closeDoneWorkers,
    showToast,
  } = useWorkbenchStore();

  const [moreOpen, setMoreOpen] = useState(false);
  const [customModelInput, setCustomModelInput] = useState('');
  const [switchingModel, setSwitchingModel] = useState(false);
  const moreWrapRef = useRef<HTMLDivElement | null>(null);
  const modelWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (moreWrapRef.current && !moreWrapRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [moreOpen]);

  useEffect(() => {
    if (!modelPickerOpen) return;
    setCustomModelInput('');
    const onMouseDown = (e: MouseEvent) => {
      if (modelWrapRef.current && !modelWrapRef.current.contains(e.target as Node)) {
        setModelPickerOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setModelPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [modelPickerOpen, setModelPickerOpen]);

  const cacheKey = sessionCacheKey(selectedServerId, activeSessionName);
  const turnsResp = turnsCache[cacheKey];
  const inspector = inspectorCache[cacheKey];
  const serverEntry = servers[selectedServerId];
  const sessionMeta = serverEntry?.state?.sessions.find(
    (s) => s.name === activeSessionName,
  );
  const tui = turnsResp?.tui_state;

  const serverSessions = serverEntry?.state?.sessions ?? [];
  const isDrilledIn = navStack.length > 1;
  const canShowRightInspector =
    isSecretaryActiveSession(activeSessionName, sessionMeta) ||
    hasWorkerInspectorDetails(inspector, {
      activeSessionName,
      turnsResp,
      serverSessions,
    });
  const serverLabel =
    formatShortServerName(serverEntry?.profile.name) ||
    serverEntry?.state?.server.ssh_host_label ||
    selectedServerId;

  const sshAttachCmd =
    inspector?.worker_meta.ssh_attach_cmd ||
    sessionMeta?.ssh_attach_cmd ||
    `tmux attach -t agentsec:${activeSessionName}`;

  const handleCopyAttach = async () => {
    await getDesktopBridge().writeClipboardText(sshAttachCmd);
    showToast(t('toast.copiedAttachCmd', { cmd: sshAttachCmd }), 'success');
  };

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
  const normCatalogEngine = normalizeCatalogEngine(activeEngine);
  const activeModel = turnsResp?.live_model || sessionMeta?.model || '';
  const modelChipText = formatCompactModelChip(activeModel);
  const catalogKey = modelCatalogCacheKey(selectedServerId, normCatalogEngine);
  const dynamicCatalog = modelsCatalogCache[catalogKey];
  const allEngineModels: ModelCatalogItem[] =
    dynamicCatalog?.models && dynamicCatalog.models.length > 0
      ? dynamicCatalog.models
      : LEGACY_FALLBACK_MODELS[normCatalogEngine].map((m) =>
          m.id === 'default' ? { ...m, label: t('topbar.modelDefaultOption') } : m,
        );

  const filterNeedle = customModelInput.trim().toLowerCase();
  const visibleModels = filterNeedle
    ? allEngineModels.filter(
        (m) =>
          m.id.toLowerCase().includes(filterNeedle) ||
          m.label.toLowerCase().includes(filterNeedle),
      )
    : allEngineModels;

  useEffect(() => {
    if (!modelPickerOpen || !selectedServerId) return;
    void fetchEngineModels(selectedServerId, normCatalogEngine);
  }, [modelPickerOpen, selectedServerId, normCatalogEngine, fetchEngineModels]);

  const handleSelectModel = async (targetModel: string) => {
    const clean = targetModel.trim();
    if (!clean || switchingModel) return;
    setSwitchingModel(true);
    try {
      await switchSessionModel(clean);
      setModelPickerOpen(false);
      setCustomModelInput('');
    } catch {
      // toast already shown by store
    } finally {
      setSwitchingModel(false);
    }
  };

  const sessionDetailsTooltip = [
    serverLabel,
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

  const runMenuAction = (fn: () => void) => {
    setMoreOpen(false);
    fn();
  };

  return (
    <main className="main-workspace" aria-label={t('topbar.workspaceAria')}>
      {/* Slim Modern Single-Row Top Bar (fixed 48px, zero wrap, zero overlap) */}
      <header
        className="topbar"
        onDoubleClick={(e) => handleTitlebarDoubleClick(e)}
      >
        <div className="topbar-left">
          <button
            type="button"
            className="btn btn-sm btn-ghost icon-only-btn"
            aria-label={leftSidebarOpen ? t('sidebar.collapseAria') : t('sidebar.expandAria')}
            aria-pressed={leftSidebarOpen}
            title={leftSidebarOpen ? t('sidebar.collapseTitle') : t('sidebar.expandTitle')}
            onClick={toggleLeftSidebar}
          >
            {leftSidebarOpen ? (
              <PanelLeftClose size={14} />
            ) : (
              <PanelLeftOpen size={14} />
            )}
          </button>

          {isDrilledIn && (
            <button
              type="button"
              className="btn btn-sm topbar-back-btn"
              onClick={() => void popBreadcrumb()}
              title={t('topbar.backTitle')}
            >
              <ArrowLeft size={13} />
              <span>{t('common.back')}</span>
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
              <>
                <span className="crumb-text">{serverLabel}</span>
                <span className="crumb-sep" aria-hidden="true">
                  /
                </span>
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
              </>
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

          {/* Compact single-line model switcher chip */}
          <div
            ref={modelWrapRef}
            className="chrome-more-wrap"
            data-no-window-dblclick="true"
          >
            <button
              type="button"
              className={`btn btn-sm topbar-model-btn ${modelPickerOpen ? 'active' : ''}`}
              aria-label={t('topbar.modelSwitchAria')}
              aria-haspopup="menu"
              aria-expanded={modelPickerOpen}
              title={t('topbar.modelSwitchTitle', {
                model: activeModel || 'default',
                engine: activeEngine,
              })}
              onClick={() => {
                setMoreOpen(false);
                setModelPickerOpen(!modelPickerOpen);
              }}
            >
              <span className="topbar-model-btn-label">{modelChipText}</span>
              <ChevronDown size={11} style={{ flexShrink: 0, opacity: 0.72 }} />
            </button>

            {modelPickerOpen && (
              <div
                className="chrome-more-popover model-picker-popover"
                role="menu"
                aria-label={t('topbar.modelMenuAria')}
              >
                <div className="model-picker-header">
                  <span>{t('topbar.modelMenuTitle')}</span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <span className="tag mono">{activeEngine}</span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ padding: '2px 4px' }}
                      aria-label={t('topbar.modelRefreshAria')}
                      title={t('topbar.modelRefreshTitle')}
                      disabled={loadingModels}
                      onClick={() =>
                        void fetchEngineModels(selectedServerId, normCatalogEngine, {
                          refresh: true,
                        })
                      }
                    >
                      <RefreshCw size={11} />
                    </button>
                  </span>
                </div>

                {loadingModels && !dynamicCatalog && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '6px 8px',
                      fontSize: 11.5,
                      color: 'var(--text-muted)',
                    }}
                  >
                    <Loader2 size={12} />
                    <span>{t('topbar.modelLoading', { engine: activeEngine })}</span>
                  </div>
                )}

                <div className="model-picker-list">
                  {visibleModels.map((preset) => {
                    const isCurrent =
                      activeModel.toLowerCase() === preset.id.toLowerCase() ||
                      activeModel.toLowerCase() === preset.label.toLowerCase() ||
                      (!activeModel && preset.id === 'default');
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        role="menuitem"
                        className="chrome-menu-item"
                        disabled={switchingModel}
                        title={preset.id}
                        onClick={() => void handleSelectModel(preset.id)}
                      >
                        <span className="chrome-menu-left">
                          <Cpu size={12} style={{ opacity: 0.75, flexShrink: 0 }} />
                          <span className="model-picker-item-label">{preset.label}</span>
                        </span>
                        <span className="chrome-menu-right">
                          {preset.is_default && !isCurrent && (
                            <span className="tag" style={{ fontSize: 10 }}>
                              {t('common.default')}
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
                    );
                  })}
                </div>

                <div className="chrome-menu-divider" />

                <form
                  className="model-picker-custom"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSelectModel(customModelInput);
                  }}
                >
                  <input
                    className="input"
                    style={{ fontSize: 12, padding: '4px 7px' }}
                    aria-label={t('topbar.modelCustomAria')}
                    placeholder={t('topbar.modelCustomPlaceholder')}
                    value={customModelInput}
                    disabled={switchingModel}
                    onChange={(e) => setCustomModelInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-sm btn-primary"
                    disabled={switchingModel || !customModelInput.trim()}
                  >
                    {t('common.switch')}
                  </button>
                </form>
              </div>
            )}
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

          {canShowRightInspector && (
            <button
              type="button"
              className="btn btn-sm btn-ghost icon-only-btn"
              aria-label={
                rightInspectorOpen
                  ? t('topbar.rightCollapseAria')
                  : t('topbar.rightExpandAria')
              }
              aria-pressed={rightInspectorOpen}
              title={
                rightInspectorOpen
                  ? t('topbar.rightCollapseTitle')
                  : t('topbar.rightExpandTitle')
              }
              onClick={toggleRightInspector}
            >
              {rightInspectorOpen ? (
                <PanelRightClose size={14} />
              ) : (
                <PanelRightOpen size={14} />
              )}
            </button>
          )}

          {/* Chrome-style single compact "⋮" session action menu */}
          <div
            ref={moreWrapRef}
            className="chrome-more-wrap"
            data-no-window-dblclick="true"
          >
            <button
              type="button"
              className={`btn btn-sm icon-only-btn ${moreOpen ? '' : 'btn-ghost'}`}
              aria-label={t('topbar.moreAria')}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              title={t('topbar.moreTitle')}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreVertical size={15} />
            </button>

            {moreOpen && (
              <div
                className="chrome-more-popover"
                role="menu"
                aria-label={t('topbar.moreMenuAria')}
              >
                {/* Quick inline theme switcher */}
                <div className="chrome-menu-theme-row">
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {t('topbar.menuAppearance')}
                  </span>
                  <div className="chrome-theme-pills">
                    {(
                      [
                        ['dark', t('topbar.themeDarkShort')],
                        ['light', t('topbar.themeLightShort')],
                        ['system', t('topbar.themeSystemShort')],
                      ] as Array<[ThemePreference, string]>
                    ).map(([pref, label]) => (
                      <button
                        key={pref}
                        type="button"
                        className={themePreference === pref ? 'active' : ''}
                        onClick={() => setThemePreference(pref)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="chrome-menu-divider" />

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() =>
                    runMenuAction(() =>
                      setTerminalMode(terminalMode === 'bottom' ? 'closed' : 'bottom'),
                    )
                  }
                >
                  <span className="chrome-menu-left">
                    <Terminal size={13} />
                    <span>{t('topbar.menuBottomTerminal')}</span>
                  </span>
                  <span className="chrome-menu-right">
                    {terminalMode === 'bottom' && <Check size={13} />}
                    <span className="kbd">⌘J</span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() =>
                    runMenuAction(() =>
                      setTerminalMode(terminalMode === 'split' ? 'closed' : 'split'),
                    )
                  }
                >
                  <span className="chrome-menu-left">
                    <Columns2 size={13} />
                    <span>{t('topbar.menuSplitTerminal')}</span>
                  </span>
                  {terminalMode === 'split' && <Check size={13} />}
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(toggleFocusOnly)}
                >
                  <span className="chrome-menu-left">
                    <Activity size={13} />
                    <span>{t('topbar.menuFocusOnly')}</span>
                  </span>
                  {focusOnly && <Check size={13} />}
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(toggleOutline)}
                >
                  <span className="chrome-menu-left">
                    <FileText size={13} />
                    <span>{t('topbar.menuOutline')}</span>
                  </span>
                  {outlineOpen && <Check size={13} />}
                </button>

                <div className="chrome-menu-divider" />

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(() => setModelPickerOpen(true))}
                >
                  <span className="chrome-menu-left">
                    <Cpu size={13} />
                    <span>{t('topbar.menuSwitchModel')}</span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() =>
                    runMenuAction(() =>
                      void controlSession(
                        sessionMeta?.discuss ? 'discuss_off' : 'discuss_on',
                      ),
                    )
                  }
                >
                  <span className="chrome-menu-left">
                    <MessageSquare size={13} />
                    <span>
                      {sessionMeta?.discuss
                        ? t('topbar.menuDiscussOff')
                        : t('topbar.menuDiscussOn')}
                    </span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() =>
                    runMenuAction(() =>
                      void controlSession(
                        sessionMeta?.status === 'shelved' ? 'wake' : 'shelve',
                      ),
                    )
                  }
                >
                  <span className="chrome-menu-left">
                    {sessionMeta?.status === 'shelved' ? (
                      <PlayCircle size={13} />
                    ) : (
                      <PauseCircle size={13} />
                    )}
                    <span>
                      {sessionMeta?.status === 'shelved'
                        ? t('topbar.menuWake')
                        : t('topbar.menuShelve')}
                    </span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(() => void controlSession('interrupt'))}
                >
                  <span className="chrome-menu-left">
                    <Square size={13} />
                    <span>{t('topbar.menuInterrupt')}</span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(() => void closeDoneWorkers())}
                >
                  <span className="chrome-menu-left">
                    <Check size={13} />
                    <span>{t('topbar.menuCloseDone')}</span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(() => void handleCopyAttach())}
                >
                  <span className="chrome-menu-left">
                    <Copy size={13} />
                    <span>{t('topbar.menuCopyAttach')}</span>
                  </span>
                </button>

                <div className="chrome-menu-divider" />

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(() => openMemoryInsights('memory'))}
                >
                  <span className="chrome-menu-left">
                    <Brain size={13} />
                    <span>{t('topbar.menuMemoryInsights')}</span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(() => setCommandPaletteOpen(true))}
                >
                  <span className="chrome-menu-left">
                    <Search size={13} />
                    <span>{t('topbar.menuCommandPalette')}</span>
                  </span>
                  <span className="kbd">⌘K</span>
                </button>

                <div className="chrome-menu-divider" />

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(() => openSettingsModal('appearance'))}
                >
                  <span className="chrome-menu-left">
                    <Settings size={13} />
                    <span>{t('topbar.menuSettings')}</span>
                  </span>
                  <span className="kbd">Ctrl+,</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(() => openSettingsModal('shortcuts'))}
                >
                  <span className="chrome-menu-left">
                    <Keyboard size={13} />
                    <span>{t('topbar.menuShortcuts')}</span>
                  </span>
                  <span className="kbd">F1</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="chrome-menu-item"
                  onClick={() => runMenuAction(() => openSettingsModal('about'))}
                >
                  <span className="chrome-menu-left">
                    <Info size={13} />
                    <span>{t('topbar.menuAbout')}</span>
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Restrained single-row urgent permission bar (hidden when 0 blocked) */}
      <AttentionTriageBar />

      {/* Main Content + Optional Split Terminal */}
      <div className={`workspace-body ${terminalMode === 'split' ? 'split' : ''}`}>
        <div className="content-column">
          <BootstrapStatusOverlay />
          {viewTab === 'stream' && (
            <StreamView
              serverId={selectedServerId}
              sessionName={activeSessionName}
              turns={turnsResp?.turns ?? []}
            />
          )}
          {viewTab === 'report' && (
            <ReportView
              serverId={selectedServerId}
              sessionName={activeSessionName}
              reports={inspector?.reports ?? []}
            />
          )}
          {viewTab === 'diff' && (
            <GitDiffView
              serverId={selectedServerId}
              sessionName={activeSessionName}
              gitDiff={inspector?.git_diff}
            />
          )}

          {tui?.prompt_dialog && (
            <PermissionBanner
              dialog={tui.prompt_dialog}
              onAction={(keys) => void sendTuiAction(keys).catch(() => {})}
            />
          )}

          <ReviewDraftTray
            serverId={selectedServerId}
            sessionName={activeSessionName}
          />

          <ComposerBar sessionName={activeSessionName} />

          {terminalMode === 'bottom' && selectedServerId && (
            <TerminalDrawer
              serverId={selectedServerId}
              sessionName={activeSessionName}
              mode="bottom"
            />
          )}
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
};
