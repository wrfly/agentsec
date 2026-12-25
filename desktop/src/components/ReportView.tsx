import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FileText, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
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
import type { ReportFileMeta } from '../types/protocol';
import { MarkdownRenderer } from './MarkdownRenderer';
import {
  SelectionAnnotationOverlay,
  type PendingSelection,
} from './SelectionAnnotationOverlay';

export const REPORT_LIST_OPEN_STORAGE_KEY = 'agentsec.desktop.report_list';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatReportMtime(rawMtime?: string): string {
  const s = (rawMtime || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      const now = new Date();
      const mmdd = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      return d.getFullYear() !== now.getFullYear()
        ? `${d.getFullYear()}-${mmdd} ${hhmm}`
        : `${mmdd} ${hhmm}`;
    }
  }
  return s;
}

export function loadReportListOpen(): boolean {
  try {
    const v = localStorage.getItem(REPORT_LIST_OPEN_STORAGE_KEY);
    if (v === 'false') return false;
    if (v === 'true') return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

export function saveReportListOpen(open: boolean): void {
  try {
    localStorage.setItem(REPORT_LIST_OPEN_STORAGE_KEY, String(open));
  } catch {
    // ignore storage errors
  }
}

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
  const { t } = useI18n();
  const {
    selectedReportPath,
    selectReport,
    sendMessage,
    uploadAttachment,
  } = useWorkbenchStore(
    useShallow((s) => ({
      selectedReportPath: s.selectedReportPath,
      selectReport: s.selectReport,
      sendMessage: s.sendMessage,
      uploadAttachment: s.uploadAttachment,
    })),
  );

  const draftKey = makeDraftKey(serverId, sessionName);
  const draft = useReviewStore((s) => s.drafts[draftKey]);
  const focusedItemId = useReviewStore((s) => s.focusedItemId);
  const focusNonce = useReviewStore((s) => s.focusNonce);
  const addItem = useReviewStore((s) => s.addItem);
  const setFocusedItemId = useReviewStore((s) => s.setFocusedItemId);

  const activePath = selectedReportPath || reports[0]?.path || '';
  const contentObj = useWorkbenchStore((s) =>
    activePath ? s.fileCache[`${serverId}::${activePath}`] : undefined,
  );
  const contentRef = useRef<HTMLDivElement>(null);
  const resolvedRef = useRef<Map<string, ResolvedHighlightEntry>>(new Map());
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null);
  const [reportListOpen, setReportListOpen] = useState<boolean>(() =>
    loadReportListOpen(),
  );

  const toggleReportList = useCallback(() => {
    setReportListOpen((prev) => {
      const next = !prev;
      saveReportListOpen(next);
      return next;
    });
  }, []);

  useEffect(() => {
    setPendingSelection(null);
  }, [serverId, sessionName, activePath]);

  useEffect(() => {
    if (activePath && !contentObj) {
      void selectReport(activePath);
    }
  }, [activePath, contentObj, selectReport]);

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
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !contentRef.current || !activePath) return;
    if (!sel.toString().trim()) return;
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
      rect: {
        top: rect.top || 120,
        left: rect.left || 240,
        bottom: rect.bottom || (rect.top || 120) + 20,
      },
      range: typeof range.cloneRange === 'function' ? range.cloneRange() : range,
    });
  };

  if (reports.length === 0) {
    return (
      <div className="scroll-pane" style={{ color: 'var(--text-muted)', textAlign: 'center' }}>
        {t('report.empty')}
      </div>
    );
  }

  return (
    <div className={`diff-layout ${reportListOpen ? '' : 'report-list-collapsed'}`}>
      {reportListOpen && (
        <div className="diff-file-list" aria-label={t('report.listAria')}>
          <div className="group-heading report-list-heading">
            <span>{t('report.listTitle')}</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm pane-collapse-btn"
              aria-label={t('report.collapseAria')}
              title={t('report.collapseAria')}
              onClick={toggleReportList}
            >
              <PanelLeftClose size={13} />
            </button>
          </div>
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
              <span
                className="mono"
                style={{ fontSize: 10.5, color: 'var(--text-muted)' }}
                title={r.mtime}
              >
                {formatReportMtime(r.mtime)}
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="scroll-pane" onMouseUp={handleMouseUp}>
        <div className="report-header-bar">
          {!reportListOpen && (
            <button
              type="button"
              className="btn btn-ghost btn-sm report-expand-btn"
              aria-label={t('report.expandAria')}
              title={t('report.expandAria')}
              onClick={toggleReportList}
            >
              <PanelLeftOpen size={13} />
              <span>{t('report.expandLabel', { count: reports.length })}</span>
            </button>
          )}
          <span className="mono report-header-path" title={activePath}>
            {activePath}
          </span>
        </div>

        <div ref={contentRef} style={{ maxWidth: reportListOpen ? 820 : 1040 }}>
          <MarkdownRenderer markdown={contentObj?.content ?? t('report.loading')} />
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
            t('report.askImmediatelyPrompt', {
              path: activePath,
              quote: anchor.quote.exact,
            }),
          );
        }}
        onUploadAttachment={(req) => uploadAttachment(req)}
      />
    </div>
  );
};
