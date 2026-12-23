import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Globe,
  Info,
  Keyboard,
  Monitor,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Sliders,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import {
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
      { keys: 'Ctrl / ⌘ + ,', desc: '打开统一设置中心（外观、服务器、快捷键、关于）' },
      { keys: 'Ctrl / ⌘ + K', desc: '打开全局命令面板（快速搜索会话、切换模型与动作）' },
      { keys: 'Ctrl / ⌘ + J', desc: '打开 / 关闭原生 WebGL2 终端面板' },
      { keys: 'Ctrl / ⌘ + B', desc: '收起 / 展开左侧项目与会话栏' },
      { keys: 'Ctrl / ⌘ + Shift + B', desc: '收起 / 展开右侧信息检查器栏' },
      { keys: 'F1', desc: '直接打开快捷键帮助页' },
      { keys: '双击标题栏 / 顶栏空白处', desc: '最大化 / 还原桌面窗口' },
    ],
  },
  {
    title: '会话浏览与下钻',
    items: [
      { keys: 'j / k', desc: '在左侧会话列表中上下移动焦点' },
      { keys: 'Enter', desc: '进入当前高亮选中的会话' },
      { keys: 'Esc', desc: '关闭当前菜单/弹窗，或从子 Worker 返回上一级面包屑' },
      { keys: '↑ / ↓ + Enter', desc: '在全局命令面板中上下选择并立即执行' },
    ],
  },
  {
    title: '对话输入与划词批注',
    items: [
      { keys: '选中任意文本', desc: '唤起浮层，一键「批注」加入草稿箱（快捷键 C）' },
      { keys: 'C', desc: '选中文字后直接打开内联批注编辑框' },
      { keys: 'Ctrl / ⌘ + V', desc: '在输入框或批注框内直接粘贴剪贴板截图上传' },
      { keys: '拖拽图片 / 文件', desc: '拖入输入框或批注框直接上传多模态附件' },
      { keys: 'Ctrl / ⌘ + Enter', desc: '保存内联批注或发送输入框消息至当前活跃会话' },
    ],
  },
  {
    title: '原生终端与注意力审批',
    items: [
      { keys: '点击终端内 URL', desc: '经安全协议白名单校验后在系统浏览器打开外链' },
      { keys: '顶部注意力焦点栏', desc: '阻塞审批会话出现时支持「批准」一键放行或「跳转」定位' },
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
    renameServer,
    setAddServerModalOpen,
    refreshAllServers,
    toggleDemoMode,
  } = useWorkbenchStore();

  const [appInfo, setAppInfo] = useState<{
    platform: string;
    version: string;
    electronVersion: string;
  } | null>(null);
  const [renamingServerId, setRenamingServerId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!settingsModalOpen || settingsTab !== 'about') return;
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

  useEffect(() => {
    if (settingsModalOpen && contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
    if (!settingsModalOpen || settingsTab !== 'servers') {
      setRenamingServerId(null);
      setRenameDraft('');
    }
  }, [settingsModalOpen, settingsTab]);

  useEffect(() => {
    if (renamingServerId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingServerId]);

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

  if (!settingsModalOpen) return null;

  const activeServer = servers[selectedServerId];
  const serverInfo = activeServer?.state?.server;

  const mainNavTabs: Array<[SettingsTab, string, typeof Sliders]> = [
    ['appearance', '外观与显示', Sliders],
    ['servers', '服务器管理', Server],
    ['shortcuts', '快捷键', Keyboard],
  ];

  return (
    <div
      className="modal-backdrop settings-modal-backdrop"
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
            {mainNavTabs.map(([tab, label, Icon]) => (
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

            <div className="settings-nav-spacer" />
            <div className="settings-nav-divider" />

            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === 'about'}
              className={`settings-nav-btn ${settingsTab === 'about' ? 'active' : ''}`}
              onClick={() => setSettingsTab('about')}
            >
              <Info size={14} />
              <span>关于</span>
            </button>
          </nav>

          <div
            ref={contentRef}
            className="settings-center-content"
            role="tabpanel"
            data-testid="settings-center-content"
          >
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
                      const isEditing = renamingServerId === sid;

                      if (isEditing) {
                        return (
                          <div
                            key={sid}
                            className={`settings-server-row editing ${
                              isCurrent ? 'active' : ''
                            }`}
                          >
                            <div className="settings-server-rename-form">
                              <Server
                                size={13}
                                style={{ color: 'var(--text-muted)', flexShrink: 0 }}
                              />
                              <input
                                ref={renameInputRef}
                                className="input settings-server-rename-input"
                                aria-label="编辑服务器名称"
                                placeholder="输入新名称（留空恢复默认）"
                                value={renameDraft}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    void commitRenameServer(sid);
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    cancelRenameServer();
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                aria-label="保存服务器名称"
                                title="保存 (Enter)"
                                onClick={() => void commitRenameServer(sid)}
                              >
                                <Check size={12} />
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                aria-label="取消重命名"
                                title="取消 (Esc)"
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
                          key={sid}
                          className={`settings-server-row interactive ${
                            isCurrent ? 'active' : ''
                          }`}
                        >
                          <button
                            type="button"
                            className="settings-server-select-btn"
                            onClick={() => selectServer(sid)}
                          >
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 7,
                                minWidth: 0,
                              }}
                            >
                              <Server
                                size={13}
                                style={{ color: 'var(--text-muted)', flexShrink: 0 }}
                              />
                              <strong className="settings-server-name">
                                {entry.profile.name}
                              </strong>
                              <span className="tag mono">{entry.profile.kind}</span>
                            </span>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                flexShrink: 0,
                              }}
                            >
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

                          <button
                            type="button"
                            className="btn btn-ghost btn-sm settings-server-rename-btn"
                            aria-label={`重命名服务器 ${entry.profile.name}`}
                            title="重命名服务器"
                            onClick={(e) => {
                              e.stopPropagation();
                              startRenameServer(sid, entry.profile.name);
                            }}
                          >
                            <Pencil size={12} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>

                <section className="settings-section">
                  <div className="sidebar-title-row settings-demo-row">
                    <div>
                      <div
                        className="settings-section-title"
                        style={{
                          marginBottom: 2,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        <Sparkles size={13} style={{ color: 'var(--purple)' }} />
                        <span>离线演示模式 (Demo Mode)</span>
                        {mode === 'demo' && <span className="demo-chip">已开启</span>}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        无需本地 Daemon 即可预览多服务器聚合、权限审批与划词批注流程；关闭后恢复真实服务器连接。
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={mode === 'demo'}
                      aria-label={
                        mode === 'demo' ? '关闭离线演示模式' : '开启离线演示模式'
                      }
                      className={`settings-switch ${mode === 'demo' ? 'checked' : ''}`}
                      onClick={() => void toggleDemoMode()}
                    >
                      <span className="settings-switch-thumb" />
                    </button>
                  </div>
                </section>
              </div>
            )}

            {settingsTab === 'shortcuts' && (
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
              </div>
            )}

            {settingsTab === 'about' && (
              <div className="settings-pane-stack">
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

                <section className="settings-section" style={{ fontSize: 12.5, lineHeight: 1.6 }}>
                  <div className="settings-section-title">与 tmux 原生双向协同说明</div>
                  <div style={{ color: 'var(--text-secondary)' }}>
                    AgentSec Desktop 通过本机守护进程（<code>127.0.0.1:17830</code>）与现有{' '}
                    <code>tmux</code> 会话实时同步同一份 <code>agy</code> / <code>claude</code> /{' '}
                    <code>codex</code> 对话流与队列状态，无需重启或二选一，两边可同时打开随时互切。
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
