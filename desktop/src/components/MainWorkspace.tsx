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
  MessageSquare,
  MoreVertical,
  PauseCircle,
  PlayCircle,
  Search,
  Settings,
  Square,
  Terminal,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import {
  sessionCacheKey,
  useWorkbenchStore,
  type ThemePreference,
  type ViewTab,
} from '../store/workbenchStore';
import { handleTitlebarDoubleClick } from '../utils/windowTitlebar';
import { AttentionTriageBar } from './AttentionTriageBar';
import { ComposerBar } from './ComposerBar';
import { GitDiffView } from './GitDiffView';
import { PermissionBanner } from './PermissionBanner';
import { ReportView } from './ReportView';
import { ReviewDraftTray } from './ReviewDraftTray';
import { StreamView } from './StreamView';
import { TerminalDrawer } from './TerminalDrawer';

interface ModelPreset {
  value: string;
  label: string;
}

const ENGINE_MODEL_PRESETS: Record<string, ModelPreset[]> = {
  agy: [
    { value: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
    { value: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
    { value: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
    { value: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
    { value: 'claude-sonnet-4-6', label: 'Claude Sonnet' },
    { value: 'default', label: '默认 (default)' },
  ],
  claude: [
    { value: 'opus', label: 'Claude Opus' },
    { value: 'sonnet', label: 'Claude Sonnet' },
    { value: 'haiku', label: 'Claude Haiku' },
    { value: 'default', label: '默认 (default)' },
  ],
  codex: [
    { value: 'gpt-5.4', label: 'GPT-5.4' },
    { value: 'o3', label: 'o3' },
    { value: 'default', label: '默认 (default)' },
  ],
  cursor: [
    { value: 'gemini-4-neon[context=1m,reasoning_effort=high]', label: 'Gemini 4 Neon (High)' },
    { value: 'claude-4-sonnet', label: 'Claude 4 Sonnet' },
    { value: 'default', label: '默认 (default)' },
  ],
};

function getPresetsForEngine(engine: string): ModelPreset[] {
  const key = (engine || 'claude').toLowerCase();
  if (key === 'agy') return ENGINE_MODEL_PRESETS.agy;
  if (key === 'codex') return ENGINE_MODEL_PRESETS.codex;
  if (key === 'cursor') return ENGINE_MODEL_PRESETS.cursor;
  return ENGINE_MODEL_PRESETS.claude;
}

export function formatCompactModelChip(rawModel?: string): string {
  const m = (rawModel || '').trim();
  if (!m) return 'default';
  const gemMatch = m.match(/^Gemini(?:\s+\d+)?\s+([A-Za-z]+)(?:\s*\(([^)]+)\))?$/i);
  if (gemMatch) {
    return gemMatch[2] ? `${gemMatch[1]} (${gemMatch[2]})` : gemMatch[1];
  }
  const slugMatch = m.match(/^gemini-\d+-([a-z]+)-([a-z]+)$/i);
  if (slugMatch) {
    const fam = slugMatch[1][0].toUpperCase() + slugMatch[1].slice(1).toLowerCase();
    const tier =
      slugMatch[2].toLowerCase() === 'xhigh'
        ? 'XHigh'
        : slugMatch[2][0].toUpperCase() + slugMatch[2].slice(1).toLowerCase();
    return `${fam} (${tier})`;
  }
  return m;
}

export const MainWorkspace: React.FC = () => {
  const {
    servers,
    selectedServerId,
    activeSessionName,
    navStack,
    viewTab,
    terminalMode,
    themePreference,
    outlineOpen,
    focusOnly,
    modelPickerOpen,
    turnsCache,
    inspectorCache,
    popBreadcrumb,
    jumpBreadcrumb,
    setViewTab,
    setTerminalMode,
    toggleTerminalDrawer,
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

  const isDrilledIn = navStack.length > 1;
  const serverLabel =
    serverEntry?.state?.server.ssh_host_label ||
    serverEntry?.profile.name.split(' ')[0] ||
    selectedServerId;

  const sshAttachCmd =
    inspector?.worker_meta.ssh_attach_cmd ||
    sessionMeta?.ssh_attach_cmd ||
    `tmux attach -t agentsec:${activeSessionName}`;

  const handleCopyAttach = async () => {
    await getDesktopBridge().writeClipboardText(sshAttachCmd);
    showToast(`已复制连接命令：${sshAttachCmd}`, 'success');
  };

  const tuiStatusLabel = (() => {
    if (!tui) return '待命';
    if (tui.status === 'waiting_permission') return '待审批';
    if (tui.status === 'thinking') return '思考中';
    if (tui.status === 'tool') return '工具中';
    if (tui.status === 'streaming') return '生成中';
    if (tui.status === 'error') return '异常';
    return '待命';
  })();

  const tuiTooltip = (() => {
    const parts: string[] = [tuiStatusLabel];
    if (tui?.active_tool) parts.push(`工具: ${tui.active_tool}`);
    if (tui?.spinner_text) parts.push(tui.spinner_text);
    if (tui?.stream_tokens !== undefined && tui.stream_tokens > 0) {
      parts.push(`${tui.stream_tokens.toLocaleString()} tok`);
    }
    return parts.join(' · ');
  })();

  const diffCount = inspector?.git_diff?.files?.length ?? 0;
  const reportCount = inspector?.reports?.length ?? 0;
  const activeEngine = sessionMeta?.engine || turnsResp?.engine || 'claude';
  const activeModel = turnsResp?.live_model || sessionMeta?.model || '';
  const modelChipText = formatCompactModelChip(activeModel);
  const modelPresets = getPresetsForEngine(activeEngine);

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
    <main className="main-workspace" aria-label="主工作区">
      {/* Slim Modern Single-Row Top Bar (fixed 48px, zero wrap, zero overlap) */}
      <header
        className="topbar"
        onDoubleClick={(e) => handleTitlebarDoubleClick(e)}
      >
        <div className="topbar-left">
          {isDrilledIn && (
            <button
              type="button"
              className="btn btn-sm topbar-back-btn"
              onClick={() => void popBreadcrumb()}
              title="返回上一级 (Esc)"
            >
              <ArrowLeft size={13} />
              <span>返回</span>
            </button>
          )}

          <nav
            className="breadcrumbs"
            aria-label="面包屑导航"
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
          <div className="view-tabs" role="tablist" aria-label="主视图模式">
            {(
              [
                ['stream', '对话', MessageSquare, null],
                ['report', '报告', FileText, reportCount],
                ['diff', 'Diff', FileCode2, diffCount],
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
              aria-label="切换模型"
              aria-haspopup="menu"
              aria-expanded={modelPickerOpen}
              title={`当前模型：${activeModel || 'default'}（${activeEngine} · 点击切换）`}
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
                aria-label="切换模型菜单"
              >
                <div className="model-picker-header">
                  <span>切换模型</span>
                  <span className="tag mono">{activeEngine}</span>
                </div>

                {modelPresets.map((preset) => {
                  const isCurrent =
                    activeModel.toLowerCase() === preset.value.toLowerCase() ||
                    activeModel.toLowerCase() === preset.label.toLowerCase() ||
                    (!activeModel && preset.value === 'default');
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      role="menuitem"
                      className="chrome-menu-item"
                      disabled={switchingModel}
                      onClick={() => void handleSelectModel(preset.value)}
                    >
                      <span className="chrome-menu-left">
                        <Cpu size={12} style={{ opacity: 0.75, flexShrink: 0 }} />
                        <span>{preset.label}</span>
                      </span>
                      {isCurrent && (
                        <Check size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                      )}
                    </button>
                  );
                })}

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
                    aria-label="自定义模型名"
                    placeholder="输入自定义模型名..."
                    value={customModelInput}
                    disabled={switchingModel}
                    onChange={(e) => setCustomModelInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-sm btn-primary"
                    disabled={switchingModel || !customModelInput.trim()}
                  >
                    切换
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
            aria-label="切换终端面板"
            title="打开/关闭原生终端面板 (Ctrl/⌘ + J)"
            onClick={toggleTerminalDrawer}
          >
            <Terminal size={14} />
          </button>

          {/* Chrome-style single compact "⋮" session action menu */}
          <div
            ref={moreWrapRef}
            className="chrome-more-wrap"
            data-no-window-dblclick="true"
          >
            <button
              type="button"
              className={`btn btn-sm icon-only-btn ${moreOpen ? '' : 'btn-ghost'}`}
              aria-label="更多与设置"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              title="会话动作与更多操作"
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreVertical size={15} />
            </button>

            {moreOpen && (
              <div
                className="chrome-more-popover"
                role="menu"
                aria-label="更多操作与设置菜单"
              >
                {/* Quick inline theme switcher */}
                <div className="chrome-menu-theme-row">
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>外观</span>
                  <div className="chrome-theme-pills">
                    {(
                      [
                        ['dark', '深色'],
                        ['light', '浅色'],
                        ['system', '自动'],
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
                    <span>底部终端抽屉</span>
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
                    <span>左右并排终端分屏</span>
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
                    <span>仅看需我介入 (Focus)</span>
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
                    <span>长文自动显示章节目录</span>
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
                    <span>切换模型...</span>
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
                    <span>{sessionMeta?.discuss ? '退出讨论模式' : '切换讨论模式'}</span>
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
                    <span>{sessionMeta?.status === 'shelved' ? '唤醒会话' : '搁置会话'}</span>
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
                    <span>中断当前会话</span>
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
                    <span>收起全部已完结 (DONE)</span>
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
                    <span>复制 ssh + tmux 命令</span>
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
                    <span>记忆库 v2 & 沟通洞察...</span>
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
                    <span>全局命令面板...</span>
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
                    <span>设置...</span>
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
                    <span>快捷键...</span>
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
                    <span>关于...</span>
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
