import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  ArrowUpLeft,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  DollarSign,
  ExternalLink,
  GitFork,
  Loader2,
  MinusCircle,
  PanelRightClose,
  Plus,
  Repeat,
  Scale,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import {
  formatShortServerName,
  sessionCacheKey,
  useWorkbenchStore,
} from '../store/workbenchStore';
import {
  formatCronDisplay,
  formatWhenDisplay,
  isValidCronExpression,
  isValidManualWhen,
  parseNaturalReminder,
} from '../utils/naturalReminder';
import {
  buildCacheHitTooltip,
  formatMetricPct,
  formatTokenCount,
  getCacheHitSeverity,
} from '../utils/metrics';
import { isSafeExternalHttpUrl } from '../utils/url';
import { extractDecisionCardChoices } from '../utils/choiceExtractor';
import { SessionMoreMenu } from './SessionMoreMenu';
import type {
  ParseReminderResponse,
  SessionInspector,
  SessionSummary,
  SessionTurnsResponse,
  WorkerChildSummary,
  WorkerStep,
  WorkerSubtask,
} from '../types/protocol';

export function isSecretaryActiveSession(
  activeSessionName: string,
  sessionMeta?: SessionSummary,
): boolean {
  if (sessionMeta) {
    return sessionMeta.role === 'secretary' || sessionMeta.name === 'secretary';
  }
  return activeSessionName === 'secretary';
}

export function resolveEffectiveInspectorData(
  activeSessionName: string,
  inspector?: SessionInspector,
  turnsResp?: SessionTurnsResponse,
  serverSessions?: SessionSummary[],
): {
  steps: WorkerStep[];
  subtasks: WorkerSubtask[];
  children: WorkerChildSummary[];
  leftovers: SessionInspector['leftovers'];
} {
  const steps =
    inspector?.steps && inspector.steps.length > 0
      ? inspector.steps
      : turnsResp?.live_steps ?? [];
  const subtasks =
    inspector?.subtasks && inspector.subtasks.length > 0
      ? inspector.subtasks
      : turnsResp?.live_subtasks ?? [];

  const childMap = new Map<string, WorkerChildSummary>();
  for (const ch of inspector?.children ?? []) {
    childMap.set(ch.name, ch);
  }
  if (serverSessions && activeSessionName && activeSessionName !== 'secretary') {
    for (const sess of serverSessions) {
      if (sess.delegated_by === activeSessionName && !childMap.has(sess.name)) {
        childMap.set(sess.name, {
          name: sess.name,
          status: sess.status,
          engine: sess.engine,
          summary: sess.summary,
          ...(sess.host ? { host: sess.host } : {}),
          ...(sess.children && sess.children.length > 0
            ? { children_count: sess.children.length }
            : {}),
        });
      }
    }
  }
  const children = Array.from(childMap.values());
  const leftovers = inspector?.leftovers ?? [];
  return { steps, subtasks, children, leftovers };
}

export function hasWorkerInspectorDetails(
  inspector?: SessionInspector,
  extra?: {
    activeSessionName?: string;
    turnsResp?: SessionTurnsResponse;
    serverSessions?: SessionSummary[];
  },
): boolean {
  if (!inspector && !extra?.turnsResp && !extra?.serverSessions) return false;
  const resolved = resolveEffectiveInspectorData(
    extra?.activeSessionName || inspector?.session || '',
    inspector,
    extra?.turnsResp,
    extra?.serverSessions,
  );
  return (
    resolved.steps.length > 0 ||
    resolved.subtasks.length > 0 ||
    resolved.children.length > 0 ||
    resolved.leftovers.length > 0
  );
}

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

function formatEveryBadge(
  every: string | undefined,
  translate: (key: string, params?: Record<string, string>) => string,
): string {
  const s = (every || '').trim();
  if (!s) return '';
  return s.startsWith('每') ? s : translate('inspector.reminderEveryBadge', { every: s });
}

