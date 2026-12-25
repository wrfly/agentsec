import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  BarChart3,
  BookOpen,
  Brain,
  CheckCircle2,
  Clock,
  FileSearch,
  FolderGit2,
  Link2,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  ThumbsUp,
  X,
} from 'lucide-react';
import { DaemonHttpError } from '../api/client';
import { useI18n } from '../i18n';
import { getDaemonClient, useWorkbenchStore } from '../store/workbenchStore';
import type {
  InsightsCategoryStat,
  InsightsHourStat,
  InsightsProjectStat,
  InsightsResponse,
  MemoryBriefResponse,
  MemoryItem,
  MemoryListResponse,
  ServerRuntimeEntry,
} from '../types/protocol';

const EMPTY_SERVERS: Record<string, ServerRuntimeEntry> = {};
const EMPTY_SERVER_ORDER: string[] = [];

const MEMORY_TYPES = [
  { id: '', label: '全部' },
  { id: 'feedback', label: 'feedback' },
  { id: 'reference', label: 'reference' },
  { id: 'architecture', label: 'architecture' },
  { id: 'preference', label: 'preference' },
  { id: 'project', label: 'project' },
];

function countHealthMetric(val: unknown): number {
  if (Array.isArray(val)) return val.length;
  const n = Number(val ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function isNotFoundError(err: unknown): boolean {
  if (err instanceof DaemonHttpError) {
    return err.status === 404 || err.status === 501;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /HTTP\s*(404|501)\b/i.test(msg);
}

function formatRatioPct(val: number | undefined): string {
  if (val === undefined || Number.isNaN(val)) return '--';
  const pct = val <= 1 ? val * 100 : val;
  return `${Math.round(pct)}%`;
}

function normalizeProjectStats(
  raw: InsightsProjectStat[] | Record<string, number> | undefined,
): InsightsProjectStat[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  const entries = Object.entries(raw).map(([project, count]) => ({
    project,
    count: Number(count) || 0,
  }));
  const total = entries.reduce((sum, e) => sum + e.count, 0) || 1;
  return entries
    .map((e) => ({ ...e, pct: Math.round((e.count / total) * 100) }))
    .sort((a, b) => b.count - a.count);
}

function normalizeCategoryStats(
  raw: InsightsCategoryStat[] | Record<string, number> | undefined,
): InsightsCategoryStat[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  const entries = Object.entries(raw).map(([category, count]) => ({
    category,
    count: Number(count) || 0,
  }));
  const total = entries.reduce((sum, e) => sum + e.count, 0) || 1;
  return entries
    .map((e) => ({ ...e, pct: Math.round((e.count / total) * 100) }))
    .sort((a, b) => b.count - a.count);
}

export interface NormalizedHourStat {
  hour: string;
  count: number;
  hasCount: boolean;
}

function parseNormalizedHour(rawHour: unknown): string | null {
  if (typeof rawHour === 'number') {
    if (!Number.isInteger(rawHour) || rawHour < 0 || rawHour > 23) return null;
    return `${String(rawHour).padStart(2, '0')}h`;
  }
  if (typeof rawHour === 'string') {
    const trimmed = rawHour.trim();
    if (!trimmed) return null;
    const m = trimmed.match(/^(\d{1,2})(?:h|:00)?$/i);
    if (!m) return null;
    const n = Number.parseInt(m[1], 10);
    if (!Number.isInteger(n) || n < 0 || n > 23) return null;
    return `${String(n).padStart(2, '0')}h`;
  }
  return null;
}

export function normalizeHourStats(
  raw: Array<InsightsHourStat | number | null | undefined> | Record<string, number> | undefined,
): NormalizedHourStat[] {
  if (!raw) return [];
  const deduped = new Map<string, NormalizedHourStat>();

  const upsert = (hourKey: string, count: number, hasCount: boolean) => {
    const existing = deduped.get(hourKey);
    if (!existing) {
      deduped.set(hourKey, { hour: hourKey, count, hasCount });
      return;
    }
    if (!existing.hasCount && hasCount) {
      deduped.set(hourKey, { hour: hourKey, count, hasCount });
    }
  };

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item === null || item === undefined) continue;
      if (typeof item === 'number' || typeof item === 'string') {
        const hourKey = parseNormalizedHour(item);
        if (hourKey) {
          upsert(hourKey, 1, false);
        }
        continue;
      }
      if (typeof item === 'object') {
        const hourKey = parseNormalizedHour((item as InsightsHourStat).hour);
        if (!hourKey) continue;
        const rawCount = (item as InsightsHourStat).count;
        if (rawCount === undefined || rawCount === null) {
          upsert(hourKey, 1, false);
          continue;
        }
        const countNum = Number(rawCount);
        if (!Number.isFinite(countNum) || countNum < 0) continue;
        upsert(hourKey, countNum, true);
      }
    }
  } else if (typeof raw === 'object') {
    for (const [hour, rawCount] of Object.entries(raw)) {
      const hourKey = parseNormalizedHour(hour);
      if (!hourKey) continue;
      const countNum = Number(rawCount);
      if (!Number.isFinite(countNum) || countNum < 0) continue;
      upsert(hourKey, countNum, true);
    }
  }

  return Array.from(deduped.values()).sort((a, b) => a.hour.localeCompare(b.hour));
}

