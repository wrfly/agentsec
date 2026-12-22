import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  Wrench,
  XCircle,
} from 'lucide-react';
import { buildCommentAnchor, getDomRangeTextOffsets } from '../review/anchoring';
import {
  applyCssReviewHighlights,
  clearCssReviewHighlights,
  scrollToResolvedAnnotation,
  type ResolvedHighlightEntry,
} from '../review/highlights';
import { formatCircledNumber, makeDraftKey, useReviewStore } from '../review/reviewStore';
import { getDaemonClient, useWorkbenchStore } from '../store/workbenchStore';
import type { Turn, TurnBlock } from '../types/protocol';
import { HighlightedCodeBlock, MarkdownRenderer, parseFencedCodeBlock } from './MarkdownRenderer';
import {
  SelectionAnnotationOverlay,
  type PendingSelection,
} from './SelectionAnnotationOverlay';

const ToolGroupBlock: React.FC<{ block: TurnBlock }> = ({ block }) => {
  const [expanded, setExpanded] = useState(false);
  const calls = block.tool_calls ?? [];

  return (
    <div className="tool-group">
      <button
        type="button"
        className="tool-group-summary"
        onClick={() => setExpanded((v) => !v)}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Wrench size={13} />
          <span>工具步骤（{calls.length} 项）</span>
        </span>
        <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
          {calls.map((c) => c.name).slice(0, 3).join(' · ')}
        </span>
      </button>

      {expanded && (
        <div className="tool-group-list">
          {calls.map((c, idx) => (
            <div key={c.id || idx} className="tool-call-row">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {c.status === 'done' ? (
                  <CheckCircle2 size={13} style={{ color: 'var(--green)' }} />
                ) : c.status === 'error' ? (
                  <XCircle size={13} style={{ color: 'var(--red)' }} />
                ) : (
                  <Loader2 size={13} style={{ color: 'var(--accent)' }} />
                )}
                <code className="mono">{c.name}</code>
                <span style={{ color: 'var(--text-secondary)' }}>{c.summary}</span>
              </span>
              {c.duration_ms !== undefined && (
                <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11 }}>
                  <Clock size={10} style={{ verticalAlign: -1, marginRight: 2 }} />
                  {c.duration_ms}ms
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

interface StreamViewProps {
  serverId: string;
  sessionName: string;
  turns: Turn[];
}

export const StreamView: React.FC<StreamViewProps> = ({
  serverId,
  sessionName,
  turns,
}) => {
  const { outlineOpen, sendMessage, uploadAttachment } = useWorkbenchStore();
  const drafts = useReviewStore((s) => s.drafts);
  const focusedItemId = useReviewStore((s) => s.focusedItemId);
  const focusNonce = useReviewStore((s) => s.focusNonce);
  const addItem = useReviewStore((s) => s.addItem);
  const setFocusedItemId = useReviewStore((s) => s.setFocusedItemId);

  const draft = drafts[makeDraftKey(serverId, sessionName)];
  const streamItems = useMemo(
    () => (draft?.items ?? []).filter((i) => i.anchor.source_type === 'turn'),
    [draft],
  );

  const blockElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const resolvedRef = useRef<Map<string, ResolvedHighlightEntry>>(new Map());
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null);

  const setBlockRef = useCallback((key: string, el: HTMLElement | null) => {
    if (el) blockElsRef.current.set(key, el);
    else blockElsRef.current.delete(key);
  }, []);

  // Apply Chromium CSS Custom Highlights API (zero DOM mutation)
  useEffect(() => {
    const containers = Array.from(blockElsRef.current.entries()).map(([key, element]) => {
      const [turnId, blockIdxStr] = key.split('::');
      const blockIdx = Number.parseInt(blockIdxStr, 10);
      return {
        element,
        matchesAnchor: (item: (typeof streamItems)[number]) =>
          item.anchor.turn_id === turnId && item.anchor.block_index === blockIdx,
      };
    });

    const resolved = applyCssReviewHighlights(containers, streamItems, focusedItemId);
    const nextMap = new Map<string, ResolvedHighlightEntry>();
    for (const entry of resolved) {
      nextMap.set(entry.item.id, entry);
    }
    resolvedRef.current = nextMap;

    return () => {
      clearCssReviewHighlights();
    };
  }, [turns, streamItems, focusedItemId]);

  // Bidirectional scroll when user focuses an annotation in Draft Tray
  useEffect(() => {
    if (!focusedItemId) return;
    const hit = resolvedRef.current.get(focusedItemId);
    if (hit?.range) {
      scrollToResolvedAnnotation(hit.range);
    }
  }, [focusedItemId, focusNonce, turns]);

  const outlineHeadings = useMemo(() => {
    const items: Array<{ id: string; label: string }> = [];
    for (const t of turns) {
      for (const b of t.blocks) {
        if (b.section_heading) {
          items.push({
            id: `block-${t.turn_id}-${b.block_index}`,
            label: b.section_heading,
          });
        }
      }
    }
    return items;
  }, [turns]);

  const handleMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      return;
    }
    const text = sel.toString().trim();
    if (!text) return;
    const range = sel.getRangeAt(0);

    for (const [key, el] of blockElsRef.current.entries()) {
      if (el.contains(range.commonAncestorContainer)) {
        const offsets = getDomRangeTextOffsets(el, range);
        if (!offsets) continue;
        const [turnId, blockIdxStr] = key.split('::');
        const blockIdx = Number.parseInt(blockIdxStr, 10);
        const turn = turns.find((t) => t.turn_id === turnId);
        const block = turn?.blocks.find((b) => b.block_index === blockIdx);
        const rect = range.getBoundingClientRect();

        const anchor = buildCommentAnchor({
          sourceType: 'turn',
          fullText: offsets.fullText,
          startOffset: offsets.start,
          endOffset: offsets.end,
          turnId,
          blockIndex: blockIdx,
          sectionHeading: block?.section_heading,
        });
        setPendingSelection({
          anchor,
          rect: { top: rect.top || 120, left: rect.left || 240 },
        });
        return;
      }
    }
  };

  return (
    <div className="stream-with-toc">
      <div className="scroll-pane" onMouseUp={handleMouseUp}>
        {turns.length === 0 ? (
          <div style={{ color: 'var(--text-muted)', padding: '32px 0', textAlign: 'center' }}>
            暂无结构化对话记录。可以直接在下方输入框发消息，或按 <span className="kbd">⌘J</span> 打开原生终端抽屉。
          </div>
        ) : (
          turns.map((turn) => (
            <article key={turn.turn_id} className={`turn-card ${turn.role}`}>
              <div className="turn-header">
                <span className="turn-author">
                  {turn.role === 'user'
                    ? 'You'
                    : turn.role === 'system'
                      ? 'System'
                      : turn.author || sessionName}
                </span>
                <span className="mono">{turn.timestamp}</span>
              </div>

              {turn.blocks.map((block) => {
                const key = `${turn.turn_id}::${block.block_index}`;
                const domId = `block-${turn.turn_id}-${block.block_index}`;
                const blockAnnotations = streamItems.filter(
                  (i) =>
                    i.anchor.turn_id === turn.turn_id &&
                    i.anchor.block_index === block.block_index,
                );

                if (block.type === 'tool_group') {
                  return <ToolGroupBlock key={key} block={block} />;
                }

                return (
                  <div key={key} id={domId} className="block-wrapper">
                    <div ref={(el) => setBlockRef(key, el)}>
                      {block.type === 'code' ? (
                        (() => {
                          const parsed = parseFencedCodeBlock(
                            block.raw_markdown,
                            block.language,
                          );
                          return (
                            <HighlightedCodeBlock
                              language={parsed.language}
                              code={parsed.code}
                            />
                          );
                        })()
                      ) : (
                        <MarkdownRenderer markdown={block.raw_markdown} />
                      )}
                    </div>

                    {blockAnnotations.length > 0 && (
                      <div className="block-badges">
                        {blockAnnotations.map((ann) => (
                          <button
                            key={ann.id}
                            type="button"
                            className={`annotation-badge-chip ${
                              focusedItemId === ann.id ? 'focused' : ''
                            }`}
                            onClick={() => setFocusedItemId(ann.id)}
                            title={ann.comment}
                          >
                            <span>{formatCircledNumber(ann.index)}</span>
                            <span
                              style={{
                                maxWidth: 220,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {ann.comment}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </article>
          ))
        )}
      </div>

      {outlineOpen && outlineHeadings.length > 0 && (
        <aside className="toc-sidebar" aria-label="章节大纲">
          <div className="toc-title">章节目录</div>
          {outlineHeadings.map((h) => (
            <button
              key={h.id}
              type="button"
              className="toc-link"
              onClick={() => {
                document
                  .getElementById(h.id)
                  ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
            >
              {h.label}
            </button>
          ))}
        </aside>
      )}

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
          void sendMessage(`针对引用「${anchor.quote.exact}」，请进一步说明：`);
        }}
        onUploadAttachment={(req) => uploadAttachment(req)}
      />
    </div>
  );
};
