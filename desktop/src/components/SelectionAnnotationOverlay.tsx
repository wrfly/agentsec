import React, { useEffect, useRef, useState } from 'react';
import { MessageSquarePlus, Paperclip, X } from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import type { CommentAnchor, UploadedAttachment } from '../types/protocol';
import {
  extractFilesFromClipboard,
  extractFilesFromDrop,
  uploadAttachmentList,
} from '../utils/attachments';

export interface PendingSelection {
  anchor: CommentAnchor;
  rect: { top: number; left: number };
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

export const SelectionAnnotationOverlay: React.FC<SelectionAnnotationOverlayProps> = ({
  pending,
  onDismiss,
  onAddAnnotation,
  onUploadAttachment,
}) => {
  const { t } = useI18n();
  const [composing, setComposing] = useState(false);
  const [commentText, setCommentText] = useState('');
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setComposing(false);
    setCommentText('');
    setAttachments([]);
  }, [pending]);

  useEffect(() => {
    if (!pending || composing) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'c' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setComposing(true);
        setTimeout(() => textareaRef.current?.focus(), 10);
      } else if (e.key === 'Escape') {
        onDismiss();
      }
    };
    const onViewportChange = () => {
      onDismiss();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
    window.addEventListener('resize', onViewportChange, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onViewportChange, { capture: true });
      window.removeEventListener('resize', onViewportChange);
    };
  }, [pending, composing, onDismiss]);

  if (!pending) return null;

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const maxRightOffset = composing ? 380 : 120;
  const left = Math.max(16, Math.min(pending.rect.left, viewportWidth - maxRightOffset));
  const top = Math.max(54, pending.rect.top - (composing ? 170 : 44));

  const handleSave = () => {
    if (!commentText.trim()) return;
    onAddAnnotation(pending.anchor, commentText.trim(), attachments);
    setComposing(false);
    setCommentText('');
    setAttachments([]);
    onDismiss();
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

  if (!composing) {
    return (
      <div
        className="selection-popover"
        style={{ top, left }}
        role="toolbar"
        aria-label={t('annotation.toolbarAria')}
        onMouseDown={(e) => e.preventDefault()}
      >
        <button
          type="button"
          className="btn btn-primary btn-sm"
          title={t('annotation.annotateTitle')}
          onClick={() => {
            setComposing(true);
            setTimeout(() => textareaRef.current?.focus(), 10);
          }}
        >
          <MessageSquarePlus size={13} />
          <span>{t('annotation.annotateBtn')}</span>
        </button>
      </div>
    );
  }

  return (
    <div
      className="selection-popover"
      style={{
        top,
        left,
        width: 360,
        flexDirection: 'column',
        alignItems: 'stretch',
        padding: 10,
        gap: 8,
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => void handleDrop(e)}
    >
      <div className="sidebar-title-row">
        <span className="draft-quote" style={{ maxWidth: 280 }}>
          「{pending.anchor.quote.exact}」
        </span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onDismiss}>
          <X size={13} />
        </button>
      </div>

      <textarea
        ref={textareaRef}
        className="composer-textarea"
        style={{ minHeight: 64 }}
        placeholder={t('annotation.placeholder')}
        value={commentText}
        onChange={(e) => setCommentText(e.target.value)}
        onPaste={(e) => void handlePaste(e)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            handleSave();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onDismiss();
          }
        }}
      />

      {attachments.length > 0 && (
        <div className="attachment-chips">
          {attachments.map((att) => (
            <span key={att.id} className="attachment-chip">
              {att.preview_data_url ? (
                <img src={att.preview_data_url} alt={att.filename} className="attachment-thumb" />
              ) : (
                <Paperclip size={11} />
              )}
              <span>{att.filename}</span>
            </span>
          ))}
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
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
  );
};
