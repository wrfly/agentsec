import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import {
  formatMetricPct,
  formatTokenCount,
  getCacheHitSeverity,
  getContextSeverity,
} from '../src/utils/metrics';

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
              agy_5h_used_pct: 32,
              agy_7d_used_pct: 18,
            },
            updated_at: '2026-12-24T12:00:00Z',
          },
        },
      },
    });
  }

  it('displays session context %, cache hit rate, tooltips, and global today cache hit across topbar, statusbar, and inspector', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    seedLiveState({
      contextPct: 28.4,
      contextTokens: 284_000,
      contextWindow: 1_000_000,
      sessionCacheHit: 91.5,
      todayCacheHit: 89.4,
      tokensToday: 2_600_000,
    });

    const topCtx = await screen.findByTestId('topbar-ctx-badge');
    expect(topCtx).toHaveTextContent('ctx 28%');
    expect(topCtx).toHaveAttribute('data-severity', 'normal');
    expect(topCtx.getAttribute('title')).toContain('284K / 1M (28.4%)');

    const topCache = screen.getByTestId('topbar-cache-badge');
    expect(topCache).toHaveTextContent('命中 92%');
    expect(topCache).toHaveAttribute('data-severity', 'good');
    expect(topCache.getAttribute('title')).toContain('91.5%');
    expect(topCache.getAttribute('title')).toContain('1.05M');

    const sbCtx = screen.getByTestId('statusbar-ctx-metric');
    expect(sbCtx).toHaveTextContent('ctx 28%');
    expect(sbCtx).toHaveAttribute('data-severity', 'normal');

    const sbSessionCache = screen.getByTestId('statusbar-session-cache-metric');
    expect(sbSessionCache).toHaveTextContent('命中 92%');

    const sbTodayCache = screen.getByTestId('statusbar-today-cache');
    expect(sbTodayCache).toHaveTextContent('今日命中 89%');
    expect(sbTodayCache.getAttribute('title')).toContain('今日缓存命中');

    const inspectorTodayCache = screen.getByTestId('inspector-today-cache');
    expect(inspectorTodayCache).toHaveTextContent('今日缓存命中');
    expect(inspectorTodayCache).toHaveTextContent('89%');
    expect(inspectorTodayCache).toHaveTextContent('2.6M tok');

    // Switch locale to English -> labels localize cleanly and distinguish session vs today cache hit
    useI18nStore.getState().setLocale('en');
    await waitFor(() => {
      expect(screen.getByTestId('topbar-cache-badge')).toHaveTextContent('Cache 92%');
    });
    expect(screen.getByTestId('statusbar-today-cache')).toHaveTextContent('Today 89%');
    expect(screen.getByTestId('inspector-today-cache')).toHaveTextContent("Today's cache hit");

    // Verify French & Russian also clearly distinguish today's global cache hit
    useI18nStore.getState().setLocale('fr');
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-today-cache')).toHaveTextContent('Auj. 89%');
    });
    useI18nStore.getState().setLocale('ru');
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-today-cache')).toHaveTextContent('Сег. 89%');
    });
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
    expect(screen.getByTestId('statusbar-ctx-metric')).toHaveAttribute('data-severity', 'warn');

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
    expect(screen.getByTestId('statusbar-ctx-metric')).toHaveAttribute('data-severity', 'danger');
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
    });

    await waitFor(() => {
      expect(screen.queryByTestId('topbar-session-metrics')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('statusbar-session-metrics')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-today-cache')).not.toBeInTheDocument();
    // Inspector shows today's tokens only (without NaN% cache badge or leading separator)
    const insp = screen.getByTestId('inspector-today-cache');
    expect(insp).toHaveTextContent('今日 Token');
    expect(insp).toHaveTextContent('150K tok');
    expect(insp.textContent).not.toContain('NaN');
    expect(insp.textContent).not.toContain('·');
    expect(screen.queryByTestId('inspector-today-cache-pct')).not.toBeInTheDocument();
  });
});