function toLocalIsoString(d: Date): string {
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const oh = pad2(Math.floor(abs / 60));
  const om = pad2(abs % 60);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${sign}${oh}:${om}`;
}

const AI_PARSE_DEBOUNCE_MS = 650;

interface AiParseState {
  status: 'idle' | 'loading' | 'ok' | 'error';
  input: string;
  result?: ParseReminderResponse;
  reason?: string;
}

export const RightInspector: React.FC = () => {
  const { t } = useI18n();
  const isElectron = getDesktopBridge().isElectron;
  const {
    servers,
    serverOrder,
    activeServerId,
    selectedServerId,
    activeSessionName,
    rightInspectorOpen,
    turnsResp,
    inspector,
    toggleRightInspector,
    decideQueueItem,
    completeNotice,
    createReminder,
    parseReminder,
    cancelReminder,
    diveIntoWorker,
    selectSession,
  } = useWorkbenchStore(
    useShallow((s) => {
      const key = sessionCacheKey(s.selectedServerId, s.activeSessionName);
      return {
        servers: s.servers,
        serverOrder: s.serverOrder,
        activeServerId: s.activeServerId,
        selectedServerId: s.selectedServerId,
        activeSessionName: s.activeSessionName,
        rightInspectorOpen: s.rightInspectorOpen,
        turnsResp: s.turnsCache[key],
        inspector: s.inspectorCache[key],
        toggleRightInspector: s.toggleRightInspector,
        decideQueueItem: s.decideQueueItem,
        completeNotice: s.completeNotice,
        createReminder: s.createReminder,
        parseReminder: s.parseReminder,
        cancelReminder: s.cancelReminder,
        diveIntoWorker: s.diveIntoWorker,
        selectSession: s.selectSession,
      };
    }),
  );

  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({});
  const [decidingCardKeys, setDecidingCardKeys] = useState<Record<string, string>>({});
  const decidingCardsRef = useRef<Set<string>>(new Set());
  const [reminderFormOpen, setReminderFormOpen] = useState(false);
  const [remInput, setRemInput] = useState('');
  const [remShowOverride, setRemShowOverride] = useState(false);
  const [remWhenOverride, setRemWhenOverride] = useState('');
  const [remTargetOverride, setRemTargetOverride] = useState('');
  const [remEveryOverride, setRemEveryOverride] = useState('');
  const [remCronOverride, setRemCronOverride] = useState('');
  const [remError, setRemError] = useState('');
  const [remSubmitting, setRemSubmitting] = useState(false);
  const [aiParseState, setAiParseState] = useState<AiParseState>({
    status: 'idle',
    input: '',
  });
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const aiReqIdRef = useRef(0);

  const visibleServerIds =
    activeServerId === 'all' ? serverOrder : [activeServerId];

  const decisions = visibleServerIds.flatMap((sid) =>
    (servers[sid]?.state?.decisions ?? [])
      .filter((d) => d.status === 'pending')
      .map((item) => ({
        serverId: sid,
        serverName: formatShortServerName(servers[sid]?.profile.name) || sid,
        item,
      })),
  );

  const todos = visibleServerIds.flatMap((sid) =>
    (servers[sid]?.state?.todos ?? [])
      .filter((t) => t.status === 'open')
      .map((item) => ({
        serverId: sid,
        serverName: formatShortServerName(servers[sid]?.profile.name) || sid,
        item,
      })),
  );

  const reminders = visibleServerIds.flatMap((sid) =>
    (servers[sid]?.state?.reminders ?? []).map((item) => ({
      serverId: sid,
      serverName: formatShortServerName(servers[sid]?.profile.name) || sid,
      item,
    })),
  );

  const activeServer = servers[selectedServerId];
  const cost = activeServer?.state?.cost;
  const serverSessions = activeServer?.state?.sessions ?? [];
  const activeSessionMeta = serverSessions.find(
    (s) => s.name === activeSessionName,
  );
  const isSecretaryWindow = isSecretaryActiveSession(
    activeSessionName,
    activeSessionMeta,
  );
  const effectiveInspector = resolveEffectiveInspectorData(
    activeSessionName,
    inspector,
    turnsResp,
    serverSessions,
  );
  const hasWorkerDetails = hasWorkerInspectorDetails(inspector, {
    activeSessionName,
    turnsResp,
    serverSessions,
  });
  const parentWorkerName = (() => {
    const p = (
      inspector?.worker_meta.delegated_by ||
      activeSessionMeta?.delegated_by ||
      ''
    ).trim();
    return p && p !== 'secretary' ? p : '';
  })();
  const doneStepsCount = effectiveInspector.steps.filter(
    (s) => s.status === 'done',
  ).length;
  const runningSubtasksCount = effectiveInspector.subtasks.filter(
    (st) => st.status === 'running',
  ).length;

  const formatSubtaskKind = (kind: string): string => {
    const k = kind.toLowerCase();
    if (k === 'background_task') return t('inspector.subtaskKindBgTask');
    if (k === 'swarm') return t('inspector.subtaskKindSwarm');
    if (k === 'monitor') return t('inspector.subtaskKindMonitor');
    return t('inspector.subtaskKindSubagent');
  };

  const targetServerId =
    activeServerId === 'all' ? selectedServerId || serverOrder[0] || '' : activeServerId;
  const targetSessions = useMemo(
    () =>
      Array.from(
        new Set([
          'secretary',
          ...(servers[targetServerId]?.state?.sessions ?? []).map((s) => s.name),
        ]),
      ),
    [servers, targetServerId],
  );

  const trimmedRemInput = remInput.trim();

  const localParsedReminder = useMemo(() => {
    if (!trimmedRemInput) return null;
    return parseNaturalReminder(trimmedRemInput, {
      knownSessions: targetSessions,
      defaultTarget: 'secretary',
    });
  }, [trimmedRemInput, targetSessions, t]);

  const cancelPendingAiParse = useCallback(() => {
    if (aiTimerRef.current !== null) {
      clearTimeout(aiTimerRef.current);
      aiTimerRef.current = null;
    }
    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
  }, []);

  const triggerAiParse = useCallback(
    async (rawText: string): Promise<ParseReminderResponse | null> => {
      const clean = rawText.trim();
      if (!clean || !targetServerId) return null;
      cancelPendingAiParse();
      const controller = new AbortController();
      aiAbortRef.current = controller;
      const reqId = ++aiReqIdRef.current;

      setAiParseState({ status: 'loading', input: clean });
      try {
        const tz =
          typeof Intl !== 'undefined'
            ? Intl.DateTimeFormat().resolvedOptions().timeZone
            : undefined;
        const res = await parseReminder(
          targetServerId,
          {
            text: clean,
            now_iso: toLocalIsoString(new Date()),
            ...(tz ? { tz } : {}),
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted || reqId !== aiReqIdRef.current) {
          return null;
        }
        if (res.ok) {
          setAiParseState({ status: 'ok', input: clean, result: res });
        } else {
          setAiParseState({
            status: 'error',
            input: clean,
            reason: res.reason || t('nlReminder.errUnrecognizedTime'),
          });
        }
        return res;
      } catch (err) {
        if (
          controller.signal.aborted ||
          reqId !== aiReqIdRef.current ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return null;
        }
        const reason = err instanceof Error ? err.message : String(err);
        setAiParseState({
          status: 'error',
          input: clean,
          reason: reason || t('nlReminder.errUnrecognizedTime'),
        });
        return { ok: false, reason };
      } finally {
        if (aiAbortRef.current === controller) {
          aiAbortRef.current = null;
        }
      }
    },
    [cancelPendingAiParse, parseReminder, targetServerId, t],
  );

  // Tier 2 auto-debounce: when Tier 1 local regex cannot parse a non-empty input,
  // wait ~650ms then invoke POST /api/reminders/parse with AbortController cancellation.
  useEffect(() => {
    cancelPendingAiParse();
    if (!reminderFormOpen || !trimmedRemInput || localParsedReminder?.ok || !targetServerId) {
      setAiParseState((prev) =>
        prev.status === 'idle' && prev.input === '' ? prev : { status: 'idle', input: '' },
      );
      return;
    }

    setAiParseState({ status: 'idle', input: trimmedRemInput });
    aiTimerRef.current = setTimeout(() => {
      aiTimerRef.current = null;
      void triggerAiParse(trimmedRemInput);
    }, AI_PARSE_DEBOUNCE_MS);

    return () => {
      cancelPendingAiParse();
    };
  }, [
    reminderFormOpen,
    trimmedRemInput,
    localParsedReminder?.ok,
    targetServerId,
    cancelPendingAiParse,
    triggerAiParse,
  ]);

  const activeAiResult =
    !localParsedReminder?.ok &&
    aiParseState.status === 'ok' &&
    aiParseState.input === trimmedRemInput &&
    aiParseState.result?.ok
      ? aiParseState.result
      : null;

  const trimmedWhenOverride = remWhenOverride.trim();
  const trimmedEveryOverride = remEveryOverride.trim();
  const trimmedCronOverride = remCronOverride.trim();

  const effectiveWhenValid =
    !trimmedWhenOverride || isValidManualWhen(trimmedWhenOverride);
  const manualScheduleReady = Boolean(
    trimmedRemInput &&
      ((trimmedWhenOverride && effectiveWhenValid) ||
        (trimmedCronOverride && isValidCronExpression(trimmedCronOverride))),
  );

  const resolvedReminder = useMemo(() => {
    if (localParsedReminder?.ok) {
      return {
        source: 'local' as const,
        when: localParsedReminder.when,
        every: localParsedReminder.every || '',
        cron: '',
        target: localParsedReminder.target,
        text: localParsedReminder.text,
        timeDisplay: localParsedReminder.timeDisplay,
        repeatDisplay: localParsedReminder.repeatDisplay,
        model: undefined as string | undefined,
      };
    }
    if (activeAiResult && activeAiResult.text) {
      return {
        source: 'llm' as const,
        when: (activeAiResult.when || '').trim(),
        every: (activeAiResult.every || '').trim(),
        cron: (activeAiResult.cron || '').trim(),
        target: (activeAiResult.target || 'secretary').trim() || 'secretary',
        text: activeAiResult.text.trim(),
        timeDisplay: activeAiResult.when ? formatWhenDisplay(activeAiResult.when) : '',
        repeatDisplay: '',
        model: activeAiResult.model,
      };
    }
    if (manualScheduleReady) {
      return {
        source: 'manual' as const,
        when: trimmedWhenOverride || 'auto',
        every: '',
        cron: '',
        target: 'secretary',
        text: trimmedRemInput,
        timeDisplay: trimmedWhenOverride ? formatWhenDisplay(trimmedWhenOverride) : '',
        repeatDisplay: '',
        model: undefined as string | undefined,
      };
    }
    return null;
  }, [
    localParsedReminder,
    activeAiResult,
    manualScheduleReady,
    trimmedWhenOverride,
    trimmedRemInput,
  ]);

  const effectiveWhen = trimmedWhenOverride || resolvedReminder?.when || '';
  const effectiveTarget =
    remTargetOverride.trim() || resolvedReminder?.target || 'secretary';

  const effectiveEvery = trimmedEveryOverride
    ? trimmedEveryOverride
    : trimmedCronOverride
      ? ''
      : resolvedReminder?.every || '';

  const effectiveCron = trimmedCronOverride
    ? trimmedCronOverride
    : trimmedEveryOverride
      ? ''
      : resolvedReminder?.cron || '';

  const effectiveEveryValid =
    !effectiveEvery || /^[1-9]\d*[mhd]$/.test(effectiveEvery);
  const effectiveCronValid =
    !effectiveCron || isValidCronExpression(effectiveCron);
  const hasConflictRepeat = Boolean(effectiveEvery && effectiveCron);

  const overrideValidationError = !effectiveWhenValid
    ? t('inspector.reminderInvalidWhenError')
    : hasConflictRepeat
      ? t('inspector.reminderConflictRepeatError')
      : !effectiveEveryValid
        ? t('inspector.reminderInvalidEveryError')
        : !effectiveCronValid
          ? t('inspector.reminderInvalidCronError')
          : '';

  const effectivePreview = useMemo(() => {
    if (!resolvedReminder) return '';
    const timeLabel = trimmedWhenOverride
      ? effectiveWhenValid
        ? formatWhenDisplay(trimmedWhenOverride)
        : trimmedWhenOverride
      : resolvedReminder.timeDisplay ||
        (effectiveWhen && effectiveWhen !== 'auto'
          ? formatWhenDisplay(effectiveWhen)
          : effectiveCron
            ? formatCronDisplay(effectiveCron)
            : '');

    let repeatLabel: string;
    if (trimmedEveryOverride) {
      repeatLabel = effectiveEveryValid
        ? formatEveryBadge(trimmedEveryOverride, t)
        : t('inspector.reminderInvalidEveryBadge', { every: trimmedEveryOverride });
    } else if (trimmedCronOverride) {
      repeatLabel = effectiveCronValid
        ? formatCronDisplay(trimmedCronOverride)
        : t('inspector.reminderInvalidCronBadge', { cron: trimmedCronOverride });
    } else if (resolvedReminder.cron) {
      repeatLabel = formatCronDisplay(resolvedReminder.cron);
    } else if (resolvedReminder.repeatDisplay) {
      repeatLabel = resolvedReminder.repeatDisplay;
    } else if (resolvedReminder.every) {
      repeatLabel = formatEveryBadge(resolvedReminder.every, t);
    } else {
      repeatLabel = t('nlReminder.once');
    }

    return t('inspector.reminderPreview', {
      time: timeLabel,
      repeat: repeatLabel,
      target: effectiveTarget,
      text: resolvedReminder.text,
    });
  }, [
    resolvedReminder,
    trimmedWhenOverride,
    effectiveWhenValid,
    effectiveWhen,
    effectiveCron,
    trimmedEveryOverride,
    effectiveEveryValid,
    trimmedCronOverride,
    effectiveCronValid,
    effectiveTarget,
    t,
  ]);

  const canTriggerImmediateParse = Boolean(
    trimmedRemInput &&
      !resolvedReminder &&
      aiParseState.status === 'idle' &&
      !remSubmitting,
  );

  const canSubmitReminder = Boolean(
    !remSubmitting &&
      aiParseState.status !== 'loading' &&
      ((resolvedReminder &&
        effectiveWhenValid &&
        effectiveEveryValid &&
        effectiveCronValid &&
        !hasConflictRepeat) ||
        canTriggerImmediateParse),
  );

  const handleCreateReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedRemInput) {
      setRemError(t('inspector.reminderEmptyInputError'));
      return;
    }
    if (!targetServerId) {
      setRemError(t('inspector.reminderNoServerError'));
      return;
    }

    // If Tier 1 failed and Tier 2 hasn't finished yet, pressing Enter / clicking Create
    // triggers immediate smart parse first so the user can review the parsed preview.
    if (!resolvedReminder) {
      setRemError('');
      await triggerAiParse(trimmedRemInput);
      return;
    }

    if (!effectiveWhenValid) {
      setRemError(t('inspector.reminderInvalidWhenError'));
      return;
    }
    if (!effectiveEveryValid) {
      setRemError(t('inspector.reminderInvalidEveryError'));
      return;
    }
    if (!effectiveCronValid) {
      setRemError(t('inspector.reminderInvalidCronError'));
      return;
    }
    if (hasConflictRepeat) {
      setRemError(t('inspector.reminderConflictRepeatError'));
      return;
    }

    setRemError('');
    setRemSubmitting(true);
    try {
      await createReminder(targetServerId, {
        when: effectiveWhen || 'auto',
        target: effectiveTarget,
        text: resolvedReminder.text,
        ...(effectiveEvery ? { every: effectiveEvery } : {}),
        ...(effectiveCron ? { cron: effectiveCron } : {}),
      });
      cancelPendingAiParse();
      setRemInput('');
      setRemWhenOverride('');
      setRemTargetOverride('');
      setRemEveryOverride('');
      setRemCronOverride('');
      setRemShowOverride(false);
      setAiParseState({ status: 'idle', input: '' });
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

  const handleQuickDecide = async (
    serverId: string,
    num: number,
    key: string,
    choiceKey: string,
  ) => {
    if (decidingCardsRef.current.has(key)) return;
    decidingCardsRef.current.add(key);
    setDecidingCardKeys((prev) => ({ ...prev, [key]: choiceKey }));
    try {
      await decideQueueItem(serverId, num, choiceKey);
    } catch {
      // toast already handled by store; swallow to avoid unhandled rejection
    } finally {
      decidingCardsRef.current.delete(key);
      setDecidingCardKeys((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  if (!isSecretaryWindow && !hasWorkerDetails) {
    return null;
  }

  return (
    <aside
      className="right-inspector"
      aria-label={isSecretaryWindow ? t('inspector.secretaryAria') : t('inspector.workerAria')}
    >
      <div className="inspector-topbar">
        <span className="inspector-topbar-title">
          {isSecretaryWindow ? t('inspector.secretaryAria') : t('inspector.workerAria')}
        </span>
        <div className="inspector-topbar-actions">
          <button
            type="button"
            className="btn btn-sm btn-ghost icon-only-btn pane-collapse-btn"
            aria-label={t('topbar.rightCollapseAria')}
            aria-pressed={rightInspectorOpen}
            title={t('topbar.rightCollapseTitle')}
            onClick={toggleRightInspector}
          >
            <PanelRightClose size={14} />
          </button>
          {/* In Web mode (no Electron WindowTitleBar), RightInspector is the rightmost pane
              so the "⋮" menu anchors here at the top-right edge of the window. */}
          {!isElectron && <SessionMoreMenu />}
        </div>
      </div>

      <div className="inspector-body">

      {/* Decision Queue (Secretary only) */}
      {isSecretaryWindow && (
        <section className="inspector-section">
          <div className="inspector-heading">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <Scale size={13} style={{ color: 'var(--amber)' }} />
              <span>{t('inspector.decisionsTitle')}</span>
            </span>
            <span className={decisions.length > 0 ? 'tag warn' : 'tag'}>
              {decisions.length}
            </span>
          </div>

          {decisions.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {t('inspector.decisionsEmpty')}
            </div>
          ) : (
            decisions.map(({ serverId, serverName, item }) => {
              const key = `${serverId}::${item.number}`;
              const hasStructuredOptions = (item.options?.length ?? 0) > 0;
              const extractedChoices = !hasStructuredOptions
                ? extractDecisionCardChoices(item.question, item.details)
                : null;
              const decidingOptKey = decidingCardKeys[key] || '';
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

                  {hasStructuredOptions && (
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

                  {!hasStructuredOptions &&
                    extractedChoices &&
                    extractedChoices.choices.length > 0 && (
                      <div
                        className="decision-quick-choices"
                        role="group"
                        aria-label={t('quickChoice.decisionGroupAria')}
                        data-testid={`decision-quick-choices-${item.number}`}
                      >
                        {extractedChoices.choices.map((opt) => {
                          const isThisSubmitting = decidingOptKey === opt.key;
                          const isCardBusy = Boolean(decidingOptKey);
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              className={`decision-quick-btn${
                                opt.recommended ? ' recommended' : ''
                              }`}
                              disabled={isCardBusy}
                              title={opt.fullText}
                              data-choice-key={opt.key}
                              data-recommended={
                                opt.recommended ? 'true' : undefined
                              }
                              aria-label={
                                opt.recommended
                                  ? t('quickChoice.decisionBtnRecommendedAria', {
                                      key: opt.key,
                                      label: opt.label,
                                    })
                                  : t('quickChoice.decisionBtnAria', {
                                      key: opt.key,
                                      label: opt.label,
                                    })
                              }
                              onClick={() =>
                                void handleQuickDecide(
                                  serverId,
                                  item.number,
                                  key,
                                  opt.key,
                                )
                              }
                            >
                              {isThisSubmitting ? (
                                <Loader2
                                  size={11}
                                  className="spin"
                                  aria-hidden="true"
                                />
                              ) : (
                                <span className="decision-quick-key mono">
                                  {opt.key}
                                </span>
                              )}
                              {opt.recommended && (
                                <span className="decision-quick-rec-badge">
                                  {t('quickChoice.recommended')}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}

                  <div className="decision-custom-row">
                    <input
                      className="input decision-custom-input"
                      placeholder={t('inspector.decisionInputPlaceholder')}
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
                      className="btn btn-sm btn-primary decision-submit-btn"
                      onClick={() =>
                        void handleCustomDecide(serverId, item.number, key).catch(() => {})
                      }
                    >
                      {t('inspector.decisionSubmit')}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </section>
      )}

      {/* Dive into Workers: Steps, Internal Subtasks & Sub-Worker Tree (non-secretary workers only) */}
      {!isSecretaryWindow && (inspector || hasWorkerDetails) && (
        <section className="inspector-section" data-testid="worker-subtasks-inspector">
          <div className="inspector-heading worker-inspector-heading">
            <span className="worker-inspector-title">
              <GitFork size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              <span>{t('inspector.stepsTitle')}</span>
            </span>
            <span
              className="mono worker-inspector-session-name"
              title={activeSessionName}
            >
              {activeSessionName}
            </span>
          </div>

          {(activeSessionMeta &&
            (activeSessionMeta.engine || activeSessionMeta.branch || activeSessionMeta.host)) ||
          parentWorkerName ? (
            <div className="session-meta-row">
              {activeSessionMeta?.engine && (
                <span className="tag mono">{activeSessionMeta.engine}</span>
              )}
              {activeSessionMeta?.branch && (
                <span className="tag mono">{activeSessionMeta.branch}</span>
              )}
              {activeSessionMeta?.host && (
                <span className="tag host">--host {activeSessionMeta.host}</span>
              )}
              {parentWorkerName && (
                <button
                  type="button"
                  className="tag interactive-parent-tag"
                  onClick={() =>
                    void selectSession(selectedServerId, parentWorkerName, {
                      resetBreadcrumbs: false,
                    })
                  }
                >
                  <ArrowUpLeft size={10} />
                  <span>{t('inspector.parentWorkerLabel', { parent: parentWorkerName })}</span>
                </button>
              )}
            </div>
          ) : null}

          {effectiveInspector.steps.length > 0 && (
            <div className="inspector-subblock" data-testid="inspector-steps-list">
              <div className="inspector-subblock-title">
                <span>
                  {t('inspector.stepsSectionLabel', {
                    done: doneStepsCount,
                    total: effectiveInspector.steps.length,
                  })}
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {effectiveInspector.steps.map((st, idx) => (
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
                    ) : st.status === 'failed' ? (
                      <XCircle size={13} style={{ color: 'var(--red)', marginTop: 2, flexShrink: 0 }} />
                    ) : st.status === 'skipped' ? (
                      <MinusCircle size={13} style={{ color: 'var(--text-muted)', marginTop: 2, flexShrink: 0 }} />
                    ) : (
                      <Circle size={13} style={{ color: 'var(--text-muted)', marginTop: 2, flexShrink: 0 }} />
                    )}
                    <span
                      style={{
                        color:
                          st.status === 'done' || st.status === 'skipped'
                            ? 'var(--text-secondary)'
                            : st.status === 'failed'
                              ? 'var(--red)'
                              : 'var(--text-primary)',
                      }}
                    >
                      {st.title}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {effectiveInspector.subtasks.length > 0 && (
            <div className="inspector-subblock" data-testid="inspector-subtasks-list">
              <div className="inspector-subblock-title">
                <span>
                  {t('inspector.subtasksTitle', {
                    count: effectiveInspector.subtasks.length,
                  })}
                </span>
                {runningSubtasksCount > 0 && (
                  <span className="tag ok">
                    {t('inspector.subtaskRunningTag', { count: runningSubtasksCount })}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {effectiveInspector.subtasks.map((sub, idx) => {
                  const isBg = sub.kind === 'background_task';
                  return (
                    <div
                      key={sub.id || idx}
                      className={`subtask-card ${sub.status}`}
                      data-testid="inspector-subtask-item"
                    >
                      <div className="subtask-card-top">
                        <span className="subtask-card-title-row">
                          {sub.status === 'running' ? (
                            <Loader2
                              size={12}
                              className="spin-icon"
                              style={{ color: 'var(--accent)', flexShrink: 0 }}
                            />
                          ) : sub.status === 'error' ? (
                            <XCircle
                              size={12}
                              style={{ color: 'var(--red)', flexShrink: 0 }}
                            />
                          ) : (
                            <CheckCircle2
                              size={12}
                              style={{ color: 'var(--green)', flexShrink: 0 }}
                            />
                          )}
                          {isBg ? (
                            <Terminal size={11} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                          ) : (
                            <Bot size={11} style={{ color: 'var(--purple)', flexShrink: 0 }} />
                          )}
                          <span className="subtask-card-title">{sub.title}</span>
                        </span>
                        <span className="tag subtask-kind-tag">{formatSubtaskKind(sub.kind)}</span>
                      </div>
                      {(sub.agent_type || sub.detail) && (
                        <div className="subtask-card-detail">
                          {sub.agent_type && (
                            <span className="mono" style={{ marginRight: 5, opacity: 0.85 }}>
                              [{sub.agent_type}]
                            </span>
                          )}
                          {sub.detail}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {effectiveInspector.children.length > 0 && (
            <div className="inspector-subblock" data-testid="inspector-children-list">
              <div className="inspector-subblock-title">
                <span>{t('inspector.childrenTitle')}</span>
                <span className="tag">{effectiveInspector.children.length}</span>
              </div>
              {effectiveInspector.children.map((child) => (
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
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600, flexWrap: 'wrap' }}>
                      <span className={`status-dot ${child.status}`} />
                      <span>{child.name}</span>
                      {child.engine && <span className="tag mono">{child.engine}</span>}
                      {child.host && <span className="tag host">{child.host}</span>}
                      {child.children_count && child.children_count > 0 ? (
                        <span className="tag">
                          {t('inspector.childSubCount', { count: child.children_count })}
                        </span>
                      ) : null}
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

          {effectiveInspector.leftovers.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {effectiveInspector.leftovers.map((lv, idx) => (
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

      {/* To-Do Notices (Secretary only) */}
      {isSecretaryWindow && (
        <section className="inspector-section">
          <div className="inspector-heading">
            <span>{t('inspector.todosTitle')}</span>
            <span className="tag">{todos.length}</span>
          </div>

          {todos.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {t('inspector.todosEmpty')}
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
                      <span>{t('inspector.openExternal')}</span>
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label={t('inspector.completeTodoAria', { number: item.number })}
                  onClick={() => void completeNotice(serverId, item.number).catch(() => {})}
                >
                  <Check size={12} />
                </button>
              </div>
            ))
          )}
        </section>
      )}

      {/* Scheduled Reminders (Secretary only) */}
      {isSecretaryWindow && (
        <section className="inspector-section" aria-label={t('inspector.remindersTitle')}>
        <div className="inspector-heading">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Clock size={13} style={{ color: 'var(--accent)' }} />
            <span>{t('inspector.remindersTitle')}</span>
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
            <span>{reminderFormOpen ? t('common.collapse') : t('inspector.reminderNew')}</span>
          </button>
        </div>

        {reminderFormOpen && (
          <form
            className="reminder-form"
            onSubmit={(e) => void handleCreateReminder(e)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (
                  e.defaultPrevented ||
                  e.nativeEvent.isComposing ||
                  e.keyCode === 229 ||
                  (typeof document !== 'undefined' &&
                    document.querySelector('[aria-modal="true"]'))
                ) {
                  return;
                }
                e.preventDefault();
                e.stopPropagation();
                cancelPendingAiParse();
                setReminderFormOpen(false);
                setRemError('');
              }
            }}
          >
            <input
              className="input"
              style={{ fontSize: 12, padding: '6px 8px' }}
              aria-label={t('inspector.reminderInputAria')}
              placeholder={t('inspector.reminderInputPlaceholder')}
              value={remInput}
              onChange={(e) => {
                setRemInput(e.target.value);
                if (remError) setRemError('');
              }}
              autoFocus
            />

            {!trimmedRemInput ? (
              <div className="reminder-parse-hint">
                {t('inspector.reminderHint')}
              </div>
            ) : resolvedReminder ? (
              <div
                className="reminder-parse-preview ok"
                data-testid="reminder-parse-preview"
              >
                <div>{effectivePreview}</div>
                {(resolvedReminder.source === 'llm' || effectiveCron) && (
                  <div className="reminder-parse-meta-row">
                    {resolvedReminder.source === 'llm' && (
                      <span
                        className="tag"
                        title={resolvedReminder.model || undefined}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                      >
                        <Sparkles size={10} />
                        <span>{t('inspector.reminderAiBadge')}</span>
                      </span>
                    )}
                    {effectiveCron && effectiveCronValid && (
                      <span className="tag ok mono" title={`cron: ${effectiveCron}`}>
                        {effectiveCron}
                      </span>
                    )}
                  </div>
                )}
              </div>
            ) : aiParseState.status === 'loading' ? (
              <div
                className="reminder-parse-preview loading"
                data-testid="reminder-parse-loading"
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Loader2 size={12} className="spin" />
                  <span>{t('inspector.reminderAiParsing')}</span>
                </span>
              </div>
            ) : aiParseState.status === 'idle' ? (
              <div
                className="reminder-parse-preview pending"
                data-testid="reminder-parse-pending"
              >
                <span>{t('inspector.reminderAiPending')}</span>
                <button
                  type="button"
                  className="btn btn-sm reminder-action-btn"
                  style={{ padding: '2px 7px', fontSize: 11 }}
                  onClick={() => void triggerAiParse(trimmedRemInput)}
                >
                  <Sparkles size={10} />
                  <span>{t('inspector.reminderSmartParseBtn')}</span>
                </button>
              </div>
            ) : (
              <div
                className="reminder-parse-preview error"
                data-testid="reminder-parse-error"
              >
                <div className="reminder-parse-error-row">
                  <div>
                    {aiParseState.reason ||
                      (localParsedReminder && !localParsedReminder.ok
                        ? localParsedReminder.reason
                        : '')}
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ flexShrink: 0, padding: '2px 7px', fontSize: 11 }}
                    onClick={() => void triggerAiParse(trimmedRemInput)}
                  >
                    <Sparkles size={10} />
                    <span>{t('inspector.reminderSmartParseBtn')}</span>
                  </button>
                </div>
                <div className="reminder-parse-examples">
                  {t('inspector.reminderManualHint')}
                </div>
              </div>
            )}

            {remShowOverride && (
              <div className="reminder-override-grid">
                <div className="reminder-form-row">
                  <input
                    className="input"
                    style={{ fontSize: 11.5, padding: '4px 7px' }}
                    aria-label={t('inspector.reminderWhenAria')}
                    placeholder={t('inspector.reminderWhenPlaceholder')}
                    value={remWhenOverride}
                    onChange={(e) => {
                      setRemWhenOverride(e.target.value);
                      if (remError) setRemError('');
                    }}
                  />
                  <div>
                    <input
                      className="input"
                      style={{ fontSize: 11.5, padding: '4px 7px' }}
                      list="reminder-target-sessions"
                      aria-label={t('inspector.reminderTargetAria')}
                      placeholder={t('inspector.reminderTargetPlaceholder', {
                        target: resolvedReminder?.target || 'secretary',
                      })}
                      value={remTargetOverride}
                      onChange={(e) => setRemTargetOverride(e.target.value)}
                    />
                    <datalist id="reminder-target-sessions">
                      {targetSessions.map((sname) => (
                        <option key={sname} value={sname} />
                      ))}
                    </datalist>
                  </div>
                </div>
                <div className="reminder-form-row">
                  <input
                    className="input"
                    style={{ fontSize: 11.5, padding: '4px 7px' }}
                    aria-label={t('inspector.reminderEveryAria')}
                    placeholder={t('inspector.reminderEveryPlaceholder')}
                    value={remEveryOverride}
                    onChange={(e) => {
                      setRemEveryOverride(e.target.value);
                      if (remError) setRemError('');
                    }}
                  />
                  <input
                    className="input"
                    style={{ fontSize: 11.5, padding: '4px 7px' }}
                    aria-label={t('inspector.reminderCronAria')}
                    placeholder={t('inspector.reminderCronPlaceholder')}
                    value={remCronOverride}
                    onChange={(e) => {
                      setRemCronOverride(e.target.value);
                      if (remError) setRemError('');
                    }}
                  />
                </div>
              </div>
            )}

            {(remError || overrideValidationError) && (
              <div style={{ fontSize: 11.5, color: 'var(--red)' }}>
                {remError || overrideValidationError}
              </div>
            )}

            <div className="reminder-form-footer" data-testid="reminder-form-footer">
              <div className="reminder-form-override-row">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost reminder-override-toggle-btn"
                  aria-expanded={remShowOverride}
                  onClick={() => setRemShowOverride((v) => !v)}
                >
                  <SlidersHorizontal size={11} />
                  <span>
                    {remShowOverride
                      ? t('inspector.reminderToggleOverrideClose')
                      : t('inspector.reminderToggleOverrideOpen')}
                  </span>
                </button>
              </div>

              <div className="reminder-form-actions" data-testid="reminder-form-actions">
                <button
                  type="button"
                  className="btn btn-sm reminder-action-btn"
                  onClick={() => {
                    cancelPendingAiParse();
                    setReminderFormOpen(false);
                    setRemError('');
                  }}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  className="btn btn-sm btn-primary reminder-action-btn"
                  disabled={!canSubmitReminder}
                >
                  {remSubmitting
                    ? t('inspector.reminderCreating')
                    : aiParseState.status === 'loading'
                      ? t('inspector.reminderAiParsing')
                      : t('inspector.reminderCreate')}
                </button>
              </div>
            </div>
          </form>
        )}

        {reminders.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            {t('inspector.remindersEmpty')}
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
                        <span>{formatEveryBadge(item.every, t)}</span>
                      </span>
                    )}
                    {item.cron && !item.every && (
                      <span
                        className="tag ok"
                        title={`cron: ${item.cron}`}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                      >
                        <Repeat size={10} />
                        <span>{formatCronDisplay(item.cron)}</span>
                      </span>
                    )}
                    <span className="tag">{item.target || 'secretary'}</span>
                    {activeServerId === 'all' && <span className="tag">{serverName}</span>}
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    style={{ padding: '2px 4px', flexShrink: 0 }}
                    aria-label={t('inspector.reminderCancelAria', { id: item.id })}
                    title={t('inspector.reminderCancelAria', { id: item.id })}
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
      )}

      {/* Cost & agy 5h/7d Quota (Secretary only) */}
      {isSecretaryWindow && cost && (
        <section className="inspector-section">
          <div className="inspector-heading">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <DollarSign size={13} style={{ color: 'var(--green)' }} />
              <span>{t('inspector.costTitle')}</span>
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

          {(() => {
            const hasTodayCache =
              typeof cost.cache_hit_rate === 'number' &&
              Number.isFinite(cost.cache_hit_rate);
            const hasTodayTokens =
              typeof cost.tokens_today === 'number' &&
              Number.isFinite(cost.tokens_today) &&
              cost.tokens_today > 0;
            if (!hasTodayCache && !hasTodayTokens) return null;
            const todayCacheRate = hasTodayCache ? cost.cache_hit_rate! : 0;
            return (
              <div
                style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5 }}
                data-testid="inspector-today-cache"
                title={buildCacheHitTooltip(t, {
                  cache_hit_rate: hasTodayCache ? todayCacheRate : null,
                  tokens_total: hasTodayTokens ? cost.tokens_today : null,
                  token_breakdown: cost.token_breakdown_today,
                })}
              >
                <div className="sidebar-title-row">
                  <span>
                    {hasTodayCache
                      ? t('inspector.todayCacheHit')
                      : t('inspector.todayTokensLabel')}
                  </span>
                  <span className="mono inspector-cache-value">
                    {hasTodayCache && (
                      <span
                        className={`inspector-cache-pct cache-${getCacheHitSeverity(
                          todayCacheRate,
                        )}`}
                        data-testid="inspector-today-cache-pct"
                      >
                        {formatMetricPct(todayCacheRate)}
                      </span>
                    )}
                    {hasTodayTokens && (
                      <span className="inspector-tokens-sub">
                        {hasTodayCache ? ' · ' : ''}
                        {t('metrics.todayTokens', {
                          total: formatTokenCount(cost.tokens_today),
                        })}
                      </span>
                    )}
                  </span>
                </div>
                {hasTodayCache && (
                  <div className="progress-track">
                    <div
                      className="progress-fill"
                      style={{
                        width: `${Math.max(0, Math.min(100, todayCacheRate))}%`,
                        background:
                          getCacheHitSeverity(todayCacheRate) === 'good'
                            ? 'var(--green)'
                            : getCacheHitSeverity(todayCacheRate) === 'warn'
                              ? 'var(--amber)'
                              : 'var(--red)',
                      }}
                    />
                  </div>
                )}
              </div>
            );
          })()}

          {cost.agy_5h_used_pct !== undefined && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5 }}>
              <div className="sidebar-title-row">
                <span>{t('inspector.quota5h')}</span>
                <span className="mono" title={cost.agy_5h_reset_at || undefined}>
                  {cost.agy_5h_used_pct}%
                  {cost.agy_5h_reset_at
                    ? ` · ${t('inspector.quotaReset', { time: formatQuotaResetTime(cost.agy_5h_reset_at) })}`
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
                <span>{t('inspector.quota7d')}</span>
                <span className="mono" title={cost.agy_7d_reset_at || undefined}>
                  {cost.agy_7d_used_pct}%
                  {cost.agy_7d_reset_at
                    ? ` · ${t('inspector.quotaReset', { time: formatQuotaResetTime(cost.agy_7d_reset_at) })}`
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
      </div>
    </aside>
  );
};
