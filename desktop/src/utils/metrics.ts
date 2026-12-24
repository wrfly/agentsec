import type { TokenBreakdown } from '../types/protocol';

export type ContextSeverity = 'normal' | 'warn' | 'danger';
export type CacheHitSeverity = 'good' | 'warn' | 'low';

/** Compact token count formatter aligned with CLI `short_count` / statusline (`116K`, `1.2M`). */
export function formatTokenCount(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '0';
  if (n >= 1_000_000_000) {
    const v = n / 1_000_000_000;
    return `${v < 10 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v)}B`;
  }
  if (n >= 1_000_000) {
    const v = n / 1_000_000;
    return `${v < 10 ? v.toFixed(2).replace(/\.?0+$/, '') : v.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    const v = n / 1_000;
    return `${v < 100 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v)}K`;
  }
  return String(Math.round(n));
}

/** Compact percentage formatter (`0.4%`, `28%`, `92%`). */
export function formatMetricPct(pct: number | null | undefined): string {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '';
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped > 0 && clamped < 1) {
    return `${clamped.toFixed(1)}%`;
  }
  return `${Math.round(clamped)}%`;
}

/** Context usage alert tier: >=90% red (danger), >=75% orange/amber (warn), else normal. */
export function getContextSeverity(pct: number): ContextSeverity {
  if (pct >= 90) return 'danger';
  if (pct >= 75) return 'warn';
  return 'normal';
}

/** Cache hit rate tier: >=80% green (good), >=50% amber (warn), else red (low). */
export function getCacheHitSeverity(pct: number): CacheHitSeverity {
  if (pct >= 80) return 'good';
  if (pct >= 50) return 'warn';
  return 'low';
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

export function buildContextTooltip(
  t: TranslateFn,
  opts: {
    context_pct?: number | null;
    context_tokens?: number | null;
    context_window?: number | null;
  },
): string {
  if (typeof opts.context_pct !== 'number' || !Number.isFinite(opts.context_pct)) {
    return '';
  }
  const pctStr = `${opts.context_pct.toFixed(1).replace(/\.0$/, '')}%`;
  if (
    typeof opts.context_tokens === 'number' &&
    Number.isFinite(opts.context_tokens) &&
    opts.context_tokens > 0 &&
    typeof opts.context_window === 'number' &&
    Number.isFinite(opts.context_window) &&
    opts.context_window > 0
  ) {
    return t('metrics.ctxTooltip', {
      used: formatTokenCount(opts.context_tokens),
      window: formatTokenCount(opts.context_window),
      pct: pctStr,
    });
  }
  return t('metrics.ctxTooltipPctOnly', { pct: pctStr });
}

export function buildCacheHitTooltip(
  t: TranslateFn,
  opts: {
    cache_hit_rate?: number | null;
    tokens_total?: number | null;
    token_breakdown?: TokenBreakdown | null;
  },
): string {
  if (typeof opts.cache_hit_rate !== 'number' || !Number.isFinite(opts.cache_hit_rate)) {
    return '';
  }
  const pctStr = `${opts.cache_hit_rate.toFixed(1).replace(/\.0$/, '')}%`;
  const parts: string[] = [];
  if (opts.token_breakdown) {
    parts.push(
      t('metrics.tokenBreakdown', {
        read: formatTokenCount(opts.token_breakdown.cache_read_tokens),
        input: formatTokenCount(opts.token_breakdown.input_tokens),
        write: formatTokenCount(opts.token_breakdown.cache_creation_tokens),
        output: formatTokenCount(opts.token_breakdown.output_tokens),
      }),
    );
  }
  if (
    typeof opts.tokens_total === 'number' &&
    Number.isFinite(opts.tokens_total) &&
    opts.tokens_total > 0
  ) {
    parts.push(
      t('metrics.tokensTotal', {
        total: formatTokenCount(opts.tokens_total),
      }),
    );
  }
  if (parts.length > 0) {
    return t('metrics.cacheTooltip', {
      pct: pctStr,
      detail: parts.join(' · '),
    });
  }
  return t('metrics.cacheTooltipPctOnly', { pct: pctStr });
}
