import type { TokenBreakdown } from '../types/protocol';

export type ContextSeverity = 'normal' | 'warn' | 'danger';
export type CacheHitSeverity = 'good' | 'warn' | 'low';
export type QuotaRemainingSeverity = 'good' | 'warn' | 'low';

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

/**
 * Convert backend `agy_*_used_pct` (0–100 used percentage from `core/daemon.py`)
 * into remaining percentage (0–100, 1-decimal precision) matching `agy` CLI & `agentsec status`.
 */
export function computeQuotaRemainingPct(usedPct: number | null | undefined): number | null {
  if (typeof usedPct !== 'number' || !Number.isFinite(usedPct)) return null;
  const clampedUsed = Math.max(0, Math.min(100, usedPct));
  return Math.round((100 - clampedUsed) * 10) / 10;
}

/** Quota remaining battery tier: >30% green (good), 15%–30% amber (warn), <15% red (low). */
export function getQuotaRemainingSeverity(remainingPct: number): QuotaRemainingSeverity {
  if (remainingPct > 30) return 'good';
  if (remainingPct >= 15) return 'warn';
  return 'low';
}

/** Exact percentage string with at most 1 decimal place (`2.6%`, `97.4%`, `68%`). */
export function formatExactPct(pct: number): string {
  if (!Number.isFinite(pct)) return '0%';
  const clamped = Math.max(0, Math.min(100, pct));
  return `${(Math.round(clamped * 10) / 10).toFixed(1).replace(/\.0$/, '')}%`;
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

export function buildQuotaTooltip(
  t: TranslateFn,
  opts: {
    windowLabel: string;
    usedPct: number;
    resetTime?: string;
  },
): string {
  const remaining = computeQuotaRemainingPct(opts.usedPct);
  if (remaining === null) return '';
  const remainingStr = formatExactPct(remaining);
  const usedStr = formatExactPct(opts.usedPct);
  const reset = opts.resetTime?.trim() ?? '';
  if (reset) {
    return t('metrics.quotaTooltip', {
      window: opts.windowLabel,
      remaining: remainingStr,
      used: usedStr,
      reset,
    });
  }
  return t('metrics.quotaTooltipNoReset', {
    window: opts.windowLabel,
    remaining: remainingStr,
    used: usedStr,
  });
}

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