export function getMemoryFileStem(filePath: string): string {
  const normalized = (filePath || '').trim().replace(/\\/g, '/');
  const base = normalized.split('/').pop() || normalized;
  return base.replace(/\.md$/i, '').trim().toLowerCase();
}

export function matchesMemoryTarget(item: MemoryItem, targetName: string): boolean {
  const rawTarget = targetName.trim().toLowerCase();
  if (!rawTarget) return false;
  const noExtTarget = rawTarget.replace(/\.md$/i, '').trim();
  const stemTarget = getMemoryFileStem(rawTarget);

  const itemName = (item.name || '').trim().toLowerCase();
  const itemTitle = (item.title || '').trim().toLowerCase();
  const itemFile = (item.file || '').trim().toLowerCase();
  const itemFileNoExt = itemFile.replace(/\.md$/i, '').trim();
  const itemFileStem = getMemoryFileStem(item.file || '');

  return (
    itemName === rawTarget ||
    itemName === noExtTarget ||
    itemTitle === rawTarget ||
    itemTitle === noExtTarget ||
    itemFile === rawTarget ||
    itemFileNoExt === noExtTarget ||
    (itemFileStem.length > 0 && (itemFileStem === rawTarget || itemFileStem === stemTarget))
  );
}

function isAbsoluteFilePath(filePath?: string): filePath is string {
  return typeof filePath === 'string' && (/^\//.test(filePath) || /^[a-zA-Z]:[\\/]/.test(filePath));
}

function buildMemoryFallbackBody(item: MemoryItem): string {
  const parts: string[] = [];
  const desc = item.description?.trim();
  const excerpt = item.excerpt?.trim();
  if (desc) parts.push(desc);
  if (excerpt && excerpt !== desc) parts.push(excerpt);
  return parts.join('\n\n');
}

function renderContentWithWikiLinks(
  text: string,
  onJump: (targetName: string) => void,
): React.ReactNode {
  const lines = text.split('\n');
  return lines.map((line, lineIdx) => {
    const parts = line.split(/(\[\[[^\]]+\]\])/g);
    return (
      <div key={lineIdx} className="memory-content-line">
        {parts.map((part, idx) => {
          const match = part.match(/^\[\[([^\]]+)\]\]$/);
          if (match) {
            const target = match[1].trim();
            return (
              <button
                key={idx}
                type="button"
                className="wiki-link-chip"
                onClick={() => onJump(target)}
              >
                <Link2 size={11} />
                <span>[[{target}]]</span>
              </button>
            );
          }
          return <React.Fragment key={idx}>{part}</React.Fragment>;
        })}
      </div>
    );
  });
}

