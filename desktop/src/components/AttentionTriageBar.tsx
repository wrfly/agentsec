import React, { useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  ListTodo,
  Scale,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import {
  getSessionPromptDialog,
  isSessionBlockedOrPermission,
  sessionCacheKey,
  useWorkbenchStore,
} from '../store/workbenchStore';
import { isSafeExternalHttpUrl } from '../utils/url';

type TriageSection = 'blocked' | 'decisions' | 'todos' | null;

export const AttentionTriageBar: React.FC = () => {
  const {
    servers,
    serverOrder,
    turnsCache,
    selectSession,
    sendTuiActionForSession,
    decideQueueItem,
    completeNotice,
  } = useWorkbenchStore();

  const [expanded, setExpanded] = useState<TriageSection>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const connectedIds = useMemo(
    () =>
      serverOrder.filter(
        (id) => servers[id]?.connectionStatus === 'connected' && Boolean(servers[id]?.state),
      ),
    [servers, serverOrder],
  );

  const blockedSessions = useMemo(() => {
    const list: Array<{
      serverId: string;
      serverLabel: string;
      sessionName: string;
      title: string;
      detail: string;
      primaryKeys: string[] | null;
      primaryLabel: string;
      hasDialog: boolean;
    }> = [];

    for (const sid of connectedIds) {
      const entry = servers[sid];
      if (!entry?.state) continue;
      const serverLabel = entry.profile.name.split(' ')[0] || sid;
      for (const sess of entry.state.sessions) {
        const key = sessionCacheKey(sid, sess.name);
        const turnsResp = turnsCache[key];
        if (!isSessionBlockedOrPermission(sess, turnsResp)) continue;
        const dialog = getSessionPromptDialog(sess, turnsResp);
        const primaryOpt = dialog?.options?.[0];
        list.push({
          serverId: sid,
          serverLabel,
          sessionName: sess.name,
          title: dialog?.title || sess.summary || '需要人工介入处理',
          detail: dialog?.command_or_detail || sess.summary || '',
          primaryKeys: primaryOpt?.keys ?? (sess.pending_dialog ? ['1'] : null),
          primaryLabel: primaryOpt ? '批准' : '批准',
          hasDialog: Boolean(dialog || sess.pending_dialog),
        });
      }
    }
    return list;
  }, [connectedIds, servers, turnsCache]);

  const pendingDecisions = useMemo(
    () =>
      connectedIds.flatMap((sid) => {
        const entry = servers[sid];
        if (!entry?.state) return [];
        const serverLabel = entry.profile.name.split(' ')[0] || sid;
        return entry.state.decisions
          .filter((d) => d.status === 'pending')
          .map((item) => ({ serverId: sid, serverLabel, item }));
      }),
    [connectedIds, servers],
  );

  const openTodos = useMemo(
    () =>
      connectedIds.flatMap((sid) => {
        const entry = servers[sid];
        if (!entry?.state) return [];
        const serverLabel = entry.profile.name.split(' ')[0] || sid;
        return entry.state.todos
          .filter((t) => t.status === 'open')
          .map((item) => ({ serverId: sid, serverLabel, item }));
      }),
    [connectedIds, servers],
  );

  const backgroundTasksCount = useMemo(() => {
    let count = 0;
    for (const sid of connectedIds) {
      const sessions = servers[sid]?.state?.sessions ?? [];
      for (const s of sessions) {
        if (s.role === 'worker' && (s.status === 'running' || s.status === 'discussing')) {
          count += 1;
        }
      }
    }
    return count;
  }, [connectedIds, servers]);

  const totalSignals =
    blockedSessions.length + pendingDecisions.length + openTodos.length;

  const toggleSection = (sec: Exclude<TriageSection, null>) => {
    setExpanded((cur) => (cur === sec ? null : sec));
  };

  if (totalSignals === 0) {
    return (
      <section
        className="attention-triage-bar cruise"
        aria-label="注意力焦点栏"
      >
        <div className="triage-cruise-capsule">
          <CheckCircle2 size={14} style={{ color: 'var(--green)', flexShrink: 0 }} />
          <span>
            ✓ 零打扰巡航中 · {backgroundTasksCount} 个任务后台推进
          </span>
        </div>
      </section>
    );
  }

  const handleQuickApprove = async (
    serverId: string,
    sessionName: string,
    keys: string[],
  ) => {
    const key = `${serverId}::${sessionName}`;
    setBusyKey(key);
    try {
      await sendTuiActionForSession(serverId, sessionName, keys);
    } catch {
      // toast already handled by store
    } finally {
      setBusyKey(null);
    }
  };

  const handleQuickDecide = async (
    serverId: string,
    num: number,
    answer: string,
  ) => {
    const key = `dec::${serverId}::${num}`;
    setBusyKey(key);
    try {
      await decideQueueItem(serverId, num, answer);
    } catch {
      // toast already handled by store
    } finally {
      setBusyKey(null);
    }
  };

  const handleQuickTodoDone = async (serverId: string, num: number) => {
    const key = `todo::${serverId}::${num}`;
    setBusyKey(key);
    try {
      await completeNotice(serverId, num);
    } catch {
      // toast already handled by store
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className="attention-triage-bar" aria-label="注意力焦点栏">
      <div className="triage-summary-row">
        <span className="triage-label">注意力焦点</span>

        <div className="triage-pills">
          <button
            type="button"
            className={`triage-pill danger ${expanded === 'blocked' ? 'active' : ''}`}
            disabled={blockedSessions.length === 0}
            aria-expanded={expanded === 'blocked'}
            onClick={() => toggleSection('blocked')}
          >
            <ShieldAlert size={12} />
            <span>阻塞/审批</span>
            <strong className="mono">{blockedSessions.length}</strong>
            {blockedSessions.length > 0 &&
              (expanded === 'blocked' ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}
          </button>

          <button
            type="button"
            className={`triage-pill warn ${expanded === 'decisions' ? 'active' : ''}`}
            disabled={pendingDecisions.length === 0}
            aria-expanded={expanded === 'decisions'}
            onClick={() => toggleSection('decisions')}
          >
            <Scale size={12} />
            <span>待拍板决策</span>
            <strong className="mono">{pendingDecisions.length}</strong>
            {pendingDecisions.length > 0 &&
              (expanded === 'decisions' ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}
          </button>

          <button
            type="button"
            className={`triage-pill info ${expanded === 'todos' ? 'active' : ''}`}
            disabled={openTodos.length === 0}
            aria-expanded={expanded === 'todos'}
            onClick={() => toggleSection('todos')}
          >
            <ListTodo size={12} />
            <span>待办事项</span>
            <strong className="mono">{openTodos.length}</strong>
            {openTodos.length > 0 &&
              (expanded === 'todos' ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}
          </button>
        </div>

        {/* Inline urgent blocker chips for zero-switch approval */}
        {blockedSessions.length > 0 && (
          <div className="triage-inline-blockers">
            {blockedSessions.slice(0, 2).map((blk) => {
              const rowKey = `${blk.serverId}::${blk.sessionName}`;
              return (
                <div key={rowKey} className="triage-blocker-chip">
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {blk.sessionName}
                  </span>
                  {connectedIds.length > 1 && (
                    <span className="tag" style={{ fontSize: 10 }}>
                      {blk.serverLabel}
                    </span>
                  )}
                  {blk.hasDialog && blk.primaryKeys && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busyKey === rowKey}
                      aria-label={`一键批准 ${blk.sessionName}`}
                      onClick={() =>
                        void handleQuickApprove(
                          blk.serverId,
                          blk.sessionName,
                          blk.primaryKeys!,
                        )
                      }
                    >
                      {blk.primaryLabel}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-label={`跳入处理 ${blk.sessionName}`}
                    onClick={() =>
                      void selectSession(blk.serverId, blk.sessionName, {
                        resetBreadcrumbs: true,
                      })
                    }
                  >
                    处理
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Expanded Details Panel */}
      {expanded === 'blocked' && blockedSessions.length > 0 && (
        <div className="triage-drawer" role="region" aria-label="阻塞与审批详情">
          {blockedSessions.map((blk) => {
            const rowKey = `${blk.serverId}::${blk.sessionName}`;
            return (
              <div key={rowKey} className="triage-card">
                <div className="triage-card-main">
                  <div className="triage-card-title">
                    <ShieldAlert size={13} style={{ color: 'var(--amber)' }} />
                    <span className="mono">{blk.sessionName}</span>
                    <span className="tag">{blk.serverLabel}</span>
                    <span>{blk.title}</span>
                  </div>
                  {blk.detail && <div className="triage-card-sub mono">{blk.detail}</div>}
                </div>
                <div className="triage-card-actions">
                  {blk.hasDialog && blk.primaryKeys && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busyKey === rowKey}
                      onClick={() =>
                        void handleQuickApprove(
                          blk.serverId,
                          blk.sessionName,
                          blk.primaryKeys!,
                        )
                      }
                    >
                      一键批准
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setExpanded(null);
                      void selectSession(blk.serverId, blk.sessionName, {
                        resetBreadcrumbs: true,
                      });
                    }}
                  >
                    跳入会话
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {expanded === 'decisions' && pendingDecisions.length > 0 && (
        <div className="triage-drawer" role="region" aria-label="快速拍板面板">
          {pendingDecisions.map(({ serverId, serverLabel, item }) => {
            const recOpt =
              item.options.find((o) => o.recommended) ?? item.options[0];
            const rowKey = `dec::${serverId}::${item.number}`;
            return (
              <div key={rowKey} className="triage-card">
                <div className="triage-card-main">
                  <div className="triage-card-title">
                    <span className="mono" style={{ color: 'var(--amber)', fontWeight: 700 }}>
                      #{item.number}
                    </span>
                    {item.worker && <span className="tag">{item.worker}</span>}
                    <span className="tag">{serverLabel}</span>
                    <span>{item.question}</span>
                  </div>
                  {recOpt && (
                    <div className="triage-card-sub">
                      推荐：{recOpt.label}. {recOpt.description}
                    </div>
                  )}
                </div>
                <div className="triage-card-actions">
                  {recOpt && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busyKey === rowKey}
                      aria-label={`采纳推荐决策 #${item.number}`}
                      onClick={() =>
                        void handleQuickDecide(
                          serverId,
                          item.number,
                          `${recOpt.label}. ${recOpt.description}`,
                        )
                      }
                    >
                      <Sparkles size={11} />
                      <span>采纳推荐</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {expanded === 'todos' && openTodos.length > 0 && (
        <div className="triage-drawer" role="region" aria-label="待办快速处理面板">
          {openTodos.map(({ serverId, serverLabel, item }) => {
            const rowKey = `todo::${serverId}::${item.number}`;
            return (
              <div key={rowKey} className="triage-card">
                <div className="triage-card-main">
                  <div className="triage-card-title">
                    <span className="mono" style={{ color: 'var(--accent)', fontWeight: 700 }}>
                      #{item.number}
                    </span>
                    <span className="tag">{serverLabel}</span>
                    <span>{item.text}</span>
                  </div>
                </div>
                <div className="triage-card-actions">
                  {isSafeExternalHttpUrl(item.url) && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        if (item.url && isSafeExternalHttpUrl(item.url)) {
                          void getDesktopBridge()
                            .openExternal(item.url.trim())
                            .catch(() => {});
                        }
                      }}
                    >
                      <ExternalLink size={12} />
                      <span>打开外链</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyKey === rowKey}
                    aria-label={`焦点栏完成待办 #${item.number}`}
                    onClick={() => void handleQuickTodoDone(serverId, item.number)}
                  >
                    <Check size={12} />
                    <span>完成</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
