import React, { useState } from 'react';
import { ImagePlus, Paperclip, Send, X } from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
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
  const { sendMessage, uploadAttachment, showToast } = useWorkbenchStore();
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [sending, setSending] = useState(false);

  const handleSend = async () => {
    if (sending || (!text.trim() && attachments.length === 0)) return;
    setSending(true);
    try {
      await sendMessage(text, attachments);
      setText('');
      setAttachments([]);
    } catch (err) {
      showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`, 'error');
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
                aria-label={`移除附件 ${att.filename}`}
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
          className="btn btn-ghost"
          title="上传文件或截图（也可直接 Ctrl/Cmd+V 粘贴图片或拖拽上传）"
          aria-label="添加附件"
          onClick={() => void handlePickFiles()}
        >
          <ImagePlus size={16} />
        </button>

        <textarea
          className="composer-textarea"
          rows={1}
          placeholder={`发消息给 ${sessionName}（Ctrl/Cmd+V 粘贴截图 · 拖拽上传 · ⌘Enter 发送）`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => void handlePaste(e)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSend();
            }
          }}
        />

        <button
          type="button"
          className="btn btn-primary"
          disabled={sending || (!text.trim() && attachments.length === 0)}
          onClick={() => void handleSend()}
        >
          <Send size={14} />
          <span>发送</span>
        </button>
      </div>
    </div>
  );
};
