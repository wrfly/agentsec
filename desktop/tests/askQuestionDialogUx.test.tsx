import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import { BUILTIN_MESSAGES, useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import {
  getDaemonClient,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { TuiPromptDialog } from '../src/types/protocol';

const REAL_SECRETARY_QUESTION_DIALOG: TuiPromptDialog = {
  kind: 'question',
  title: '#119 定时任务自然语言解析：是否接入轻量模型兜底？',
  command_or_detail: '',
  question_index: 1,
  question_total: 2,
  selected_index: 0,
  is_multi_select: false,
  has_write_in: true,
  write_in_index: 3,
  write_in_active: false,
  can_skip: true,
  can_back: false,
  can_next: true,
  can_review: true,
  options: [
    {
      label:
        '(Recommended) 轻量模型兜底 + 底层补齐 cron 循环（中英文复杂口语、工作日、每周一三五、每月底全覆盖）',
      keys: ['Enter'],
      style: 'primary',
      index: 0,
      selected: true,
      recommended: true,
      is_write_in: false,
    },
    {
      label: '只做轻量模型兜底（仅覆盖复杂单次时间与现有固定周期，不改底层调度格式）',
      keys: ['Down', 'Enter'],
      style: 'secondary',
      index: 1,
      selected: false,
      recommended: false,
      is_write_in: false,
    },
    {
      label: '先不做，继续用现有本地规则 + 复杂提醒直接跟秘书说',
      keys: ['Down', 'Down', 'Enter'],
      style: 'secondary',
      index: 2,
      selected: false,
      recommended: false,
      is_write_in: false,
    },
    {
      label: 'Write-in...',
      keys: ['Down', 'Down', 'Down', 'Enter'],
      style: 'secondary',
      index: 3,
      selected: false,
      recommended: false,
      is_write_in: true,
    },
  ],
};

const WORKER_MULTI_SELECT_DIALOG: TuiPromptDialog = {
  kind: 'question',
  title: 'Select metrics to export',
  command_or_detail: '',
  question_index: 2,
  question_total: 2,
  selected_index: 0,
  is_multi_select: true,
  has_write_in: true,
  write_in_index: 3,
  can_skip: true,
  can_back: true,
  options: [
    {
      label: 'Latency histogram',
      keys: ['Enter'],
      index: 0,
      checked: true,
      is_write_in: false,
    },
    {
      label: 'Cache hit ratio',
      keys: ['Down', 'Enter'],
      index: 1,
      checked: false,
      is_write_in: false,
    },
    {
      label: 'Memory pressure',
      keys: ['Down', 'Down', 'Enter'],
      index: 2,
      checked: false,
      is_write_in: false,
    },
    {
      label: 'Write-in...',
      keys: ['Down', 'Down', 'Down', 'Enter'],
      index: 3,
      is_write_in: true,
    },
  ],
};

describe('Native AskQuestionDialog UX (secretary & workers)', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().setLocale('zh-CN');
    useReviewStore.getState().resetAll();
    useWorkbenchStore.setState({
      focusOnly: false,
      memoryInsightsOpen: false,
      simModalOpen: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('auto-displays secretary ask_question dialog via WS, highlights Recommended, submits selection, and advances Q1->Q2', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const client = getDaemonClient('demo-syd')!;
    const answerSpy = vi
      .spyOn(client, 'answerSessionDialog')
      .mockImplementation(async (_sess, payload) => {
        if (payload.action === 'select') {
          return {
            ok: true,
            session: 'secretary',
            action: 'select',
            tui_state: {
              status: 'waiting_permission',
              prompt_dialog: WORKER_MULTI_SELECT_DIALOG,
            },
            prompt_dialog: WORKER_MULTI_SELECT_DIALOG,
          };
        }
        return {
          ok: true,
          session: 'secretary',
          action: payload.action,
          tui_state: { status: 'thinking', prompt_dialog: null },
          prompt_dialog: null,
        };
      });
    // Avoid getState() overwriting the mock Q2 transition
    vi.spyOn(client, 'getState').mockResolvedValue(
      useWorkbenchStore.getState().servers['demo-syd']!.state!,
    );

    // Push live `tui.dialog` event for secretary
    useWorkbenchStore.getState().handleWsEvent('demo-syd', {
      type: 'tui.dialog',
      session: 'secretary',
      payload: {
        dialog: REAL_SECRETARY_QUESTION_DIALOG,
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: REAL_SECRETARY_QUESTION_DIALOG,
        },
      },
    });

    const dialogEl = await screen.findByRole('region', { name: '交互选择框' });
    expect(within(dialogEl).getByText('1/2')).toBeInTheDocument();
    expect(
      within(dialogEl).getByText('#119 定时任务自然语言解析：是否接入轻量模型兜底？'),
    ).toBeInTheDocument();

    // Full unwrapped long option text + Recommended highlight badge
    const recBtn = within(dialogEl).getByRole('button', {
      name: /轻量模型兜底 \+ 底层补齐 cron 循环（中英文复杂口语、工作日、每周一三五、每月底全覆盖）/,
    });
    expect(recBtn).toHaveAttribute('data-recommended', 'true');
    expect(within(recBtn).getByText('推荐')).toBeInTheDocument();

    // Triage bar MUST NOT offer blind one-click Approve for question dialogs
    const triage = screen.getByRole('region', { name: '注意力焦点栏' });
    expect(
      within(triage).queryByRole('button', { name: '一键批准 secretary' }),
    ).not.toBeInTheDocument();

    // Click option 2 -> sends { action: 'select', option_index: 1 } and advances to Q2/2 multi-select
    const opt2Btn = within(dialogEl).getByRole('button', {
      name: /只做轻量模型兜底/,
    });
    fireEvent.click(opt2Btn);

    await waitFor(() => {
      expect(answerSpy).toHaveBeenCalledWith('secretary', {
        action: 'select',
        option_index: 1,
      });
    });

    // Dialog transitions smoothly to Q2/2 multi-select
    await waitFor(() => {
      expect(within(dialogEl).getByText('2/2')).toBeInTheDocument();
      expect(within(dialogEl).getByText('Select metrics to export')).toBeInTheDocument();
    });

    // Toggle Cache hit ratio (idx 1) ON (Latency histogram idx 0 starts checked)
    fireEvent.click(within(dialogEl).getByRole('button', { name: /Cache hit ratio/ }));
    expect(within(dialogEl).getByText('已选 2 项')).toBeInTheDocument();

    // Submit multi-select -> calls multi_select with [0, 1] and collapses dialog
    fireEvent.click(within(dialogEl).getByRole('button', { name: '确认提交' }));

    await waitFor(() => {
      expect(answerSpy).toHaveBeenCalledWith('secretary', {
        action: 'multi_select',
        selected_indices: [0, 1],
      });
    });

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: '交互选择框' })).not.toBeInTheDocument();
    });
  });

  it('supports custom Write-in input and Esc skip on a worker session', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('gpu-bench-runner')).toBeInTheDocument();
    });

    // Switch to worker session gpu-bench-runner
    const sidebar = screen.getByLabelText('项目与会话列表');
    fireEvent.click(within(sidebar).getByText('gpu-bench-runner'));

    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeSessionName).toBe('gpu-bench-runner');
    });

    const client = getDaemonClient('demo-syd')!;
    const answerSpy = vi
      .spyOn(client, 'answerSessionDialog')
      .mockResolvedValue({
        ok: true,
        session: 'gpu-bench-runner',
        tui_state: { status: 'thinking', prompt_dialog: null },
        prompt_dialog: null,
      });

    useWorkbenchStore.getState().handleWsEvent('demo-syd', {
      type: 'tui.dialog',
      session: 'gpu-bench-runner',
      payload: {
        dialog: REAL_SECRETARY_QUESTION_DIALOG,
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: REAL_SECRETARY_QUESTION_DIALOG,
        },
      },
    });

    const dialogEl = await screen.findByRole('region', { name: '交互选择框' });

    // Type custom Write-in answer and submit
    const input = within(dialogEl).getByLabelText('输入自定义回复');
    fireEvent.change(input, { target: { value: '每周一三五上午9点自动提醒' } });
    fireEvent.click(within(dialogEl).getByRole('button', { name: '发送自定义回复' }));

    await waitFor(() => {
      expect(answerSpy).toHaveBeenCalledWith('gpu-bench-runner', {
        action: 'write_in',
        text: '每周一三五上午9点自动提醒',
        option_index: 3,
      });
    });

    // Re-open dialog and test Skip (Esc)
    useWorkbenchStore.getState().handleWsEvent('demo-syd', {
      type: 'tui.dialog',
      session: 'gpu-bench-runner',
      payload: {
        dialog: REAL_SECRETARY_QUESTION_DIALOG,
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: REAL_SECRETARY_QUESTION_DIALOG,
        },
      },
    });

    const dialogEl2 = await screen.findByRole('region', { name: '交互选择框' });
    fireEvent.click(within(dialogEl2).getByRole('button', { name: '跳过或取消当前选择' }));

    await waitFor(() => {
      expect(answerSpy).toHaveBeenCalledWith('gpu-bench-runner', {
        action: 'skip',
      });
    });
  });

  it('prevents duplicate submissions on synchronous rapid double-clicks', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const client = getDaemonClient('demo-syd')!;
    let resolveAnswer!: (val: { ok: boolean }) => void;
    const answerSpy = vi.spyOn(client, 'answerSessionDialog').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAnswer = resolve;
        }),
    );

    useWorkbenchStore.getState().handleWsEvent('demo-syd', {
      type: 'tui.dialog',
      session: 'secretary',
      payload: {
        dialog: REAL_SECRETARY_QUESTION_DIALOG,
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: REAL_SECRETARY_QUESTION_DIALOG,
        },
      },
    });

    const dialogEl = await screen.findByRole('region', { name: '交互选择框' });
    const opt2Btn = within(dialogEl).getByRole('button', { name: /只做轻量模型兜底/ });

    // Two synchronous clicks in the same React tick before state re-renders
    fireEvent.click(opt2Btn);
    fireEvent.click(opt2Btn);

    expect(answerSpy).toHaveBeenCalledTimes(1);
    resolveAnswer({ ok: true });
    await waitFor(() => {
      expect(answerSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('aligns all askDialog and notify.questionTitle i18n keys across zh-CN, en, fr, and ru', () => {
    const requiredKeys = [
      'askDialog.ariaLabel',
      'askDialog.badge',
      'askDialog.progressAria',
      'askDialog.multiSelectHint',
      'askDialog.submitting',
      'askDialog.back',
      'askDialog.skip',
      'askDialog.skipAria',
      'askDialog.recommended',
      'askDialog.writeInPlaceholder',
      'askDialog.writeInAria',
      'askDialog.writeInSubmit',
      'askDialog.writeInSubmitAria',
      'askDialog.selectedCount',
      'askDialog.submitAll',
      'askDialog.submitNext',
      'notify.questionTitle',
    ];
    for (const loc of ['zh-CN', 'en', 'fr', 'ru'] as const) {
      const messages = BUILTIN_MESSAGES[loc];
      expect(messages).toBeDefined();
      for (const k of requiredKeys) {
        expect(messages[k], `${loc} missing ${k}`).toBeTruthy();
      }
    }
  });
});
