import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { useI18nStore } from '../src/i18n';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import {
  formatCronDisplay,
  formatWhenDisplay,
  isValidCronExpression,
  isValidManualWhen,
  parseNaturalReminder,
} from '../src/utils/naturalReminder';
import type { ParseReminderResponse } from '../src/types/protocol';

describe('Cron formatting & validation helpers', () => {
  afterEach(() => {
    useI18nStore.getState().setLocale('zh-CN');
  });

  it('validates 5-field cron expressions including month-end L and weekday names', () => {
    expect(isValidCronExpression('0 9 * * 1-5')).toBe(true);
    expect(isValidCronExpression('0 15 * * 1,3,5')).toBe(true);
    expect(isValidCronExpression('0 9 L * *')).toBe(true);
    expect(isValidCronExpression('*/15 * * * *')).toBe(true);
    expect(isValidCronExpression('0 9 * * MON-FRI')).toBe(true);
    expect(isValidCronExpression('0 10 * * SAT-SUN')).toBe(true);

    expect(isValidCronExpression('')).toBe(false);
    expect(isValidCronExpression('0 9 * *')).toBe(false);
    expect(isValidCronExpression('0 9 * * 1-5 *')).toBe(false);
    expect(isValidCronExpression('60 9 * * *')).toBe(false);
    expect(isValidCronExpression('0 24 * * *')).toBe(false);
    expect(isValidCronExpression('0 9 L-1 * *')).toBe(false);
    expect(isValidCronExpression('0 9 * * 5-2')).toBe(false);
  });

  it('formats common cron schedules cleanly across all 4 built-in locales', () => {
    useI18nStore.getState().setLocale('zh-CN');
    expect(formatCronDisplay('0 9 * * 1-5')).toBe('每个工作日 09:00');
    expect(formatCronDisplay('0 9 L * *')).toBe('每月底 09:00');
    expect(formatCronDisplay('0 15 * * 1,3,5')).toBe('每周一、周三、周五 15:00');
    expect(formatCronDisplay('0 10 5 * *')).toBe('每月 5 号 10:00');
    expect(formatCronDisplay('*/15 * * * *')).toBe('Cron: */15 * * * *');

    useI18nStore.getState().setLocale('en');
    expect(formatCronDisplay('0 9 * * 1-5')).toBe('Weekdays 09:00');
    expect(formatCronDisplay('0 9 L * *')).toBe('Last day of month 09:00');
    expect(formatCronDisplay('0 15 * * 1,3,5')).toBe('Every Mon, Wed, Fri 15:00');

    useI18nStore.getState().setLocale('fr');
    expect(formatCronDisplay('0 9 * * 1-5')).toBe('Jours ouvrés 09:00');
    expect(formatCronDisplay('0 9 L * *')).toBe('Fin de mois 09:00');

    useI18nStore.getState().setLocale('ru');
    expect(formatCronDisplay('0 9 * * 1-5')).toBe('По будням 09:00');
    expect(formatCronDisplay('0 9 L * *')).toBe('В конце месяца 09:00');
  });

  it('validates and formats manual when overrides', () => {
    const now = new Date(2026, 11, 24, 15, 0, 0, 0);
    expect(isValidManualWhen('2026-12-30 09:00')).toBe(true);
    expect(isValidManualWhen('+30m')).toBe(true);
    expect(isValidManualWhen('17:30')).toBe(true);
    expect(isValidManualWhen('2026-02-30 09:00')).toBe(false);
    expect(isValidManualWhen('-30m')).toBe(false);
    expect(formatWhenDisplay('2026-12-25 09:00', now)).toBe('明天 09:00');
  });

  it('defers multi-weekday and weekend expressions to Tier 2 instead of garbling in Tier 1', () => {
    const now = new Date(2026, 11, 24, 15, 0, 0, 0);
    // Multi-weekday / range / weekend must NOT be swallowed by single-weekday Tier 1 regex
    expect(parseNaturalReminder('每周一三五下午3点周例会', { now }).ok).toBe(false);
    expect(parseNaturalReminder('每周一、三、五下午3点周例会', { now }).ok).toBe(false);
    expect(parseNaturalReminder('每周一到周五早上9点看报表', { now }).ok).toBe(false);
    expect(parseNaturalReminder('每周末9点打扫卫生', { now }).ok).toBe(false);

    // Single-weekday & simple weekly still resolve instantaneously in Tier 1
    const single = parseNaturalReminder('每周一 10点开会', { now });
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.every).toBe('7d');
      expect(single.text).toBe('开会');
    }
    const weekly = parseNaturalReminder('每周提醒我写周报', { now });
    expect(weekly.ok).toBe(true);
    if (weekly.ok) {
      expect(weekly.every).toBe('7d');
      expect(weekly.text).toBe('写周报');
    }
  });
});

