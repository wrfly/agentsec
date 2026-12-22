import React, { useEffect, useRef, useState } from 'react';
import { Copy, MessageSquarePlus, Paperclip, Send, X } from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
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
  onAskImmediately: (anchor: CommentAnchor) => void;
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
  onAskImmediately,
  onUploadAttachment,
}) => {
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
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pending, composing, onDismiss]);

  if (!pending) return null;

  const left = Math.max(
    16,
    Math.min(pending.rect.left, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 340),
  );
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
        aria-label="划词批注工具栏"
        onMouseDown={(e) => e.preventDefault()}
      >
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => {
            setComposing(true);
            setTimeout(() => textareaRef.current?.focus(), 10);
          }}
        >
          <MessageSquarePlus size={13} />
          <span>+ 批注 (C)</span>
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            onAskImmediately(pending.anchor);
            onDismiss();
          }}
        >
          <Send size={12} />
          <span>立即单问</span>
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => {
            void getDesktopBridge().writeClipboardText(`> ${pending.anchor.selector.exact}`);
            onDismiss();
          }}
        >
          <Copy size={12} />
          <span>复制引用</span>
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
          「{pending.anchor.selector.exact}」
        </span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onDismiss}>
          <X size={13} />
        </button>
      </div>

      <textarea
        ref={textareaRef}
        className="composer-textarea"
        style={{ minHeight: 64 }}
        placeholder="输入批注意见（支持 Ctrl/Cmd+V 粘贴截图，Cmd/Ctrl+Enter 加入草稿箱）..."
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
          取消
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!commentText.trim()}
          onClick={handleSave}
        >
          加入批注草稿箱
        </button>
      </div>
    </div>
  );
};
