import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FileCode2, MessageSquarePlus } from 'lucide-react';
import { useI18n } from '../i18n';
import { buildCommentAnchor, getDomRangeTextOffsets } from '../review/anchoring';
import {
  applyCssReviewHighlights,
  clearCssReviewHighlights,
  scrollToResolvedAnnotation,
  type ResolvedHighlightEntry,
} from '../review/highlights';
import { formatCircledNumber, makeDraftKey, useReviewStore } from '../review/reviewStore';
import { getDaemonClient, useWorkbenchStore } from '../store/workbenchStore';
import type { GitDiffResult, ReviewItem } from '../types/protocol';
import {
  SelectionAnnotationOverlay,
  type PendingSelection,
} from './SelectionAnnotationOverlay';

export function splitDiffFilePath(rawPath: string): {
  fileName: string;
  dirPath: string;
} {
  const normalized = (rawPath || '').replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash < 0) {
    return { fileName: normalized, dirPath: '' };
  }
  return {
    fileName: normalized.slice(lastSlash + 1) || normalized,
    dirPath: normalized.slice(0, lastSlash),
  };
}

export function computeLineOffsetInPatch(lines: string[], lineIdx: number): number {
  let offset = 0;
  for (let i = 0; i < lineIdx && i < lines.length; i += 1) {
    offset += lines[i].length + 1;
  }
  return offset;
}

