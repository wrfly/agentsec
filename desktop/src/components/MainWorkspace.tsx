import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Brain,
  Check,
  ChevronRight,
  Columns2,
  Copy,
  FileCode2,
  FileText,
  FlaskConical,
  HelpCircle,
  MessageSquare,
  MoreVertical,
  PauseCircle,
  PlayCircle,
  Plus,
  Search,
  Settings,
  Square,
  Terminal,
  Wrench,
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
    setSimModalOpen,
    setCommandPaletteOpen,
    setSpawnModalOpen,
    openSettingsModal,
    sendTuiAction,
    controlSession,
    closeDoneWorkers,
    showToast,
  } = useWorkbenchStore();

  const [moreOpen, setMoreOpen] = useState(false);
  const moreWrapRef = useRef<HTMLDivElement | null>(null);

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
    if (!tui) return '就绪';
    if (tui.status === 'waiting_permission') return '等待审批';
    if (tui.status === 'thinking') return tui.spinner_text || '思考中...';
    if (tui.status === 'tool') return `执行工具: ${tui.active_tool || 'tool'}`;
    if (tui.status === 'streaming') return '流式生成中';
    if (tui.status === 'error') return '异常';
    return '待命';
  })();

  const diffCount = inspector?.git_diff?.files?.length ?? 0;
  const reportCount = inspector?.reports?.length ?? 0;
  const activeEngine = sessionMeta?.engine || turnsResp?.engine || 'claude';
  const activeModel = turnsResp?.live_model || sessionMeta?.model || '';

  const runMenuAction = (fn: () => void) => {
    setMoreOpen(false);
    fn();
  };

  return (
    <main className="main-workspace" aria-label="主工作区">
      {/* Slim Modern Single-Row Top Bar (Chrome / Cursor minimal style) */}
      <header
        className="topbar"
        onDoubleClick={(e) => handleTitlebarDoubleClick(e)}
      >
        <div className="topbar-left">
          {isDrilledIn && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void popBreadcrumb()}
              title="返回上一级 (Esc)"
            >
              <ArrowLeft size={13} />
              <span>返回</span>
              <span className="kbd">Esc</span>
            </button>
          )}

          <nav className="breadcrumbs" aria-label="面包屑导航">
            <span className="crumb-btn" style={{ cursor: 'default' }}>
              {serverLabel}
            </span>
            {sessionMeta?.repo_name && (
              <>
                <ChevronRight size={13} style={{ color: 'var(--text-muted)' }} />
                <span className="crumb-btn" style={{ cursor: 'default' }}>
                  {sessionMeta.repo_name}
                </span>
              </>
            )}
            {navStack.map((crumb, idx) => {
              const isLast = idx === navStack.length - 1;
              return (
                <React.Fragment key={`${crumb.serverId}-${crumb.sessionName}-${idx}`}>
                  <ChevronRight size={13} style={{ color: 'var(--text-muted)' }} />
                  <button
                    type="button"
                    className={`crumb-btn ${isLast ? 'current' : ''}`}
                    onClick={() => void jumpBreadcrumb(idx)}
                  >
                    {crumb.sessionName}
                  </button>
                </React.Fragment>
              );
            })}
          </nav>

          {/* Compact inline engine & model pill */}
          <span className="topbar-model-chip mono" title={`${activeEngine} · ${activeModel || 'default'}`}>
            <span>{activeEngine}</span>
            {activeModel && (
              <>
                <span style={{ opacity: 0.45 }}>·</span>
                <span>{activeModel}</span>
              </>
            )}
          </span>

          {sessionMeta?.branch && (
            <span className="tag mono">{sessionMeta.branch}</span>
          )}
          {sessionMeta?.host && (
            <span className="tag host">--host {sessionMeta.host}</span>
          )}

          {/* Real-time tui_state status capsule */}
          <div className={`tui-capsule ${tui?.status || 'idle'}`} title={tui?.spinner_text}>
            {tui?.active_tool ? <Wrench size={12} /> : <Activity size={12} />}
            <span>{tuiStatusLabel}</span>
            {tui?.stream_tokens !== undefined && tui.stream_tokens > 0 && (
              <span className="mono" style={{ opacity: 0.78 }}>
                · {tui.stream_tokens.toLocaleString()} tok
              </span>
            )}
          </div>
        </div>

        <div className="topbar-right">
          <div className="view-tabs" role="tablist" aria-label="主视图模式">
            {(
              [
                ['stream', '对话流', MessageSquare, null],
                ['report', '报告阅读 (.md)', FileText, reportCount],
                ['diff', '实时 Git Diff', FileCode2, diffCount],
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
                  <span className="tag" style={{ padding: '0 4px', fontSize: 10 }}>
                    {count}
                  </span>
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
            aria-label="切换终端面板"
            title="打开/关闭原生终端面板 (Ctrl/⌘ + J)"
            onClick={toggleTerminalDrawer}
          >
            <Terminal size={14} />
          </button>

          {/* Chrome-style single compact "⋮" overflow & Settings menu */}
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
              title="设置与更多操作 (Ctrl/⌘ + ,)"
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
                  onClick={() => runMenuAction(() => setSpawnModalOpen(true))}
                >
                  <span className="chrome-menu-left">
                    <Plus size={13} />
                    <span>派发新 Worker...</span>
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
                  onClick={() => runMenuAction(() => setSimModalOpen(true))}
                >
                  <span className="chrome-menu-left">
                    <FlaskConical size={13} />
                    <span>零订阅模拟沙箱演练...</span>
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
                  onClick={() => runMenuAction(() => openSettingsModal('help'))}
                >
                  <span className="chrome-menu-left">
                    <HelpCircle size={13} />
                    <span>快捷键与关于...</span>
                  </span>
                  <span className="kbd">F1</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Attention Triage Bar (High Signal-to-Noise Focus Center) */}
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