describe('Two-tier Smart Reminder UX in RightInspector', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh-CN');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('Tier 1 local regex resolves immediately with 0 network parse calls', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('region', { name: '定时任务' })).toBeInTheDocument();
    });

    const parseSpy = vi.spyOn(useWorkbenchStore.getState(), 'parseReminder');
    fireEvent.click(screen.getByRole('button', { name: '新建提醒' }));
    const nlInput = screen.getByLabelText('自然语言提醒');
    fireEvent.change(nlInput, { target: { value: '30分钟后提醒我喝水' } });

    expect(screen.getByTestId('reminder-parse-preview')).toHaveTextContent('30分钟后');
    expect(screen.queryByTestId('reminder-parse-pending')).not.toBeInTheDocument();
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('Tier 2 auto-debounces ~650ms, aborts stale requests on fast typing, renders cron preview & list badge', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('region', { name: '定时任务' })).toBeInTheDocument();
    });

    const signals: AbortSignal[] = [];
    let resolveFirst!: (val: ParseReminderResponse) => void;
    let callCount = 0;

    vi.spyOn(useWorkbenchStore.getState(), 'parseReminder').mockImplementation(
      async (_serverId, req, opts) => {
        callCount += 1;
        if (opts?.signal) signals.push(opts.signal);
        if (callCount === 1) {
          return new Promise<ParseReminderResponse>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return {
          ok: true,
          when: '2026-12-25 09:00',
          every: '',
          cron: '0 9 * * 1-5',
          target: 'secretary',
          text: req.text.includes('报表') ? '看报表' : req.text,
          source: 'llm',
          model: 'gemini-4-hydrogen-low',
        };
      },
    );

    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: '新建提醒' }));
    const nlInput = screen.getByLabelText('自然语言提醒');

    // First complex input (not matched by Tier 1 regex) -> enters pending (not red dead-end!), triggers after 650ms
    fireEvent.change(nlInput, { target: { value: 'next Wednesday 3pm check PR' } });
    expect(screen.getByTestId('reminder-parse-pending')).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(650);
    });
    expect(callCount).toBe(1);
    expect(screen.getByTestId('reminder-parse-loading')).toHaveTextContent('正在智能解析');
    expect(signals[0]?.aborted).toBe(false);

    // User changes input while 1st request is still in-flight -> aborts 1st AbortController!
    fireEvent.change(nlInput, { target: { value: '每个工作日早上9点看报表' } });
    expect(signals[0]?.aborted).toBe(true);

    // Resolving stale 1st request does NOT overwrite UI
    await act(async () => {
      resolveFirst({
        ok: true,
        when: '2026-12-30 09:00',
        every: '',
        cron: '',
        target: 'secretary',
        text: 'STALE',
      });
    });
    expect(screen.queryByText(/STALE/)).not.toBeInTheDocument();

    // Wait 650ms for 2nd debounced parse to fire & resolve
    await act(async () => {
      vi.advanceTimersByTime(650);
    });
    expect(callCount).toBe(2);

    vi.useRealTimers();

    await waitFor(() => {
      expect(screen.getByTestId('reminder-parse-preview')).toHaveTextContent(
        /每个工作日 09:00.*提醒 secretary：看报表/,
      );
    });
    expect(screen.getByText('0 9 * * 1-5')).toBeInTheDocument();
    expect(screen.getByText('智能解析')).toBeInTheDocument();

    // Confirm creation -> cron badge renders in the reminder card list
    fireEvent.click(screen.getByRole('button', { name: '创建提醒' }));
    await waitFor(() => {
      expect(screen.getByText('看报表')).toBeInTheDocument();
    });
    expect(screen.getByText('每个工作日 09:00')).toBeInTheDocument();
  });

  it('triggers immediate smart parse when pressing submit before debounce finishes and supports manual override of when/cron/target', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('region', { name: '定时任务' })).toBeInTheDocument();
    });

    const createSpy = vi.spyOn(useWorkbenchStore.getState(), 'createReminder');

    fireEvent.click(screen.getByRole('button', { name: '新建提醒' }));
    const nlInput = screen.getByLabelText('自然语言提醒');

    // Type month-end expression and immediately click Create before 650ms debounce
    fireEvent.change(nlInput, { target: { value: '每月底提醒续费' } });
    fireEvent.click(screen.getByRole('button', { name: '创建提醒' }));

    // MockAdapter resolves month-end cron -> preview appears
    await waitFor(() => {
      expect(screen.getByTestId('reminder-parse-preview')).toHaveTextContent(/每月底 09:00/);
    });
    expect(screen.getByText('0 9 L * *')).toBeInTheDocument();

    // Open override panel and adjust when, cron, and target manually
    fireEvent.click(screen.getByRole('button', { name: '微调时间/周期/对象' }));
    fireEvent.change(screen.getByLabelText('触发时间微调'), {
      target: { value: '2026-12-31 10:30' },
    });
    fireEvent.change(screen.getByLabelText('Cron 循环微调'), {
      target: { value: '30 10 L * *' },
    });
    fireEvent.change(screen.getByLabelText('目标会话微调'), {
      target: { value: 'as-tmux-core' },
    });

    expect(screen.getByTestId('reminder-parse-preview')).toHaveTextContent(
      /每月底 10:30.*提醒 as-tmux-core：续费/,
    );

    fireEvent.click(screen.getByRole('button', { name: '创建提醒' }));
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          when: '2026-12-31 10:30',
          cron: '30 10 L * *',
          target: 'as-tmux-core',
          text: '续费',
        }),
      );
    });
  });

  it('shows inline conflict error when both every and cron overrides are entered', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('region', { name: '定时任务' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '新建提醒' }));
    fireEvent.change(screen.getByLabelText('自然语言提醒'), {
      target: { value: '30分钟后提醒我喝水' },
    });
    fireEvent.click(screen.getByRole('button', { name: '微调时间/周期/对象' }));
    fireEvent.change(screen.getByLabelText('重复周期微调'), {
      target: { value: '1d' },
    });
    fireEvent.change(screen.getByLabelText('Cron 循环微调'), {
      target: { value: '0 9 * * 1-5' },
    });

    expect(screen.getByText(/不能同时设置/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '创建提醒' })).toBeDisabled();
  });
});
