import React, { useEffect, useState } from 'react';
import {
  Brain,
  Copy,
  FlaskConical,
  Globe,
  HelpCircle,
  MessageSquare,
  Monitor,
  Moon,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sliders,
  Sparkles,
  Square,
  Sun,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import {
  sessionCacheKey,
  useWorkbenchStore,
  type SettingsTab,
  type ThemePreference,
} from '../store/workbenchStore';

const SHORTCUT_GROUPS: Array<{
  title: string;
  items: Array<{ keys: string; desc: string }>;
}> = [
  {
    title: '全局与界面控制',
    items: [
      { keys: 'Ctrl / ⌘ + ,', desc: '打开统一设置中心（外观、服务器、工具、帮助）' },
      { keys: 'Ctrl / ⌘ + K', desc: '打开全局命令面板（快速搜索会话、服务器与动作）' },
      { keys: 'Ctrl / ⌘ + J', desc: '打开 / 关闭原生 WebGL2 终端面板' },
      { keys: 'F1', desc: '直接打开快捷键与关于帮助页' },
    ],
  },
  {
    title: '会话浏览与下钻',
    items: [
      { keys: 'j / k', desc: '在左侧会话列表中上下移动焦点' },
      { keys: 'Enter', desc: '进入当前高亮选中的会话' },
      { keys: 'Esc', desc: '关闭当前菜单/弹窗，或从子 Worker 返回上一级面包屑' },
    ],
  },
  {
    title: '对话输入与划词批注',
    items: [
      { keys: '选中任意文本', desc: '唤起浮层，一键「+ 批注」加入草稿箱或「立即追问」' },
      { keys: 'Ctrl / ⌘ + V', desc: '在输入框或批注框内直接粘贴剪贴板截图上传' },
      { keys: 'Ctrl / ⌘ + Enter', desc: '发送输入框消息至当前活跃会话' },
    ],
  },
];

export const SettingsModal: React.FC = () => {
  const {
    settingsModalOpen,
    settingsTab,
    mode,
    themePreference,
    serverRailOpen,
    leftSidebarOpen,
    rightInspectorOpen,
    outlineOpen,
    focusOnly,
    preferredTerminalMode,
    servers,
    serverOrder,
    activeServerId,
    selectedServerId,
    activeSessionName,
    inspectorCache,
    setSettingsModalOpen,
    setSettingsTab,
    setThemePreference,
    setServerRailOpen,
    setLeftSidebarOpen,
    setRightInspectorOpen,
    setOutlineOpen,
    setFocusOnly,
    setPreferredTerminalMode,
    selectServer,
    setAddServerModalOpen,
    refreshAllServers,
    enterDemoMode,
    openMemoryInsights,
    setSimModalOpen,
    setCommandPaletteOpen,
    setSpawnModalOpen,
    controlSession,
    closeDoneWorkers,
    showToast,
  } = useWorkbenchStore();

  const [appInfo, setAppInfo] = useState<{
    platform: string;
    version: string;
    electronVersion: string;
  } | null>(null);

  useEffect(() => {
    if (!settingsModalOpen || settingsTab !== 'help') return;
    let active = true;
    const bridge = getDesktopBridge();
    if (typeof bridge.getAppInfo === 'function') {
      void Promise.resolve(bridge.getAppInfo())
        .then((info) => {
          if (active && info) {
            setAppInfo(info);
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [settingsModalOpen, settingsTab]);

  if (!settingsModalOpen) return null;

  const activeServer = servers[selectedServerId];
  const serverInfo = activeServer?.state?.server;
  const sessionMeta = activeServer?.state?.sessions.find(
    (s) => s.name === activeSessionName,
  );
  const inspector = inspectorCache[sessionCacheKey(selectedServerId, activeSessionName)];
  const sshAttachCmd =
    inspector?.worker_meta.ssh_attach_cmd ||
    sessionMeta?.ssh_attach_cmd ||
    `tmux attach -t agentsec:${activeSessionName}`;

  const handleCopyAttach = async () => {
    await getDesktopBridge().writeClipboardText(sshAttachCmd);
    showToast(`已复制连接命令：${sshAttachCmd}`, 'success');
  };

  const navTabs: Array<[SettingsTab, string, typeof Sliders]> = [
    ['appearance', '外观与显示', Sliders],
    ['servers', '服务器管理', Server],
    ['tools', '会话与工具', Wrench],
    ['help', '快捷键与关于', HelpCircle],
  ];

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          setSettingsModalOpen(false);
        }
      }}
    >
      <div
        className="modal-card settings-center-card"
        role="dialog"
        aria-modal="true"
        aria-label="设置中心"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setSettingsModalOpen(false);
          }
        }}
      >
        <div className="sidebar-title-row settings-center-header">
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontWeight: 600,
              fontSize: 14,
            }}
          >
            <Sliders size={15} style={{ color: 'var(--accent)' }} />
            <span>设置</span>
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="关闭设置"
            onClick={() => setSettingsModalOpen(false)}
          >
            <X size={14} />
          </button>
        </div>

        <div className="settings-center-body">
          <nav
            className="settings-center-nav"
            role="tablist"
            aria-label="设置分类"
          >
            {navTabs.map(([tab, label, Icon]) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={settingsTab === tab}
                className={`settings-nav-btn ${settingsTab === tab ? 'active' : ''}`}
                onClick={() => setSettingsTab(tab)}
              >
                <Icon size={14} />
                <span>{label}</span>
              </button>
            ))}
          </nav>

          <div className="settings-center-content">
            {settingsTab === 'appearance' && (
              <div className="settings-pane-stack">
                <section className="settings-section">
                  <div className="settings-section-title">外观主题</div>
                  <div className="segmented" role="radiogroup" aria-label="外观主题选择">
                    {(
                      [
                        ['dark', '深色 (Dark)', Moon],
                        ['light', '浅色 (Light)', Sun],
                        ['system', '自动 (跟随系统)', Monitor],
                      ] as Array<[ThemePreference, string, typeof Moon]>
                    ).map(([val, label, Icon]) => (
                      <button
                        key={val}
                        type="button"
                        role="radio"
                        aria-checked={themePreference === val}
                        className={themePreference === val ? 'active' : ''}
                        onClick={() => setThemePreference(val)}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: 5,
                        }}
                      >
                        <Icon size={12} />
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>
                </section>

                <section className="settings-section">
                  <div className="settings-section-title">工作台面板与阅读布局</div>
                  <div className="settings-toggle-grid">
                    <label className="settings-checkbox-row">
                      <input
                        type="checkbox"
                        checked={serverRailOpen}
                        onChange={(e) => setServerRailOpen(e.target.checked)}
                      />
                      <span>显示极左服务器图标栏 (Server Rail)</span>
                    </label>
                    <label className="settings-checkbox-row">
                      <input
                        type="checkbox"
                        checked={leftSidebarOpen}
                        onChange={(e) => setLeftSidebarOpen(e.target.checked)}
                      />
                      <span>显示左侧项目与会话栏 (Session Sidebar)</span>
                    </label>
                    <label className="settings-checkbox-row">
                      <input
                        type="checkbox"
                        checked={rightInspectorOpen}
                        onChange={(e) => setRightInspectorOpen(e.target.checked)}
                      />
                      <span>显示右侧决策与检查器栏 (Right Inspector)</span>
                    </label>
                    <label className="settings-checkbox-row">
                      <input
                        type="checkbox"
                        checked={outlineOpen}
                        onChange={(e) => setOutlineOpen(e.target.checked)}
                      />
                      <span>长文含多个不同章节标题时自动显示章节目录</span>
                    </label>
                    <label className="settings-checkbox-row">
                      <input
                        type="checkbox"
                        checked={focusOnly}
                        onChange={(e) => setFocusOnly(e.target.checked)}
                      />
                      <span>仅看需我介入的会话 (Focus 模式)</span>
                    </label>
                  </div>
                </section>

                <section className="settings-section">
                  <div className="settings-section-title">
                    原生终端默认打开布局 (Ctrl / ⌘ + J)
                  </div>
                  <div
                    className="segmented"
                    style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}
                    role="radiogroup"
                    aria-label="终端默认打开方式"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={preferredTerminalMode === 'bottom'}
                      className={preferredTerminalMode === 'bottom' ? 'active' : ''}
                      onClick={() => setPreferredTerminalMode('bottom')}
                    >
                      底部终端抽屉
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={preferredTerminalMode === 'split'}
                      className={preferredTerminalMode === 'split' ? 'active' : ''}
                      onClick={() => setPreferredTerminalMode('split')}
                    >
                      左右并排分屏
                    </button>
                  </div>
                </section>
              </div>
            )}

            {settingsTab === 'servers' && (
              <div className="settings-pane-stack">
                <section className="settings-section">
                  <div className="sidebar-title-row">
                    <span className="settings-section-title" style={{ marginBottom: 0 }}>
                      已连接服务器 ({serverOrder.length})
                    </span>
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void refreshAllServers()}
                      >
                        <RefreshCw size={12} />
                        <span>刷新状态</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => {
                          setSettingsModalOpen(false);
                          setAddServerModalOpen(true);
                        }}
                      >
                        <Plus size={12} />
                        <span>添加 / 导入 SSH</span>
                      </button>
                    </div>
                  </div>

                  <div className="settings-server-list">
                    <button
                      type="button"
                      className={`settings-server-row interactive ${
                        activeServerId === 'all' ? 'active' : ''
                      }`}
                      onClick={() => selectServer('all')}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                        <Globe size={13} style={{ color: 'var(--accent)' }} />
                        <strong>All Servers（全局聚合视图）</strong>
                      </span>
                      {activeServerId === 'all' && <span className="tag ok">当前视图</span>}
                    </button>

                    {serverOrder.map((sid) => {
                      const entry = servers[sid];
                      if (!entry) return null;
                      const isCurrent = activeServerId === sid;
                      return (
                        <button
                          key={sid}
                          type="button"
                          className={`settings-server-row interactive ${
                            isCurrent ? 'active' : ''
                          }`}
                          onClick={() => selectServer(sid)}
                        >
                          <span
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}
                          >
                            <Server size={13} style={{ color: 'var(--text-muted)' }} />
                            <strong>{entry.profile.name}</strong>
                            <span className="tag mono">{entry.profile.kind}</span>
                          </span>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            {isCurrent && <span className="tag ok">当前视图</span>}
                            <span
                              className={`tag ${
                                entry.connectionStatus === 'connected'
                                  ? 'ok'
                                  : entry.connectionStatus === 'error'
                                    ? 'warn'
                                    : ''
                              }`}
                            >
                              {entry.connectionStatus}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>

                <section className="settings-section">
                  <div className="sidebar-title-row">
                    <div>
                      <div className="settings-section-title" style={{ marginBottom: 2 }}>
                        离线演示工作台 (Demo Mode)
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        无需本地 Daemon 即可预览多服务器聚合、权限审批与划词批注流程。
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        void enterDemoMode();
                        setSettingsModalOpen(false);
                      }}
                    >
                      <Sparkles size={12} />
                      <span>{mode === 'demo' ? '重置演示数据' : '进入演示模式'}</span>
                    </button>
                  </div>
                </section>
              </div>
            )}

            {settingsTab === 'tools' && (
              <div className="settings-pane-stack">
                <section className="settings-section">
                  <div className="settings-section-title">高级工具与沙箱</div>
                  <div className="settings-tool-cards">
                    <button
                      type="button"
                      className="settings-tool-card"
                      onClick={() => {
                        setSettingsModalOpen(false);
                        openMemoryInsights('memory');
                      }}
                    >
                      <Brain size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                      <div>
                        <div className="settings-tool-card-title">记忆库 v2 (Memory Engine)</div>
                        <div className="settings-tool-card-desc">
                          检索跨会话架构记忆、双向链接与项目派单简报
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      className="settings-tool-card"
                      onClick={() => {
                        setSettingsModalOpen(false);
                        openMemoryInsights('insights');
                      }}
                    >
                      <Sparkles size={16} style={{ color: 'var(--purple)', flexShrink: 0 }} />
                      <div>
                        <div className="settings-tool-card-title">
                          注意力与沟通洞察 (Insights)
                        </div>
                        <div className="settings-tool-card-desc">
                          查看用户沟通画像、注意力杠杆指标与反模式统计
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      className="settings-tool-card"
                      onClick={() => {
                        setSettingsModalOpen(false);
                        setSimModalOpen(true);
                      }}
                    >
                      <FlaskConical size={16} style={{ color: 'var(--green)', flexShrink: 0 }} />
                      <div>
                        <div className="settings-tool-card-title">
                          零订阅模拟沙箱演练 (Sim Sandbox)
                        </div>
                        <div className="settings-tool-card-desc">
                          零 Token 成本在本地模拟权限弹窗、信任框与批量批注闭环
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      className="settings-tool-card"
                      onClick={() => {
                        setSettingsModalOpen(false);
                        setCommandPaletteOpen(true);
                      }}
                    >
                      <Search size={16} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                      <div>
                        <div className="settings-tool-card-title">
                          全局命令面板 (Ctrl / ⌘ + K)
                        </div>
                        <div className="settings-tool-card-desc">
                          键盘一键跳转任意服务器、Worker 会话或执行快捷命令
                        </div>
                      </div>
                    </button>
                  </div>
                </section>

                <section className="settings-section">
                  <div className="settings-section-title">
                    当前会话控制（<span className="mono">{activeSessionName}</span>）
                  </div>
                  <div className="settings-action-wrap">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => {
                        setSettingsModalOpen(false);
                        setSpawnModalOpen(true);
                      }}
                    >
                      <Plus size={12} />
                      <span>派发新 Worker</span>
                    </button>

                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void controlSession('interrupt')}
                    >
                      <Square size={12} />
                      <span>中断当前会话</span>
                    </button>

                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        void controlSession(
                          sessionMeta?.discuss ? 'discuss_off' : 'discuss_on',
                        )
                      }
                    >
                      <MessageSquare size={12} />
                      <span>{sessionMeta?.discuss ? '退出讨论模式' : '切换讨论模式'}</span>
                    </button>

                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        void controlSession(
                          sessionMeta?.status === 'shelved' ? 'wake' : 'shelve',
                        )
                      }
                    >
                      {sessionMeta?.status === 'shelved' ? (
                        <>
                          <PlayCircle size={12} />
                          <span>唤醒会话</span>
                        </>
                      ) : (
                        <>
                          <PauseCircle size={12} />
                          <span>搁置会话</span>
                        </>
                      )}
                    </button>

                    {activeSessionName !== 'secretary' && (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => {
                          void controlSession('close');
                          setSettingsModalOpen(false);
                        }}
                      >
                        <Trash2 size={12} />
                        <span>关闭当前 Worker</span>
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void closeDoneWorkers()}
                    >
                      <span>收起全部已完结 (DONE)</span>
                    </button>

                    <button
                      type="button"
                      className="btn btn-sm"
                      title={sshAttachCmd}
                      onClick={() => void handleCopyAttach()}
                    >
                      <Copy size={12} />
                      <span>复制 ssh + tmux 命令</span>
                    </button>
                  </div>
                </section>
              </div>
            )}

            {settingsTab === 'help' && (
              <div className="settings-pane-stack">
                {SHORTCUT_GROUPS.map((group) => (
                  <section key={group.title} className="settings-section">
                    <div className="settings-section-title">{group.title}</div>
                    <div className="shortcut-table">
                      {group.items.map((item) => (
                        <div key={item.keys} className="shortcut-row">
                          <span className="kbd">{item.keys}</span>
                          <span>{item.desc}</span>
                        </div>
                      ))}
                    </div>
                  </section>
                ))}

                <section className="settings-section" style={{ fontSize: 12.5, lineHeight: 1.6 }}>
                  <div className="settings-section-title">与 tmux 原生双向协同说明</div>
                  <div style={{ color: 'var(--text-secondary)' }}>
                    AgentSec Desktop 通过本机守护进程（<code>127.0.0.1:17830</code>）与现有{' '}
                    <code>tmux</code> 会话实时同步同一份 <code>agy</code> / <code>claude</code> /{' '}
                    <code>codex</code> 对话流与队列状态，无需重启或二选一，两边可同时打开随时互切。
                  </div>
                </section>

                <section className="settings-section" style={{ fontSize: 12.5 }}>
                  <div className="settings-section-title">关于版本与连接节点</div>
                  <div className="shortcut-table">
                    <div className="shortcut-row">
                      <span style={{ color: 'var(--text-muted)' }}>桌面端版本</span>
                      <span className="mono">{appInfo?.version || '0.1.0'}</span>
                    </div>
                    <div className="shortcut-row">
                      <span style={{ color: 'var(--text-muted)' }}>运行环境</span>
                      <span className="mono">
                        {appInfo
                          ? `Electron ${appInfo.electronVersion} (${appInfo.platform})`
                          : 'Web / Renderer Mode'}
                      </span>
                    </div>
                    {serverInfo && (
                      <div className="shortcut-row">
                        <span style={{ color: 'var(--text-muted)' }}>当前节点</span>
                        <span className="mono">
                          {serverInfo.hostname} · API {serverInfo.version}
                        </span>
                      </div>
                    )}
                  </div>
                </section>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