function getLineNumberFromNode(node: Node | null): number | undefined {
  if (!node) return undefined;
  const el =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : node.parentElement;
  const lineEl = el?.closest('[data-line]');
  if (!lineEl) return undefined;
  const parsed = Number.parseInt(lineEl.getAttribute('data-line') || '', 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : undefined;
}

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
  const { t } = useI18n();
  const { sendMessage, uploadAttachment } = useWorkbenchStore(
    useShallow((s) => ({
      sendMessage: s.sendMessage,
      uploadAttachment: s.uploadAttachment,
    })),
  );
  const drafts = useReviewStore((s) => s.drafts);
  const focusedItemId = useReviewStore((s) => s.focusedItemId);
  const focusNonce = useReviewStore((s) => s.focusNonce);
  const addItem = useReviewStore((s) => s.addItem);
  const setFocusedItemId = useReviewStore((s) => s.setFocusedItemId);

  const files = gitDiff?.files ?? [];
  const [selectedFilePath, setSelectedFilePath] = useState<string>(files[0]?.path || '');
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null);
  const patchRef = useRef<HTMLDivElement>(null);
  const lineCodeElsRef = useRef<Map<number, HTMLElement>>(new Map());
  const resolvedRef = useRef<Map<string, ResolvedHighlightEntry>>(new Map());

  const setLineCodeRef = useCallback((lineNo: number, el: HTMLElement | null) => {
    if (el) lineCodeElsRef.current.set(lineNo, el);
    else lineCodeElsRef.current.delete(lineNo);
  }, []);

  useEffect(() => {
    if (files.length > 0 && !files.some((f) => f.path === selectedFilePath)) {
      setSelectedFilePath(files[0].path);
    }
  }, [files, selectedFilePath]);

  const activeFile = files.find((f) => f.path === selectedFilePath) ?? files[0];

  useEffect(() => {
    setPendingSelection(null);
  }, [serverId, sessionName, activeFile?.path]);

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
    const containers: Array<{
      element: HTMLElement;
      matchesAnchor: (item: ReviewItem) => boolean;
    }> = [];
    for (const [lineNo, el] of lineCodeElsRef.current.entries()) {
      containers.push({
        element: el,
        matchesAnchor: (item) =>
          item.anchor.source_type === 'git_diff' &&
          item.anchor.file_path === activeFile.path &&
          item.anchor.line_start === lineNo &&
          (item.anchor.line_end === undefined || item.anchor.line_end === lineNo),
      });
    }
    containers.push({
      element: patchRef.current,
      matchesAnchor: (item) =>
        item.anchor.source_type === 'git_diff' &&
        item.anchor.file_path === activeFile.path,
    });

    const resolved = applyCssReviewHighlights(containers, diffItems, focusedItemId);
    const nextMap = new Map<string, ResolvedHighlightEntry>();
    for (const entry of resolved) {
      nextMap.set(entry.item.id, entry);
    }
    resolvedRef.current = nextMap;
    return () => clearCssReviewHighlights();
  }, [activeFile, diffItems, focusedItemId]);

  useEffect(() => {
    if (!focusedItemId) return;
    const focusedItem = (draft?.items ?? []).find((i) => i.id === focusedItemId);
    if (
      focusedItem &&
      focusedItem.anchor.source_type === 'git_diff' &&
      focusedItem.anchor.file_path &&
      focusedItem.anchor.file_path !== activeFile?.path &&
      files.some((f) => f.path === focusedItem.anchor.file_path)
    ) {
      setSelectedFilePath(focusedItem.anchor.file_path);
      return;
    }
    const hit = resolvedRef.current.get(focusedItemId);
    if (hit?.range) {
      scrollToResolvedAnnotation(hit.range);
    } else if (focusedItem?.anchor.line_start) {
      const lineEl = patchRef.current?.querySelector(
        `[data-line="${focusedItem.anchor.line_start}"]`,
      );
      if (lineEl && typeof lineEl.scrollIntoView === 'function') {
        lineEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }, [focusedItemId, focusNonce, activeFile?.path, draft, files]);

  if (!activeFile) {
    return (
      <div className="scroll-pane" style={{ color: 'var(--text-muted)', textAlign: 'center' }}>
        {t('diff.empty')}
      </div>
    );
  }

  const normalizedPatch = activeFile.patch.replace(/\r\n/g, '\n');
  const lines = normalizedPatch.split('\n');

  const handleMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !patchRef.current) return;
    if (!sel.toString().trim()) return;
    const range = sel.getRangeAt(0);
    if (!patchRef.current.contains(range.commonAncestorContainer)) return;

    const rawStartLine = getLineNumberFromNode(range.startContainer);
    const rawEndLine = getLineNumberFromNode(range.endContainer);
    const lineStart =
      rawStartLine !== undefined && rawEndLine !== undefined
        ? Math.min(rawStartLine, rawEndLine)
        : rawStartLine ?? rawEndLine;
    const lineEnd =
      rawStartLine !== undefined && rawEndLine !== undefined
        ? Math.max(rawStartLine, rawEndLine)
        : lineStart;

    const singleLineEl =
      lineStart !== undefined && lineStart === lineEnd
        ? lineCodeElsRef.current.get(lineStart)
        : undefined;
    const offsetContainer =
      singleLineEl && singleLineEl.contains(range.commonAncestorContainer)
        ? singleLineEl
        : patchRef.current;

    const offsets = getDomRangeTextOffsets(offsetContainer, range);
    if (!offsets) return;
    const rect = range.getBoundingClientRect();
    const anchor = buildCommentAnchor({
      sourceType: 'git_diff',
      fullText: offsets.fullText,
      startOffset: offsets.start,
      endOffset: offsets.end,
      filePath: activeFile.path,
      lineStart,
      lineEnd,
    });
    setPendingSelection({
      anchor,
      rect: {
        top: rect.top || 120,
        left: rect.left || 240,
        bottom: rect.bottom || (rect.top || 120) + 20,
      },
      range: typeof range.cloneRange === 'function' ? range.cloneRange() : range,
    });
  };

  const handleQuickLineAnnotate = (
    e: React.MouseEvent,
    lineIdx: number,
    lineText: string,
  ) => {
    e.stopPropagation();
    const start = computeLineOffsetInPatch(lines, lineIdx);
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const lineNo = lineIdx + 1;
    const anchor = buildCommentAnchor({
      sourceType: 'git_diff',
      fullText: normalizedPatch,
      startOffset: start,
      endOffset: start + lineText.length,
      filePath: activeFile.path,
      lineStart: lineNo,
      lineEnd: lineNo,
    });
    setPendingSelection({
      anchor,
      rect: {
        top: rect.top,
        left: Math.max(240, rect.left - 240),
        bottom: rect.bottom || rect.top + 20,
      },
    });
  };

  return (
    <div className="diff-layout">
      <div className="diff-file-list">
        <div className="group-heading">
          <span>{t('diff.changedFiles', { count: files.length })}</span>
        </div>
        {files.map((f) => {
          const { fileName, dirPath } = splitDiffFilePath(f.path);
          return (
            <button
              key={f.path}
              type="button"
              className={`diff-file-btn ${f.path === activeFile.path ? 'active' : ''}`}
              title={f.path}
              onClick={() => setSelectedFilePath(f.path)}
            >
              <span className="diff-file-primary">
                <FileCode2 size={12} className="diff-file-icon" aria-hidden="true" />
                <span className="diff-file-name mono">{fileName}</span>
                <span className="diff-file-stats mono">
                  <span style={{ color: 'var(--green)' }}>+{f.additions}</span>
                  <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>
                </span>
              </span>
              {dirPath && (
                <span className="diff-file-dir mono" title={f.path}>
                  {dirPath}
                </span>
              )}
            </button>
          );
        })}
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
            {t('diff.hint')}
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
            const lineNo = idx + 1;
            return (
              <div key={idx} className={`diff-line ${cls}`} data-line={lineNo}>
                <span className="diff-line-no">{lineNo}</span>
                <span
                  className="diff-line-code"
                  ref={(el) => setLineCodeRef(lineNo, el)}
                >
                  {line}
                </span>
                <button
                  type="button"
                  className="diff-line-annotate-btn"
                  title={t('diff.annotateLineTitle')}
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
            t('diff.askImmediatelyPrompt', {
              path: activeFile.path,
              quote: anchor.quote.exact,
            }),
          );
        }}
        onUploadAttachment={(req) => uploadAttachment(req)}
      />
    </div>
  );
};
