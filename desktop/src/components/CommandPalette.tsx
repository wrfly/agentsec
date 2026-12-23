import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Command, CornerDownLeft, Server, Terminal } from 'lucide-react';
import { getAllVisibleSessions, useWorkbenchStore } from '../store/workbenchStore';

interface PaletteAction {
  id: string;
  label: string;
  sublabel: string;
  kind: 'session' | 'command';
  run: () => void;
}

function fuzzyMatch(query: string, text: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = text.toLowerCase();
  if (hay.includes(q)) return true;
  let qi = 0;
  for (let i = 0; i < hay.length && qi < q.length; i += 1) {
    if (hay[i] === q[qi]) qi += 1;
  }
  return qi === q.length;
}

export const CommandPalette: React.FC = () => {
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    servers,
    serverOrder,
    selectSession,
    toggleTerminalDrawer,
    toggleFocusOnly,
    closeDoneWorkers,
    openMemoryInsights,
    setSimModalOpen,
    setModelPickerOpen,
    setViewTab,
    setAddServerModalOpen,
    toggleTheme,
  } = useWorkbenchStore();

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (commandPaletteOpen) {
      setQuery('');
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [commandPaletteOpen]);

  const actions = useMemo<PaletteAction[]>(() => {
    const sessions = getAllVisibleSessions(servers, serverOrder, 'all').map(
      ({ serverId, serverName, session }): PaletteAction => ({
        id: `sess-${serverId}-${session.name}`,
        label: `${session.name}${session.host ? ` (--host ${session.host})` : ''}`,
        sublabel: `${serverName} · ${session.repo_name || ''} · ${session.summary || session.status}`,
        kind: 'session',
        run: () => {
          void selectSession(serverId, session.name, { resetBreadcrumbs: true });
          setCommandPaletteOpen(false);
        },
      }),
    );

    const commands: PaletteAction[] = [
      {
        id: 'cmd-focus',
        label: '切换「仅看需我介入 (Focus)」过滤模式',
        sublabel: '屏蔽后台静默推进任务，仅显示阻塞审批与待拍板会话',
        kind: 'command',
        run: () => {
          toggleFocusOnly();
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-close-done',
        label: '一键收起所有已完结 (Close DONE) Worker',
        sublabel: '批量清理无子任务的 DONE 会话',
        kind: 'command',
        run: () => {
          void closeDoneWorkers().catch(() => {});
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-memory',
        label: '打开记忆库 v2 (Memory & ProjectMemoryBrief)',
        sublabel: '检索记忆条目、检查健康度并预览派单自动注入简报',
        kind: 'command',
        run: () => {
          openMemoryInsights('memory');
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-insights',
        label: '打开注意力与沟通洞察 (Insights)',
        sublabel: '查看注意力杠杆比、自主闭环率与最适沟通规范',
        kind: 'command',
        run: () => {
          openMemoryInsights('insights');
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-sim',
        label: '启动 🧪 零订阅全保真模拟演练',
        sublabel: '零 API 额度消耗测试权限弹窗与多处划词批注闭环',
        kind: 'command',
        run: () => {
          setCommandPaletteOpen(false);
          setSimModalOpen(true);
        },
      },
      {
        id: 'cmd-terminal',
        label: '切换原生 WebGL2 终端抽屉 (Cmd/Ctrl+J)',
        sublabel: '按需连接 /ws/pty/<session>',
        kind: 'command',
        run: () => {
          toggleTerminalDrawer();
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-diff',
        label: '切换到实时 Git Diff 视图',
        sublabel: '同屏划词批注代码改动',
        kind: 'command',
        run: () => {
          setViewTab('diff');
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-report',
        label: '切换到关联报告阅读 (.md)',
        sublabel: '阅读 Worker 产出报告并划词批注',
        kind: 'command',
        run: () => {
          setViewTab('report');
          setCommandPaletteOpen(false);
        },
      },
      {
        id: 'cmd-add-server',
        label: '添加 / 导入 SSH 服务器 (~/.ssh/config)',
        sublabel: '支持 ProxyJump 多跳隧道',
        kind: 'command',
        run: () => {
          setCommandPaletteOpen(false);
          setAddServerModalOpen(true);
        },
      },
      {
        id: 'cmd-switch-model',
        label: '切换当前会话模型...',
        sublabel: '选择预设模型或输入自定义模型名',
        kind: 'command',
        run: () => {
          setCommandPaletteOpen(false);
          setModelPickerOpen(true);
        },
      },
      {
        id: 'cmd-theme',
        label: '切换深色 / 浅色主题',
        sublabel: '自适应高对比度极客配色',
        kind: 'command',
        run: () => {
          toggleTheme();
          setCommandPaletteOpen(false);
        },
      },
    ];

    return [...sessions, ...commands].filter((a) =>
      fuzzyMatch(query, `${a.label} ${a.sublabel}`),
    );
  }, [
    servers,
    serverOrder,
    query,
    selectSession,
    setCommandPaletteOpen,
    toggleTerminalDrawer,
    toggleFocusOnly,
    closeDoneWorkers,
    openMemoryInsights,
    setSimModalOpen,
    setModelPickerOpen,
    setViewTab,
    setAddServerModalOpen,
    toggleTheme,
  ]);

  if (!commandPaletteOpen) return null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setCommandPaletteOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(actions.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && actions[selectedIndex]) {
      e.preventDefault();
      actions[selectedIndex].run();
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="全局快速跳转"
      onClick={() => setCommandPaletteOpen(false)}
    >
      <div className="modal-card" style={{ padding: 12 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Command size={15} style={{ color: 'var(--text-muted)' }} />
          <input
            ref={inputRef}
            className="input"
            style={{ border: 'none', background: 'transparent', padding: '4px 0' }}
            placeholder="搜索服务器、项目、Worker 或命令..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={onKeyDown}
          />
          <span className="kbd">Esc</span>
        </div>

        <div
          style={{
            borderTop: '1px solid var(--border-subtle)',
            paddingTop: 6,
            maxHeight: 340,
            overflowY: 'auto',
          }}
        >
          {actions.length === 0 ? (
            <div style={{ padding: 16, textAlign: 'center', color: 'var(--text-muted)' }}>
              未找到匹配项
            </div>
          ) : (
            actions.map((act, idx) => (
              <button
                key={act.id}
                type="button"
                className={`session-item ${idx === selectedIndex ? 'active' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={act.run}
              >
                <div className="session-item-top">
                  <span className="session-name">
                    {act.kind === 'session' ? (
                      <Server size={13} />
                    ) : (
                      <Terminal size={13} />
                    )}
                    <span>{act.label}</span>
                  </span>
                  {idx === selectedIndex && <CornerDownLeft size={12} />}
                </div>
                <div className="session-summary">{act.sublabel}</div>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
