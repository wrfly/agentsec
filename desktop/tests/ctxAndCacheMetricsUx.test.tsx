import fs from 'node:fs';
import path from 'node:path';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import {
  computeQuotaRemainingPct,
  formatExactPct,
  formatMetricPct,
  formatTokenCount,
  getCacheHitSeverity,
  getContextSeverity,
  getQuotaRemainingSeverity,
} from '../src/utils/metrics';

const THEME_CSS = fs.readFileSync(
  path.resolve(__dirname, '../src/styles/theme.css'),
  'utf-8',
);

describe('Context & Cache Hit Rate formatting helpers', () => {
  it('formats token counts, percentages, and severity tiers accurately', () => {
    expect(formatTokenCount(0)).toBe('0');
    expect(formatTokenCount(850)).toBe('850');
    expect(formatTokenCount(14_200)).toBe('14.2K');
    expect(formatTokenCount(200_000)).toBe('200K');
    expect(formatTokenCount(1_000_000)).toBe('1M');
    expect(formatTokenCount(1_250_000)).toBe('1.25M');
    expect(formatTokenCount(12_400_000)).toBe('12.4M');

    expect(formatMetricPct(0.4)).toBe('0.4%');
    expect(formatMetricPct(28.4)).toBe('28%');
    expect(formatMetricPct(91.6)).toBe('92%');

    expect(getContextSeverity(0)).toBe('normal');
    expect(getContextSeverity(74.9)).toBe('normal');
    expect(getContextSeverity(75)).toBe('warn');
    expect(getContextSeverity(89.9)).toBe('warn');
    expect(getContextSeverity(90)).toBe('danger');
    expect(getContextSeverity(98)).toBe('danger');

    expect(getCacheHitSeverity(90)).toBe('good');
    expect(getCacheHitSeverity(80)).toBe('good');
    expect(getCacheHitSeverity(79.9)).toBe('warn');
    expect(getCacheHitSeverity(50)).toBe('warn');
    expect(getCacheHitSeverity(49.9)).toBe('low');

    // Quota used% -> remaining% conversion & three-tier battery severity
    expect(computeQuotaRemainingPct(2.6)).toBe(97.4);
    expect(computeQuotaRemainingPct(1.4)).toBe(98.6);
    expect(computeQuotaRemainingPct(0)).toBe(100);
    expect(computeQuotaRemainingPct(100)).toBe(0);
    expect(computeQuotaRemainingPct(-5)).toBe(100);
    expect(computeQuotaRemainingPct(120)).toBe(0);
    expect(computeQuotaRemainingPct(null)).toBeNull();
    expect(computeQuotaRemainingPct(undefined)).toBeNull();
    expect(computeQuotaRemainingPct(Number.NaN)).toBeNull();
    expect(computeQuotaRemainingPct(Number.POSITIVE_INFINITY)).toBeNull();

    expect(formatExactPct(97.4)).toBe('97.4%');
    expect(formatExactPct(68.0)).toBe('68%');
    expect(formatExactPct(2.6)).toBe('2.6%');
    expect(formatExactPct(-5)).toBe('0%');
    expect(formatExactPct(150)).toBe('100%');
    expect(formatExactPct(Number.NaN)).toBe('0%');
    expect(formatExactPct(Number.POSITIVE_INFINITY)).toBe('0%');

    expect(getQuotaRemainingSeverity(97.4)).toBe('good');
    expect(getQuotaRemainingSeverity(30.1)).toBe('good');
    expect(getQuotaRemainingSeverity(30)).toBe('warn');
    expect(getQuotaRemainingSeverity(15)).toBe('warn');
    expect(getQuotaRemainingSeverity(14.9)).toBe('low');
    expect(getQuotaRemainingSeverity(0)).toBe('low');
  });
});

