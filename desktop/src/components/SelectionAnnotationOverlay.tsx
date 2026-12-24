import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy, Paperclip, X } from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import {
  applyPendingSelectionHighlight,
  clearPendingSelectionHighlight,
} from '../review/highlights';
import type { CommentAnchor, UploadedAttachment } from '../types/protocol';
import {
  extractFilesFromClipboard,
  extractFilesFromDrop,
  uploadAttachmentList,
} from '../utils/attachments';

export interface PendingSelection {
  anchor: CommentAnchor;
  rect: { top: number; left: number; bottom?: number };
  range?: Range;
}

interface SelectionAnnotationOverlayProps {
  pending: PendingSelection | null;
  onDismiss: () => void;
  onAddAnnotation: (
    anchor: CommentAnchor,
    comment: string,
    attachments: UploadedAttachment[],
  ) => void;
  onAskImmediately?: (anchor: CommentAnchor) => void;
  onUploadAttachment: (req: {
    filename: string;
    mime_type: string;
    data_base64: string;
  }) => Promise<UploadedAttachment>;
}

const TOP_SAFE_MARGIN = 54;
const BOTTOM_STATUSBAR_MARGIN = 36; // 28px bottom status bar + 8px breathing gap
const EDGE_MARGIN = 16;
const DEFAULT_POPOVER_WIDTH = 384;

function copyViaLegacyExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  if (typeof document.execCommand !== 'function') return false;

  const activeEl = document.activeElement as HTMLElement | null;
  const prevSelectionStart =
    activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement
      ? activeEl.selectionStart
      : null;
  const prevSelectionEnd =
    activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement
      ? activeEl.selectionEnd
      : null;

  const helper = document.createElement('textarea');
  helper.value = text;
  helper.setAttribute('readonly', '');
  helper.style.position = 'fixed';
  helper.style.top = '-9999px';
  helper.style.left = '-9999px';
  helper.style.opacity = '0';
  helper.style.pointerEvents = 'none';
  document.body.appendChild(helper);

  let copied = false;
  try {
    helper.focus({ preventScroll: true });
    helper.select();
    helper.setSelectionRange(0, text.length);
    copied = Boolean(document.execCommand('copy'));
  } catch {
    copied = false;
  } finally {
    if (helper.parentNode) {
      helper.parentNode.removeChild(helper);
    }
    if (activeEl && activeEl.isConnected && typeof activeEl.focus === 'function') {
      activeEl.focus({ preventScroll: true });
      if (
        (activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement) &&
        prevSelectionStart !== null &&
        prevSelectionEnd !== null
      ) {
        try {
          activeEl.setSelectionRange(prevSelectionStart, prevSelectionEnd);
        } catch {
          // Ignore selection restore errors
        }
      }
    }
  }
  return copied;
}

async function copyQuoteTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  const bridge = getDesktopBridge();
  if (bridge.isElectron && typeof bridge.writeClipboardText === 'function') {
    try {
      const res = await bridge.writeClipboardText(text);
      if (!res || res.ok !== false) {
        return true;
      }
    } catch {
      // Fall through to browser Clipboard API
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand('copy') fallback
    }
  }
  return copyViaLegacyExecCommand(text);
}

function isScrollbarMouseDown(e: MouseEvent): boolean {
  const target = e.target;
  if (typeof document === 'undefined' || !target) return false;

  if (
    target === document ||
    target === document.documentElement ||
    target === document.body
  ) {
    const docEl = document.documentElement;
    if (docEl) {
      const onVertical =
        docEl.scrollHeight > docEl.clientHeight && e.clientX >= docEl.clientWidth;
      const onHorizontal =
        docEl.scrollWidth > docEl.clientWidth && e.clientY >= docEl.clientHeight;
      if (onVertical || onHorizontal) return true;
    }
    return false;
  }

  if (!(target instanceof HTMLElement)) return false;

  const rect = target.getBoundingClientRect();
  const style = typeof window !== 'undefined' ? window.getComputedStyle(target) : null;
  const borderLeft = style ? Number.parseFloat(style.borderLeftWidth) || 0 : 0;
  const borderRight = style ? Number.parseFloat(style.borderRightWidth) || 0 : 0;
  const borderTop = style ? Number.parseFloat(style.borderTopWidth) || 0 : 0;
  const borderBottom = style ? Number.parseFloat(style.borderBottomWidth) || 0 : 0;

  const hasVerticalScrollbar =
    target.scrollHeight > target.clientHeight &&
    target.offsetWidth - borderLeft - borderRight > target.clientWidth;
  if (hasVerticalScrollbar) {
    const gutterStartX = rect.left + borderLeft + target.clientWidth;
    const gutterEndX = rect.right - borderRight;
    if (e.clientX >= gutterStartX && e.clientX <= gutterEndX) {
      return true;
    }
  }

  const hasHorizontalScrollbar =
    target.scrollWidth > target.clientWidth &&
    target.offsetHeight - borderTop - borderBottom > target.clientHeight;
  if (hasHorizontalScrollbar) {
    const gutterStartY = rect.top + borderTop + target.clientHeight;
    const gutterEndY = rect.bottom - borderBottom;
    if (e.clientY >= gutterStartY && e.clientY <= gutterEndY) {
      return true;
    }
  }

  return false;
}

