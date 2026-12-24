import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitDiffView } from '../src/components/GitDiffView';
import { ReportView } from '../src/components/ReportView';
import {
  SelectionAnnotationOverlay,
  type PendingSelection,
} from '../src/components/SelectionAnnotationOverlay';
import { StreamView } from '../src/components/StreamView';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import type { GitDiffResult, ReportFileMeta, Turn } from '../src/types/protocol';

function createPendingSelection(quote = '需要重点复核这段错误处理逻辑'): PendingSelection {
  return {
    anchor: {
      source_type: 'turn',
      turn_id: 'turn-1',
      block_index: 0,
      quote: { exact: quote, prefix: '上下文前缀 ', suffix: ' 上下文后缀' },
    },
    rect: { top: 240, left: 300, bottom: 262 },
  };
}

describe('Direct select-to-annotate UX (zero extra click + Ctrl/Cmd+C compatibility)', () => {
  const originalClipboard = navigator.clipboard;

  beforeEach(async () => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    useReviewStore.getState().resetAll();
    delete window.desktopBridge;
    await useWorkbenchStore.getState().enterDemoMode();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: originalClipboard,
    });
  });

  it('renders and auto-focuses the annotation composer immediately on StreamView text selection and submits on Enter', () => {
    const turns: Turn[] = [
      {
        turn_id: 't-direct-1',
        role: 'assistant',
        timestamp: '10:30:00',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '请检查重试策略和超时阈值是否合理。',
          },
        ],
      },
    ];

    const { container } = render(
      <StreamView serverId="demo-syd" sessionName="secretary" turns={turns} />,
    );

    const paragraph = container.querySelector('.block-wrapper p');
    expect(paragraph).not.toBeNull();
    const textNode = paragraph!.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 3);
    range.setEnd(textNode, 12);
    range.getBoundingClientRect = () =>
      ({
        top: 220,
        left: 260,
        bottom: 242,
        right: 380,
        width: 120,
        height: 22,
        x: 260,
        y: 220,
        toJSON: () => ({}),
      }) as DOMRect;

    const removeAllRanges = vi.fn();
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => '重试策略和超时阈值',
      getRangeAt: () => range,
      removeAllRanges,
    } as unknown as Selection);

    fireEvent.mouseUp(screen.getByTestId('stream-scroll-pane'));

    // Directly opens composer without intermediate "批注" toolbar button
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '批注' })).not.toBeInTheDocument();

    const dialog = screen.getByRole('dialog', { name: '划词批注输入框' });
    expect(dialog).toHaveTextContent('「重试策略和超时阈值」');

    const textarea = screen.getByPlaceholderText(/输入批注意见/);
    expect(textarea).toHaveFocus();

    // Type annotation and submit directly via Enter
    fireEvent.change(textarea, { target: { value: '建议超时改成 15s 并加退避' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const draft = useReviewStore.getState().getDraft('demo-syd', 'secretary');
    expect(draft.items).toHaveLength(1);
    expect(draft.items[0].anchor.quote.exact).toBe('重试策略和超时阈值');
    expect(draft.items[0].comment).toBe('建议超时改成 15s 并加退避');
    expect(screen.queryByRole('dialog', { name: '划词批注输入框' })).not.toBeInTheDocument();
    expect(removeAllRanges).toHaveBeenCalled();
  });

  it('supports Shift+Enter newline and protects Chinese IME composition from accidental Enter/Esc triggers', () => {
    const onDismiss = vi.fn();
    const onAddAnnotation = vi.fn();
    const pending = createPendingSelection();

    render(
      <SelectionAnnotationOverlay
        pending={pending}
        onDismiss={onDismiss}
        onAddAnnotation={onAddAnnotation}
        onUploadAttachment={vi.fn()}
      />,
    );

    const textarea = screen.getByPlaceholderText(/输入批注意见/);
    fireEvent.change(textarea, { target: { value: '第一行' } });

    // Shift+Enter inserts newline without submitting
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(onAddAnnotation).not.toHaveBeenCalled();

    // Active IME composition (compositionStart -> Enter / Esc -> compositionEnd) must not submit or dismiss
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(onAddAnnotation).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea);

    // keyCode 229 / Process IME guard
    fireEvent.keyDown(textarea, { key: 'Process', keyCode: 229 });
    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 });
    expect(onAddAnnotation).not.toHaveBeenCalled();

    // Normal Enter after IME composition ends submits cleanly
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onAddAnnotation).toHaveBeenCalledTimes(1);
    expect(onAddAnnotation).toHaveBeenCalledWith(pending.anchor, '第一行', []);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('copies the selected quote on Ctrl+C / Cmd+C when input is empty, without breaking normal copy once user types', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: { writeText },
    });

    const quote = 'const retryLimit = 3;';
    const pending = createPendingSelection(quote);

    render(
      <SelectionAnnotationOverlay
        pending={pending}
        onDismiss={vi.fn()}
        onAddAnnotation={vi.fn()}
        onUploadAttachment={vi.fn()}
      />,
    );

    const textarea = screen.getByPlaceholderText(/输入批注意见/) as HTMLTextAreaElement;
    expect(textarea).toHaveFocus();

    // Empty input + Ctrl+C copies the selected quote
    fireEvent.keyDown(textarea, { key: 'c', ctrlKey: true });
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(quote);
    });
    expect(screen.getByText('已复制原文')).toBeInTheDocument();

    // Empty input + Cmd+C also copies the selected quote
    writeText.mockClear();
    fireEvent.keyDown(textarea, { key: 'c', metaKey: true });
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(quote);
    });

    // Once user types text in the annotation box, Ctrl+C / Cmd+C must NOT overwrite with original quote
    writeText.mockClear();
    fireEvent.change(textarea, { target: { value: '自定义批注内容' } });
    textarea.setSelectionRange(0, 4);
    fireEvent.keyDown(textarea, { key: 'c', ctrlKey: true });
    fireEvent.keyDown(textarea, { key: 'c', metaKey: true });
    expect(writeText).not.toHaveBeenCalled();

    // Clicking the compact corner copy icon button explicitly copies the quote and keeps textarea focused
    const copyBtn = screen.getByRole('button', { name: /复制选中原文|已复制原文/ });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(quote);
    });
    expect(textarea).toHaveFocus();
  });

  it('dismisses on Escape (blocking parent Esc) and outside click, while staying open on inside clicks', () => {
    const onDismiss = vi.fn();
    const parentEscSpy = vi.fn();
    window.addEventListener('keydown', parentEscSpy);

    const pending = createPendingSelection();
    const { unmount } = render(
      <div>
        <div data-testid="outside-area">外部内容</div>
        <SelectionAnnotationOverlay
          pending={pending}
          onDismiss={onDismiss}
          onAddAnnotation={vi.fn()}
          onUploadAttachment={vi.fn()}
        />
      </div>,
    );

    const dialog = screen.getByRole('dialog', { name: '划词批注输入框' });

    // Inside mousedown keeps popover open
    fireEvent.mouseDown(dialog);
    expect(onDismiss).not.toHaveBeenCalled();

    // Outside mousedown dismisses popover
    fireEvent.mouseDown(screen.getByTestId('outside-area'));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Escape closes popover and prevents propagation to window bubble listeners (e.g. breadcrumb Esc)
    onDismiss.mockClear();
    const cancelBtn = screen.getByRole('button', { name: '取消' });
    cancelBtn.focus();
    fireEvent.keyDown(cancelBtn, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(parentEscSpy).not.toHaveBeenCalled();

    // Clicking the header close (X) icon also dismisses
    onDismiss.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    unmount();
    window.removeEventListener('keydown', parentEscSpy);
  });

  it('manages CSS.highlights agentsec-selection-pending cleanly across open, close, unmount, and unsupported browsers', () => {
    const originalCss = (globalThis as unknown as { CSS?: unknown }).CSS;
    const originalHighlight = (globalThis as unknown as { Highlight?: unknown }).Highlight;
    const highlightsMap = new Map<string, unknown>();

    class MockHighlight {
      ranges: AbstractRange[];
      constructor(...ranges: AbstractRange[]) {
        this.ranges = ranges;
      }
    }

    Object.defineProperty(globalThis, 'CSS', {
      configurable: true,
      writable: true,
      value: { highlights: highlightsMap },
    });
    Object.defineProperty(globalThis, 'Highlight', {
      configurable: true,
      writable: true,
      value: MockHighlight,
    });

    try {
      const textNode = document.createTextNode('selected highlight target');
      const host = document.createElement('div');
      host.appendChild(textNode);
      document.body.appendChild(host);

      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 8);

      const pending: PendingSelection = {
        ...createPendingSelection('selected'),
        range,
      };

      const { rerender, unmount } = render(
        <SelectionAnnotationOverlay
          pending={pending}
          onDismiss={vi.fn()}
          onAddAnnotation={vi.fn()}
          onUploadAttachment={vi.fn()}
        />,
      );

      expect(highlightsMap.has('agentsec-selection-pending')).toBe(true);

      // Closing overlay clears pending highlight cleanly
      rerender(
        <SelectionAnnotationOverlay
          pending={null}
          onDismiss={vi.fn()}
          onAddAnnotation={vi.fn()}
          onUploadAttachment={vi.fn()}
        />,
      );
      expect(highlightsMap.has('agentsec-selection-pending')).toBe(false);

      // Re-opening and unmounting also cleans up without leaving stale highlight
      rerender(
        <SelectionAnnotationOverlay
          pending={{ ...pending }}
          onDismiss={vi.fn()}
          onAddAnnotation={vi.fn()}
          onUploadAttachment={vi.fn()}
        />,
      );
      expect(highlightsMap.has('agentsec-selection-pending')).toBe(true);
      unmount();
      expect(highlightsMap.has('agentsec-selection-pending')).toBe(false);

      // Browser without CSS.highlights renders and cleans up with zero errors
      Object.defineProperty(globalThis, 'CSS', {
        configurable: true,
        writable: true,
        value: undefined,
      });
      const unsupported = render(
        <SelectionAnnotationOverlay
          pending={{ ...pending }}
          onDismiss={vi.fn()}
          onAddAnnotation={vi.fn()}
          onUploadAttachment={vi.fn()}
        />,
      );
      expect(screen.getByRole('dialog', { name: '划词批注输入框' })).toBeInTheDocument();
      unsupported.unmount();

      document.body.removeChild(host);
    } finally {
      Object.defineProperty(globalThis, 'CSS', {
        configurable: true,
        writable: true,
        value: originalCss,
      });
      Object.defineProperty(globalThis, 'Highlight', {
        configurable: true,
        writable: true,
        value: originalHighlight,
      });
    }
  });

  it('falls back to document.execCommand("copy") when Clipboard API is unavailable or rejected, and does not fake success if all copy methods fail', async () => {
    const originalExecCommand = document.execCommand;
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    try {
      // Case 1: Non-HTTPS browser where navigator.clipboard is undefined
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        writable: true,
        value: undefined,
      });

      const quote = 'http-fallback-quote';
      const { rerender } = render(
        <SelectionAnnotationOverlay
          pending={createPendingSelection(quote)}
          onDismiss={vi.fn()}
          onAddAnnotation={vi.fn()}
          onUploadAttachment={vi.fn()}
        />,
      );

      const textarea = screen.getByPlaceholderText(/输入批注意见/);
      expect(textarea).toHaveFocus();
      fireEvent.keyDown(textarea, { key: 'c', ctrlKey: true });

      await waitFor(() => {
        expect(execCommand).toHaveBeenCalledWith('copy');
      });
      expect(screen.getByText('已复制原文')).toBeInTheDocument();
      expect(textarea).toHaveFocus();

      // Case 2: navigator.clipboard.writeText rejects (e.g. permission denied) -> falls back to execCommand
      execCommand.mockClear();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        writable: true,
        value: { writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) },
      });

      rerender(
        <SelectionAnnotationOverlay
          pending={createPendingSelection('rejected-clipboard-quote')}
          onDismiss={vi.fn()}
          onAddAnnotation={vi.fn()}
          onUploadAttachment={vi.fn()}
        />,
      );
      const textarea2 = screen.getByPlaceholderText(/输入批注意见/);
      // Also verify non-Latin layout (Russian 'с' with code: 'KeyC') works cleanly
      fireEvent.keyDown(textarea2, { key: 'с', code: 'KeyC', ctrlKey: true });
      await waitFor(() => {
        expect(execCommand).toHaveBeenCalledWith('copy');
      });
      expect(screen.getByText('已复制原文')).toBeInTheDocument();

      // Case 3: Both navigator.clipboard and execCommand fail -> must NOT show false "已复制原文"
      execCommand.mockReturnValue(false);
      rerender(
        <SelectionAnnotationOverlay
          pending={createPendingSelection('all-failed-quote')}
          onDismiss={vi.fn()}
          onAddAnnotation={vi.fn()}
          onUploadAttachment={vi.fn()}
        />,
      );
      const textarea3 = screen.getByPlaceholderText(/输入批注意见/);
      fireEvent.keyDown(textarea3, { key: 'c', ctrlKey: true });
      await waitFor(() => {
        expect(execCommand).toHaveBeenCalledWith('copy');
      });
      expect(screen.queryByText('已复制原文')).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: originalExecCommand,
      });
    }
  });

  it('does not dismiss when dragging a scrollbar, yields Escape to aria-modal dialogs, and clamps position within viewport & bottom status bar margin', () => {
    const onDismiss = vi.fn();
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });

    try {
      // Bottom-right edge selection should clamp strictly above the bottom status bar and inside right margin
      const bottomRightPending: PendingSelection = {
        ...createPendingSelection('bottom edge quote'),
        rect: { top: 590, left: 950, bottom: 600 },
      };

      const { rerender } = render(
        <div>
          <div data-testid="scrollable-pane">scrollable content</div>
          <SelectionAnnotationOverlay
            pending={bottomRightPending}
            onDismiss={onDismiss}
            onAddAnnotation={vi.fn()}
            onUploadAttachment={vi.fn()}
          />
        </div>,
      );

      const dialog = screen.getByRole('dialog', { name: '划词批注输入框' });
      const topBottomEdge = Number.parseFloat(dialog.style.top);
      const leftBottomEdge = Number.parseFloat(dialog.style.left);
      const widthBottomEdge = Number.parseFloat(dialog.style.width);
      // Must leave at least 36px below popover for bottom status bar (28px + 8px gap)
      expect(topBottomEdge + 156).toBeLessThanOrEqual(600 - 36);
      expect(leftBottomEdge + widthBottomEdge).toBeLessThanOrEqual(1000 - 16);

      // Top edge selection should flip below the selection rather than overflowing top bar
      rerender(
        <div>
          <div data-testid="scrollable-pane">scrollable content</div>
          <SelectionAnnotationOverlay
            pending={{
              ...createPendingSelection('top edge quote'),
              rect: { top: 60, left: 120, bottom: 82 },
            }}
            onDismiss={onDismiss}
            onAddAnnotation={vi.fn()}
            onUploadAttachment={vi.fn()}
          />
        </div>,
      );
      const topFlipped = Number.parseFloat(
        screen.getByRole('dialog', { name: '划词批注输入框' }).style.top,
      );
      expect(topFlipped).toBe(90);

      // Dragging vertical scrollbar gutter on outside scroll container must NOT dismiss
      const pane = screen.getByTestId('scrollable-pane');
      Object.defineProperty(pane, 'scrollHeight', { configurable: true, value: 1200 });
      Object.defineProperty(pane, 'clientHeight', { configurable: true, value: 400 });
      Object.defineProperty(pane, 'offsetWidth', { configurable: true, value: 800 });
      Object.defineProperty(pane, 'clientWidth', { configurable: true, value: 788 });
      pane.getBoundingClientRect = () =>
        ({
          top: 50,
          left: 0,
          right: 800,
          bottom: 450,
          width: 800,
          height: 400,
          x: 0,
          y: 50,
          toJSON: () => ({}),
        }) as DOMRect;

      fireEvent.mouseDown(pane, { clientX: 794, clientY: 150 });
      expect(onDismiss).not.toHaveBeenCalled();

      // Clicking inside content area of the same container DOES dismiss
      fireEvent.mouseDown(pane, { clientX: 300, clientY: 150 });
      expect(onDismiss).toHaveBeenCalledTimes(1);

      // When a foreground aria-modal dialog is open, Escape must NOT be swallowed by SelectionAnnotationOverlay
      onDismiss.mockClear();
      const modal = document.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      document.body.appendChild(modal);
      const modalEscSpy = vi.fn();
      window.addEventListener('keydown', modalEscSpy);
      try {
        fireEvent.keyDown(modal, { key: 'Escape' });
        expect(onDismiss).not.toHaveBeenCalled();
        expect(modalEscSpy).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener('keydown', modalEscSpy);
        document.body.removeChild(modal);
      }
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, 'innerHeight', {
        configurable: true,
        value: originalInnerHeight,
      });
    }
  });

  it('clears pending selection composer when switching sessions in ReportView and GitDiffView', () => {
    const reports: ReportFileMeta[] = [
      { path: 'reports/audit.md', title: 'audit.md', mtime: '2026-12-24 10:00' },
    ];
    useWorkbenchStore.setState((s) => ({
      selectedReportPath: 'reports/audit.md',
      fileCache: {
        ...s.fileCache,
        'demo-syd::reports/audit.md': {
          path: 'reports/audit.md',
          content: '第一段审计结论需要重点核查边界条件。',
        },
      },
    }));

    const reportRender = render(
      <ReportView serverId="demo-syd" sessionName="secretary" reports={reports} />,
    );
    const reportP = reportRender.container.querySelector('p');
    expect(reportP).not.toBeNull();
    const reportRange = document.createRange();
    reportRange.setStart(reportP!.firstChild!, 0);
    reportRange.setEnd(reportP!.firstChild!, 6);
    reportRange.getBoundingClientRect = () =>
      ({
        top: 220,
        left: 260,
        bottom: 242,
        right: 380,
        width: 120,
        height: 22,
        x: 260,
        y: 220,
        toJSON: () => ({}),
      }) as DOMRect;
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => '第一段审计结',
      getRangeAt: () => reportRange,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);

    fireEvent.mouseUp(reportRender.container.querySelector('.scroll-pane')!);
    expect(screen.getByRole('dialog', { name: '划词批注输入框' })).toBeInTheDocument();

    // Switching session clears open ReportView annotation composer
    reportRender.rerender(
      <ReportView serverId="demo-syd" sessionName="worker-2" reports={reports} />,
    );
    expect(screen.queryByRole('dialog', { name: '划词批注输入框' })).not.toBeInTheDocument();
    reportRender.unmount();

    const gitDiff: GitDiffResult = {
      repo_dir: '/repo',
      files: [
        {
          path: 'src/demo.ts',
          additions: 1,
          deletions: 0,
          patch: '@@ -1 +1 @@\n+const ok = true;',
        },
      ],
    };
    const diffRender = render(
      <GitDiffView serverId="demo-syd" sessionName="secretary" gitDiff={gitDiff} />,
    );
    fireEvent.click(screen.getAllByTitle('批注此行')[1]);
    expect(screen.getByRole('dialog', { name: '划词批注输入框' })).toBeInTheDocument();

    // Switching session clears open GitDiffView annotation composer
    diffRender.rerender(
      <GitDiffView serverId="demo-syd" sessionName="worker-2" gitDiff={gitDiff} />,
    );
    expect(screen.queryByRole('dialog', { name: '划词批注输入框' })).not.toBeInTheDocument();
    diffRender.unmount();
  });
});
