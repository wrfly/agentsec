import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, ImagePlus, Paperclip, Send, X } from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { DaemonHttpError } from '../api/client';
import { useI18n } from '../i18n';
import { useWorkbenchStore } from '../store/workbenchStore';
import type { UploadedAttachment } from '../types/protocol';
import {
  extractFilesFromClipboard,
  extractFilesFromDrop,
  uploadAttachmentList,
} from '../utils/attachments';

interface ComposerBarProps {
  sessionName: string;
}

export const ComposerBar: React.FC<ComposerBarProps> = ({ sessionName }) => {
  const { t } = useI18n();
  const {
    sendShortcut,
    sendMessage,
    uploadAttachment,
    openSettingsModal,
    showToast,
  } = useWorkbenchStore();
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [draftConflict, setDraftConflict] = useState(false);
  const isComposingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '0px';
    const computed = window.getComputedStyle(el);
    const borderY =
      (parseFloat(computed.borderTopWidth) || 0) +
      (parseFloat(computed.borderBottomWidth) || 0);
    const rawHeight = el.scrollHeight > 0 ? el.scrollHeight + borderY : 38;
    const nextHeight = Math.min(120, Math.max(38, Math.ceil(rawHeight)));
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = rawHeight > 120 ? 'auto' : 'hidden';
  }, []);

  useEffect(() => {
    setDraftConflict(false);
  }, [sessionName]);

  useLayoutEffect(() => {
    syncTextareaHeight();
  }, [text, sessionName, syncTextareaHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    let lastWidth = el.clientWidth;
    const handleResize = () => {
      const nextWidth = el.clientWidth;
      if (nextWidth !== lastWidth) {
        lastWidth = nextWidth;
        syncTextareaHeight();
      }
    };
    window.addEventListener('resize', handleResize);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        handleResize();
      });
      observer.observe(el);
    }
    return () => {
      window.removeEventListener('resize', handleResize);
      observer?.disconnect();
    };
  }, [syncTextareaHeight]);

  const handleSend = async (force = false) => {
    if (sending || (!text.trim() && attachments.length === 0)) return;
    setSending(true);
    try {
      await sendMessage(text, attachments, force ? { force: true } : undefined);
      setText('');
      setAttachments([]);
      setDraftConflict(false);
    } catch (err) {
      if (err instanceof DaemonHttpError && err.status === 409) {
        setDraftConflict(true);
        showToast(t('composer.draftConflictToast'), 'error');
      } else {
        showToast(
          t('composer.sendFailed', {
            error: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
      }
    } finally {
      setSending(false);
    }
  };

  const handlePaste = async (e: React.ClipboardEvent) => {
    const files = await extractFilesFromClipboard(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      const uploaded = await uploadAttachmentList(files, uploadAttachment);
      setAttachments((prev) => [...prev, ...uploaded]);
      return;
    }
    const bridge = getDesktopBridge();
    if (bridge.isElectron) {
      const img = await bridge.readClipboardImage();
      if (img) {
        e.preventDefault();
        const uploaded = await uploadAttachmentList([img], uploadAttachment);
        setAttachments((prev) => [...prev, ...uploaded]);
      }
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    const files = await extractFilesFromDrop(e.dataTransfer);
    if (files.length > 0) {
      e.preventDefault();
      const uploaded = await uploadAttachmentList(files, uploadAttachment);
      setAttachments((prev) => [...prev, ...uploaded]);
    }
  };

  const handlePickFiles = async () => {
    const bridge = getDesktopBridge();
    const picked = await bridge.pickFiles();
    if (picked.length > 0) {
      const uploaded = await uploadAttachmentList(picked, uploadAttachment);
      setAttachments((prev) => [...prev, ...uploaded]);
    }
  };

  return (
    <div
      className="composer-bar"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => void handleDrop(e)}
    >
      {draftConflict && (
        <div
          className="composer-draft-conflict"
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '6px 10px',
            borderRadius: 7,
            background: 'var(--amber-soft)',
            border: '1px solid var(--amber)',
            fontSize: 12,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle size={13} style={{ color: 'var(--amber)', flexShrink: 0 }} />
            <span>{t('composer.draftConflictMessage')}</span>
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={sending}
              onClick={() => void handleSend(true)}
            >
              {t('composer.forceSend')}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setDraftConflict(false)}
            >
              {t('common.cancel')}
            </button>
          </span>
        </div>
      )}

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
                <Paperclip size={12} />
              )}
              <span>{att.filename}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ padding: 1 }}
                aria-label={t('composer.removeAttachmentAria', { filename: att.filename })}
                onClick={() =>
                  setAttachments((prev) => prev.filter((a) => a.id !== att.id))
                }
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="composer-row">
        <button
          type="button"
          className="btn btn-ghost composer-attach-btn"
          title={t('composer.addAttachmentTitle')}
          aria-label={t('composer.addAttachmentAria')}
          onClick={() => void handlePickFiles()}
        >
          <ImagePlus size={16} />
        </button>

        <textarea
          ref={textareaRef}
          className="composer-textarea"
          rows={1}
          placeholder={
            sendShortcut === 'enter'
              ? t('composer.placeholderEnter', { session: sessionName })
              : t('composer.placeholderModEnter', { session: sessionName })
          }
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => void handlePaste(e)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={(e) => {
            const nativeEvent = e.nativeEvent as KeyboardEvent & { keyCode?: number };
            const isImeComposing =
              isComposingRef.current ||
              Boolean(nativeEvent?.isComposing) ||
              e.keyCode === 229 ||
              nativeEvent?.keyCode === 229 ||
              e.key === 'Process';
            if (isImeComposing) return;

            if (e.key !== 'Enter') return;

            if (sendShortcut === 'enter') {
              if (!e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                void handleSend();
              }
            } else if ((e.metaKey || e.ctrlKey) && !e.altKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />

        <div className="composer-send-group">
          <button
            type="button"
            className="btn btn-primary composer-send-btn"
            title={
              sendShortcut === 'enter'
                ? t('composer.sendTitleEnter')
                : t('composer.sendTitleModEnter')
            }
            disabled={sending || (!text.trim() && attachments.length === 0)}
            onClick={() => void handleSend()}
          >
            <Send size={14} />
            <span>{t('composer.send')}</span>
          </button>
        </div>
      </div>

      <div className="composer-footer-row">
        <span
          className="composer-shortcut-hint"
          data-testid="composer-shortcut-hint"
          title={t('composer.hintConfigTitle')}
          onClick={() => openSettingsModal('shortcuts')}
        >
          {sendShortcut === 'enter'
            ? t('composer.hintEnter')
            : t('composer.hintModEnter')}
        </span>
      </div>
    </div>
  );
};
