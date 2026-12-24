import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SelectionAnnotationOverlay,
  type PendingSelection,
} from '../src/components/SelectionAnnotationOverlay';
import { StreamView } from '../src/components/StreamView';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import type { Turn } from '../src/types/protocol';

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
});
