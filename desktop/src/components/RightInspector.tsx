import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  DollarSign,
  ExternalLink,
  GitFork,
  Loader2,
  Plus,
  Repeat,
  Scale,
  X,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import {
  sessionCacheKey,
  useWorkbenchStore,
} from '../store/workbenchStore';
import { isSafeExternalHttpUrl } from '../utils/url';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatReminderTime(rawWhen: string): string {
  const s = (rawWhen || '').trim();
  if (!s) return '--';
  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      const now = new Date();
      const mmdd = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      return d.getFullYear() !== now.getFullYear()
        ? `${d.getFullYear()}-${mmdd} ${hhmm}`
        : `${mmdd} ${hhmm}`;
    }
  }
  return s;
}

export function formatQuotaResetTime(rawReset?: string): string {
  const s = (rawReset || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      const now = new Date();
      const mmdd = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      return d.getFullYear() !== now.getFullYear()
        ? `${d.getFullYear()}-${mmdd} ${hhmm}`
        : `${mmdd} ${hhmm}`;
    }
  }
  return s;
}

function formatEveryBadge(every?: string): string {
  const s = (every || '').trim();
  if (!s) return '';
  return s.startsWith('每') ? s : `每 ${s}`;
}

export const RightInspector: React.FC = () => {
  const {
    servers,
    serverOrder,
    activeServerId,
    selectedServerId,
    activeSessionName,
    inspectorCache,
    decideQueueItem,
    completeNotice,
    createReminder,
    cancelReminder,
    diveIntoWorker,
  } = useWorkbenchStore();

  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({});
  const [reminderFormOpen, setReminderFormOpen] = useState(false);
  const [remWhen, setRemWhen] = useState('');
  const [remTarget, setRemTarget] = useState('secretary');
  const [remEvery, setRemEvery] = useState('');
  const [remText, setRemText] = useState('');
  const [remError, setRemError] = useState('');
  const [remSubmitting, setRemSubmitting] = useState(false);

  const visibleServerIds =
    activeServerId === 'all' ? serverOrder : [activeServerId];

  const decisions = visibleServerIds.flatMap((sid) =>
    (servers[sid]?.state?.decisions ?? [])
      .filter((d) => d.status === 'pending')
      .map((item) => ({
        serverId: sid,
        serverName: servers[sid]?.profile.name.split(' ')[0] || sid,
        item,
      })),
  );

  const todos = visibleServerIds.flatMap((sid) =>
    (servers[sid]?.state?.todos ?? [])
      .filter((t) => t.status === 'open')
      .map((item) => ({
        serverId: sid,
        serverName: servers[sid]?.profile.name.split(' ')[0] || sid,
        item,
      })),
  );

  const reminders = visibleServerIds.flatMap((sid) =>
    (servers[sid]?.state?.reminders ?? []).map((item) => ({
      serverId: sid,
      serverName: servers[sid]?.profile.name.split(' ')[0] || sid,
      item,
    })),
  );

  const activeServer = servers[selectedServerId];
  const cost = activeServer?.state?.cost;
  const activeSessionMeta = activeServer?.state?.sessions.find(
    (s) => s.name === activeSessionName,
  );
  const inspector = inspectorCache[sessionCacheKey(selectedServerId, activeSessionName)];

  const targetServerId =
    activeServerId === 'all' ? selectedServerId || serverOrder[0] || '' : activeServerId;
  const targetSessions = Array.from(
    new Set([
      'secretary',
      ...(servers[targetServerId]?.state?.sessions ?? []).map((s) => s.name),
    ]),
  );

  const handleCreateReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    const when = remWhen.trim();
    const target = remTarget.trim() || 'secretary';
    const text = remText.trim();
    const every = remEvery.trim();
    if (!when || !text) {
      setRemError('请填写触发时间与提醒内容');
      return;
    }
    if (!targetServerId) {
      setRemError('当前没有可用服务器');
      return;
    }
    setRemError('');
    setRemSubmitting(true);
    try {
      await createReminder(targetServerId, {
        when,
        target,
        text,
        ...(every ? { every } : {}),
      });
      setRemWhen('');
      setRemTarget('secretary');
      setRemEvery('');
      setRemText('');
      setReminderFormOpen(false);
    } catch (err) {
      setRemError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemSubmitting(false);
    }
  };

  const handleCustomDecide = async (serverId: string, num: number, key: string) => {
    const val = (customAnswers[key] || '').trim();
    if (!val) return;
    try {
      await decideQueueItem(serverId, num, val);
      setCustomAnswers((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    } catch {
      // toast already handled by store; swallow to avoid unhandled rejection
    }
  };

  return (
    <aside className="right-inspector" aria-label="秘书与下钻工作台">
      {/* Decision Queue */}
      <section className="inspector-section">
        <div className="inspector-heading">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Scale size={13} style={{ color: 'var(--amber)' }} />
            <span>决策队列</span>
          </span>
          <span className={decisions.length > 0 ? 'tag warn' : 'tag'}>
            {decisions.length}
          </span>
        </div>

        {decisions.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            暂无待拍板决策。
          </div>
        ) : (
          decisions.map(({ serverId, serverName, item }) => {
            const key = `${serverId}::${item.number}`;
            return (
              <div key={key} className="decision-card">
                <div className="sidebar-title-row" style={{ fontSize: 11.5 }}>
                  <span className="mono" style={{ fontWeight: 700, color: 'var(--amber)' }}>
                    #{item.number}
                  </span>
                  <div style={{ display: 'inline-flex', gap: 4 }}>
                    {item.worker && <span className="tag">{item.worker}</span>}
                    {activeServerId === 'all' && <span className="tag">{serverName}</span>}
                  </div>
                </div>

                <div style={{ fontSize: 12.5, fontWeight: 600 }}>{item.question}</div>

                {item.options.length > 0 && (
                  <div className="decision-options">
                    {item.options.map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        className={`decision-opt-btn ${opt.recommended ? 'recommended' : ''}`}
                        onClick={() =>
                          void decideQueueItem(
                            serverId,
                            item.number,
                            `${opt.label}. ${opt.description}`,
                          ).catch(() => {})
                        }
                      >
                        <strong>{opt.label}.</strong> {opt.description}
                      </button>
                    ))}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 5 }}>
                  <input
                    className="input"
                    style={{ fontSize: 12, padding: '4px 7px' }}
                    placeholder="自定义决策意见..."
                    value={customAnswers[key] || ''}
                    onChange={(e) =>
                      setCustomAnswers((prev) => ({ ...prev, [key]: e.target.value }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        void handleCustomDecide(serverId, item.number, key).catch(() => {});
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() =>
                      void handleCustomDecide(serverId, item.number, key).catch(() => {})
                    }
                  >
                    拍板
                  </button>
                </div>
              </div>
            );
          })
        )}
      </section>

      {/* Dive into Workers: Steps & Sub-Worker Tree */}
      {inspector && (
        <section className="inspector-section">
          <div className="inspector-heading">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <GitFork size={13} style={{ color: 'var(--accent)' }} />
              <span>步骤与子 Worker 树</span>
            </span>
            <span className="mono">{activeSessionName}</span>
          </div>

          {activeSessionMeta &&
            (activeSessionMeta.engine || activeSessionMeta.branch || activeSessionMeta.host) && (
              <div className="session-meta-row">
                {activeSessionMeta.engine && (
                  <span className="tag mono">{activeSessionMeta.engine}</span>
                )}
                {activeSessionMeta.branch && (
                  <span className="tag mono">{activeSessionMeta.branch}</span>
                )}
                {activeSessionMeta.host && (
                  <span className="tag host">--host {activeSessionMeta.host}</span>
                )}
              </div>
            )}

          {inspector.steps.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {inspector.steps.map((st, idx) => (
                <div
                  key={idx}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 6,
                    fontSize: 12,
                  }}
                >
                  {st.status === 'done' ? (
                    <CheckCircle2 size={13} style={{ color: 'var(--green)', marginTop: 2, flexShrink: 0 }} />
                  ) : st.status === 'in_progress' ? (
                    <Loader2 size={13} style={{ color: 'var(--accent)', marginTop: 2, flexShrink: 0 }} />
                  ) : (
                    <Circle size={13} style={{ color: 'var(--text-muted)', marginTop: 2, flexShrink: 0 }} />
                  )}
                  <span
                    style={{
                      color:
                        st.status === 'done'
                          ? 'var(--text-secondary)'
                          : 'var(--text-primary)',
                    }}
                  >
                    {st.title}
                  </span>
                </div>
              ))}
            </div>
          )}

          {inspector.children.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 4 }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600 }}>
                下属 / 委托 Worker（点击下钻）
              </div>
              {inspector.children.map((child) => (
                <button
                  key={child.name}
                  type="button"
                  className="decision-opt-btn"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                  }}
                  onClick={() => void diveIntoWorker(selectedServerId, child.name)}
                >
                  <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
                      <span className={`status-dot ${child.status}`} />
                      <span>{child.name}</span>
                      {child.host && <span className="tag host">{child.host}</span>}
                    </span>
                    {child.summary && (
                      <span
                        style={{
                          fontSize: 11,
                          color: 'var(--text-muted)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {child.summary}
                      </span>
                    )}
                  </span>
                  <ArrowUpRight size={14} style={{ flexShrink: 0, color: 'var(--accent)' }} />
                </button>
              ))}
            </div>
          )}

          {inspector.leftovers.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {inspector.leftovers.map((lv, idx) => (
                <div
                  key={idx}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 6,
                    fontSize: 11.5,
                    color: 'var(--amber)',
                  }}
                >
                  <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{lv.message}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* To-Do Notices */}
      <section className="inspector-section">
        <div className="inspector-heading">
          <span>待办事项</span>
          <span className="tag">{todos.length}</span>
        </div>

        {todos.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            所有待办均已完成。
          </div>
        ) : (
          todos.map(({ serverId, item }) => (
            <div
              key={`${serverId}::${item.number}`}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: 8,
                fontSize: 12.2,
                padding: '4px 0',
                borderBottom: '1px solid var(--border-subtle)',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                <span>
                  <strong className="mono" style={{ color: 'var(--text-muted)', marginRight: 4 }}>
                    #{item.number}
                  </strong>
                  {item.text}
                </span>
                {isSafeExternalHttpUrl(item.url) && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ alignSelf: 'flex-start', padding: '1px 4px', color: 'var(--accent)' }}
                    onClick={() => {
                      if (item.url && isSafeExternalHttpUrl(item.url)) {
                        void getDesktopBridge()
                          .openExternal(item.url.trim())
                          .catch(() => {});
                      }
                    }}
                  >
                    <ExternalLink size={11} />
                    <span>打开外链</span>
                  </button>
                )}
              </div>

              <button
                type="button"
                className="btn btn-sm"
                aria-label={`完成待办 #${item.number}`}
                onClick={() => void completeNotice(serverId, item.number).catch(() => {})}
              >
                <Check size={12} />
              </button>
            </div>
          ))
        )}
      </section>

      {/* Scheduled Reminders */}
      <section className="inspector-section" aria-label="定时任务">
        <div className="inspector-heading">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Clock size={13} style={{ color: 'var(--accent)' }} />
            <span>定时任务</span>
            <span className="tag">{reminders.length}</span>
          </span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            aria-expanded={reminderFormOpen}
            onClick={() => {
              setReminderFormOpen((open) => !open);
              setRemError('');
            }}
          >
            {!reminderFormOpen && <Plus size={12} />}
            <span>{reminderFormOpen ? '收起' : '新建提醒'}</span>
          </button>
        </div>

        {reminderFormOpen && (
          <form className="reminder-form" onSubmit={(e) => void handleCreateReminder(e)}>
            <div className="reminder-form-row">
              <input
                className="input"
                style={{ fontSize: 12, padding: '4px 7px' }}
                aria-label="触发时间"
                placeholder="+30m / 17:00"
                value={remWhen}
                onChange={(e) => setRemWhen(e.target.value)}
              />
              <input
                className="input"
                style={{ fontSize: 12, padding: '4px 7px' }}
                aria-label="重复周期"
                placeholder="周期（可选 如 1d）"
                value={remEvery}
                onChange={(e) => setRemEvery(e.target.value)}
              />
            </div>

            <div>
              <input
                className="input"
                style={{ fontSize: 12, padding: '4px 7px' }}
                list="reminder-target-sessions"
                aria-label="目标会话"
                placeholder="目标会话（如 secretary）"
                value={remTarget}
                onChange={(e) => setRemTarget(e.target.value)}
              />
              <datalist id="reminder-target-sessions">
                {targetSessions.map((sname) => (
                  <option key={sname} value={sname} />
                ))}
              </datalist>
            </div>

            <input
              className="input"
              style={{ fontSize: 12, padding: '4px 7px' }}
              aria-label="提醒内容"
              placeholder="提醒内容..."
              value={remText}
              onChange={(e) => setRemText(e.target.value)}
            />

            {remError && (
              <div style={{ fontSize: 11.5, color: 'var(--red)' }}>{remError}</div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setReminderFormOpen(false);
                  setRemError('');
                }}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn-sm btn-primary"
                disabled={remSubmitting}
              >
                {remSubmitting ? '创建中...' : '创建提醒'}
              </button>
            </div>
          </form>
        )}

        {reminders.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            暂无未到点的定时任务。
          </div>
        ) : (
          <div className="reminder-list">
            {reminders.map(({ serverId, serverName, item }) => (
              <div key={`${serverId}::${item.id}`} className="reminder-card">
                <div className="reminder-card-top">
                  <div className="reminder-meta">
                    <span className="mono reminder-id">{item.id}</span>
                    <span className="mono reminder-time" title={item.due || item.when}>
                      {formatReminderTime(item.due || item.when)}
                    </span>
                    {item.every && (
                      <span className="tag ok" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <Repeat size={10} />
                        <span>{formatEveryBadge(item.every)}</span>
                      </span>
                    )}
                    <span className="tag">{item.target || 'secretary'}</span>
                    {activeServerId === 'all' && <span className="tag">{serverName}</span>}
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    style={{ padding: '2px 4px', flexShrink: 0 }}
                    aria-label={`取消定时任务 ${item.id}`}
                    title={`取消定时任务 ${item.id}`}
                    onClick={() => void cancelReminder(serverId, item.id).catch(() => {})}
                  >
                    <X size={12} />
                  </button>
                </div>
                <div className="reminder-text">{item.text}</div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Cost & agy 5h/7d Quota */}
      {cost && (
        <section className="inspector-section">
          <div className="inspector-heading">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <DollarSign size={13} style={{ color: 'var(--green)' }} />
              <span>今日花费 & agy 额度</span>
            </span>
            <span className="mono" style={{ color: 'var(--text-primary)' }}>
              ${cost.today_usd.toFixed(2)}
              {cost.daily_budget_usd ? ` / $${cost.daily_budget_usd.toFixed(0)}` : ''}
            </span>
          </div>

          {cost.daily_budget_usd && cost.daily_budget_usd > 0 && (
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{
                  width: `${Math.min(100, (cost.today_usd / cost.daily_budget_usd) * 100)}%`,
                  background: 'var(--green)',
                }}
              />
            </div>
          )}

          {cost.agy_5h_used_pct !== undefined && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5 }}>
              <div className="sidebar-title-row">
                <span>agy 5h 窗口</span>
                <span className="mono" title={cost.agy_5h_reset_at || undefined}>
                  {cost.agy_5h_used_pct}%
                  {cost.agy_5h_reset_at
                    ? ` · 重置 ${formatQuotaResetTime(cost.agy_5h_reset_at)}`
                    : ''}
                </span>
              </div>
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{ width: `${Math.min(100, cost.agy_5h_used_pct)}%` }}
                />
              </div>
            </div>
          )}

          {cost.agy_7d_used_pct !== undefined && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5 }}>
              <div className="sidebar-title-row">
                <span>agy 7d 窗口</span>
                <span className="mono" title={cost.agy_7d_reset_at || undefined}>
                  {cost.agy_7d_used_pct}%
                  {cost.agy_7d_reset_at
                    ? ` · 重置 ${formatQuotaResetTime(cost.agy_7d_reset_at)}`
                    : ''}
                </span>
              </div>
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{
                    width: `${Math.min(100, cost.agy_7d_used_pct)}%`,
                    background: 'var(--purple)',
                  }}
                />
              </div>
            </div>
          )}
        </section>
      )}
    </aside>
  );
};
