import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerUpLeft,
  FileCode2,
  FileText,
  GitFork,
  Image as ImageIcon,
  ListTree,
  Loader2,
  Maximize2,
  Paperclip,
  Sparkles,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { buildCommentAnchor, getDomRangeTextOffsets } from '../review/anchoring';
import {
  isBatchReviewHeading,
  isBatchReviewTurn,
  parseBatchReviewText,
  parseBatchReviewTurn,
  type ParsedBatchReviewMessage,
} from '../review/batchReviewParser';
import {
  buildReplyTargetFromTurn,
  findReplySourceTurnId,
  isReplyQuoteHeading,
  isReplyQuoteTurn,
  parseReplyQuoteText,
  parseReplyQuoteTurn,
  type ParsedReplyQuoteMessage,
  type ReplyTarget,
} from '../review/replyQuote';
import {
  applyCssReviewHighlights,
  clearCssReviewHighlights,
  scrollToResolvedAnnotation,
  type ResolvedHighlightEntry,
} from '../review/highlights';
import { formatCircledNumber, makeDraftKey, useReviewStore } from '../review/reviewStore';
import {
  getCachedAttachmentPreview,
  getDaemonClient,
  getSessionPromptDialog,
  sessionCacheKey,
  shouldShowThinkingBubble,
  useWorkbenchStore,
  type PendingOutgoingMessage,
} from '../store/workbenchStore';
import type { Turn, TurnBlock, UploadedAttachment } from '../types/protocol';
import {
  extractChatChoices,
  formatQuickChoiceReply,
  type ExtractedChoiceSet,
} from '../utils/choiceExtractor';
import { HighlightedCodeBlock, MarkdownRenderer, parseFencedCodeBlock } from './MarkdownRenderer';
import {
  SelectionAnnotationOverlay,
  type PendingSelection,
} from './SelectionAnnotationOverlay';

