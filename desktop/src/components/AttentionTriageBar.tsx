import React, { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ChevronDown, ChevronUp, ShieldAlert } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  getSessionPromptDialog,
  isSessionBlockedOrPermission,
  sessionCacheKey,
  useWorkbenchStore,
} from '../store/workbenchStore';

export const AttentionTriageBar: React.FC = () => {
  const { t } = useI18n();
  const {
    activeEntry,
    activeSid,
    selectedServerId,
    activeSessionName,
    turnsCache,
    selectSession,
    sendTuiActionForSession,
  } = useWorkbenchStore(
    useShallow((s) => {
      const sid =
        (s.activeServerId && s.activeServerId !== 'all' ? s.activeServerId : '') ||
        s.selectedServerId ||
        s.serverOrder[0] ||
        '';
      return {
        activeEntry: sid ? s.servers[sid] : undefined,
        activeSid: sid,
        selectedServerId: s.selectedServerId,
        activeSessionName: s.activeSessionName,
        turnsCache: s.turnsCache,
        selectSession: s.selectSession,
        sendTuiActionForSession: s.sendTuiActionForSession,
      };
    }),
  );

  const [expanded, setExpanded] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const blockedSessions = useMemo(() => {
    const list: Array<{
      serverId: string;
      serverLabel: string;
      sessionName: string;
      title: string;
      detail: string;
      primaryKeys: string[] | null;
      hasDialog: boolean;
    }> = [];

    if (activeEntry?.connectionStatus === 'connected' && activeEntry.state && activeSid) {
      const serverLabel = formatShortServerName(activeEntry.profile.name) || activeSid;
      for (const sess of activeEntry.state.sessions) {
        const key = sessionCacheKey(activeSid, sess.name);
        const turnsResp = turnsCache[key];
        if (!isSessionBlockedOrPermission(sess, turnsResp)) continue;
        const dialog = getSessionPromptDialog(sess, turnsResp);
        const isQuestionDialog = dialog?.kind === 'question';
        const primaryOpt = dialog?.options?.[0];
        list.push({
          serverId: activeSid,
          serverLabel,
          sessionName: sess.name,
          title: dialog?.title || sess.summary || t('triage.defaultTitle'),
          detail: dialog?.command_or_detail || sess.summary || '',
          primaryKeys: isQuestionDialog
            ? null
            : (primaryOpt?.keys ?? (sess.pending_dialog ? ['1'] : null)),
          hasDialog: Boolean(dialog || sess.pending_dialog),
        });
      }
    }

    // Prioritize the currently viewed session if it is blocked so the primary row matches user focus
    list.sort((a, b) => {
      const aActive =
        a.serverId === selectedServerId && a.sessionName === activeSessionName ? 0 : 1;
      const bActive =
        b.serverId === selectedServerId && b.sessionName === activeSessionName ? 0 : 1;
      return aActive - bActive;
    });

    return list;
  }, [activeEntry, activeSid, turnsCache, selectedServerId, activeSessionName, t]);

  // Completely hidden (0px height) when no session is blocked on approval
  if (blockedSessions.length === 0) {
    return null;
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

  const primary = blockedSessions[0];
  const primaryRowKey = `${primary.serverId}::${primary.sessionName}`;
  const extraCount = blockedSessions.length - 1;

  return (
    <section className="attention-triage-bar" aria-label={t('triage.ariaLabel')}>
      <div className="triage-single-row">
        <div
          className="triage-inline-msg"
          title={primary.detail ? `${primary.title} — ${primary.detail}` : primary.title}
        >
          <ShieldAlert
            size={13}
            style={{ color: 'var(--amber)', flexShrink: 0 }}
            aria-hidden="true"
          />
          <span className="triage-inline-session mono">{primary.sessionName}</span>
          <span className="triage-inline-title">{primary.title}</span>
        </div>

        <div className="triage-inline-actions">
          {primary.hasDialog && primary.primaryKeys && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyKey === primaryRowKey}
              aria-label={t('triage.approveAria', { session: primary.sessionName })}
              onClick={() =>
                void handleQuickApprove(
                  primary.serverId,
                  primary.sessionName,
                  primary.primaryKeys!,
                )
              }
            >
              {t('triage.approve')}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            aria-label={t('triage.jumpAria', { session: primary.sessionName })}
            onClick={() =>
              void selectSession(primary.serverId, primary.sessionName, {
                resetBreadcrumbs: true,
              })
            }
          >
            {t('triage.jump')}
          </button>
          {extraCount > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-expanded={expanded}
              aria-label={t('triage.expandExtraAria', { count: extraCount })}
              onClick={() => setExpanded((v) => !v)}
            >
              <span className="mono">+{extraCount}</span>
              {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            </button>
          )}
        </div>
      </div>

      {expanded && extraCount > 0 && (
        <div className="triage-drawer" role="region" aria-label={t('triage.drawerAria')}>
          {blockedSessions.slice(1).map((blk) => {
            const rowKey = `${blk.serverId}::${blk.sessionName}`;
            return (
              <div key={rowKey} className="triage-card">
                <div className="triage-card-main">
                  <div className="triage-card-title">
                    <ShieldAlert size={13} style={{ color: 'var(--amber)' }} />
                    <span className="mono">{blk.sessionName}</span>
                    <span>{blk.title}</span>
                  </div>
                </div>
                <div className="triage-card-actions">
                  {blk.hasDialog && blk.primaryKeys && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busyKey === rowKey}
                      aria-label={t('triage.approveAria', { session: blk.sessionName })}
                      onClick={() =>
                        void handleQuickApprove(
                          blk.serverId,
                          blk.sessionName,
                          blk.primaryKeys!,
                        )
                      }
                    >
                      {t('triage.approve')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-label={t('triage.jumpAria', { session: blk.sessionName })}
                    onClick={() => {
                      setExpanded(false);
                      void selectSession(blk.serverId, blk.sessionName, {
                        resetBreadcrumbs: true,
                      });
                    }}
                  >
                    {t('triage.jump')}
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