export const SelectionAnnotationOverlay: React.FC<SelectionAnnotationOverlayProps> = ({
  pending,
  onDismiss,
  onAddAnnotation,
  onUploadAttachment,
}) => {
  const { t } = useI18n();
  const [commentText, setCommentText] = useState('');
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [copied, setCopied] = useState(false);
  const [measuredHeight, setMeasuredHeight] = useState(0);
  const popoverRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isComposingRef = useRef(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  // Preserve visual highlight of the selected text in the document before textarea takes focus
  useEffect(() => {
    applyPendingSelectionHighlight(pending?.range);
    return () => {
      clearPendingSelectionHighlight();
    };
  }, [pending]);

  // Reset input state and immediately focus textarea whenever a new selection opens
  useEffect(() => {
    setCommentText('');
    setAttachments([]);
    setCopied(false);
    isComposingRef.current = false;
    clearCopyTimer();

    if (!pending) return;

    const el = textareaRef.current;
    if (el) {
      el.focus({ preventScroll: true });
    }
  }, [pending, clearCopyTimer]);

  useLayoutEffect(() => {
    if (!pending) {
      setMeasuredHeight(0);
      return;
    }
    const h = popoverRef.current?.offsetHeight ?? 0;
    if (h > 0) {
      setMeasuredHeight(h);
    }
  }, [pending, attachments.length]);

  // Global Escape (capture phase so parent breadcrumb Esc does not fire, yielding to aria-modal dialogs) + outside mousedown dismiss
  useEffect(() => {
    if (!pending) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (isComposingRef.current || e.isComposing || e.keyCode === 229) return;
      if (
        typeof document !== 'undefined' &&
        document.querySelector('[aria-modal="true"]')
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
    };

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (popoverRef.current && target && popoverRef.current.contains(target)) {
        return;
      }
      if (isScrollbarMouseDown(e)) {
        return;
      }
      onDismiss();
    };

    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onMouseDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onMouseDown, true);
    };
  }, [pending, onDismiss]);

  if (!pending) return null;

  const quoteExact = pending.anchor.quote.exact;
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
  const popoverWidth = Math.min(
    DEFAULT_POPOVER_WIDTH,
    Math.max(240, viewportWidth - EDGE_MARGIN * 2),
  );
  const estimatedHeight =
    measuredHeight > 0 ? measuredHeight : attachments.length > 0 ? 196 : 156;
  const left = Math.max(
    EDGE_MARGIN,
    Math.min(pending.rect.left, viewportWidth - popoverWidth - EDGE_MARGIN),
  );
  const maxTop = Math.max(
    TOP_SAFE_MARGIN,
    viewportHeight - estimatedHeight - BOTTOM_STATUSBAR_MARGIN,
  );
  const preferAboveTop = pending.rect.top - estimatedHeight - 10;
  const fallbackBelowTop = (pending.rect.bottom ?? pending.rect.top + 22) + 8;
  const rawTop = preferAboveTop >= TOP_SAFE_MARGIN ? preferAboveTop : fallbackBelowTop;
  const top = Math.max(TOP_SAFE_MARGIN, Math.min(rawTop, maxTop));

  const handleSave = () => {
    if (!commentText.trim()) return;
    onAddAnnotation(pending.anchor, commentText.trim(), attachments);
    setCommentText('');
    setAttachments([]);
    setCopied(false);
    onDismiss();
  };

  const handleCopyQuote = async () => {
    const ok = await copyQuoteTextToClipboard(quoteExact);
    if (!ok || !mountedRef.current) return;
    setCopied(true);
    clearCopyTimer();
    copyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        setCopied(false);
      }
      copyTimerRef.current = null;
    }, 1400);
  };

  const handlePaste = async (e: React.ClipboardEvent) => {
    const files = await extractFilesFromClipboard(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      const uploaded = await uploadAttachmentList(files, onUploadAttachment);
      setAttachments((prev) => [...prev, ...uploaded]);
      return;
    }
    const bridge = getDesktopBridge();
    if (bridge.isElectron) {
      const img = await bridge.readClipboardImage();
      if (img) {
        e.preventDefault();
        const uploaded = await uploadAttachmentList([img], onUploadAttachment);
        setAttachments((prev) => [...prev, ...uploaded]);
      }
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    const files = await extractFilesFromDrop(e.dataTransfer);
    if (files.length > 0) {
      e.preventDefault();
      const uploaded = await uploadAttachmentList(files, onUploadAttachment);
      setAttachments((prev) => [...prev, ...uploaded]);
    }
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const nativeEvent = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    const isImeComposing =
      isComposingRef.current ||
      Boolean(nativeEvent?.isComposing) ||
      e.keyCode === 229 ||
      nativeEvent?.keyCode === 229 ||
      e.key === 'Process';
    if (isImeComposing) return;

    // Preserve daily Ctrl+C / Cmd+C text copying when input is empty and has no selection of its own
    const el = e.currentTarget;
    const hasInputSelection =
      el.selectionStart !== null &&
      el.selectionEnd !== null &&
      el.selectionStart !== el.selectionEnd;
    if (
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      (e.key.toLowerCase() === 'c' || e.code === 'KeyC') &&
      commentText.length === 0 &&
      !hasInputSelection
    ) {
      e.preventDefault();
      void handleCopyQuote();
      return;
    }

    if (e.key === 'Enter') {
      if (e.shiftKey) {
        // Allow Shift+Enter newline
        return;
      }
      if (!e.altKey) {
        e.preventDefault();
        handleSave();
      }
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
    }
  };

  return (
    <div
      ref={popoverRef}
      className="selection-popover selection-popover-composer"
      role="dialog"
      aria-label={t('annotation.popoverAria')}
      style={{ top, left, width: popoverWidth }}
      onMouseUp={(e) => e.stopPropagation()}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => void handleDrop(e)}
    >
      <div className="selection-popover-header">
        <span className="draft-quote selection-popover-quote" title={quoteExact}>
          「{quoteExact}」
        </span>
        <div className="selection-popover-header-actions">
          <button
            type="button"
            className={`btn btn-ghost btn-sm selection-popover-icon-btn ${
              copied ? 'is-copied' : ''
            }`}
            aria-label={
              copied ? t('annotation.copiedTitle') : t('annotation.copyQuoteTitle')
            }
            title={
              copied ? t('annotation.copiedTitle') : t('annotation.copyQuoteTitle')
            }
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              void handleCopyQuote();
              textareaRef.current?.focus({ preventScroll: true });
            }}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm selection-popover-icon-btn"
            aria-label={t('common.close')}
            title={t('common.close')}
            onClick={onDismiss}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <textarea
        ref={textareaRef}
        className="composer-textarea selection-popover-textarea"
        rows={2}
        placeholder={t('annotation.placeholder')}
        value={commentText}
        onChange={(e) => setCommentText(e.target.value)}
        onPaste={(e) => void handlePaste(e)}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isComposingRef.current = false;
        }}
        onKeyDown={handleTextareaKeyDown}
      />

      {attachments.length > 0 && (
        <div className="attachment-chips">
          {attachments.map((att) => (
            <span key={att.id} className="attachment-chip">
              {att.preview_data_url ? (
                <img
                  src={att.preview_data_url}
                  alt={att.filename}
                  className="attachment-thumb"
                />
              ) : (
                <Paperclip size={11} />
              )}
              <span>{att.filename}</span>
            </span>
          ))}
        </div>
      )}

      <div className="selection-popover-footer">
        <span
          className={`selection-popover-hint ${copied ? 'is-copied' : ''}`}
          aria-live="polite"
        >
          {copied ? t('annotation.copiedTitle') : t('annotation.hint')}
        </span>
        <div className="selection-popover-actions">
          <button type="button" className="btn btn-sm" onClick={onDismiss}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!commentText.trim()}
            onClick={handleSave}
          >
            {t('annotation.addToTray')}
          </button>
        </div>
      </div>
    </div>
  );
};
