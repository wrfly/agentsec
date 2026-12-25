import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Filter,
  FolderGit2,
  GitBranch,
  GitFork,
  PanelLeftClose,
  Search,
  Server,
  ShieldAlert,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  getAllVisibleSessions,
  isClosableDoneWorker,
  isSessionNeedsFocus,
  resolveEffectiveSessionStatus,
  sessionCacheKey,
  useWorkbenchStore,
  type GroupByMode,
} from '../store/workbenchStore';
import type { SessionStatus, SessionSummary } from '../types/protocol';

export const STATUS_LABELS: Record<SessionStatus, string> = {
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

export const STATUS_ORDER: SessionStatus[] = [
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

export const COLLAPSED_STATUS_GROUPS_STORAGE_KEY =
  'agentsec.desktop.collapsed_status_groups';

export const DEFAULT_COLLAPSED_STATUS_GROUPS: SessionStatus[] = ['shelved'];

export function loadCollapsedStatusGroups(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_STATUS_GROUPS_STORAGE_KEY);
    if (raw === null) {
      return new Set<string>(DEFAULT_COLLAPSED_STATUS_GROUPS);
    }
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set<string>(
        parsed.filter((v): v is string => typeof v === 'string' && v.length > 0),
      );
    }
  } catch {
    // ignore storage errors and fall back to default
  }
  return new Set<string>(DEFAULT_COLLAPSED_STATUS_GROUPS);
}

export function saveCollapsedStatusGroups(collapsed: ReadonlySet<string>): void {
  try {
    localStorage.setItem(
      COLLAPSED_STATUS_GROUPS_STORAGE_KEY,
      JSON.stringify(Array.from(collapsed)),
    );
  } catch {
    // ignore storage errors
  }
}

export function statusPriorityIndex(status: string): number {
  const idx = STATUS_ORDER.indexOf(status as SessionStatus);
  return idx === -1 ? STATUS_ORDER.length : idx;
}

interface GroupedItem {
  serverId: string;
  serverName: string;
  session: SessionSummary;
  depth?: number;
}

function getWorkerParentName(session: SessionSummary): string {
  const p = (session.delegated_by || '').trim();
  return p && p !== 'secretary' ? p : '';
}

/**
 * Order items inside a non-status group so delegated sub-workers appear directly beneath
 * their parent worker with tree depth >= 1 (gracefully keeping orphans at depth 0).
 */
function orderGroupHierarchy(items: GroupedItem[]): GroupedItem[] {
  const byKey = new Map<string, GroupedItem>();
  const childrenByParent = new Map<string, GroupedItem[]>();
  for (const item of items) {
    byKey.set(`${item.serverId}::${item.session.name}`, item);
  }
  const roots: GroupedItem[] = [];
  for (const item of items) {
    const parentName = getWorkerParentName(item.session);
    const parentKey = parentName ? `${item.serverId}::${parentName}` : '';
    if (parentKey && byKey.has(parentKey)) {
      const list = childrenByParent.get(parentKey) ?? [];
      list.push(item);
      childrenByParent.set(parentKey, list);
    } else {
      roots.push(item);
    }
  }
  const ordered: GroupedItem[] = [];
  const visited = new Set<string>();
  const visit = (item: GroupedItem, depth: number) => {
    const k = `${item.serverId}::${item.session.name}`;
    if (visited.has(k)) return;
    visited.add(k);
    ordered.push({ ...item, depth });
    for (const child of childrenByParent.get(k) ?? []) {
      visit(child, Math.min(depth + 1, 3));
    }
  };
  for (const root of roots) {
    visit(root, 0);
  }
  for (const item of items) {
    const k = `${item.serverId}::${item.session.name}`;
    if (!visited.has(k)) {
      visit(item, 0);
    }
  }
  return ordered;
}

export interface RenderedSessionGroup {
  id: string;
  label: string;
  status?: SessionStatus;
  items: GroupedItem[];
  collapsed: boolean;
  prefCollapsed: boolean;
}