describe('Desktop Context & Cache Hit Rate UI', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    useReviewStore.getState().resetAll();
    delete window.desktopBridge;
    useWorkbenchStore.setState({
      settingsModalOpen: false,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      memoryInsightsOpen: false,
      simModalOpen: false,
      addServerModalOpen: false,
      terminalMode: 'closed',
      themePreference: 'dark',
      theme: 'dark',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete window.desktopBridge;
  });

  function seedLiveState(opts: {
    sessionName?: string;
    contextPct?: number | null;
    contextTokens?: number | null;
    contextWindow?: number | null;
    sessionCacheHit?: number | null;
    todayCacheHit?: number | null;
    tokensToday?: number | null;
    agy5hUsedPct?: number;
    agy5hResetAt?: string;
    agy7dUsedPct?: number;
    agy7dResetAt?: string;
  }) {
    const activeName = opts.sessionName ?? 'secretary';
    useWorkbenchStore.setState({
      mode: 'live',
      serverOrder: ['local'],
      activeServerId: 'local',
      selectedServerId: 'local',
      activeSessionName: activeName,
      navStack: [{ serverId: 'local', sessionName: activeName }],
      servers: {
        local: {
          profile: {
            id: 'local',
            name: 'Local Daemon',
            kind: 'local',
            url: 'http://127.0.0.1:17830',
            color: '#22c55e',
          },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: 'local',
              hostname: 'devbox',
              platform: 'linux',
              version: 'v1',
              home: '/home/dev',
            },
            sessions: [
              {
                name: 'secretary',
                role: 'secretary',
                engine: 'agy',
                model: 'gemini-4-neon-high',
                status: 'idle',
                dir: '/repo',
                context_pct: opts.contextPct ?? null,
                context_tokens: opts.contextTokens ?? null,
                context_window: opts.contextWindow ?? null,
                cache_hit_rate: opts.sessionCacheHit ?? null,
                tokens_total:
                  opts.sessionCacheHit != null ? 1_200_000 : null,
                token_breakdown:
                  opts.sessionCacheHit != null
                    ? {
                        input_tokens: 90_000,
                        cache_creation_tokens: 10_000,
                        cache_read_tokens: 1_050_000,
                        output_tokens: 50_000,
                      }
                    : null,
              },
            ],
            decisions: [],
            todos: [],
            reminders: [],
            cost: {
              today_usd: 6.42,
              daily_budget_usd: 20,
              tokens_today: opts.tokensToday ?? null,
              cache_hit_rate: opts.todayCacheHit ?? null,
              token_breakdown_today:
                opts.todayCacheHit != null
                  ? {
                      input_tokens: 200_000,
                      cache_creation_tokens: 50_000,
                      cache_read_tokens: 2_250_000,
                      output_tokens: 100_000,
                    }
                  : null,
              agy_5h_used_pct: opts.agy5hUsedPct ?? 32,
              agy_5h_reset_at: opts.agy5hResetAt,
              agy_7d_used_pct: opts.agy7dUsedPct ?? 18,
              agy_7d_reset_at: opts.agy7dResetAt,
            },
            updated_at: '2026-12-24T12:00:00Z',
          },
        },
      },
    });
  }

  it('keeps session ctx/cache solely in topbar, folds today cache into $ tooltip, and renders remaining % quota battery bars across all 4 locales', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    seedLiveState({
      contextPct: 28.4,
      contextTokens: 284_000,
      contextWindow: 1_000_000,
      sessionCacheHit: 91.5,
      todayCacheHit: 89.4,
      tokensToday: 2_600_000,
      agy5hUsedPct: 2.6,
      agy5hResetAt: '3h 19m',
      agy7dUsedPct: 1.4,
      agy7dResetAt: '6d 12h',
    });

    // Topbar is the sole display slot for per-session ctx % and cache hit %
    const topCtx = await screen.findByTestId('topbar-ctx-badge');
    expect(topCtx).toHaveTextContent('ctx 28%');
    expect(topCtx).toHaveAttribute('data-severity', 'normal');
    expect(topCtx.getAttribute('title')).toContain('284K / 1M (28.4%)');

    const topCache = screen.getByTestId('topbar-cache-badge');
    expect(topCache).toHaveTextContent('命中率 92%');
    expect(topCache).toHaveAttribute('data-severity', 'good');
    expect(topCache.getAttribute('title')).toContain('91.5%');
    expect(topCache.getAttribute('title')).toContain('1.05M');

    // Bottom status bar must NOT duplicate session ctx/cache or show persistent today-cache badge
    expect(screen.queryByTestId('statusbar-session-metrics')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-ctx-metric')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-session-cache-metric')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-today-cache')).not.toBeInTheDocument();

    // $ spend item retains today's tokens and today's global cache hit rate in its hover tooltip
    const spendEl = screen.getByTestId('statusbar-cost-spend');
    expect(spendEl).toHaveTextContent('6.42/20');
    expect(spendEl.getAttribute('title')).toContain('$6.42 / $20');
    expect(spendEl.getAttribute('title')).toContain('2.6M tok');
    expect(spendEl.getAttribute('title')).toContain('今日缓存命中率 89.4%');
    expect(spendEl.getAttribute('title')).toContain('2.25M');

    // 5h & 7d quotas display remaining % (100 - used) with mini battery progress bars
    const q5h = screen.getByTestId('statusbar-quota-5h');
    expect(q5h).toHaveTextContent('5h');
    expect(screen.getByTestId('statusbar-quota-5h-pct')).toHaveTextContent('97%');
    expect(q5h).toHaveAttribute('data-severity', 'good');
    expect(q5h).toHaveAttribute('data-remaining-pct', '97');
    expect(screen.getByTestId('statusbar-quota-5h-fill')).toHaveStyle({ width: '97.4%' });
    expect(q5h.getAttribute('title')).toBe('5h 额度剩余 97.4%（已用 2.6%，重置倒计时 3h 19m）');

    const q7d = screen.getByTestId('statusbar-quota-7d');
    expect(q7d).toHaveTextContent('7d');
    expect(screen.getByTestId('statusbar-quota-7d-pct')).toHaveTextContent('99%');
    expect(q7d).toHaveAttribute('data-severity', 'good');
    expect(q7d).toHaveAttribute('data-remaining-pct', '99');
    expect(screen.getByTestId('statusbar-quota-7d-fill')).toHaveStyle({ width: '98.6%' });
    expect(q7d.getAttribute('title')).toBe('7d 额度剩余 98.6%（已用 1.4%，重置倒计时 6d 12h）');

    const inspectorTodayCache = screen.getByTestId('inspector-today-cache');
    expect(inspectorTodayCache).toHaveTextContent('今日缓存命中率');
    expect(inspectorTodayCache).toHaveTextContent('89%');
    expect(inspectorTodayCache).toHaveTextContent('2.6M tok');

    // Verify all 4 locales (en / fr / ru) for topbar badge, $ tooltip, and quota tooltips
    useI18nStore.getState().setLocale('en');
    await waitFor(() => {
      expect(screen.getByTestId('topbar-cache-badge')).toHaveTextContent('Cache 92%');
    });
    expect(screen.getByTestId('statusbar-cost-spend').getAttribute('title')).toContain(
      "Today's cache hit 89.4%",
    );
    expect(screen.getByTestId('statusbar-quota-5h').getAttribute('title')).toBe(
      '5h quota remaining 97.4% (used 2.6%, resets in 3h 19m)',
    );
    expect(screen.getByTestId('inspector-today-cache')).toHaveTextContent("Today's cache hit");

    useI18nStore.getState().setLocale('fr');
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-cost-spend').getAttribute('title')).toContain(
        'Cache du jour 89.4%',
      );
    });
    expect(screen.getByTestId('statusbar-quota-5h').getAttribute('title')).toBe(
      'Quota 5h restant 97.4% (utilisé 2.6%, réinit. dans 3h 19m)',
    );

    useI18nStore.getState().setLocale('ru');
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-cost-spend').getAttribute('title')).toContain(
        'Кэш за сегодня 89.4%',
      );
    });
    expect(screen.getByTestId('statusbar-quota-5h').getAttribute('title')).toBe(
      'Квота 5h: осталось 97.4% (исп. 2.6%, сброс через 3h 19m)',
    );
  });

  it('renders green (>30%), amber (15%-30%), and red (<15%) quota battery tiers and handles missing reset time', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    // Amber (25% remaining = 75% used) & Red (10% remaining = 90% used), no reset time
    seedLiveState({
      agy5hUsedPct: 75,
      agy7dUsedPct: 90,
    });

    const q5h = await screen.findByTestId('statusbar-quota-5h');
    expect(q5h).toHaveAttribute('data-severity', 'warn');
    expect(q5h.className).toContain('quota-warn');
    expect(screen.getByTestId('statusbar-quota-5h-pct')).toHaveTextContent('25%');
    expect(screen.getByTestId('statusbar-quota-5h-fill')).toHaveStyle({ width: '25%' });
    expect(q5h.getAttribute('title')).toBe('5h 额度剩余 25%（已用 75%）');

    const q7d = screen.getByTestId('statusbar-quota-7d');
    expect(q7d).toHaveAttribute('data-severity', 'low');
    expect(q7d.className).toContain('quota-low');
    expect(screen.getByTestId('statusbar-quota-7d-pct')).toHaveTextContent('10%');
    expect(screen.getByTestId('statusbar-quota-7d-fill')).toHaveStyle({ width: '10%' });
    expect(q7d.getAttribute('title')).toBe('7d 额度剩余 10%（已用 90%）');

    // Exact boundary: 30% remaining -> amber (warn), 15% remaining -> amber (warn)
    seedLiveState({
      agy5hUsedPct: 70,
      agy7dUsedPct: 85,
    });
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-quota-5h-pct')).toHaveTextContent('30%');
    });
    expect(screen.getByTestId('statusbar-quota-5h')).toHaveAttribute('data-severity', 'warn');
    expect(screen.getByTestId('statusbar-quota-7d-pct')).toHaveTextContent('15%');
    expect(screen.getByTestId('statusbar-quota-7d')).toHaveAttribute('data-severity', 'warn');

    // Out-of-range used% (<0 or >100) clamps cleanly to 100% remaining (good) / 0% remaining (low)
    seedLiveState({
      agy5hUsedPct: -12,
      agy7dUsedPct: 125,
    });
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-quota-5h-pct')).toHaveTextContent('100%');
    });
    expect(screen.getByTestId('statusbar-quota-5h')).toHaveAttribute('data-severity', 'good');
    expect(screen.getByTestId('statusbar-quota-5h-fill')).toHaveStyle({ width: '100%' });
    expect(screen.getByTestId('statusbar-quota-5h').getAttribute('title')).toBe(
      '5h 额度剩余 100%（已用 0%）',
    );
    expect(screen.getByTestId('statusbar-quota-7d-pct')).toHaveTextContent('0%');
    expect(screen.getByTestId('statusbar-quota-7d')).toHaveAttribute('data-severity', 'low');
    expect(screen.getByTestId('statusbar-quota-7d-fill')).toHaveStyle({ width: '0%' });
    expect(screen.getByTestId('statusbar-quota-7d').getAttribute('title')).toBe(
      '7d 额度剩余 0%（已用 100%）',
    );

    // CSS invariants: mini battery track geometry & theme contrast variables for dark and light modes
    expect(THEME_CSS).toMatch(/\.statusbar-quota-track\s*\{[^}]*width:\s*32px;[^}]*height:\s*5px;[^}]*border-radius:\s*99px;/s);
    expect(THEME_CSS).toMatch(/:root,\s*\[data-theme='dark'\]\s*\{[^}]*--quota-track-bg:/s);
    expect(THEME_CSS).toMatch(/\[data-theme='light'\]\s*\{[^}]*--quota-track-bg:/s);
    expect(THEME_CSS).toMatch(/\.statusbar-quota-item\.quota-good\s+\.statusbar-quota-fill\s*\{[^}]*background:\s*var\(--green\);/s);
    expect(THEME_CSS).toMatch(/\.statusbar-quota-item\.quota-warn\s+\.statusbar-quota-fill\s*\{[^}]*background:\s*var\(--amber\);/s);
    expect(THEME_CSS).toMatch(/\.statusbar-quota-item\.quota-low\s+\.statusbar-quota-fill\s*\{[^}]*background:\s*var\(--red\);/s);
  });

  it('applies amber (>=75%) and red (>=90%) alert styles for high context usage', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    // >=75% -> warn (orange/amber)
    seedLiveState({
      contextPct: 78.5,
      contextTokens: 157_000,
      contextWindow: 200_000,
      sessionCacheHit: 85.0,
    });

    const topCtxWarn = await screen.findByTestId('topbar-ctx-badge');
    expect(topCtxWarn).toHaveTextContent('ctx 79%');
    expect(topCtxWarn).toHaveAttribute('data-severity', 'warn');
    expect(topCtxWarn.className).toContain('ctx-warn');
    expect(screen.queryByTestId('statusbar-ctx-metric')).not.toBeInTheDocument();

    // >=90% -> danger (red)
    seedLiveState({
      contextPct: 93.2,
      contextTokens: 186_400,
      contextWindow: 200_000,
      sessionCacheHit: 42.0,
    });

    await waitFor(() => {
      expect(screen.getByTestId('topbar-ctx-badge')).toHaveAttribute('data-severity', 'danger');
    });
    const topCtxDanger = screen.getByTestId('topbar-ctx-badge');
    expect(topCtxDanger).toHaveTextContent('ctx 93%');
    expect(topCtxDanger.className).toContain('ctx-danger');
    expect(screen.queryByTestId('statusbar-ctx-metric')).not.toBeInTheDocument();
    expect(screen.getByTestId('topbar-cache-badge')).toHaveAttribute('data-severity', 'low');
  });

  it('hides context and cache hit metrics gracefully when backend returns null', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    seedLiveState({
      contextPct: null,
      contextTokens: null,
      contextWindow: null,
      sessionCacheHit: null,
      todayCacheHit: null,
      tokensToday: null,
    });

    await waitFor(() => {
      expect(screen.queryByTestId('topbar-session-metrics')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('topbar-ctx-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('topbar-cache-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-session-metrics')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-today-cache')).not.toBeInTheDocument();
    expect(screen.queryByTestId('inspector-today-cache')).not.toBeInTheDocument();
    // Cost glance itself still shows USD & 5h/7d quotas
    expect(screen.getByTestId('statusbar-cost-glance')).toHaveTextContent('6.42/20');
  });

  it('handles NaN and Infinity metric values safely without rendering broken badges or bars', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    seedLiveState({
      contextPct: Number.NaN,
      contextTokens: Number.POSITIVE_INFINITY,
      contextWindow: 200_000,
      sessionCacheHit: Number.NaN,
      todayCacheHit: Number.NaN,
      tokensToday: 150_000,
      agy5hUsedPct: Number.NaN,
      agy7dUsedPct: Number.POSITIVE_INFINITY,
    });

    await waitFor(() => {
      expect(screen.queryByTestId('topbar-session-metrics')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('statusbar-session-metrics')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-today-cache')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-quota-5h')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-quota-7d')).not.toBeInTheDocument();
    // Inspector shows today's tokens only (without NaN% cache badge or leading separator)
    const insp = screen.getByTestId('inspector-today-cache');
    expect(insp).toHaveTextContent('今日 Token');
    expect(insp).toHaveTextContent('150K tok');
    expect(insp.textContent).not.toContain('NaN');
    expect(insp.textContent).not.toContain('·');
    expect(screen.queryByTestId('inspector-today-cache-pct')).not.toBeInTheDocument();
  });
});
