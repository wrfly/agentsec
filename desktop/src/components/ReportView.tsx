import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import { buildCommentAnchor, getDomRangeTextOffsets } from '../review/anchoring';
import {
  applyCssReviewHighlights,
  clearCssReviewHighlights,
  scrollToResolvedAnnotation,
  type ResolvedHighlightEntry,
} from '../review/highlights';
import { formatCircledNumber, makeDraftKey, useReviewStore } from '../review/reviewStore';
import { getDaemonClient, useWorkbenchStore } from '../store/workbenchStore';
import type { ReportFileMeta } from '../types/protocol';
import { MarkdownRenderer } from './MarkdownRenderer';
import {
  SelectionAnnotationOverlay,
  type PendingSelection,
} from './SelectionAnnotationOverlay';

interface ReportViewProps {
  serverId: string;
  sessionName: string;
  reports: ReportFileMeta[];
}

export const ReportView: React.FC<ReportViewProps> = ({
  serverId,
  sessionName,
  reports,
}) => {
  const {
    selectedReportPath,
    selectReport,
    fileCache,
    sendMessage,
    uploadAttachment,
  } = useWorkbenchStore();

  const drafts = useReviewStore((s) => s.drafts);
  const focusedItemId = useReviewStore((s) => s.focusedItemId);
  const focusNonce = useReviewStore((s) => s.focusNonce);
  const addItem = useReviewStore((s) => s.addItem);
  const setFocusedItemId = useReviewStore((s) => s.setFocusedItemId);

  const activePath = selectedReportPath || reports[0]?.path || '';
  const contentObj = activePath ? fileCache[`${serverId}::${activePath}`] : undefined;
  const contentRef = useRef<HTMLDivElement>(null);
  const resolvedRef = useRef<Map<string, ResolvedHighlightEntry>>(new Map());
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null);

  useEffect(() => {
    if (activePath && !contentObj) {
      void selectReport(activePath);
    }
  }, [activePath, contentObj, selectReport]);

  const draft = drafts[makeDraftKey(serverId, sessionName)];
  const reportItems = useMemo(
    () =>
      (draft?.items ?? []).filter(
        (i) => i.anchor.source_type === 'report_file' && i.anchor.file_path === activePath,
      ),
    [draft, activePath],
  );

  useEffect(() => {
    if (!contentRef.current || !activePath) return;
    const resolved = applyCssReviewHighlights(
      [
        {
          element: contentRef.current,
          matchesAnchor: (item) =>
            item.anchor.source_type === 'report_file' &&
            item.anchor.file_path === activePath,
        },
      ],
      reportItems,
      focusedItemId,
    );
    const map = new Map<string, ResolvedHighlightEntry>();
    for (const e of resolved) map.set(e.item.id, e);
    resolvedRef.current = map;
    return () => clearCssReviewHighlights();
  }, [activePath, contentObj?.content, reportItems, focusedItemId]);

  useEffect(() => {
    if (!focusedItemId) return;
    const hit = resolvedRef.current.get(focusedItemId);
    if (hit?.range) scrollToResolvedAnnotation(hit.range);
  }, [focusedItemId, focusNonce, activePath, contentObj?.content]);

  const handleMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !contentRef.current || !activePath) return;
    const range = sel.getRangeAt(0);
    const offsets = getDomRangeTextOffsets(contentRef.current, range);
    if (!offsets) return;
    const rect = range.getBoundingClientRect();
    const anchor = buildCommentAnchor({
      sourceType: 'report_file',
      fullText: offsets.fullText,
      startOffset: offsets.start,
      endOffset: offsets.end,
      filePath: activePath,
    });
    setPendingSelection({
      anchor,
      rect: { top: rect.top || 120, left: rect.left || 240 },
    });
  };

  if (reports.length === 0) {
    return (
      <div className="scroll-pane" style={{ color: 'var(--text-muted)', textAlign: 'center' }}>
        当前会话暂无关联 `.md` 报告文件。
      </div>
    );
  }

  return (
    <div className="diff-layout">
      <div className="diff-file-list">
        <div className="group-heading">关联报告 (.md)</div>
        {reports.map((r) => (
          <button
            key={r.path}
            type="button"
            className={`diff-file-btn ${r.path === activePath ? 'active' : ''}`}
            onClick={() => void selectReport(r.path)}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
              <FileText size={12} />
              <span>{r.title}</span>
            </span>
            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
              {r.mtime}
            </span>
          </button>
        ))}
      </div>

      <div className="scroll-pane" onMouseUp={handleMouseUp}>
        <div
          className="mono"
          style={{
            fontSize: 11.5,
            color: 'var(--text-muted)',
            marginBottom: 10,
            paddingBottom: 6,
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          {activePath}
        </div>

        <div ref={contentRef} style={{ maxWidth: 820 }}>
          <MarkdownRenderer markdown={contentObj?.content ?? '加载报告中...'} />
        </div>

        {reportItems.length > 0 && (
          <div className="block-badges" style={{ marginTop: 14 }}>
            {reportItems.map((ann) => (
              <button
                key={ann.id}
                type="button"
                className={`annotation-badge-chip ${
                  focusedItemId === ann.id ? 'focused' : ''
                }`}
                onClick={() => setFocusedItemId(ann.id)}
              >
                <span>{formatCircledNumber(ann.index)}</span>
                <span>{ann.comment}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <SelectionAnnotationOverlay
        pending={pendingSelection}
        onDismiss={() => {
          setPendingSelection(null);
          window.getSelection()?.removeAllRanges();
        }}
        onAddAnnotation={(anchor, comment, attachments) => {
          addItem(
            serverId,
            sessionName,
            anchor,
            comment,
            attachments,
            getDaemonClient(serverId),
          );
        }}
        onAskImmediately={(anchor) => {
          void sendMessage(
            `关于报告 \`${activePath}\` 中的「${anchor.quote.exact}」，请补充说明：`,
          );
        }}
        onUploadAttachment={(req) => uploadAttachment(req)}
      />
    </div>
  );
};
