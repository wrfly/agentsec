import React, { useEffect, useMemo, useState } from 'react';
import {
  FolderGit2,
  GitBranch,
  Plus,
  Search,
  Server,
  ShieldAlert,
} from 'lucide-react';
import {
  getAllVisibleSessions,
  useWorkbenchStore,
  type GroupByMode,
} from '../store/workbenchStore';
import type { SessionStatus, SessionSummary } from '../types/protocol';

const STATUS_LABELS: Record<SessionStatus, string> = {
  needs_attention: '等你处理',
  running: '运行中',
  discussing: '讨论中',
  idle: '待命',
  shelved: '已搁置',
  exited: '已退出',
};

const STATUS_ORDER: SessionStatus[] = [
  'needs_attention',
  'running',
  'discussing',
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
    setGroupBy,
    selectSession,
    setCommandPaletteOpen,
    setSpawnModalOpen,
  } = useWorkbenchStore();

  const [focusedIdx, setFocusedIdx] = useState<number>(-1);

  const flatSessions = useMemo(
    () => getAllVisibleSessions(servers, serverOrder, activeServerId),
    [servers, serverOrder, activeServerId],
  );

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
      </div>

      <div className="sidebar-list">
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
                    {item.session.pending_dialog && (
                      <span className="tag warn" title="等待权限审批">
                        <ShieldAlert size={11} style={{ verticalAlign: -1 }} /> 审批
                      </span>
                    )}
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