const NEAR_BOTTOM_THRESHOLD_PX = 96;
const EMPTY_PENDING_OUTGOING: PendingOutgoingMessage[] = [];
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif);/i;
const BARE_TIME_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const ATT_HEADER_RE = /^\s*(?:附图[：:]|\[Attachments\])\s*$/i;
const ATT_BULLET_RE = /^\s*[-*]\s+(?:`([^`\n]+)`|(\S+))\s*$/;
const STANDALONE_UPLOADED_IMG_RE =
  /^\s*(?:[-*]\s+)?`?((?:\/|~\/)[^`\n]*\/(?:\.user_uploaded|attachments)\/[^`\n]+\.(?:png|jpe?g|webp|gif))`?\s*$/i;
const INTERNAL_BG_SYSTEM_RE =
  /^\s*(?:\[后台事件\]|\[agentsec(?:\s+通知|\s+进度|\s+提醒)\]|The following system message was injected by a \w+ hook:)/i;

/**
 * Filter out internal background wakeup system cards (`[后台事件]`, `[agentsec 通知]`,
 * `[agentsec 进度]`, `[agentsec 提醒]`, hook injections) so the chat stream only shows
 * human/agent dialogue and genuinely actionable system notices.
 */
export function isInternalBackgroundSystemTurn(turn: Turn): boolean {
  if (turn.role !== 'system') return false;
  const joined = (turn.blocks ?? [])
    .map((b) => String(b.raw_markdown || '').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!joined) return true;
  return INTERNAL_BG_SYSTEM_RE.test(joined);
}

export interface OutlineHeadingItem {
  id: string;
  label: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Format an ISO UTC / offset timestamp into the user's local timezone:
 * - Same local day as `now`: `HH:mm:ss` (e.g. `23:16:42`)
 * - Same local year, different day: `MM-DD HH:mm` (e.g. `12-22 23:16`)
 * - Different year: `YYYY-MM-DD HH:mm`
 * Preserves bare `HH:mm(:ss)` strings (e.g. unit test fixtures) as-is.
 */
export function formatTurnLocalTime(
  rawTimestamp: string,
  now: Date = new Date(),
): { display: string; full: string } {
  const raw = String(rawTimestamp || '').trim();
  if (!raw) return { display: '', full: '' };
  if (BARE_TIME_RE.test(raw)) {
    return { display: raw, full: raw };
  }
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) {
    return { display: raw, full: raw };
  }

  const y = dt.getFullYear();
  const m = pad2(dt.getMonth() + 1);
  const d = pad2(dt.getDate());
  const hh = pad2(dt.getHours());
  const mm = pad2(dt.getMinutes());
  const ss = pad2(dt.getSeconds());
  const full = `${y}-${m}-${d} ${hh}:${mm}:${ss}`;

  const sameYear = y === now.getFullYear();
  const sameDay =
    sameYear &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();

  if (sameDay) {
    return { display: `${hh}:${mm}:${ss}`, full };
  }
  if (sameYear) {
    return { display: `${m}-${d} ${hh}:${mm}`, full };
  }
  return { display: `${y}-${m}-${d} ${hh}:${mm}`, full };
}

function isLocalOrDataImageRef(candidate: string): boolean {
  const s = candidate.trim();
  if (!s) return false;
  if (RASTER_DATA_IMAGE_RE.test(s)) return true;
  if ((s.startsWith('/') || s.startsWith('~/')) && IMAGE_EXT_RE.test(s)) {
    return true;
  }
  return false;
}

/**
 * Extract attached raster image file paths from a Markdown block (`附图：` / `[Attachments]`
 * lists and standalone `.user_uploaded/` or `attachments/` image lines), returning cleaned
 * Markdown without ugly raw filesystem path lists.
 */
export function extractBlockImages(rawMarkdown: string): {
  cleanMarkdown: string;
  imagePaths: string[];
} {
  const raw = String(rawMarkdown || '');
  if (!raw.trim()) {
    return { cleanMarkdown: '', imagePaths: [] };
  }

  const lines = raw.split('\n');
  const imagePaths: string[] = [];
  const keptLines: string[] = [];

  const addImage = (p: string) => {
    const clean = p.trim();
    if (clean && !imagePaths.includes(clean)) {
      imagePaths.push(clean);
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (ATT_HEADER_RE.test(line)) {
      let j = i + 1;
      const remainingBullets: string[] = [];
      let sawAnyBullet = false;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (!nextLine.trim()) {
          j += 1;
          continue;
        }
        const bm = nextLine.match(ATT_BULLET_RE);
        if (!bm) break;
        sawAnyBullet = true;
        const candidate = (bm[1] || bm[2] || '').trim();
        if (isLocalOrDataImageRef(candidate)) {
          addImage(candidate);
        } else {
          remainingBullets.push(nextLine);
        }
        j += 1;
      }
      if (sawAnyBullet) {
        if (remainingBullets.length > 0) {
          keptLines.push(line, ...remainingBullets);
        }
        i = j;
        continue;
      }
    }

    const sm = line.match(STANDALONE_UPLOADED_IMG_RE);
    if (sm && sm[1]) {
      addImage(sm[1]);
      i += 1;
      continue;
    }

    keptLines.push(line);
    i += 1;
  }

  return {
    cleanMarkdown: keptLines.join('\n').trim(),
    imagePaths,
  };
}

function getFileBasename(filePath: string): string {
  if (/^data:image\//i.test(filePath)) return 'clipboard-image.png';
  const clean = filePath.replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || filePath;
}

/**
 * Extract deduplicated ATX section headings from assistant conversation turns,
 * ignoring user/system/report/tool turns and any BatchReview protocol headings.
 */
export function extractMeaningfulOutlineHeadings(turns: Turn[]): OutlineHeadingItem[] {
  const items: OutlineHeadingItem[] = [];
  for (const t of turns) {
    if (t.role !== 'assistant') continue;
    if (isBatchReviewTurn(t) || isReplyQuoteTurn(t)) continue;
    let lastHeadingInTurn = '';
    for (const b of t.blocks) {
      if (b.type === 'tool_group' || b.type === 'report') continue;
      const heading = (b.section_heading || '').trim();
      if (!heading || heading === lastHeadingInTurn) continue;
      if (isBatchReviewHeading(heading) || isReplyQuoteHeading(heading)) continue;
      lastHeadingInTurn = heading;
      items.push({
        id: `block-${t.turn_id}-${b.block_index}`,
        label: heading,
      });
    }
  }
  return items;
}

/**
 * Only show the Outline sidebar when there are >= 2 meaningful headings
 * that are NOT all repeating the exact same word (e.g. `reminder` x 20).
 */
export function shouldDisplayOutline(headings: OutlineHeadingItem[]): boolean {
  if (headings.length < 2) return false;
  const distinct = new Set(headings.map((h) => h.label.trim().toLowerCase()));
  return distinct.size >= 2;
}

/**
 * Returns true when an assistant turn contains at least one tool block and NO visible
 * text/markdown, code, image, or annotated reply blocks, so it renders directly without
 * an extra outer green assistant chat bubble wrapper.
 */
export function isToolOnlyAssistantTurn(
  turn: Turn,
  annotatedBlockIndices?: ReadonlySet<number>,
): boolean {
  if (turn.role !== 'assistant') return false;
  let hasToolBlock = false;
  for (const block of turn.blocks) {
    const blockType = String(block.type || '');
    if (
      blockType === 'tool_group' ||
      blockType === 'tool_call' ||
      blockType === 'tool_result'
    ) {
      hasToolBlock = true;
      continue;
    }
    if (blockType === 'code') {
      return false;
    }
    const { cleanMarkdown, imagePaths } = extractBlockImages(block.raw_markdown);
    if (
      cleanMarkdown ||
      imagePaths.length > 0 ||
      Boolean(annotatedBlockIndices?.has(block.block_index))
    ) {
      return false;
    }
  }
  return hasToolBlock;
}

function hasActiveDomTextSelection(): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') {
    return false;
  }
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
}

function prefersReducedMotion(): boolean {
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return true;
    }
  } catch {
    // ignore matchMedia errors in non-browser environments
  }
  return false;
}

const ChatImageThumb: React.FC<{
  serverId: string;
  imagePath: string;
  onPreview: (src: string, filename: string, rawPath: string) => void;
}> = ({ serverId, imagePath, onPreview }) => {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const filename = getFileBasename(imagePath);

  const previewSrc = useMemo(() => {
    if (RASTER_DATA_IMAGE_RE.test(imagePath) || /^blob:/i.test(imagePath)) return imagePath;
    if (/^data:/i.test(imagePath)) return '';
    const cached = getCachedAttachmentPreview(imagePath);
    if (cached) return cached;
    const client = getDaemonClient(serverId);
    if (client && typeof client.getImagePreviewUrl === 'function') {
      return client.getImagePreviewUrl(imagePath);
    }
    return '';
  }, [serverId, imagePath]);

  if (failed || !previewSrc) {
    return (
      <div
        className="chat-image-fallback"
        title={imagePath}
        data-testid="chat-image-fallback"
      >
        <ImageIcon size={14} style={{ flexShrink: 0 }} />
        <span className="mono">{filename}</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      className="chat-image-thumb-btn"
      title={t('stream.imagePreviewTitle', { filename })}
      aria-label={t('stream.imagePreviewAria', { filename })}
      onClick={() => onPreview(previewSrc, filename, imagePath)}
    >
      <img
        src={previewSrc}
        alt={filename}
        className="chat-image-thumb-img"
        loading="lazy"
        onError={() => setFailed(true)}
      />
      <span className="chat-image-thumb-overlay" aria-hidden="true">
        <Maximize2 size={12} />
      </span>
    </button>
  );
};

const SUBTASK_TOOL_NAMES = new Set([
  'invoke_subagent',
  'agent',
  'task',
  'delegate',
  'spawn_agent',
  'subagent',
  'swarm',
]);

function isSubtaskToolName(name: string): boolean {
  return SUBTASK_TOOL_NAMES.has(String(name || '').trim().toLowerCase());
}

const ToolGroupBlock: React.FC<{ block: TurnBlock }> = ({ block }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const calls = block.tool_calls ?? [];
  const subtaskCalls = calls.filter((c) => isSubtaskToolName(c.name));
  const hasSubtasks = subtaskCalls.length > 0;

  return (
    <div className="tool-group" data-testid="tool-group-block">
      <button
        type="button"
        className="tool-group-summary"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="tool-group-title">
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {hasSubtasks ? (
            <GitFork size={13} style={{ color: 'var(--purple)' }} />
          ) : (
            <Wrench size={13} />
          )}
          <span>{t('stream.toolGroupTitle', { count: calls.length })}</span>
          {hasSubtasks && (
            <span className="tag tool-group-subtask-pill">
              {t('stream.toolSubtaskBadge', { count: subtaskCalls.length })}
            </span>
          )}
        </span>
        <span className="mono tool-group-names">
          {hasSubtasks
            ? subtaskCalls
                .map((c) => (c.summary ? `${c.name}: ${c.summary}` : c.name))
                .slice(0, 2)
                .join(' · ')
            : calls
                .map((c) => c.name)
                .slice(0, 3)
                .join(' · ')}
        </span>
      </button>

      {expanded && (
        <div className="tool-group-list">
          {calls.map((c, idx) => {
            const preview = c.output_preview || '';
            const isSub = isSubtaskToolName(c.name);
            return (
              <div
                key={c.id || idx}
                className={`tool-call-item ${isSub ? 'is-subtask-call' : ''}`}
              >
                <div className="tool-call-row">
                  <span className="tool-call-main">
                    {c.status === 'done' ? (
                      <CheckCircle2 size={13} style={{ color: 'var(--green)', flexShrink: 0 }} />
                    ) : c.status === 'error' ? (
                      <XCircle size={13} style={{ color: 'var(--red)', flexShrink: 0 }} />
                    ) : (
                      <Loader2 size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    )}
                    {isSub && (
                      <Bot size={12} style={{ color: 'var(--purple)', flexShrink: 0 }} />
                    )}
                    <code className="mono">{c.name}</code>
                    {c.summary && (
                      <span className="tool-call-detail">{c.summary}</span>
                    )}
                  </span>
                  {c.duration_ms !== undefined && (
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11, flexShrink: 0 }}>
                      <Clock size={10} style={{ verticalAlign: -1, marginRight: 2 }} />
                      {c.duration_ms}ms
                    </span>
                  )}
                </div>
                {preview && (
                  <pre className="tool-call-output mono">{preview}</pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

interface LightboxState {
  src: string;
  filename: string;
  rawPath: string;
}

const LONG_QUOTE_CHAR_LIMIT = 240;
const LONG_QUOTE_LINE_LIMIT = 4;

const BatchReviewQuoteBlock: React.FC<{ quote: string }> = ({ quote }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const isLong =
    quote.length > LONG_QUOTE_CHAR_LIMIT ||
    quote.split('\n').length > LONG_QUOTE_LINE_LIMIT;

  return (
    <blockquote
      className="batch-review-quote"
      data-testid="batch-review-quote"
    >
      <div
        className={`batch-review-quote-text${isLong && !expanded ? ' is-clamped' : ''}`}
      >
        {quote}
      </div>
      {isLong && (
        <button
          type="button"
          className="batch-review-quote-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded
            ? t('stream.batchReviewCollapseQuote')
            : t('stream.batchReviewExpandQuote')}
        </button>
      )}
    </blockquote>
  );
};

const BatchReviewBubble: React.FC<{
  parsed: ParsedBatchReviewMessage;
  serverId: string;
  onPreviewImage: (src: string, filename: string, rawPath: string) => void;
}> = ({ parsed, serverId, onPreviewImage }) => {
  const { t } = useI18n();
  const showIndex = parsed.items.length > 1;

  return (
    <div className="batch-review-bubble" data-testid="batch-review-bubble">
      {parsed.routeMode === 'via_secretary' && parsed.originSession && (
        <div className="batch-review-origin" data-testid="batch-review-origin">
          {t('stream.batchReviewFrom', { session: parsed.originSession })}
        </div>
      )}

      {parsed.items.map((item, idx) => {
        const fileBadge = item.fileName
          ? item.lineRange
            ? `${item.fileName} ${item.lineRange}`
            : item.fileName
          : '';
        const imagePaths = item.attachments.filter((p) => isLocalOrDataImageRef(p));
        const otherFiles = item.attachments.filter((p) => !isLocalOrDataImageRef(p));

        return (
          <div
            key={`${item.index}-${idx}`}
            className="batch-review-item"
            data-testid="batch-review-item"
          >
            {(showIndex || fileBadge) && (
              <div className="batch-review-item-meta">
                {showIndex && (
                  <span
                    className="batch-review-index mono"
                    data-testid="batch-review-index"
                  >
                    #{item.index}
                  </span>
                )}
                {fileBadge && (
                  <span
                    className="batch-review-source-file mono"
                    title={item.filePath || item.fileName}
                    data-testid="batch-review-source-file"
                  >
                    {item.sourceType === 'git_diff' ? (
                      <FileCode2 size={11} style={{ flexShrink: 0 }} />
                    ) : (
                      <FileText size={11} style={{ flexShrink: 0 }} />
                    )}
                    <span>{fileBadge}</span>
                  </span>
                )}
              </div>
            )}

            {item.quote && <BatchReviewQuoteBlock quote={item.quote} />}

            {item.comment && (
              <div
                className="batch-review-comment"
                data-testid="batch-review-comment"
              >
                <MarkdownRenderer markdown={item.comment} />
              </div>
            )}

            {imagePaths.length > 0 && (
              <div className="chat-image-gallery" data-testid="chat-image-gallery">
                {imagePaths.map((imgPath) => (
                  <ChatImageThumb
                    key={imgPath}
                    serverId={serverId}
                    imagePath={imgPath}
                    onPreview={onPreviewImage}
                  />
                ))}
              </div>
            )}

            {otherFiles.length > 0 && (
              <div className="batch-review-attachment-chips">
                {otherFiles.map((filePath) => (
                  <span
                    key={filePath}
                    className="batch-review-file-chip mono"
                    title={filePath}
                  >
                    <Paperclip size={11} style={{ flexShrink: 0 }} />
                    <span>{getFileBasename(filePath)}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        );
      })}

      {parsed.remainingCount && parsed.remainingCount > 0 && (
        <div className="batch-review-more" data-testid="batch-review-more">
          {t('stream.batchReviewMoreItems', { count: parsed.remainingCount })}
        </div>
      )}

      {parsed.summaryNote && (
        <div className="batch-review-summary" data-testid="batch-review-summary">
          <div className="batch-review-summary-label">
            {t('stream.batchReviewSummary')}
          </div>
          <div className="batch-review-summary-body">
            <MarkdownRenderer markdown={parsed.summaryNote} />
          </div>
        </div>
      )}
    </div>
  );
};

const ReplyQuoteBubble: React.FC<{
  parsed: ParsedReplyQuoteMessage;
  sourceTurnId: string | null;
  serverId: string;
  onJumpToTurn: (turnId: string) => void;
  onPreviewImage: (src: string, filename: string, rawPath: string) => void;
  extraImagePaths?: string[];
  extraOtherAttachments?: UploadedAttachment[];
}> = ({
  parsed,
  sourceTurnId,
  serverId,
  onJumpToTurn,
  onPreviewImage,
  extraImagePaths,
  extraOtherAttachments,
}) => {
  const { t } = useI18n();
  const { cleanMarkdown, imagePaths } = useMemo(
    () => extractBlockImages(parsed.body),
    [parsed.body],
  );
  const allImagePaths = useMemo(() => {
    if (!extraImagePaths || extraImagePaths.length === 0) return imagePaths;
    const merged = [...imagePaths];
    for (const p of extraImagePaths) {
      if (p && !merged.includes(p)) merged.push(p);
    }
    return merged;
  }, [imagePaths, extraImagePaths]);

  return (
    <div className="reply-quote-bubble" data-testid="reply-quote-bubble">
      {sourceTurnId ? (
        <button
          type="button"
          className="reply-quote-ref is-clickable"
          data-testid="reply-quote-ref"
          title={t('stream.replyJumpTitle')}
          aria-label={t('stream.replyJumpAria', { excerpt: parsed.quote })}
          onClick={() => onJumpToTurn(sourceTurnId)}
        >
          <CornerUpLeft size={11} className="reply-quote-ref-icon" aria-hidden="true" />
          <span className="reply-quote-ref-text">{parsed.quote}</span>
        </button>
      ) : (
        <blockquote className="reply-quote-ref" data-testid="reply-quote-ref">
          <CornerUpLeft size={11} className="reply-quote-ref-icon" aria-hidden="true" />
          <span className="reply-quote-ref-text">{parsed.quote}</span>
        </blockquote>
      )}

      {cleanMarkdown && (
        <div className="reply-quote-body" data-testid="reply-quote-body">
          <MarkdownRenderer markdown={cleanMarkdown} />
        </div>
      )}

      {allImagePaths.length > 0 && (
        <div className="chat-image-gallery" data-testid="chat-image-gallery">
          {allImagePaths.map((imgPath) => (
            <ChatImageThumb
              key={imgPath}
              serverId={serverId}
              imagePath={imgPath}
              onPreview={onPreviewImage}
            />
          ))}
        </div>
      )}

      {extraOtherAttachments && extraOtherAttachments.length > 0 && (
        <div className="batch-review-attachment-chips">
          {extraOtherAttachments.map((att, idx) => {
            const fullPath = att.remote_path || att.path || att.filename;
            const label = att.filename || getFileBasename(fullPath);
            return (
              <span
                key={att.id || `${label}-${idx}`}
                className="batch-review-file-chip mono"
                title={fullPath}
              >
                <Paperclip size={11} style={{ flexShrink: 0 }} />
                <span>{label}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
};

const PendingOutgoingBubble: React.FC<{
  item: PendingOutgoingMessage;
  serverId: string;
  sessionKey: string;
  visibleTurns: Turn[];
  onJumpToTurn: (turnId: string) => void;
  onPreviewImage: (src: string, filename: string, rawPath: string) => void;
}> = ({ item, serverId, sessionKey, visibleTurns, onJumpToTurn, onPreviewImage }) => {
  const { t } = useI18n();
  const isoTimestamp = useMemo(
    () => new Date(item.createdAt).toISOString(),
    [item.createdAt],
  );
  const localTime = useMemo(
    () => formatTurnLocalTime(isoTimestamp),
    [isoTimestamp],
  );
  const parsedBatchReview = useMemo(
    () => parseBatchReviewText(item.text),
    [item.text],
  );
  const parsedReplyQuote = useMemo(
    () => (parsedBatchReview ? null : parseReplyQuoteText(item.text)),
    [item.text, parsedBatchReview],
  );
  const replySourceTurnId = useMemo(
    () =>
      parsedReplyQuote
        ? findReplySourceTurnId(
            visibleTurns,
            visibleTurns.length,
            parsedReplyQuote,
            sessionKey,
          )
        : null,
    [visibleTurns, parsedReplyQuote, sessionKey],
  );

  const { cleanMarkdown, imagePaths, otherAttachments } = useMemo(() => {
    if (parsedBatchReview) {
      return { cleanMarkdown: '', imagePaths: [] as string[], otherAttachments: [] as UploadedAttachment[] };
    }
    const extracted = parsedReplyQuote
      ? { cleanMarkdown: '', imagePaths: [] as string[] }
      : extractBlockImages(item.text);
    const images = [...extracted.imagePaths];
    const others: UploadedAttachment[] = [];

    for (const att of item.attachments ?? []) {
      const candidate =
        att.remote_path || att.path || att.preview_data_url || '';
      const isImg =
        String(att.mime_type || '').toLowerCase().startsWith('image/') ||
        isLocalOrDataImageRef(candidate);
      if (isImg && candidate) {
        if (!images.includes(candidate)) {
          images.push(candidate);
        }
      } else if (att.filename || att.remote_path || att.path) {
        others.push(att);
      }
    }

    return {
      cleanMarkdown: extracted.cleanMarkdown,
      imagePaths: images,
      otherAttachments: others,
    };
  }, [item.text, item.attachments, parsedBatchReview, parsedReplyQuote]);

  const statusLabel =
    item.status === 'sending'
      ? t('stream.outgoingSending')
      : t('stream.outgoingQueued');

  return (
    <div
      className={`turn-row user turn-row-pending is-${item.status}`}
      data-testid="pending-outgoing-bubble"
      data-pending-status={item.status}
      data-client-id={item.clientId}
    >
      <article
        className={`turn-card user turn-card-pending is-${item.status}${
          parsedBatchReview ? ' turn-card-batch-review' : ''
        }${parsedReplyQuote ? ' turn-card-reply-quote' : ''}`}
        aria-busy={item.status === 'sending'}
      >
        {parsedBatchReview ? (
          <BatchReviewBubble
            parsed={parsedBatchReview}
            serverId={serverId}
            onPreviewImage={onPreviewImage}
          />
        ) : parsedReplyQuote ? (
          <ReplyQuoteBubble
            parsed={parsedReplyQuote}
            sourceTurnId={replySourceTurnId}
            serverId={serverId}
            onJumpToTurn={onJumpToTurn}
            onPreviewImage={onPreviewImage}
            extraImagePaths={imagePaths}
            extraOtherAttachments={otherAttachments}
          />
        ) : (
          <div className="block-wrapper">
            {cleanMarkdown && <MarkdownRenderer markdown={cleanMarkdown} />}

            {imagePaths.length > 0 && (
              <div className="chat-image-gallery" data-testid="chat-image-gallery">
                {imagePaths.map((imgPath) => (
                  <ChatImageThumb
                    key={imgPath}
                    serverId={serverId}
                    imagePath={imgPath}
                    onPreview={onPreviewImage}
                  />
                ))}
              </div>
            )}

            {otherAttachments.length > 0 && (
              <div className="batch-review-attachment-chips">
                {otherAttachments.map((att, idx) => {
                  const fullPath = att.remote_path || att.path || att.filename;
                  const label = att.filename || getFileBasename(fullPath);
                  return (
                    <span
                      key={att.id || `${label}-${idx}`}
                      className="batch-review-file-chip mono"
                      title={fullPath}
                    >
                      <Paperclip size={11} style={{ flexShrink: 0 }} />
                      <span>{label}</span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div
          className="pending-outgoing-footer"
          data-testid="pending-outgoing-status"
          role="status"
          aria-live="polite"
        >
          {item.status === 'sending' ? (
            <Loader2
              size={11}
              className="pending-outgoing-status-icon is-spinning"
              aria-hidden="true"
            />
          ) : (
            <Clock
              size={11}
              className="pending-outgoing-status-icon"
              aria-hidden="true"
            />
          )}
          <span>{statusLabel}</span>
        </div>
      </article>
      {localTime.display && (
        <time
          className="mono turn-time turn-time-outside"
          dateTime={isoTimestamp}
          title={localTime.full}
        >
          {localTime.display}
        </time>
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
  const { t } = useI18n();
  const { outlineOpen, toggleOutline, sendMessage, uploadAttachment, setReplyTarget } =
    useWorkbenchStore();
  const sessionKey = sessionCacheKey(serverId, sessionName);
  const activeReplyTarget = useWorkbenchStore(
    (s) => s.replyTargetBySession[sessionKey] ?? null,
  );
  const sessionMeta = useWorkbenchStore((s) =>
    s.servers[serverId]?.state?.sessions.find((sess) => sess.name === sessionName),
  );
  const turnsResp = useWorkbenchStore((s) => s.turnsCache[sessionKey]);
  const tuiState = turnsResp?.tui_state;
  const activeDialog = sessionMeta
    ? getSessionPromptDialog(sessionMeta, turnsResp)
    : (tuiState?.prompt_dialog ?? null);
  const hasActiveQuestionDialog = activeDialog?.kind === 'question';
  const hasPendingReply = useWorkbenchStore((s) =>
    Boolean(s.pendingReplyBySession[sessionKey]),
  );
  const pendingOutgoing = useWorkbenchStore(
    (s) => s.pendingOutgoingBySession[sessionKey] ?? EMPTY_PENDING_OUTGOING,
  );
  const showThinking = useMemo(
    () =>
      shouldShowThinkingBubble({
        session: sessionMeta,
        tuiState,
        turns,
        pendingReply: hasPendingReply,
      }),
    [sessionMeta, tuiState, turns, hasPendingReply],
  );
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

  const scrollPaneRef = useRef<HTMLDivElement | null>(null);
  const initialScrolledSessionRef = useRef<string | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const prevTurnsRef = useRef<Turn[]>(turns);
  const prevShowThinkingRef = useRef<boolean>(showThinking);
  const prevPendingIdsRef = useRef<string[]>(
    pendingOutgoing.map((p) => p.clientId),
  );
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);

  const blockElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const turnElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const resolvedRef = useRef<Map<string, ResolvedHighlightEntry>>(new Map());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | null>(null);
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null);
  const [quickChoiceState, setQuickChoiceState] = useState<{
    turnId: string;
    key: string;
    reply: string;
    status: 'submitting' | 'submitted';
  } | null>(null);
  const quickChoiceLockRef = useRef(false);
  const quickChoiceReqIdRef = useRef(0);

  const visibleTurns = useMemo(
    () => turns.filter((turn) => !isInternalBackgroundSystemTurn(turn)),
    [turns],
  );

  const latestQuickChoices = useMemo<{
    turnId: string;
    extracted: ExtractedChoiceSet;
  } | null>(() => {
    if (hasActiveQuestionDialog) return null;
    let lastDialogueTurn: Turn | null = null;
    for (let i = visibleTurns.length - 1; i >= 0; i -= 1) {
      const turn = visibleTurns[i];
      if (turn.role === 'user' || turn.role === 'assistant') {
        lastDialogueTurn = turn;
        break;
      }
    }
    if (!lastDialogueTurn || lastDialogueTurn.role !== 'assistant') {
      return null;
    }
    const markdownParts: string[] = [];
    for (const block of lastDialogueTurn.blocks) {
      if (
        block.type === 'tool_group' ||
        block.type === 'code' ||
        block.type === 'report'
      ) {
        continue;
      }
      const { cleanMarkdown } = extractBlockImages(block.raw_markdown);
      if (cleanMarkdown) {
        markdownParts.push(cleanMarkdown);
      }
    }
    const joined = markdownParts.join('\n\n').trim();
    if (!joined) return null;
    const extracted = extractChatChoices(joined);
    if (!extracted) return null;
    return {
      turnId: lastDialogueTurn.turn_id,
      extracted,
    };
  }, [hasActiveQuestionDialog, visibleTurns]);

  const handleQuickChoiceClick = useCallback(
    async (
      turnId: string,
      decisionNumber: number | undefined,
      choiceKey: string,
    ) => {
      if (quickChoiceLockRef.current) return;
      if (quickChoiceState && quickChoiceState.turnId === turnId) return;
      const reply = formatQuickChoiceReply(decisionNumber, choiceKey);
      const reqId = ++quickChoiceReqIdRef.current;
      quickChoiceLockRef.current = true;
      setQuickChoiceState({
        turnId,
        key: choiceKey,
        reply,
        status: 'submitting',
      });
      try {
        await sendMessage(reply);
        if (quickChoiceReqIdRef.current !== reqId) return;
        setQuickChoiceState((prev) =>
          prev && prev.turnId === turnId && prev.key === choiceKey
            ? { ...prev, status: 'submitted' }
            : prev,
        );
      } catch {
        if (quickChoiceReqIdRef.current !== reqId) return;
        setQuickChoiceState((prev) =>
          prev && prev.turnId === turnId && prev.key === choiceKey ? null : prev,
        );
      } finally {
        if (quickChoiceReqIdRef.current === reqId) {
          quickChoiceLockRef.current = false;
        }
      }
    },
    [quickChoiceState, sendMessage],
  );
  const setBlockRef = useCallback((key: string, el: HTMLElement | null) => {
    if (el) blockElsRef.current.set(key, el);
    else blockElsRef.current.delete(key);
  }, []);
  const setTurnRef = useCallback((turnId: string, el: HTMLElement | null) => {
    if (el) turnElsRef.current.set(turnId, el);
    else turnElsRef.current.delete(turnId);
  }, []);

  const handleReplyToTurn = useCallback(
    (target: ReplyTarget) => {
      setReplyTarget(serverId, sessionName, target);
    },
    [serverId, sessionName, setReplyTarget],
  );

  const handleJumpToTurn = useCallback((targetTurnId: string) => {
    const el = turnElsRef.current.get(targetTurnId);
    if (!el) return;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'center',
      });
    }
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setHighlightedTurnId(targetTurnId);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedTurnId((cur) => (cur === targetTurnId ? null : cur));
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollPaneRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    isNearBottomRef.current = true;
    setShowJumpBottom(false);
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollPaneRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
    isNearBottomRef.current = near;
    if (near) {
      setShowJumpBottom(false);
    }
  }, []);

  // Close image lightbox on Escape (capture phase so breadcrumb Escape doesn't fire)
  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setLightbox(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [lightbox]);

  // Reset scroll tracking when switching sessions
  useEffect(() => {
    isNearBottomRef.current = true;
    setShowJumpBottom(false);
    setPendingSelection(null);
    setLightbox(null);
    quickChoiceReqIdRef.current += 1;
    setQuickChoiceState(null);
    quickChoiceLockRef.current = false;
    setHighlightedTurnId(null);
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    prevTurnsRef.current = turns;
    prevShowThinkingRef.current = showThinking;
    prevPendingIdsRef.current = pendingOutgoing.map((p) => p.clientId);
    if (turns.length === 0 && pendingOutgoing.length === 0 && !showThinking) {
      initialScrolledSessionRef.current = null;
    }
  }, [sessionKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setQuickChoiceState((prev) => {
      if (!prev) return null;
      if (!latestQuickChoices || prev.turnId !== latestQuickChoices.turnId) {
        return null;
      }
      return prev;
    });
  }, [latestQuickChoices?.turnId]);

  // Auto-scroll to bottom on initial session load / switch, immediate scroll on new
  // optimistic outgoing bubble, smart follow-scroll on new turns, and smooth
  // stick-to-bottom when the dynamic thinking bubble appears
  useEffect(() => {
    const turnsChanged = prevTurnsRef.current !== turns;
    const thinkingAppeared = !prevShowThinkingRef.current && showThinking;
    const prevPendingSet = new Set(prevPendingIdsRef.current);
    const hasNewPendingOutgoing = pendingOutgoing.some(
      (p) => !prevPendingSet.has(p.clientId),
    );
    prevTurnsRef.current = turns;
    prevShowThinkingRef.current = showThinking;
    prevPendingIdsRef.current = pendingOutgoing.map((p) => p.clientId);

    const el = scrollPaneRef.current;
    if (!el || (turns.length === 0 && pendingOutgoing.length === 0 && !showThinking)) return;

    if (initialScrolledSessionRef.current !== sessionKey) {
      el.scrollTop = el.scrollHeight;
      initialScrolledSessionRef.current = sessionKey;
      isNearBottomRef.current = true;
      setShowJumpBottom(false);
      return;
    }

    // Always scroll to bottom immediately when the user just sent a new message
    if (hasNewPendingOutgoing) {
      el.scrollTop = el.scrollHeight;
      isNearBottomRef.current = true;
      setShowJumpBottom(false);
      return;
    }

    // Never hijack scroll while user is actively selecting text or annotating
    if (pendingSelection || hasActiveDomTextSelection()) {
      return;
    }

    if (isNearBottomRef.current) {
      if (
        thinkingAppeared &&
        !turnsChanged &&
        typeof el.scrollTo === 'function' &&
        !prefersReducedMotion()
      ) {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      } else {
        el.scrollTop = el.scrollHeight;
      }
      setShowJumpBottom(false);
    } else if (turnsChanged) {
      setShowJumpBottom(true);
    }
  }, [sessionKey, turns, pendingOutgoing, showThinking, pendingSelection]);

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

  const outlineHeadings = useMemo(
    () => extractMeaningfulOutlineHeadings(turns),
    [turns],
  );
  const hasMeaningfulOutline = useMemo(
    () => shouldDisplayOutline(outlineHeadings),
    [outlineHeadings],
  );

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
          rect: {
            top: rect.top || 120,
            left: rect.left || 240,
            bottom: rect.bottom || (rect.top || 120) + 20,
          },
          range: typeof range.cloneRange === 'function' ? range.cloneRange() : range,
        });
        return;
      }
    }
  };

  return (
    <div className="stream-with-toc">
      <div
        ref={scrollPaneRef}
        className="scroll-pane chat-scroll-pane"
        data-testid="stream-scroll-pane"
        onScroll={handleScroll}
        onMouseUp={handleMouseUp}
      >
        {visibleTurns.length === 0 && pendingOutgoing.length === 0 && !showThinking ? (
          <div style={{ color: 'var(--text-muted)', padding: '32px 0', textAlign: 'center' }}>
            {t('stream.emptyBeforeKbd')} <span className="kbd">⌘J</span> {t('stream.emptyAfterKbd')}
          </div>
        ) : (
          <>
            {visibleTurns.map((turn, turnIdx) => {
            const localTime = formatTurnLocalTime(turn.timestamp);
            const isSystem = turn.role === 'system';
            const annotatedBlockIndices = new Set(
              streamItems
                .filter((i) => i.anchor.turn_id === turn.turn_id)
                .map((i) => i.anchor.block_index)
                .filter((idx): idx is number => typeof idx === 'number'),
            );
            const isToolOnly = isToolOnlyAssistantTurn(
              turn,
              annotatedBlockIndices,
            );
            const parsedBatchReview =
              turn.role === 'user' ? parseBatchReviewTurn(turn) : null;
            const turnQuickChoices =
              !isToolOnly &&
              latestQuickChoices &&
              latestQuickChoices.turnId === turn.turn_id
                ? latestQuickChoices.extracted
                : null;
            const parsedReplyQuote =
              turn.role === 'user' && !parsedBatchReview
                ? parseReplyQuoteTurn(turn)
                : null;
            const replySourceTurnId = parsedReplyQuote
              ? findReplySourceTurnId(
                  visibleTurns,
                  turnIdx,
                  parsedReplyQuote,
                  sessionKey,
                )
              : null;
            const replyTarget =
              !isSystem && !isToolOnly ? buildReplyTargetFromTurn(turn) : null;
            const isReplyActive =
              Boolean(replyTarget) &&
              activeReplyTarget?.turnId === turn.turn_id;

            return (
              <div
                key={turn.turn_id}
                ref={(el) => setTurnRef(turn.turn_id, el)}
                data-turn-id={turn.turn_id}
                className={`turn-row ${turn.role}${
                  highlightedTurnId === turn.turn_id
                    ? ' is-reply-target-highlight'
                    : ''
                }`}
              >
                <div className="turn-bubble-wrap">
                  <article
                    className={`turn-card ${turn.role}${
                      isToolOnly ? ' turn-card-tool-only' : ''
                    }${parsedBatchReview ? ' turn-card-batch-review' : ''}${
                      parsedReplyQuote ? ' turn-card-reply-quote' : ''
                    }`}
                  >
                    {isSystem && (
                      <div className="turn-header">
                        <span className="turn-author">{t('stream.authorSystem')}</span>
                        {localTime.display && (
                          <time
                            className="mono turn-time"
                            dateTime={turn.timestamp}
                            title={localTime.full}
                          >
                            {localTime.display}
                          </time>
                        )}
                      </div>
                    )}

                    {parsedBatchReview ? (
                      <BatchReviewBubble
                        parsed={parsedBatchReview}
                        serverId={serverId}
                        onPreviewImage={(src, filename, rawPath) =>
                          setLightbox({ src, filename, rawPath })
                        }
                      />
                    ) : parsedReplyQuote ? (
                      <ReplyQuoteBubble
                        parsed={parsedReplyQuote}
                        sourceTurnId={replySourceTurnId}
                        serverId={serverId}
                        onJumpToTurn={handleJumpToTurn}
                        onPreviewImage={(src, filename, rawPath) =>
                          setLightbox({ src, filename, rawPath })
                        }
                      />
                    ) : turn.blocks.map((block) => {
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

                    if (block.type === 'code') {
                      const parsed = parseFencedCodeBlock(
                        block.raw_markdown,
                        block.language,
                      );
                      return (
                        <div key={key} id={domId} className="block-wrapper">
                          <div ref={(el) => setBlockRef(key, el)}>
                            <HighlightedCodeBlock
                              language={parsed.language}
                              code={parsed.code}
                            />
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
                    }

                    const { cleanMarkdown, imagePaths } = extractBlockImages(
                      block.raw_markdown,
                    );

                    if (!cleanMarkdown && imagePaths.length === 0 && blockAnnotations.length === 0) {
                      return null;
                    }

                    return (
                      <div key={key} id={domId} className="block-wrapper">
                        {cleanMarkdown && (
                          <div ref={(el) => setBlockRef(key, el)}>
                            <MarkdownRenderer markdown={cleanMarkdown} />
                          </div>
                        )}

                        {imagePaths.length > 0 && (
                          <div className="chat-image-gallery" data-testid="chat-image-gallery">
                            {imagePaths.map((imgPath) => (
                              <ChatImageThumb
                                key={imgPath}
                                serverId={serverId}
                                imagePath={imgPath}
                                onPreview={(src, filename, rawPath) =>
                                  setLightbox({ src, filename, rawPath })
                                }
                              />
                            ))}
                          </div>
                        )}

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

                    {turnQuickChoices && (
                      <div
                        className="quick-choice-bar"
                        role="group"
                        aria-label={t('quickChoice.chatGroupAria')}
                        data-testid="chat-quick-choices"
                        data-decision-number={
                          turnQuickChoices.decisionNumber !== undefined
                            ? String(turnQuickChoices.decisionNumber)
                            : undefined
                        }
                      >
                        <div className="quick-choice-list">
                          {turnQuickChoices.choices.map((choice) => {
                            const reply = formatQuickChoiceReply(
                              turnQuickChoices.decisionNumber,
                              choice.key,
                            );
                            const isLocked = Boolean(
                              quickChoiceState &&
                                quickChoiceState.turnId === turn.turn_id,
                            );
                            const isThisActive = Boolean(
                              quickChoiceState &&
                                quickChoiceState.turnId === turn.turn_id &&
                                quickChoiceState.key === choice.key,
                            );
                            const isThisSubmitting =
                              isThisActive &&
                              quickChoiceState?.status === 'submitting';
                            const isThisSubmitted =
                              isThisActive &&
                              quickChoiceState?.status === 'submitted';

                            return (
                              <button
                                key={choice.key}
                                type="button"
                                className={`quick-choice-btn${
                                  choice.recommended ? ' recommended' : ''
                                }${isThisSubmitted ? ' submitted' : ''}${
                                  isThisSubmitting ? ' submitting' : ''
                                }`}
                                disabled={isLocked}
                                title={choice.fullText}
                                data-choice-key={choice.key}
                                data-recommended={
                                  choice.recommended ? 'true' : undefined
                                }
                                aria-label={
                                  choice.recommended
                                    ? t('quickChoice.chatBtnRecommendedAria', {
                                        key: choice.key,
                                        label: choice.label,
                                        reply,
                                      })
                                    : t('quickChoice.chatBtnAria', {
                                        key: choice.key,
                                        label: choice.label,
                                        reply,
                                      })
                                }
                                onClick={() =>
                                  void handleQuickChoiceClick(
                                    turn.turn_id,
                                    turnQuickChoices.decisionNumber,
                                    choice.key,
                                  )
                                }
                              >
                                <span
                                  className="quick-choice-key mono"
                                  aria-hidden="true"
                                >
                                  {isThisSubmitting ? (
                                    <Loader2 size={11} className="spin" />
                                  ) : isThisSubmitted ? (
                                    <Check size={11} />
                                  ) : (
                                    choice.key
                                  )}
                                </span>
                                <span className="quick-choice-label">
                                  {choice.label}
                                </span>
                                {choice.recommended && (
                                  <span className="quick-choice-rec-badge">
                                    <Sparkles size={10} aria-hidden="true" />
                                    <span>{t('quickChoice.recommended')}</span>
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>

                        {quickChoiceState &&
                          quickChoiceState.turnId === turn.turn_id && (
                            <div
                              className="quick-choice-status"
                              role="status"
                              aria-live="polite"
                              data-testid="chat-quick-choice-status"
                            >
                              {quickChoiceState.status === 'submitting' ? (
                                <>
                                  <Loader2
                                    size={11}
                                    className="spin"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {t('quickChoice.sending', {
                                      reply: quickChoiceState.reply,
                                    })}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <Check size={11} aria-hidden="true" />
                                  <span>
                                    {t('quickChoice.sent', {
                                      reply: quickChoiceState.reply,
                                    })}
                                  </span>
                                </>
                              )}
                            </div>
                          )}
                      </div>
                    )}
                  </article>

                  {replyTarget && (
                    <button
                      type="button"
                      className={`turn-reply-btn${isReplyActive ? ' is-active' : ''}`}
                      data-testid="turn-reply-btn"
                      title={t('stream.replyTitle')}
                      aria-label={t('stream.replyAria')}
                      onClick={() => handleReplyToTurn(replyTarget)}
                    >
                      <CornerUpLeft size={12} aria-hidden="true" />
                      <span>{t('stream.reply')}</span>
                    </button>
                  )}
                </div>
                {!isSystem && localTime.display && (
                  <time
                    className="mono turn-time turn-time-outside"
                    dateTime={turn.timestamp}
                    title={localTime.full}
                  >
                    {localTime.display}
                  </time>
                )}
              </div>
            );
          })}

            {pendingOutgoing.map((item) => (
              <PendingOutgoingBubble
                key={item.clientId}
                item={item}
                serverId={serverId}
                sessionKey={sessionKey}
                visibleTurns={visibleTurns}
                onJumpToTurn={handleJumpToTurn}
                onPreviewImage={(src, filename, rawPath) =>
                  setLightbox({ src, filename, rawPath })
                }
              />
            ))}

            {showThinking && (
              <div
                className="turn-row assistant thinking-bubble-row"
                data-testid="thinking-bubble"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                <div className="turn-card assistant thinking-bubble-card">
                  <span className="thinking-dots" aria-hidden="true">
                    <span className="thinking-dot" />
                    <span className="thinking-dot" />
                    <span className="thinking-dot" />
                  </span>
                  <span className="thinking-bubble-label">
                    {t('stream.thinkingBubble')}
                  </span>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {showJumpBottom && (
        <button
          type="button"
          className="btn btn-sm btn-primary stream-jump-bottom-btn"
          onClick={scrollToBottom}
        >
          <ArrowDown size={12} />
          <span>{t('stream.jumpBottom')}</span>
        </button>
      )}

      {!outlineOpen && hasMeaningfulOutline && (
        <button
          type="button"
          className="btn btn-sm toc-expand-pill"
          aria-label={t('stream.tocExpandAria')}
          title={t('stream.tocExpandAria')}
          onClick={toggleOutline}
        >
          <ListTree size={12} />
          <span>{t('stream.tocExpandLabel', { count: outlineHeadings.length })}</span>
        </button>
      )}

      {outlineOpen && hasMeaningfulOutline && (
        <aside className="toc-sidebar" aria-label={t('stream.tocAria')}>
          <div className="toc-header-row">
            <span className="toc-title" style={{ marginBottom: 0 }}>
              {t('stream.tocTitle')}
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm icon-only-btn"
              aria-label={t('stream.tocCollapseAria')}
              title={t('stream.tocCollapseTitle')}
              onClick={toggleOutline}
            >
              <X size={12} />
            </button>
          </div>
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

      {lightbox && (
        <div
          className="image-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('stream.lightboxAria', { filename: lightbox.filename })}
          onClick={() => setLightbox(null)}
        >
          <div
            className="image-lightbox-content"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="image-lightbox-topbar">
              <span className="mono image-lightbox-caption" title={lightbox.rawPath}>
                {lightbox.filename}
              </span>
              <button
                type="button"
                className="btn btn-sm image-lightbox-close"
                aria-label={t('stream.lightboxCloseAria')}
                onClick={() => setLightbox(null)}
              >
                <X size={14} />
                <span>{t('stream.lightboxClose')}</span>
              </button>
            </div>
            <img
              src={lightbox.src}
              alt={lightbox.filename}
              className="image-lightbox-img"
            />
          </div>
        </div>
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
          void sendMessage(t('stream.askImmediatelyPrompt', { quote: anchor.quote.exact }));
        }}
        onUploadAttachment={(req) => uploadAttachment(req)}
      />
    </div>
  );
};