export const MemoryInsightsDrawer: React.FC = () => {
  const { t } = useI18n();
  const {
    memoryInsightsOpen,
    memoryInsightsTab,
    setMemoryInsightsOpen,
    setMemoryInsightsTab,
    servers,
    serverOrder,
    selectedServerId,
    activeSessionName,
    fetchMemory,
    fetchMemoryBrief,
    fetchInsights,
    enterDemoMode,
  } = useWorkbenchStore(
    useShallow((s) => ({
      memoryInsightsOpen: s.memoryInsightsOpen,
      memoryInsightsTab: s.memoryInsightsTab,
      setMemoryInsightsOpen: s.setMemoryInsightsOpen,
      setMemoryInsightsTab: s.setMemoryInsightsTab,
      servers: s.memoryInsightsOpen ? s.servers : EMPTY_SERVERS,
      serverOrder: s.memoryInsightsOpen ? s.serverOrder : EMPTY_SERVER_ORDER,
      selectedServerId: s.selectedServerId,
      activeSessionName: s.activeSessionName,
      fetchMemory: s.fetchMemory,
      fetchMemoryBrief: s.fetchMemoryBrief,
      fetchInsights: s.fetchInsights,
      enterDemoMode: s.enterDemoMode,
    })),
  );

  const [targetServerId, setTargetServerId] = useState<string>('');

  // Memory state
  const [queryText, setQueryText] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [memoryData, setMemoryData] = useState<MemoryListResponse | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memoryUnsupported, setMemoryUnsupported] = useState(false);

  const [selectedMemory, setSelectedMemory] = useState<MemoryItem | null>(null);
  const [selectedBody, setSelectedBody] = useState<string>('');
  const [loadingBody, setLoadingBody] = useState(false);

  // Brief preview state
  const [briefProjectDir, setBriefProjectDir] = useState('');
  const [briefPrompt, setBriefPrompt] = useState('');
  const [briefResult, setBriefResult] = useState<MemoryBriefResponse | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);

  // Insights state
  const [insightsData, setInsightsData] = useState<InsightsResponse | null>(null);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsError, setInsightsError] = useState<string | null>(null);
  const [insightsUnsupported, setInsightsUnsupported] = useState(false);

  const effectiveServerId =
    targetServerId && servers[targetServerId]
      ? targetServerId
      : selectedServerId || serverOrder[0] || '';

  // Sync default project_dir when drawer opens
  useEffect(() => {
    if (!memoryInsightsOpen) return;
    const sid = selectedServerId || serverOrder[0] || '';
    setTargetServerId(sid);
    const activeSess = servers[sid]?.state?.sessions.find(
      (s) => s.name === activeSessionName,
    );
    const defaultDir =
      activeSess?.repo_root || activeSess?.dir || servers[sid]?.state?.server.home || '';
    if (defaultDir) {
      setBriefProjectDir((prev) => prev || defaultDir);
    }
  }, [memoryInsightsOpen, selectedServerId, serverOrder, servers, activeSessionName]);

  const loadMemoryList = useCallback(
    async (sid: string, q: string, type: string) => {
      if (!sid) return;
      setMemoryLoading(true);
      setMemoryError(null);
      setMemoryUnsupported(false);
      try {
        const res = await fetchMemory(sid, {
          q: q.trim() || undefined,
          type: type || undefined,
        });
        setMemoryData(res);
        setSelectedMemory((prev) => {
          if (prev && res.items.some((i) => i.name === prev.name)) {
            return res.items.find((i) => i.name === prev.name) || prev;
          }
          return res.items[0] || null;
        });
      } catch (err) {
        if (isNotFoundError(err)) {
          setMemoryUnsupported(true);
        }
        setMemoryError(err instanceof Error ? err.message : String(err));
        setMemoryData(null);
      } finally {
        setMemoryLoading(false);
      }
    },
    [fetchMemory],
  );

  const loadInsights = useCallback(
    async (sid: string) => {
      if (!sid) return;
      setInsightsLoading(true);
      setInsightsError(null);
      setInsightsUnsupported(false);
      try {
        const res = await fetchInsights(sid);
        setInsightsData(res);
      } catch (err) {
        if (isNotFoundError(err)) {
          setInsightsUnsupported(true);
        }
        setInsightsError(err instanceof Error ? err.message : String(err));
        setInsightsData(null);
      } finally {
        setInsightsLoading(false);
      }
    },
    [fetchInsights],
  );

  // Load active tab data when drawer opens or server/filter changes
  useEffect(() => {
    if (!memoryInsightsOpen || !effectiveServerId) return;
    if (memoryInsightsTab === 'memory') {
      void loadMemoryList(effectiveServerId, queryText, typeFilter);
    } else {
      void loadInsights(effectiveServerId);
    }
  }, [
    memoryInsightsOpen,
    memoryInsightsTab,
    effectiveServerId,
    queryText,
    typeFilter,
    loadMemoryList,
    loadInsights,
  ]);

  // Load selected memory item body
  useEffect(() => {
    if (!memoryInsightsOpen || !selectedMemory || !effectiveServerId) {
      setSelectedBody('');
      setLoadingBody(false);
      return;
    }
    const inlineBody = selectedMemory.content || selectedMemory.body;
    if (inlineBody) {
      setSelectedBody(inlineBody);
      setLoadingBody(false);
      return;
    }
    const fallbackBody = buildMemoryFallbackBody(selectedMemory);
    const client = getDaemonClient(effectiveServerId);
    if (!client || (!selectedMemory.file && !isAbsoluteFilePath(selectedMemory.path))) {
      setSelectedBody(fallbackBody);
      setLoadingBody(false);
      return;
    }
    let cancelled = false;
    setLoadingBody(true);

    const loadBody = async (): Promise<string> => {
      if (selectedMemory.file) {
        try {
          const itemResp = await client.getMemoryItem(selectedMemory.file);
          const resolved =
            itemResp.content ||
            itemResp.body ||
            itemResp.item?.content ||
            itemResp.item?.body;
          if (resolved) return resolved;
        } catch (err) {
          if (isNotFoundError(err) && isAbsoluteFilePath(selectedMemory.path)) {
            try {
              const fileResp = await client.getFileContent(selectedMemory.path);
              if (fileResp.content) return fileResp.content;
            } catch {
              return fallbackBody;
            }
          }
          return fallbackBody;
        }
      } else if (isAbsoluteFilePath(selectedMemory.path)) {
        try {
          const fileResp = await client.getFileContent(selectedMemory.path);
          if (fileResp.content) return fileResp.content;
        } catch {
          return fallbackBody;
        }
      }
      return fallbackBody;
    };

    void loadBody()
      .then((content) => {
        if (!cancelled) setSelectedBody(content);
      })
      .catch(() => {
        if (!cancelled) setSelectedBody(fallbackBody);
      })
      .finally(() => {
        if (!cancelled) setLoadingBody(false);
      });
    return () => {
      cancelled = true;
    };
  }, [memoryInsightsOpen, selectedMemory, effectiveServerId]);

  // Handle Escape key to close drawer
  useEffect(() => {
    if (!memoryInsightsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMemoryInsightsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [memoryInsightsOpen, setMemoryInsightsOpen]);

  const handleJumpToMemory = useCallback(
    async (targetName: string) => {
      const currentMatch = memoryData?.items.find((m) => matchesMemoryTarget(m, targetName));
      if (currentMatch) {
        setSelectedMemory(currentMatch);
        return;
      }
      // Reset filters and reload full list to locate the linked memory
      setQueryText('');
      setTypeFilter('');
      if (!effectiveServerId) return;
      try {
        const fresh = await fetchMemory(effectiveServerId);
        setMemoryData(fresh);
        const found = fresh.items.find((m) => matchesMemoryTarget(m, targetName));
        if (found) {
          setSelectedMemory(found);
        }
      } catch {
        // ignore jump lookup failure
      }
    },
    [memoryData, effectiveServerId, fetchMemory],
  );

  const handlePreviewBrief = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveServerId || !briefProjectDir.trim()) return;
    setBriefLoading(true);
    setBriefError(null);
    try {
      const res = await fetchMemoryBrief(effectiveServerId, {
        project_dir: briefProjectDir.trim(),
        prompt: briefPrompt.trim() || undefined,
        top_k: 4,
      });
      setBriefResult(res);
    } catch (err) {
      setBriefError(
        isNotFoundError(err)
          ? t('memory.briefUnsupported')
          : err instanceof Error
            ? err.message
            : String(err),
      );
      setBriefResult(null);
    } finally {
      setBriefLoading(false);
    }
  };

  const healthMetrics = useMemo(() => {
    const h = memoryData?.health;
    if (!h) return null;
    const orphans = countHealthMetric(h.orphans);
    const broken = countHealthMetric(h.broken_links);
    const duplicates = countHealthMetric(h.duplicates);
    return {
      total: h.total ?? 0,
      indexed: h.indexed ?? 0,
      orphans,
      broken,
      duplicates,
      hasWarnings: orphans > 0 || broken > 0 || duplicates > 0,
    };
  }, [memoryData]);

  if (!memoryInsightsOpen) return null;

  const projectStats = normalizeProjectStats(insightsData?.activity?.top_projects);
  const maxProjectCount = Math.max(1, ...projectStats.map((p) => p.count));
  const hourStats = normalizeHourStats(insightsData?.activity?.peak_hours);
  const maxHourCount = Math.max(1, ...hourStats.map((h) => h.count));
  const correctionStats = normalizeCategoryStats(
    insightsData?.profile?.top_correction_categories,
  );
  const maxCorrCount = Math.max(1, ...correctionStats.map((c) => c.count));

  return (
    <div
      className="drawer-backdrop memory-insights-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('memory.drawerAria')}
      onClick={() => setMemoryInsightsOpen(false)}
    >
      <div className="memory-insights-drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div className="sidebar-title" style={{ fontSize: 15 }}>
              <Brain size={17} style={{ color: 'var(--purple)' }} />
              <span>{t('memory.title')}</span>
            </div>

            <div className="view-tabs" role="tablist" aria-label={t('memory.tabsAria')}>
              <button
                type="button"
                role="tab"
                aria-selected={memoryInsightsTab === 'memory'}
                className={memoryInsightsTab === 'memory' ? 'active' : ''}
                onClick={() => setMemoryInsightsTab('memory')}
              >
                <BookOpen size={13} />
                <span>{t('memory.tabMemory')}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={memoryInsightsTab === 'insights'}
                className={memoryInsightsTab === 'insights' ? 'active' : ''}
                onClick={() => setMemoryInsightsTab('insights')}
              >
                <BarChart3 size={13} />
                <span>{t('memory.tabInsights')}</span>
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {serverOrder.length > 1 && (
              <select
                className="input"
                aria-label={t('memory.serverSelectAria')}
                style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
                value={effectiveServerId}
                onChange={(e) => setTargetServerId(e.target.value)}
              >
                {serverOrder.map((sid) => (
                  <option key={sid} value={sid}>
                    {servers[sid]?.profile.name || sid}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              className="btn btn-sm btn-ghost"
              title={t('memory.refreshTitle')}
              aria-label={t('memory.refreshAria')}
              onClick={() => {
                if (memoryInsightsTab === 'memory') {
                  void loadMemoryList(effectiveServerId, queryText, typeFilter);
                } else {
                  void loadInsights(effectiveServerId);
                }
              }}
            >
              <RefreshCw size={13} />
            </button>

            <button
              type="button"
              className="btn btn-sm btn-ghost"
              aria-label={t('memory.closeAria')}
              onClick={() => setMemoryInsightsOpen(false)}
            >
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="drawer-body">
          {memoryInsightsTab === 'memory' ? (
            <div className="memory-tab-container">
              {memoryUnsupported ? (
                <div className="fallback-card" role="status">
                  <AlertTriangle size={20} style={{ color: 'var(--amber)' }} />
                  <div>
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>
                      {t('memory.unsupportedTitle')}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {t('memory.unsupportedDesc')}
                    </div>
                    <div style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => {
                          void enterDemoMode()
                            .then(() => {
                              setTargetServerId('demo-syd');
                            })
                            .catch(() => {});
                        }}
                      >
                        <Sparkles size={12} />
                        <span>{t('memory.switchDemoBtn')}</span>
                      </button>
                    </div>
                  </div>
                </div>
              ) : memoryError ? (
                <div className="fallback-card" role="alert">
                  <AlertTriangle size={18} style={{ color: 'var(--red)' }} />
                  <div>{t('memory.loadFailed', { error: memoryError })}</div>
                </div>
              ) : (
                <>
                  {/* Health Summary Cards */}
                  {healthMetrics && (
                    <section className="memory-health-bar" aria-label={t('memory.healthAria')}>
                      <div className="health-stat-card">
                        <span className="health-label">{t('memory.healthTotal')}</span>
                        <strong className="health-value mono">{healthMetrics.total}</strong>
                      </div>
                      <div className="health-stat-card">
                        <span className="health-label">{t('memory.healthIndexed')}</span>
                        <strong className="health-value mono" style={{ color: 'var(--green)' }}>
                          {healthMetrics.indexed}
                        </strong>
                      </div>
                      <div
                        className={`health-stat-card ${healthMetrics.orphans > 0 ? 'warn' : ''}`}
                      >
                        <span className="health-label">{t('memory.healthOrphans')}</span>
                        <strong className="health-value mono">{healthMetrics.orphans}</strong>
                      </div>
                      <div
                        className={`health-stat-card ${healthMetrics.broken > 0 ? 'danger' : ''}`}
                      >
                        <span className="health-label">{t('memory.healthBroken')}</span>
                        <strong className="health-value mono">{healthMetrics.broken}</strong>
                      </div>
                      <div
                        className={`health-stat-card ${healthMetrics.duplicates > 0 ? 'warn' : ''}`}
                      >
                        <span className="health-label">{t('memory.healthDuplicates')}</span>
                        <strong className="health-value mono">{healthMetrics.duplicates}</strong>
                      </div>
                    </section>
                  )}

                  {healthMetrics?.hasWarnings && (
                    <div className="memory-health-alert">
                      <AlertTriangle size={13} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                      <span>
                        {t('memory.healthWarning', {
                          orphans: healthMetrics.orphans,
                          broken: healthMetrics.broken,
                          duplicates: healthMetrics.duplicates,
                        })}
                      </span>
                    </div>
                  )}

                  {/* Search & Type Filter */}
                  <div className="memory-filter-bar">
                    <div className="memory-search-input-wrap">
                      <Search size={13} style={{ color: 'var(--text-muted)' }} />
                      <input
                        className="input"
                        style={{ border: 'none', background: 'transparent', padding: '5px 0' }}
                        aria-label={t('memory.searchAria')}
                        placeholder={t('memory.searchPlaceholder')}
                        value={queryText}
                        onChange={(e) => setQueryText(e.target.value)}
                      />
                    </div>
                    <div className="memory-type-chips" role="group" aria-label={t('memory.typeFilterAria')}>
                      {MEMORY_TYPES.map((mt) => (
                        <button
                          key={mt.id || 'all'}
                          type="button"
                          className={`btn btn-sm ${typeFilter === mt.id ? 'btn-primary' : ''}`}
                          onClick={() => setTypeFilter(mt.id)}
                        >
                          {mt.id === '' ? t('common.all') : mt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Master-Detail Memory List & Reader */}
                  <div className="memory-split-grid">
                    <div className="memory-list-pane" aria-label={t('memory.listAria')}>
                      {memoryLoading ? (
                        <div style={{ padding: 16, color: 'var(--text-muted)' }}>
                          {t('memory.searching')}
                        </div>
                      ) : (memoryData?.items.length ?? 0) === 0 ? (
                        <div style={{ padding: 16, color: 'var(--text-muted)' }}>
                          {t('memory.emptyList')}
                        </div>
                      ) : (
                        memoryData!.items.map((item) => {
                          const isSelected = selectedMemory?.name === item.name;
                          return (
                            <button
                              key={item.name}
                              type="button"
                              className={`memory-item-card ${isSelected ? 'active' : ''}`}
                              onClick={() => setSelectedMemory(item)}
                            >
                              <div className="sidebar-title-row">
                                <span style={{ fontWeight: 600, fontSize: 13 }}>
                                  {item.title}
                                </span>
                                <span className="tag">{item.type}</span>
                              </div>
                              <div className="memory-item-desc">{item.description}</div>
                              <div className="session-meta-row">
                                {(item.tags ?? []).slice(0, 4).map((tag) => (
                                  <span key={tag} className="tag mono">
                                    #{tag}
                                  </span>
                                ))}
                                {queryText.trim().length > 0 &&
                                  item.score !== undefined &&
                                  item.score !== null &&
                                  Number.isFinite(Number(item.score)) &&
                                  Number(item.score) > 0 && (
                                    <span className="tag ok mono" data-testid="memory-score-badge">
                                      {t('memory.scoreTag', { score: Number(item.score).toFixed(2) })}
                                    </span>
                                  )}
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div>

                    <div className="memory-detail-pane" aria-label={t('memory.detailAria')}>
                      {selectedMemory ? (
                        <>
                          <div className="sidebar-title-row">
                            <h3 style={{ margin: 0, fontSize: 15 }}>{selectedMemory.title}</h3>
                            <span className="tag">{selectedMemory.type}</span>
                          </div>
                          <div
                            className="mono"
                            style={{ fontSize: 11, color: 'var(--text-muted)' }}
                          >
                            {selectedMemory.file} · {t('memory.updatedAt', { time: selectedMemory.updated_at })}
                          </div>

                          {(selectedMemory.related?.length ?? 0) > 0 && (
                            <div className="memory-related-row">
                              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                {t('memory.relatedLabel')}
                              </span>
                              {(selectedMemory.related ?? []).map((rel) => (
                                <button
                                  key={rel}
                                  type="button"
                                  className="wiki-link-chip"
                                  onClick={() => void handleJumpToMemory(rel)}
                                >
                                  <Link2 size={11} />
                                  <span>[[{rel}]]</span>
                                </button>
                              ))}
                            </div>
                          )}

                          <div className="memory-content-body">
                            {loadingBody ? (
                              <span style={{ color: 'var(--text-muted)' }}>
                                {t('memory.loadingContent')}
                              </span>
                            ) : (
                              renderContentWithWikiLinks(selectedBody, (name) => {
                                void handleJumpToMemory(name);
                              })
                            )}
                          </div>
                        </>
                      ) : (
                        <div style={{ color: 'var(--text-muted)', padding: 16 }}>
                          {t('memory.selectHint')}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* ProjectMemoryBrief Preview */}
                  <section className="memory-brief-box" aria-label={t('memory.briefAria')}>
                    <div className="inspector-heading">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <FileSearch size={13} style={{ color: 'var(--accent)' }} />
                        <span>{t('memory.briefTitle')}</span>
                      </span>
                    </div>

                    <form
                      className="memory-brief-form"
                      onSubmit={(e) => void handlePreviewBrief(e)}
                    >
                      <input
                        className="input mono"
                        aria-label={t('memory.briefProjectDirAria')}
                        placeholder="/home/dev/github/claudesec"
                        value={briefProjectDir}
                        onChange={(e) => setBriefProjectDir(e.target.value)}
                      />
                      <input
                        className="input"
                        aria-label={t('memory.briefPromptAria')}
                        placeholder={t('memory.briefPromptPlaceholder')}
                        value={briefPrompt}
                        onChange={(e) => setBriefPrompt(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="btn btn-primary btn-sm"
                        disabled={briefLoading || !briefProjectDir.trim()}
                      >
                        {briefLoading ? t('memory.briefLoading') : t('memory.briefPreviewBtn')}
                      </button>
                    </form>

                    {briefError && (
                      <div style={{ fontSize: 12, color: 'var(--amber)' }}>{briefError}</div>
                    )}

                    {briefResult && (
                      <div className="memory-brief-result">
                        <div className="session-meta-row" style={{ marginBottom: 6 }}>
                          <span>{t('memory.briefRecalled', { count: briefResult.items.length })}</span>
                          {briefResult.items.map((m) => (
                            <button
                              key={m.name}
                              type="button"
                              className="wiki-link-chip"
                              onClick={() => void handleJumpToMemory(m.name)}
                            >
                              {m.title}
                              {m.score !== undefined ? ` (${m.score})` : ''}
                            </button>
                          ))}
                        </div>
                        <pre className="memory-brief-pre">{briefResult.markdown_brief}</pre>
                      </div>
                    )}
                  </section>
                </>
              )}
            </div>
          ) : (
            /* Insights Tab */
            <div className="insights-tab-container">
              {insightsUnsupported ? (
                <div className="fallback-card" role="status">
                  <AlertTriangle size={20} style={{ color: 'var(--amber)' }} />
                  <div>
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>
                      {t('insights.unsupportedTitle')}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {t('insights.unsupportedDesc')}
                    </div>
                  </div>
                </div>
              ) : insightsError ? (
                <div className="fallback-card" role="alert">
                  <AlertTriangle size={18} style={{ color: 'var(--red)' }} />
                  <div>{t('insights.loadFailed', { error: insightsError })}</div>
                </div>
              ) : insightsLoading || !insightsData ? (
                <div style={{ padding: 20, color: 'var(--text-muted)' }}>
                  {t('insights.loading')}
                </div>
              ) : (
                <>
                  {/* Attention Leverage KPI Cards */}
                  <section className="insights-kpi-grid" aria-label={t('insights.kpiGridAria')}>
                    <div className="kpi-card accent">
                      <span className="kpi-label">{t('insights.kpiLeverage')}</span>
                      <strong className="kpi-value mono">
                        {(Number(insightsData.activity?.attention_leverage) || 0).toFixed(1)}x
                      </strong>
                      <span className="kpi-sub">{t('insights.kpiLeverageSub')}</span>
                    </div>

                    <div className="kpi-card ok">
                      <span className="kpi-label">{t('insights.kpiAutonomous')}</span>
                      <strong className="kpi-value mono">
                        {formatRatioPct(insightsData.activity?.autonomous_ratio)}
                      </strong>
                      <span className="kpi-sub">
                        {t('insights.kpiTotalTasks', {
                          count: insightsData.activity?.total_tasks ?? 0,
                        })}
                      </span>
                    </div>

                    <div className="kpi-card purple">
                      <span className="kpi-label">{t('insights.kpiAdopt')}</span>
                      <strong className="kpi-value mono">
                        {formatRatioPct(insightsData.profile?.recommend_adopt_rate)}
                      </strong>
                      <span className="kpi-sub">
                        {t('insights.kpiAutoDecide', {
                          pct: formatRatioPct(insightsData.profile?.auto_decide_rate),
                        })}
                      </span>
                    </div>

                    <div className="kpi-card">
                      <span className="kpi-label">{t('insights.kpiAvgChars')}</span>
                      <strong className="kpi-value mono">
                        {t('insights.kpiCharsValue', {
                          count: Math.round(Number(insightsData.profile?.avg_prompt_chars) || 0),
                        })}
                      </strong>
                      <span className="kpi-sub">
                        {insightsData.profile?.brevity_level || 'concise'}
                      </span>
                    </div>
                  </section>

                  {/* Preferred Style & Anti-Patterns */}
                  <section className="insights-guide-grid" aria-label={t('insights.guideGridAria')}>
                    <div className="guide-card preferred">
                      <div className="guide-card-title">
                        <ThumbsUp size={14} style={{ color: 'var(--green)' }} />
                        <span>{t('insights.preferredTitle')}</span>
                      </div>
                      <ul className="guide-list">
                        {(insightsData.profile?.preferred_style ?? []).map((item, idx) => (
                          <li key={idx}>
                            <CheckCircle2
                              size={13}
                              style={{ color: 'var(--green)', flexShrink: 0, marginTop: 2 }}
                            />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className="guide-card anti">
                      <div className="guide-card-title">
                        <ShieldAlert size={14} style={{ color: 'var(--red)' }} />
                        <span>{t('insights.antiPatternsTitle')}</span>
                      </div>
                      <ul className="guide-list">
                        {(insightsData.profile?.anti_patterns ?? []).map((item, idx) => (
                          <li key={idx}>
                            <AlertTriangle
                              size={13}
                              style={{ color: 'var(--red)', flexShrink: 0, marginTop: 2 }}
                            />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </section>

                  {/* Code-switching terms & recommendations */}
                  {(insightsData.profile?.code_switching_terms?.length ?? 0) > 0 && (
                    <div className="insights-terms-row">
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        {t('insights.termsLabel')}
                      </span>
                      {(insightsData.profile?.code_switching_terms ?? []).map((term) => (
                        <span key={term} className="tag mono">
                          {term}
                        </span>
                      ))}
                      <span className="tag">
                        {t('insights.discussRatio', {
                          pct: formatRatioPct(insightsData.activity?.discuss_ratio),
                        })}
                      </span>
                    </div>
                  )}

                  {/* Charts Grid: Top Projects, Peak Hours, Correction Categories */}
                  <section className="insights-charts-grid" aria-label={t('insights.chartsGridAria')}>
                    {/* Top Projects */}
                    <div className="chart-card">
                      <div className="inspector-heading">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <FolderGit2 size={13} style={{ color: 'var(--accent)' }} />
                          <span>{t('insights.topProjectsTitle')}</span>
                        </span>
                      </div>
                      <div className="hbar-list">
                        {projectStats.map((p) => (
                          <div key={p.project} className="hbar-row">
                            <div className="hbar-meta">
                              <span className="mono">{p.project}</span>
                              <span className="mono" style={{ color: 'var(--text-secondary)' }}>
                                {p.count}
                                {p.pct !== undefined ? ` (${p.pct}%)` : ''}
                              </span>
                            </div>
                            <div className="progress-track">
                              <div
                                className="progress-fill"
                                style={{ width: `${(p.count / maxProjectCount) * 100}%` }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Peak Hours Bar Chart */}
                    <div className="chart-card">
                      <div className="inspector-heading">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <Clock size={13} style={{ color: 'var(--purple)' }} />
                          <span>{t('insights.peakHoursTitle')}</span>
                        </span>
                      </div>
                      <div className="vbar-chart" aria-label={t('insights.peakHoursChartAria')}>
                        {hourStats.length === 0 ? (
                          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {t('insights.peakHoursEmpty')}
                          </div>
                        ) : (
                          hourStats.map((h) => (
                            <div
                              key={h.hour}
                              className="vbar-col"
                              title={
                                h.hasCount
                                  ? t('insights.peakHourCountTitle', {
                                      hour: h.hour,
                                      count: h.count,
                                    })
                                  : t('insights.peakHourPeakTitle', { hour: h.hour })
                              }
                            >
                              <span className="vbar-count mono">
                                {h.hasCount ? h.count : t('insights.peakLabel')}
                              </span>
                              <div className="vbar-track">
                                <div
                                  className="vbar-fill"
                                  style={{
                                    height: h.hasCount
                                      ? `${Math.max(12, (h.count / maxHourCount) * 100)}%`
                                      : '75%',
                                  }}
                                />
                              </div>
                              <span className="vbar-label mono">{h.hour}</span>
                            </div>
                          ))
                        )}
                      </div>
                    </div>

                    {/* Correction Categories */}
                    <div className="chart-card">
                      <div className="inspector-heading">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <AlertTriangle size={13} style={{ color: 'var(--amber)' }} />
                          <span>{t('insights.correctionTitle')}</span>
                        </span>
                      </div>
                      <div className="hbar-list">
                        {correctionStats.map((c) => (
                          <div key={c.category} className="hbar-row">
                            <div className="hbar-meta">
                              <span>{c.category}</span>
                              <span className="mono" style={{ color: 'var(--text-secondary)' }}>
                                {c.count}
                                {c.pct !== undefined ? ` (${c.pct}%)` : ''}
                              </span>
                            </div>
                            <div className="progress-track">
                              <div
                                className="progress-fill"
                                style={{
                                  width: `${(c.count / maxCorrCount) * 100}%`,
                                  background: 'var(--amber)',
                                }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </section>

                  {/* Actionable Recommendations */}
                  {(insightsData.recommendations?.length ?? 0) > 0 && (
                    <section className="chart-card" aria-label={t('insights.recommendationsAria')}>
                      <div className="inspector-heading">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <Sparkles size={13} style={{ color: 'var(--green)' }} />
                          <span>{t('insights.recommendationsTitle')}</span>
                        </span>
                      </div>
                      <ul className="guide-list">
                        {(insightsData.recommendations ?? []).map((rec, idx) => (
                          <li key={idx}>
                            <Sparkles
                              size={12}
                              style={{ color: 'var(--accent)', flexShrink: 0, marginTop: 3 }}
                            />
                            <span>{rec}</span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
