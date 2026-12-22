import React, { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Edit3,
  MessageSquareText,
  Send,
  Share2,
  Trash2,
} from 'lucide-react';
import {
  formatCircledNumber,
  makeDraftKey,
  useReviewStore,
} from '../review/reviewStore';
import { getDaemonClient, useWorkbenchStore } from '../store/workbenchStore';
import type { ReviewItem } from '../types/protocol';

interface ReviewDraftTrayProps {
  serverId: string;
  sessionName: string;
  onSubmitted?: (routedTo: string) => void;
}

export const ReviewDraftTray: React.FC<ReviewDraftTrayProps> = ({
  serverId,
  sessionName,
  onSubmitted,
}) => {
  const { setViewTab, selectReport } = useWorkbenchStore();
  const key = makeDraftKey(serverId, sessionName);
  const draft = useReviewStore((s) => s.drafts[key]);
  const focusedItemId = useReviewStore((s) => s.focusedItemId);
  const submittingKey = useReviewStore((s) => s.submittingKey);
  const updateItem = useReviewStore((s) => s.updateItem);
  const removeItem = useReviewStore((s) => s.removeItem);
  const setSummaryNote = useReviewStore((s) => s.setSummaryNote);
  const setRouteMode = useReviewStore((s) => s.setRouteMode);
  const clearDraft = useReviewStore((s) => s.clearDraft);
  const setFocusedItemId = useReviewStore((s) => s.setFocusedItemId);
  const submitDraft = useReviewStore((s) => s.submitDraft);

  const [collapsed, setCollapsed] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');

  if (!draft || draft.items.length === 0) {
    return null;
  }

  const client = getDaemonClient(serverId);
  const isSubmitting = submittingKey === key;

  const handleSubmit = async () => {
    if (!client || isSubmitting) return;
    const res = await submitDraft(client, serverId, sessionName);
    if (res.ok) {
      onSubmitted?.(res.routed_to || sessionName);
    }
  };

  const handleFocusItem = (item: ReviewItem) => {
    const { source_type, file_path } = item.anchor;
    if (source_type === 'git_diff') {
      setViewTab('diff');
    } else if (source_type === 'report_file') {
      if (file_path) {
        void selectReport(file_path);
      } else {
        setViewTab('report');
      }
    } else {
      setViewTab('stream');
    }
    setFocusedItemId(item.id);
  };

  return (
    <section className="draft-tray" aria-label="批注草稿箱">
      <div className="draft-tray-header">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 600 }}>
          <MessageSquareText size={14} style={{ color: 'var(--amber)' }} />
          <span>批注草稿箱（已攒 {draft.items.length} 条）</span>
          <span className="tag">自动持久化</span>
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => clearDraft(serverId, sessionName, client)}
          >
            清空
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={collapsed ? '展开草稿箱' : '收起草稿箱'}
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <>
          <div className="draft-tray-body">
            {draft.items.map((item) => {
              const isEditing = editingId === item.id;
              const loc =
                item.anchor.file_path ||
                item.anchor.section_heading ||
                item.anchor.turn_id ||
                '选区';

              return (
                <div
                  key={item.id}
                  className={`draft-item-card ${
                    focusedItemId === item.id ? 'focused' : ''
                  }`}
                >
                  <div className="draft-item-top">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ padding: '1px 5px', fontWeight: 700 }}
                      onClick={() => handleFocusItem(item)}
                      title="点击双向滚动定位到原文高亮"
                    >
                      <span>{formatCircledNumber(item.index)}</span>
                      <span className="tag">
                        {loc}
                        {item.anchor.line_start !== undefined
                          ? item.anchor.line_end &&
                            item.anchor.line_end !== item.anchor.line_start
                            ? `:L${item.anchor.line_start}-L${item.anchor.line_end}`
                            : `:L${item.anchor.line_start}`
                          : ''}
                      </span>
                      <span className="draft-quote">「{item.anchor.quote.exact}」</span>
                    </button>

                    <div style={{ display: 'inline-flex', gap: 4 }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        aria-label={`编辑批注 ${item.index}`}
                        onClick={() => {
                          setEditingId(item.id);
                          setEditingText(item.comment);
                        }}
                      >
                        <Edit3 size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        aria-label={`删除批注 ${item.index}`}
                        onClick={() => removeItem(serverId, sessionName, item.id, client)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  {isEditing ? (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="input"
                        value={editingText}
                        onChange={(e) => setEditingText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            updateItem(serverId, sessionName, item.id, editingText, undefined, client);
                            setEditingId(null);
                          } else if (e.key === 'Escape') {
                            setEditingId(null);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => {
                          updateItem(serverId, sessionName, item.id, editingText, undefined, client);
                          setEditingId(null);
                        }}
                      >
                        保存
                      </button>
                    </div>
                  ) : (
                    <div style={{ fontSize: 12.5, paddingLeft: 4 }}>{item.comment}</div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="draft-footer">
            <input
              className="input"
              style={{ flex: '1 1 220px', minWidth: 180 }}
              placeholder="总体补充意见（可选，Cmd/Ctrl+Enter 一次性打包发回）..."
              value={draft.summary_note}
              onChange={(e) => setSummaryNote(serverId, sessionName, e.target.value, client)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <div className="view-tabs" role="group" aria-label="批注发送目标">
                <button
                  type="button"
                  className={draft.route_mode === 'direct' ? 'active' : ''}
                  onClick={() => setRouteMode(serverId, sessionName, 'direct', client)}
                >
                  发回当前 Agent
                </button>
                <button
                  type="button"
                  className={draft.route_mode === 'via_secretary' ? 'active' : ''}
                  onClick={() => setRouteMode(serverId, sessionName, 'via_secretary', client)}
                >
                  <Share2 size={11} />
                  <span>转交秘书统筹</span>
                </button>
              </div>

              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isSubmitting}
                onClick={() => void handleSubmit()}
              >
                <Send size={12} />
                <span>
                  {isSubmitting
                    ? '提交中...'
                    : draft.route_mode === 'via_secretary'
                      ? `打包转交秘书 (${draft.items.length})`
                      : `打包发回 (${draft.items.length})`}
                </span>
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
};
