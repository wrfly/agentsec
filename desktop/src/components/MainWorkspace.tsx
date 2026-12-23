import React from 'react';
import {
  Activity,
  ArrowLeft,
  Brain,
  ChevronRight,
  Columns2,
  Copy,
  FileCode2,
  FileText,
  FlaskConical,
  ListTree,
  MessageSquare,
  PauseCircle,
  PlayCircle,
  Square,
  Terminal,
  Wrench,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import {
  sessionCacheKey,
  useWorkbenchStore,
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
    outlineOpen,
    turnsCache,
    inspectorCache,
    popBreadcrumb,
    jumpBreadcrumb,
    setViewTab,
    setTerminalMode,
    toggleTerminalDrawer,
    toggleOutline,
    openMemoryInsights,
    setSimModalOpen,
    sendTuiAction,
    controlSession,
    showToast,
  } = useWorkbenchStore();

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

  return (
    <main className="main-workspace" aria-label="主工作区">
      {/* Top Bar */}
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

          {viewTab === 'stream' && (
            <button
              type="button"
              className={`btn btn-sm ${outlineOpen ? '' : 'btn-ghost'}`}
              title="切换右侧章节目录"
              onClick={toggleOutline}
            >
              <ListTree size={13} />
            </button>
          )}

          <button
            type="button"
            className="btn btn-sm"
            onClick={() => openMemoryInsights('memory')}
            title="打开记忆库 v2 与注意力沟通洞察中心"
          >
            <Brain size={13} />
            <span>记忆与洞察</span>
          </button>

          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setSimModalOpen(true)}
            title="零订阅全保真模拟沙箱演练 (POST /api/sim/run)"
          >
            <FlaskConical size={13} />
            <span>模拟演练</span>
          </button>

          <button
            type="button"
            className={`btn btn-sm ${terminalMode === 'bottom' ? 'btn-primary' : ''}`}
            onClick={toggleTerminalDrawer}
            title="打开/关闭原生 WebGL2 终端抽屉 (Cmd/Ctrl+J)"
          >
            <Terminal size={13} />
            <span>终端抽屉</span>
            <span className="kbd">⌘J</span>
          </button>

          <button
            type="button"
            className={`btn btn-sm ${terminalMode === 'split' ? 'btn-primary' : ''}`}
            onClick={() =>
              setTerminalMode(terminalMode === 'split' ? 'closed' : 'split')
            }
            title="并排分屏打开终端"
          >
            <Columns2 size={13} />
            <span>并排分屏</span>
          </button>
        </div>
      </header>

      {/* Attention Triage Bar (High Signal-to-Noise Focus Center) */}
      <AttentionTriageBar />

      {/* Worker Control Strip */}
      <div className="control-strip">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span className="mono">{sessionMeta?.engine || turnsResp?.engine || 'claude'}</span>
          {sessionMeta?.model && <span className="tag mono">{sessionMeta.model}</span>}
          {sessionMeta?.branch && <span className="tag mono">{sessionMeta.branch}</span>}
          {sessionMeta?.host && (
            <span className="tag host">--host {sessionMeta.host}</span>
          )}
        </div>

        <div className="control-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void controlSession('interrupt')}
          >
            <Square size={12} />
            <span>中断</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() =>
              void controlSession(sessionMeta?.discuss ? 'discuss_off' : 'discuss_on')
            }
          >
            <MessageSquare size={12} />
            <span>{sessionMeta?.discuss ? '退出讨论' : '讨论模式'}</span>
          </button>
          {sessionMeta?.status === 'shelved' ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void controlSession('wake')}
            >
              <PlayCircle size={12} />
              <span>唤醒</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void controlSession('shelve')}
            >
              <PauseCircle size={12} />
              <span>搁置</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            title={sshAttachCmd}
            onClick={() => void handleCopyAttach()}
          >
            <Copy size={12} />
            <span>复制 ssh+tmux</span>
          </button>
        </div>
      </div>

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