function matchesSidebarQuery(
  item: GroupedItem,
  normalizedQuery: string,
  translate: (key: string) => string,
  effectiveStatus: SessionStatus,
): boolean {
  if (!normalizedQuery) return true;
  const s = item.session;
  const statusLabel =
    translate(`status.${effectiveStatus}`) ||
    STATUS_LABELS[effectiveStatus] ||
    effectiveStatus;
  const haystack = [
    s.name,
    s.summary || '',
    s.repo_name || '',
    s.worktree_name || '',
    s.branch || '',
    s.host || '',
    s.engine || '',
    s.delegated_by || '',
    item.serverName,
    statusLabel,
    STATUS_LABELS[effectiveStatus] || '',
    effectiveStatus,
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(normalizedQuery);
}

function isSecretarySession(session: SessionSummary): boolean {
  return session.role === 'secretary' || session.name === 'secretary';
}

export const SessionSidebar: React.FC = () => {
  const { t } = useI18n();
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
    inspectorCache,
    setGroupBy,
    toggleFocusOnly,
    toggleLeftSidebar,
    closeDoneWorkers,
    selectSession,
    setCommandPaletteOpen,
  } = useWorkbenchStore(
    useShallow((s) => ({
      mode: s.mode,
      servers: s.servers,
      serverOrder: s.serverOrder,
      activeServerId: s.activeServerId,
      selectedServerId: s.selectedServerId,
      activeSessionName: s.activeSessionName,
      groupBy: s.groupBy,
      focusOnly: s.focusOnly,
      turnsCache: s.turnsCache,
      inspectorCache: s.inspectorCache,
      setGroupBy: s.setGroupBy,
      toggleFocusOnly: s.toggleFocusOnly,
      toggleLeftSidebar: s.toggleLeftSidebar,
      closeDoneWorkers: s.closeDoneWorkers,
      selectSession: s.selectSession,
      setCommandPaletteOpen: s.setCommandPaletteOpen,
    })),
  );

  const [focusedIdx, setFocusedIdx] = useState<number>(-1);
  const [closingDone, setClosingDone] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [collapsedStatusGroups, setCollapsedStatusGroups] = useState<Set<string>>(() =>
    loadCollapsedStatusGroups(),
  );

  const normalizedQuery = filterQuery.trim().toLowerCase();
  const hasActiveSearch = normalizedQuery.length > 0;

  const toggleStatusGroup = useCallback((statusId: string) => {
    setCollapsedStatusGroups((prev) => {
      const next = new Set(prev);
      if (next.has(statusId)) {
        next.delete(statusId);
      } else {
        next.add(statusId);
      }
      saveCollapsedStatusGroups(next);
      return next;
    });
  }, []);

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
    let list = allFlatSessions;
    if (focusOnly) {
      list = list.filter((item) => {
        const key = sessionCacheKey(item.serverId, item.session.name);
        return isSessionNeedsFocus(
          item.session,
          turnsCache[key],
          servers[item.serverId]?.state,
        );
      });
    }
    if (normalizedQuery) {
      list = list.filter((item) => {
        const key = sessionCacheKey(item.serverId, item.session.name);
        const effStatus = resolveEffectiveSessionStatus(item.session, turnsCache[key]);
        return matchesSidebarQuery(item, normalizedQuery, t, effStatus);
      });
    }
    return list;
  }, [allFlatSessions, focusOnly, normalizedQuery, turnsCache, servers, t]);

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

  const { pinnedSecretaries, workerSessions } = useMemo(() => {
    const secretaries: GroupedItem[] = [];
    const workers: GroupedItem[] = [];
    for (const item of flatSessions) {
      if (isSecretarySession(item.session)) {
        secretaries.push(item);
      } else {
        workers.push(item);
      }
    }
    return { pinnedSecretaries: secretaries, workerSessions: workers };
  }, [flatSessions]);

  const groups = useMemo<RenderedSessionGroup[]>(() => {
    const map = new Map<string, GroupedItem[]>();
    for (const item of workerSessions) {
      let key = 'workspace';
      if (groupBy === 'project') {
        key = item.session.repo_name || 'workspace';
      } else if (groupBy === 'server') {
        key = item.session.host
          ? `${item.serverName} ▸ --host ${item.session.host}`
          : item.serverName;
      } else {
        const cacheKey = sessionCacheKey(item.serverId, item.session.name);
        key = resolveEffectiveSessionStatus(item.session, turnsCache[cacheKey]);
      }
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }

    if (groupBy !== 'status') {
      return Array.from(map.entries()).map(([label, items]) => ({
        id: label,
        label,
        items: orderGroupHierarchy(items),
        collapsed: false,
        prefCollapsed: false,
      }));
    }

    const statusGroups: RenderedSessionGroup[] = Array.from(map.entries()).map(
      ([statusKey, items]) => {
        const prefCollapsed = collapsedStatusGroups.has(statusKey);
        const collapsed = hasActiveSearch ? false : prefCollapsed;
        const statusLabel =
          statusKey in STATUS_LABELS ? t(`status.${statusKey}`) : statusKey;
        return {
          id: statusKey,
          label: statusLabel,
          status: statusKey as SessionStatus,
          items,
          collapsed,
          prefCollapsed,
        };
      },
    );

    statusGroups.sort((a, b) => statusPriorityIndex(a.id) - statusPriorityIndex(b.id));

    const expanded = statusGroups.filter((g) => !g.collapsed);
    const collapsed = statusGroups.filter((g) => g.collapsed);
    return [...expanded, ...collapsed];
  }, [workerSessions, groupBy, collapsedStatusGroups, hasActiveSearch, turnsCache, t]);

  const expandedGroups = useMemo(
    () => (groupBy === 'status' ? groups.filter((g) => !g.collapsed) : groups),
    [groups, groupBy],
  );

  const collapsedGroups = useMemo(
    () => (groupBy === 'status' ? groups.filter((g) => g.collapsed) : []),
    [groups, groupBy],
  );

  const orderedFlat = useMemo(
    () => [
      ...pinnedSecretaries,
      ...groups.flatMap((g) => (g.collapsed ? [] : g.items)),
    ],
    [pinnedSecretaries, groups],
  );

  useEffect(() => {
    setFocusedIdx((prev) =>
      prev >= orderedFlat.length ? orderedFlat.length - 1 : prev,
    );
  }, [orderedFlat.length]);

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

  const renderSessionCard = (item: GroupedItem) => {
    const isActive =
      item.serverId === selectedServerId && item.session.name === activeSessionName;
    const flatIndex = orderedFlat.indexOf(item);
    const isKeyboardFocused = flatIndex === focusedIdx;
    const parentWorker = getWorkerParentName(item.session);
    const depth = item.depth ?? 0;
    const key = sessionCacheKey(item.serverId, item.session.name);
    const effectiveStatus = resolveEffectiveSessionStatus(
      item.session,
      turnsCache[key],
    );
    const insp = inspectorCache[key];
    const delegatedChildCount = item.session.children?.length ?? 0;
    const internalSubtaskCount = Math.max(
      item.session.subtask_count ?? 0,
      insp?.subtasks?.length ?? 0,
      turnsCache[key]?.live_subtasks?.length ?? 0,
    );
    const totalSubtaskCount = delegatedChildCount + internalSubtaskCount;
    const hasRunningSubtask =
      (item.session.active_subtask_count ?? 0) > 0 ||
      Boolean(insp?.subtasks?.some((st) => st.status === 'running')) ||
      Boolean(turnsCache[key]?.live_subtasks?.some((st) => st.status === 'running'));

    return (
      <button
        key={`${item.serverId}::${item.session.name}`}
        type="button"
        className={`session-item ${isActive ? 'active' : ''} ${
          depth > 0 ? 'is-subtask' : ''
        }`}
        data-delegated-by={parentWorker || undefined}
        style={{
          ...(depth > 0 ? { marginLeft: depth * 14, width: `calc(100% - ${depth * 14}px)` } : {}),
          ...(isKeyboardFocused && !isActive ? { borderColor: 'var(--accent)' } : {}),
        }}
        onClick={() =>
          void selectSession(item.serverId, item.session.name, {
            resetBreadcrumbs: true,
          })
        }
      >
        <div className="session-item-top">
          <span className="session-name">
            {depth > 0 && (
              <CornerDownRight
                size={11}
                className="subtask-tree-icon"
                aria-hidden="true"
              />
            )}
            <span className={`status-dot ${effectiveStatus}`} />
            <span className="session-name-text" title={item.session.name}>
              {item.session.name}
            </span>
            {item.session.role === 'secretary' && (
              <span className="tag session-badge">{t('sidebar.secretaryTag')}</span>
            )}
          </span>
          {item.session.pending_dialog ? (
            <span className="tag warn session-badge" title={t('sidebar.approvalTitle')}>
              <ShieldAlert size={11} style={{ flexShrink: 0 }} />
              <span>{t('sidebar.approvalTag')}</span>
            </span>
          ) : item.session.status === 'done' ||
            item.session.raw_state?.toUpperCase() === 'DONE' ? (
            <span className="tag ok session-badge" title={t('sidebar.doneTitle')}>
              DONE
            </span>
          ) : null}
        </div>

        <div className="session-meta-row">
          <span>{item.session.engine}</span>
          {parentWorker && (
            <span className="tag subtask-parent-tag">
              <CornerDownRight size={9} style={{ verticalAlign: -1, marginRight: 2 }} />
              {t('sidebar.delegatedByTag', { parent: parentWorker })}
            </span>
          )}
          {totalSubtaskCount > 0 && item.session.role !== 'secretary' && (
            <span
              className={`tag subtask-count-tag ${hasRunningSubtask ? 'running' : ''}`}
              title={t('sidebar.subtasksTitle', { count: totalSubtaskCount })}
            >
              <GitFork size={9} style={{ verticalAlign: -1, marginRight: 2 }} />
              {t('sidebar.subtasksBadge', { count: totalSubtaskCount })}
            </span>
          )}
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
            <span className="tag">{formatShortServerName(item.serverName)}</span>
          )}
        </div>

        {item.session.summary && (
          <div className="session-summary">{item.session.summary}</div>
        )}
      </button>
    );
  };

  const renderGroup = (group: RenderedSessionGroup) => {
    if (groupBy === 'status') {
      return (
        <div
          key={group.id}
          className={`sidebar-group ${group.collapsed ? 'collapsed' : 'expanded'}`}
          data-status-group={group.id}
          data-collapsed={group.collapsed ? 'true' : 'false'}
        >
          <button
            type="button"
            className={`group-heading group-heading-btn ${
              group.collapsed ? 'collapsed' : 'expanded'
            }`}
            aria-expanded={!group.collapsed}
            aria-label={`${group.label} ${group.items.length}`}
            title={
              group.collapsed
                ? t('sidebar.groupExpandTitle', { label: group.label })
                : t('sidebar.groupCollapseTitle', { label: group.label })
            }
            onClick={() => toggleStatusGroup(group.id)}
          >
            <span className="group-heading-left">
              {group.collapsed ? (
                <ChevronRight
                  size={12}
                  className="group-chevron"
                  aria-hidden="true"
                />
              ) : (
                <ChevronDown
                  size={12}
                  className="group-chevron"
                  aria-hidden="true"
                />
              )}
              <span
                className={`status-dot ${group.status || ''}`}
                aria-hidden="true"
              />
              <span className="group-heading-label">{group.label}</span>
              {hasActiveSearch && group.prefCollapsed && (
                <span className="group-search-hint">{t('sidebar.searchHit')}</span>
              )}
            </span>
            <span className="group-count-badge">{group.items.length}</span>
          </button>

          {!group.collapsed && group.items.map(renderSessionCard)}
        </div>
      );
    }

    return (
      <div key={group.id} className="sidebar-group">
        <div className="group-heading">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            {groupBy === 'project' ? (
              <FolderGit2 size={12} />
            ) : (
              <Server size={12} />
            )}
            <span>{group.label}</span>
          </span>
          <span>{group.items.length}</span>
        </div>

        {group.items.map(renderSessionCard)}
      </div>
    );
  };

  return (
    <aside className="session-sidebar" aria-label={t('sidebar.ariaLabel')}>
      <div className="sidebar-header">
        <div className="sidebar-title-row">
          <div className="sidebar-title">
            <span>
              {activeServerId === 'all'
                ? t('common.allServers')
                : servers[activeServerId]?.profile.name || t('common.workspace')}
            </span>
            {mode === 'demo' && <span className="demo-chip">{t('common.demo')}</span>}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm pane-collapse-btn"
            aria-label={t('sidebar.collapseAria')}
            title={t('sidebar.collapseTitle')}
            onClick={toggleLeftSidebar}
          >
            <PanelLeftClose size={13} />
          </button>
        </div>

        <div className="sidebar-search-row">
          <Search size={13} className="sidebar-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="sidebar-filter-input"
            aria-label={t('sidebar.filterAria')}
            placeholder={t('sidebar.filterPlaceholder')}
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && filterQuery) {
                e.stopPropagation();
                setFilterQuery('');
              }
            }}
          />
          {filterQuery ? (
            <button
              type="button"
              className="sidebar-filter-clear"
              aria-label={t('sidebar.clearFilterAria')}
              title={t('sidebar.clearFilter')}
              onClick={() => setFilterQuery('')}
            >
              <X size={12} />
            </button>
          ) : (
            <button
              type="button"
              className="kbd sidebar-palette-trigger"
              aria-label={t('sidebar.openPaletteAria')}
              title={t('sidebar.openPaletteTitle')}
              onClick={() => setCommandPaletteOpen(true)}
            >
              ⌘K
            </button>
          )}
        </div>

        <div className="segmented" role="tablist" aria-label={t('sidebar.groupByAria')}>
          {(
            [
              ['project', t('sidebar.groupProject')],
              ['server', t('sidebar.groupServer')],
              ['status', t('sidebar.groupStatus')],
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
            title={t('sidebar.focusOnlyTitle')}
          >
            <Filter size={12} />
            <span>{t('sidebar.focusOnly')}</span>
          </button>

          <button
            type="button"
            className="btn btn-sm close-done-btn"
            disabled={closableDoneCount === 0 || closingDone}
            onClick={() => void handleCloseDone()}
            title={t('sidebar.closeDoneTitle')}
          >
            <CheckCheck size={12} />
            <span>
              {closableDoneCount > 0
                ? t('sidebar.closeDoneCount', { count: closableDoneCount })
                : t('sidebar.closeDone')}
            </span>
          </button>
        </div>
      </div>

      <div className="sidebar-list">
        {pinnedSecretaries.length === 0 && groups.length === 0 && hasActiveSearch && (
          <div className="sidebar-empty-focus">
            <div>{t('sidebar.emptySearch', { query: filterQuery.trim() })}</div>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setFilterQuery('')}
            >
              {t('sidebar.clearFilter')}
            </button>
          </div>
        )}
        {pinnedSecretaries.length === 0 &&
          groups.length === 0 &&
          !hasActiveSearch &&
          focusOnly && (
            <div className="sidebar-empty-focus">
              <div>{t('sidebar.emptyFocus')}</div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={toggleFocusOnly}
              >
                {t('sidebar.showAllSessions')}
              </button>
            </div>
          )}

        {pinnedSecretaries.length > 0 && (
          <div
            className="sidebar-pinned-secretary"
            aria-label={t('sidebar.pinnedSecretaryAria')}
            data-testid="pinned-secretary-section"
          >
            {pinnedSecretaries.map(renderSessionCard)}
          </div>
        )}

        {expandedGroups.length > 0 && (
          <div className="sidebar-expanded-groups">
            {expandedGroups.map(renderGroup)}
          </div>
        )}

        {collapsedGroups.length > 0 && (
          <div
            className={`sidebar-collapsed-groups ${
              expandedGroups.length > 0 ? 'has-divider' : ''
            }`}
            aria-label={t('sidebar.collapsedGroupsAria')}
          >
            {collapsedGroups.map(renderGroup)}
          </div>
        )}
      </div>
    </aside>
  );
};
