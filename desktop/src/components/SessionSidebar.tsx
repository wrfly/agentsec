import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCheck,
  Filter,
  FolderGit2,
  GitBranch,
  Plus,
  Search,
  Server,
  ShieldAlert,
} from 'lucide-react';
import {
  getAllVisibleSessions,
  isClosableDoneWorker,
  isSessionNeedsFocus,
  sessionCacheKey,
  useWorkbenchStore,
  type GroupByMode,
} from '../store/workbenchStore';
import type { SessionStatus, SessionSummary } from '../types/protocol';

const STATUS_LABELS: Record<SessionStatus, string> = {
  needs_attention: '等你处理',
  waiting_permission: '等待审批',
  blocked: '阻塞中',
  running: '运行中',
  discussing: '讨论中',
  done: '已完结',
  idle: '待命',
  shelved: '已搁置',
  exited: '已退出',
};

const STATUS_ORDER: SessionStatus[] = [
  'waiting_permission',
  'blocked',
  'needs_attention',
  'running',
  'discussing',
  'done',
  'idle',
  'shelved',
  'exited',
];

interface GroupedItem {
  serverId: string;
  serverName: string;
  session: SessionSummary;
}

export const SessionSidebar: React.FC = () => {
  const {
    mode,
    servers,
    serverOrder,
    activeServerId,
    selectedServerId,
    activeSessionName,
    groupBy,
    focusOnly,
    turnsCache,
    setGroupBy,
    toggleFocusOnly,
    closeDoneWorkers,
    selectSession,
    setCommandPaletteOpen,
    setSpawnModalOpen,
  } = useWorkbenchStore();

  const [focusedIdx, setFocusedIdx] = useState<number>(-1);
  const [closingDone, setClosingDone] = useState(false);

  const allFlatSessions = useMemo(
    () => getAllVisibleSessions(servers, serverOrder, activeServerId),
    [servers, serverOrder, activeServerId],
  );

  const closableDoneCount = useMemo(() => {
    let count = 0;
    const ids = activeServerId === 'all' ? serverOrder : [activeServerId];
    for (const sid of ids) {
      const state = servers[sid]?.state;
      const serverSessions = state?.sessions ?? [];
      const decisions = state?.decisions ?? [];
      for (const s of serverSessions) {
        if (
          isClosableDoneWorker(s, serverSessions, {
            serverId: sid,
            turnsCache,
            decisions,
          })
        ) {
          count += 1;
        }
      }
    }
    return count;
  }, [servers, serverOrder, activeServerId, turnsCache]);

  const flatSessions = useMemo(() => {
    if (!focusOnly) return allFlatSessions;
    return allFlatSessions.filter((item) => {
      const key = sessionCacheKey(item.serverId, item.session.name);
      return isSessionNeedsFocus(
        item.session,
        turnsCache[key],
        servers[item.serverId]?.state,
      );
    });
  }, [allFlatSessions, focusOnly, turnsCache, servers]);

  const handleCloseDone = async () => {
    if (closingDone || closableDoneCount === 0) return;
    setClosingDone(true);
    try {
      await closeDoneWorkers();
    } catch {
      // toast handled in store
    } finally {
      setClosingDone(false);
    }
  };

  const groups = useMemo(() => {
    const map = new Map<string, GroupedItem[]>();
    for (const item of flatSessions) {
      let key = 'workspace';
      if (groupBy === 'project') {
        key = item.session.repo_name || 'workspace';
      } else if (groupBy === 'server') {
        key = item.session.host
          ? `${item.serverName} ▸ --host ${item.session.host}`
          : item.serverName;
      } else {
        key = STATUS_LABELS[item.session.status] || item.session.status;
      }
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }

    const entries = Array.from(map.entries());
    if (groupBy === 'status') {
      entries.sort((a, b) => {
        const idxA = STATUS_ORDER.findIndex((s) => STATUS_LABELS[s] === a[0]);
        const idxB = STATUS_ORDER.findIndex((s) => STATUS_LABELS[s] === b[0]);
        return (idxA === -1 ? 99 : idxA) - (idxB === -1 ? 99 : idxB);
      });
    }
    return entries;
  }, [flatSessions, groupBy]);

  const orderedFlat = useMemo(() => groups.flatMap(([, items]) => items), [groups]);

  // j / k / Enter keyboard navigation when not typing in an input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === 'j') {
        e.preventDefault();
        setFocusedIdx((prev) => Math.min(orderedFlat.length - 1, prev + 1));
      } else if (e.key === 'k') {
        e.preventDefault();
        setFocusedIdx((prev) => Math.max(0, prev - 1));
      } else if (e.key === 'Enter' && focusedIdx >= 0 && orderedFlat[focusedIdx]) {
        e.preventDefault();
        const item = orderedFlat[focusedIdx];
        void selectSession(item.serverId, item.session.name, { resetBreadcrumbs: true });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [focusedIdx, orderedFlat, selectSession]);

  return (
    <aside className="session-sidebar" aria-label="项目与会话列表">
      <div className="sidebar-header">
        <div className="sidebar-title-row">
          <div className="sidebar-title">
            <span>
              {activeServerId === 'all'
                ? 'All Servers'
                : servers[activeServerId]?.profile.name || 'Workspace'}
            </span>
            {mode === 'demo' && <span className="demo-chip">DEMO</span>}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            title="派发新 Worker"
            aria-label="派发新 Worker"
            onClick={() => setSpawnModalOpen(true)}
          >
            <Plus size={14} />
          </button>
        </div>

        <button
          type="button"
          className="sidebar-search-btn"
          onClick={() => setCommandPaletteOpen(true)}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Search size={13} />
            <span>快速跳转会话 / 命令...</span>
          </span>
          <span className="kbd">⌘K</span>
        </button>

        <div className="segmented" role="tablist" aria-label="分组维度">
          {(
            [
              ['project', '项目仓库'],
              ['server', '服务器'],
              ['status', '状态'],
            ] as Array<[GroupByMode, string]>
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              role="tab"
              aria-selected={groupBy === val}
              className={groupBy === val ? 'active' : ''}
              onClick={() => setGroupBy(val)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="sidebar-attention-controls">
          <button
            type="button"
            className={`btn btn-sm focus-toggle-btn ${focusOnly ? 'active' : ''}`}
            aria-pressed={focusOnly}
            onClick={toggleFocusOnly}
            title="仅显示等待审批、阻塞或有待拍板决策的会话"
          >
            <Filter size={12} />
            <span>仅看需我介入 (Focus)</span>
          </button>

          <button
            type="button"
            className="btn btn-sm close-done-btn"
            disabled={closableDoneCount === 0 || closingDone}
            onClick={() => void handleCloseDone()}
            title="一键批量关闭所有已完成无子任务的 DONE Worker"
          >
            <CheckCheck size={12} />
            <span>
              收起已完结{closableDoneCount > 0 ? ` (${closableDoneCount})` : ''}
            </span>
          </button>
        </div>
      </div>

      <div className="sidebar-list">
        {groups.length === 0 && focusOnly && (
          <div className="sidebar-empty-focus">
            <div>✓ 当前无需要你介入的会话</div>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={toggleFocusOnly}
            >
              显示全部会话
            </button>
          </div>
        )}
        {groups.map(([groupName, items]) => (
          <div key={groupName}>
            <div className="group-heading">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                {groupBy === 'project' ? (
                  <FolderGit2 size={12} />
                ) : groupBy === 'server' ? (
                  <Server size={12} />
                ) : null}
                <span>{groupName}</span>
              </span>
              <span>{items.length}</span>
            </div>

            {items.map((item) => {
              const isActive =
                item.serverId === selectedServerId &&
                item.session.name === activeSessionName;
              const flatIndex = orderedFlat.indexOf(item);
              const isKeyboardFocused = flatIndex === focusedIdx;

              return (
                <button
                  key={`${item.serverId}::${item.session.name}`}
                  type="button"
                  className={`session-item ${isActive ? 'active' : ''}`}
                  style={
                    isKeyboardFocused && !isActive
                      ? { borderColor: 'var(--accent)' }
                      : undefined
                  }
                  onClick={() =>
                    void selectSession(item.serverId, item.session.name, {
                      resetBreadcrumbs: true,
                    })
                  }
                >
                  <div className="session-item-top">
                    <span className="session-name">
                      <span className={`status-dot ${item.session.status}`} />
                      <span>{item.session.name}</span>
                      {item.session.role === 'secretary' && (
                        <span className="tag">秘书</span>
                      )}
                    </span>
                    {item.session.pending_dialog ? (
                      <span className="tag warn" title="等待权限审批">
                        <ShieldAlert size={11} style={{ verticalAlign: -1 }} /> 审批
                      </span>
                    ) : item.session.status === 'done' ||
                      item.session.raw_state?.toUpperCase() === 'DONE' ? (
                      <span className="tag ok" title="已完结，可一键收起">
                        DONE
                      </span>
                    ) : null}
                  </div>

                  <div className="session-meta-row">
                    <span>{item.session.engine}</span>
                    {item.session.worktree_name && (
                      <span className="tag mono">
                        <GitBranch size={10} style={{ verticalAlign: -1, marginRight: 2 }} />
                        {item.session.worktree_name}
                      </span>
                    )}
                    {item.session.host && (
                      <span className="tag host">--host {item.session.host}</span>
                    )}
                    {activeServerId === 'all' && (
                      <span className="tag">{item.serverName.split(' ')[0]}</span>
                    )}
                  </div>

                  {item.session.summary && (
                    <div className="session-summary">{item.session.summary}</div>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </aside>
  );
};
