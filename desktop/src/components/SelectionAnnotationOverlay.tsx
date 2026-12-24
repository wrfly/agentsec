import React, { useCallback, useEffect, useRef, useState } from 'react';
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

async function copyQuoteTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  const bridge = getDesktopBridge();
  if (bridge.isElectron && typeof bridge.writeClipboardText === 'function') {
    try {
      await bridge.writeClipboardText(text);
      return true;
    } catch {
      // Fall through to browser Clipboard API
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to bridge fallback
    }
  }
  if (typeof bridge.writeClipboardText === 'function') {
    try {
      await bridge.writeClipboardText(text);
      return true;
    } catch {
      return false;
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
  const popoverRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isComposingRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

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

  // Preserve visual highlight of the selected text in the document while textarea holds focus
  useEffect(() => {
    applyPendingSelectionHighlight(pending?.range);
    return () => {
      clearPendingSelectionHighlight();
    };
  }, [pending]);

  // Global Escape (capture phase so parent breadcrumb Esc does not fire) + outside mousedown dismiss
  useEffect(() => {
    if (!pending) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (isComposingRef.current || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
    };

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (popoverRef.current && target && popoverRef.current.contains(target)) {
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
  const popoverWidth = 356;
  const estimatedHeight = 152;
  const left = Math.max(16, Math.min(pending.rect.left, viewportWidth - popoverWidth - 16));
  const preferAboveTop = pending.rect.top - estimatedHeight - 10;
  const fallbackBelowTop = (pending.rect.bottom ?? pending.rect.top + 22) + 8;
  const top =
    preferAboveTop >= 54
      ? preferAboveTop
      : Math.max(54, Math.min(fallbackBelowTop, viewportHeight - estimatedHeight - 16));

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
    if (!ok) return;
    setCopied(true);
    clearCopyTimer();
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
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
      e.key.toLowerCase() === 'c' &&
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
