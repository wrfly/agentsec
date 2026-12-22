import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileCode2, MessageSquarePlus } from 'lucide-react';
import { buildCommentAnchor, getDomRangeTextOffsets } from '../review/anchoring';
import {
  applyCssReviewHighlights,
  clearCssReviewHighlights,
} from '../review/highlights';
import { formatCircledNumber, makeDraftKey, useReviewStore } from '../review/reviewStore';
import { getDaemonClient, useWorkbenchStore } from '../store/workbenchStore';
import type { GitDiffResult } from '../types/protocol';
import {
  SelectionAnnotationOverlay,
  type PendingSelection,
} from './SelectionAnnotationOverlay';

interface GitDiffViewProps {
  serverId: string;
  sessionName: string;
  gitDiff?: GitDiffResult;
}

export const GitDiffView: React.FC<GitDiffViewProps> = ({
  serverId,
  sessionName,
  gitDiff,
}) => {
  const { sendMessage, uploadAttachment } = useWorkbenchStore();
  const drafts = useReviewStore((s) => s.drafts);
  const focusedItemId = useReviewStore((s) => s.focusedItemId);
  const addItem = useReviewStore((s) => s.addItem);
  const setFocusedItemId = useReviewStore((s) => s.setFocusedItemId);

  const files = gitDiff?.files ?? [];
  const [selectedFilePath, setSelectedFilePath] = useState<string>(files[0]?.path || '');
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null);
  const patchRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (files.length > 0 && !files.some((f) => f.path === selectedFilePath)) {
      setSelectedFilePath(files[0].path);
    }
  }, [files, selectedFilePath]);

  const activeFile = files.find((f) => f.path === selectedFilePath) ?? files[0];
  const draft = drafts[makeDraftKey(serverId, sessionName)];
  const diffItems = useMemo(
    () =>
      (draft?.items ?? []).filter(
        (i) => i.anchor.source_type === 'git_diff' && i.anchor.file_path === activeFile?.path,
      ),
    [draft, activeFile?.path],
  );

  useEffect(() => {
    if (!patchRef.current || !activeFile) return;
    applyCssReviewHighlights(
      [
        {
          element: patchRef.current,
          matchesAnchor: (item) =>
            item.anchor.source_type === 'git_diff' &&
            item.anchor.file_path === activeFile.path,
        },
      ],
      diffItems,
      focusedItemId,
    );
    return () => clearCssReviewHighlights();
  }, [activeFile, diffItems, focusedItemId]);

  if (!activeFile) {
    return (
      <div className="scroll-pane" style={{ color: 'var(--text-muted)', textAlign: 'center' }}>
        当前工作区暂无未提交的 Git Diff。
      </div>
    );
  }

  const lines = activeFile.patch.split(/\r?\n/);

  const handleMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !patchRef.current) return;
    const range = sel.getRangeAt(0);
    const offsets = getDomRangeTextOffsets(patchRef.current, range);
    if (!offsets) return;
    const rect = range.getBoundingClientRect();
    const anchor = buildCommentAnchor({
      sourceType: 'git_diff',
      fullText: offsets.fullText,
      startOffset: offsets.start,
      endOffset: offsets.end,
      filePath: activeFile.path,
    });
    setPendingSelection({
      anchor,
      rect: { top: rect.top || 120, left: rect.left || 240 },
    });
  };

  const handleQuickLineAnnotate = (
    e: React.MouseEvent,
    lineIdx: number,
    lineText: string,
  ) => {
    e.stopPropagation();
    const fullText = activeFile.patch;
    const start = Math.max(0, fullText.indexOf(lineText));
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const anchor = buildCommentAnchor({
      sourceType: 'git_diff',
      fullText,
      startOffset: start,
      endOffset: start + lineText.length,
      filePath: activeFile.path,
      lineRange: [lineIdx + 1, lineIdx + 1],
    });
    setPendingSelection({
      anchor,
      rect: { top: rect.top, left: Math.max(240, rect.left - 240) },
    });
  };

  return (
    <div className="diff-layout">
      <div className="diff-file-list">
        <div className="group-heading">
          <span>改动文件 ({files.length})</span>
        </div>
        {files.map((f) => (
          <button
            key={f.path}
            type="button"
            className={`diff-file-btn ${f.path === activeFile.path ? 'active' : ''}`}
            onClick={() => setSelectedFilePath(f.path)}
          >
            <span
              className="mono"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 11.5,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              <FileCode2 size={12} />
              <span>{f.path}</span>
            </span>
            <span className="mono" style={{ fontSize: 10.5 }}>
              <span style={{ color: 'var(--green)', marginRight: 6 }}>+{f.additions}</span>
              <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>
            </span>
          </button>
        ))}
      </div>

      <div className="diff-patch" onMouseUp={handleMouseUp}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 8,
            paddingBottom: 6,
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <span className="mono" style={{ fontWeight: 600 }}>
            {activeFile.path}
          </span>
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            划选任意代码片段或点击行尾按钮添加批注
          </span>
        </div>

        <div ref={patchRef}>
          {lines.map((line, idx) => {
            const cls = line.startsWith('@@')
              ? 'hunk'
              : line.startsWith('+')
                ? 'add'
                : line.startsWith('-')
                  ? 'del'
                  : '';
            return (
              <div key={idx} className={`diff-line ${cls}`}>
                <span className="diff-line-no">{idx + 1}</span>
                <span>{line}</span>
                <button
                  type="button"
                  className="diff-line-annotate-btn"
                  title="批注此行"
                  onClick={(e) => handleQuickLineAnnotate(e, idx, line)}
                >
                  <MessageSquarePlus size={11} />
                </button>
              </div>
            );
          })}
        </div>

        {diffItems.length > 0 && (
          <div className="block-badges" style={{ marginTop: 12 }}>
            {diffItems.map((ann) => (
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
            `关于 \`${activeFile.path}\` 代码段 \`${anchor.selector.exact}\`：`,
          );
        }}
        onUploadAttachment={(req) => uploadAttachment(req)}
      />
    </div>
  );
};
