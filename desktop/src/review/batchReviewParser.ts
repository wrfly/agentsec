import type { ReviewDraft, Turn } from '../types/protocol';

export type BatchReviewSourceType =
  | 'turn'
  | 'report_file'
  | 'git_diff'
  | 'tmux_capture_block'
  | 'unknown';

export interface ParsedBatchReviewItem {
  index: number;
  sourceType: BatchReviewSourceType;
  filePath?: string;
  fileName?: string;
  lineRange?: string;
  sectionHeading?: string;
  quote: string;
  comment: string;
  attachments: string[];
}

export interface ParsedBatchReviewMessage {
  routeMode: 'direct' | 'via_secretary';
  originSession?: string;
  items: ParsedBatchReviewItem[];
  summaryNote?: string;
  remainingCount?: number;
}

const HEADER_RE = /^\s*\[(?:BatchReview\s+[^\]]+|agentsec\s+划词批注[^\]]*)\](.*)$/i;
const BATCH_REVIEW_ID_RE = /\[BatchReview\s+(rev-[^\s\]]+)\]/i;
const BATCH_REVIEW_HEADING_RE =
  /^(?:批注\s*)?#\d+\s+(?:`?(?:turn|report_file|git_diff|tmux_capture_block)`?\b|·)/i;
const ORIGIN_SESSION_RE = /^\s*-\s*原会话\s*[:：]\s*`?([^`\n]+?)`?\s*$/;
const ITEM_HEAD_RE = /^\s*###\s+(?:批注\s*)?#(\d+)\b(.*)$/;
const SUMMARY_HEAD_RE = /^\s*###\s+(?:总体补充|Summary|补充说明)\s*$/i;
const INLINE_SUMMARY_RE = /^\s*\*\*总体补充\*\*\s*[:：]\s*(.+)$/;
const COMMENT_PREFIX_RE = /^\s*(?:\*\*批注\/指令\*\*|批注\/指令|批注|指令)\s*[:：]\s*(.*)$/;
const ATTACHMENTS_HEAD_RE = /^\s*(?:\*\*附图\/附件\*\*|附图\/附件)\s*[:：]\s*$/;
const ATTACHMENT_BULLET_RE = /^\s*[-*]\s+(?:`([^`\n]+)`|(\S+))\s*$/;
const COMPACT_ITEM_RE = /^\s*[-*]\s+#(\d+)\s+(.+)$/;
const COMPACT_REMAINING_RE = /^\s*[-*]\s+[….]+\s*以及其余\s+(\d+)\s+条批注/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

const KNOWN_SOURCE_TYPES = new Set<BatchReviewSourceType>([
  'turn',
  'report_file',
  'git_diff',
  'tmux_capture_block',
]);

function stripBackticks(value: string): string {
  const s = value.trim();
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function getCleanBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) || filePath : normalized;
}

function looksLikeFilePath(candidate: string, hasLineRange: boolean): boolean {
  if (!candidate) return false;
  if (hasLineRange) return true;
  if (candidate.includes('/') || candidate.includes('\\')) return true;
  if (/\.[A-Za-z0-9]{1,8}$/.test(candidate)) return true;
  return false;
}

function parseAnchorLocation(rawLocation: string): {
  sourceType: BatchReviewSourceType;
  filePath?: string;
  fileName?: string;
  lineRange?: string;
  sectionHeading?: string;
} {
  const trimmed = rawLocation.trim().replace(/^[·:：\-\s]+/, '').trim();
  if (!trimmed) {
    return { sourceType: 'unknown' };
  }

  const segments = trimmed
    .split(/\s*·\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  let sourceType: BatchReviewSourceType = 'unknown';
  if (segments.length > 0) {
    const first = stripBackticks(segments[0]).toLowerCase() as BatchReviewSourceType;
    if (KNOWN_SOURCE_TYPES.has(first)) {
      sourceType = first;
      segments.shift();
    }
  }

  let filePath: string | undefined;
  let fileName: string | undefined;
  let lineRange: string | undefined;
  let sectionHeading: string | undefined;

  for (const seg of segments) {
    if (/^sha256:\S+$/i.test(seg)) continue;
    if (/^turn\s+/i.test(seg)) continue;
    if (/^block\s+#\d+/i.test(seg)) continue;

    const secMatch = seg.match(/^节「(.+)」$/);
    if (secMatch && secMatch[1]) {
      sectionHeading = secMatch[1].trim();
      continue;
    }

    if (!filePath) {
      const locMatch = seg.match(/^`?([^`\n]+?)`?(?:\s+(L\d+(?:-L?\d+)?))?$/);
      if (locMatch) {
        const candidate = locMatch[1].trim();
        const candidateLines = locMatch[2]?.trim();
        const isFileSource =
          sourceType === 'report_file' || sourceType === 'git_diff';
        if (
          isFileSource ||
          (sourceType !== 'turn' &&
            looksLikeFilePath(candidate, Boolean(candidateLines)))
        ) {
          filePath = candidate;
          fileName = getCleanBasename(candidate);
          if (candidateLines) {
            lineRange = candidateLines;
          }
        }
      }
    }
  }

  return {
    sourceType,
    ...(filePath ? { filePath, fileName } : {}),
    ...(lineRange ? { lineRange } : {}),
    ...(sectionHeading ? { sectionHeading } : {}),
  };
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start += 1;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end);
}

function parseCompactBulletItem(index: number, rest: string): ParsedBatchReviewItem {
  const parts = rest.split(/\s+\|\s+/);
  let rawLoc = '';
  let quote = '';
  let comment = '';
  const attachments: string[] = [];
  let activeField: 'loc' | 'quote' | 'comment' | 'att' = 'loc';

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i].trim();
    if (!part) continue;
    if (part.startsWith('引用:')) {
      activeField = 'quote';
      quote = part.slice('引用:'.length).trim();
      continue;
    }
    if (part.startsWith('指令:')) {
      activeField = 'comment';
      comment = part.slice('指令:'.length).trim();
      continue;
    }
    if (part.startsWith('附件:')) {
      activeField = 'att';
      const rawAtts = part.slice('附件:'.length).trim();
      for (const token of rawAtts.split(/\s*,\s*/)) {
        const clean = stripBackticks(token);
        if (clean) attachments.push(clean);
      }
      continue;
    }
    if (i === 0) {
      rawLoc = part;
      activeField = 'loc';
    } else if (activeField === 'quote') {
      quote = quote ? `${quote} | ${part}` : part;
    } else if (activeField === 'loc') {
      rawLoc = rawLoc ? `${rawLoc} | ${part}` : part;
    } else {
      activeField = 'comment';
      comment = comment ? `${comment} | ${part}` : part;
    }
  }

  quote = quote.replace(/^"(.*)"$/, '$1');
  const loc = parseAnchorLocation(rawLoc);
  return {
    index,
    ...loc,
    quote,
    comment,
    attachments,
  };
}

/**
 * Parse a `BatchReview` user message into structured items so the desktop chat stream
 * can render clean quote + comment bubbles without leaking internal protocol IDs.
 *
 * Supports both legacy format (no blank line between `> quote` and `**批注/指令**：`)
 * and the new format (blank line separated), single & multi-item bundles, `via_secretary`
 * routing headers, and spilled >32 KiB compact pointer summaries.
 */
export function parseBatchReviewText(rawText: string): ParsedBatchReviewMessage | null {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;

  const lines = normalized.split('\n');
  const headerMatch = lines[0].match(HEADER_RE);
  if (!headerMatch) return null;

  const routeMode: 'direct' | 'via_secretary' = /转交秘书统筹/.test(lines[0])
    ? 'via_secretary'
    : 'direct';

  let originSession: string | undefined;
  const items: ParsedBatchReviewItem[] = [];
  const summaryLines: string[] = [];
  let remainingCount: number | undefined;

  type ItemSection = 'init' | 'quote' | 'after_quote' | 'comment' | 'attachments';
  let curIndex: number | null = null;
  let curRawLocation = '';
  let curSection: ItemSection = 'init';
  let curQuoteLines: string[] = [];
  let curCommentLines: string[] = [];
  let curAttachments: string[] = [];
  let inSummary = false;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const flushItem = () => {
    if (curIndex === null) return;
    const loc = parseAnchorLocation(curRawLocation);
    const quote = trimBlankEdges(curQuoteLines).join('\n');
    const comment = trimBlankEdges(curCommentLines).join('\n');
    if (quote || comment || curAttachments.length > 0) {
      items.push({
        index: curIndex,
        ...loc,
        quote,
        comment,
        attachments: curAttachments,
      });
    }
    curIndex = null;
    curRawLocation = '';
    curSection = 'init';
    curQuoteLines = [];
    curCommentLines = [];
    curAttachments = [];
  };

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];

    // Track fenced code blocks inside comments/summary so headings inside code do not split items
    if (curIndex !== null || inSummary) {
      if (inFence) {
        const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (inSummary) {
          summaryLines.push(line);
        } else {
          curCommentLines.push(line);
        }
        if (closeRe.test(line)) {
          inFence = false;
          fenceChar = '';
          fenceLen = 0;
        }
        continue;
      }

      if (curSection === 'comment' || inSummary) {
        const fenceMatch = line.match(FENCE_RE);
        if (fenceMatch) {
          const marker = fenceMatch[1];
          const info = line.slice(fenceMatch[0].length);
          if (!(marker[0] === '`' && info.includes('`'))) {
            inFence = true;
            fenceChar = marker[0];
            fenceLen = marker.length;
            if (inSummary) {
              summaryLines.push(line);
            } else {
              curCommentLines.push(line);
            }
            continue;
          }
        }
      }
    }

    if (SUMMARY_HEAD_RE.test(line)) {
      flushItem();
      inSummary = true;
      continue;
    }

    const itemHeadMatch = line.match(ITEM_HEAD_RE);
    if (itemHeadMatch) {
      flushItem();
      inSummary = false;
      curIndex = Number.parseInt(itemHeadMatch[1], 10);
      curRawLocation = itemHeadMatch[2] || '';
      curSection = 'init';
      continue;
    }

    if (inSummary) {
      summaryLines.push(line);
      continue;
    }

    if (curIndex === null) {
      const originMatch = line.match(ORIGIN_SESSION_RE);
      if (originMatch && originMatch[1]) {
        originSession = originMatch[1].trim();
      }
      continue;
    }

    // Inside an item
    const trimmed = line.trim();

    if (curSection === 'init') {
      if (!trimmed) continue;
      if (trimmed.startsWith('>')) {
        curSection = 'quote';
        curQuoteLines.push(line.replace(/^\s*>\s?/, ''));
        continue;
      }
      if (ATTACHMENTS_HEAD_RE.test(trimmed)) {
        curSection = 'attachments';
        continue;
      }
      const cm = line.match(COMMENT_PREFIX_RE);
      if (cm) {
        curSection = 'comment';
        if (cm[1].trim()) curCommentLines.push(cm[1].trim());
        continue;
      }
      curSection = 'comment';
      curCommentLines.push(line);
      continue;
    }

    if (curSection === 'quote') {
      if (!trimmed) {
        curSection = 'after_quote';
        continue;
      }
      if (trimmed.startsWith('>')) {
        curQuoteLines.push(line.replace(/^\s*>\s?/, ''));
        continue;
      }
      // Legacy format without blank line between quote and comment/attachments
      if (ATTACHMENTS_HEAD_RE.test(trimmed)) {
        curSection = 'attachments';
        continue;
      }
      const cm = line.match(COMMENT_PREFIX_RE);
      if (cm) {
        curSection = 'comment';
        if (cm[1].trim()) curCommentLines.push(cm[1].trim());
        continue;
      }
      curSection = 'comment';
      curCommentLines.push(line);
      continue;
    }

    if (curSection === 'after_quote') {
      if (!trimmed) continue;
      if (trimmed.startsWith('>')) {
        curSection = 'quote';
        curQuoteLines.push('', line.replace(/^\s*>\s?/, ''));
        continue;
      }
      if (ATTACHMENTS_HEAD_RE.test(trimmed)) {
        curSection = 'attachments';
        continue;
      }
      const cm = line.match(COMMENT_PREFIX_RE);
      if (cm) {
        curSection = 'comment';
        if (cm[1].trim()) curCommentLines.push(cm[1].trim());
        continue;
      }
      curSection = 'comment';
      curCommentLines.push(line);
      continue;
    }

    if (curSection === 'comment') {
      if (ATTACHMENTS_HEAD_RE.test(trimmed)) {
        curSection = 'attachments';
        continue;
      }
      curCommentLines.push(line);
      continue;
    }

    if (curSection === 'attachments') {
      if (!trimmed) continue;
      const attMatch = line.match(ATTACHMENT_BULLET_RE);
      if (attMatch) {
        const pathVal = (attMatch[1] || attMatch[2] || '').trim();
        if (pathVal) curAttachments.push(pathVal);
        continue;
      }
      curCommentLines.push(line);
    }
  }

  flushItem();

  // Fallback for spilled >32 KiB compact pointer prompts (`- #1 ... | 引用: "..." | 指令: ...`)
  if (items.length === 0) {
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      const bulletMatch = line.match(COMPACT_ITEM_RE);
      if (bulletMatch) {
        items.push(
          parseCompactBulletItem(
            Number.parseInt(bulletMatch[1], 10),
            bulletMatch[2],
          ),
        );
        continue;
      }
      const remMatch = line.match(COMPACT_REMAINING_RE);
      if (remMatch) {
        remainingCount = Number.parseInt(remMatch[1], 10);
        continue;
      }
      const inlineSumMatch = line.match(INLINE_SUMMARY_RE);
      if (inlineSumMatch && inlineSumMatch[1]) {
        summaryLines.push(inlineSumMatch[1].trim());
      }
    }
  }

  if (items.length === 0) return null;

  const summaryNote = trimBlankEdges(summaryLines).join('\n');
  return {
    routeMode,
    ...(originSession ? { originSession } : {}),
    items,
    ...(summaryNote ? { summaryNote } : {}),
    ...(remainingCount && remainingCount > 0 ? { remainingCount } : {}),
  };
}

/**
 * Returns true if a heading string is an internal `BatchReview` protocol heading
 * (e.g. ``#1 `turn` · turn `agy-step-285` block #1``) that must never appear in TOC/Outline.
 */
export function isBatchReviewHeading(heading: string): boolean {
  const trimmed = String(heading || '').trim();
  if (!trimmed) return false;
  return BATCH_REVIEW_HEADING_RE.test(trimmed) || HEADER_RE.test(trimmed);
}

/**
 * Returns true if a `Turn` looks like a `BatchReview` message (even if partial or malformed).
 */
export function isBatchReviewTurn(turn: Turn): boolean {
  const blocks = turn.blocks ?? [];
  for (const block of blocks) {
    const raw = String(block.raw_markdown || '').trim();
    if (!raw) continue;
    return HEADER_RE.test(raw);
  }
  return false;
}

/**
 * Extract a server-assigned `rev-...` BatchReview ID from raw message text (if present).
 */
export function extractBatchReviewId(rawText: string): string | null {
  const m = String(rawText || '').match(BATCH_REVIEW_ID_RE);
  return m && m[1] ? m[1].trim() : null;
}

/**
 * Format a local `ReviewDraft` into the exact `BatchReview` markdown shape understood by
 * `parseBatchReviewText`, so optimistic outgoing review bubbles reuse the exact same
 * structured quote + annotation + attachment card rendering as confirmed turns.
 */
export function buildOptimisticBatchReviewMarkdown(
  draft: ReviewDraft,
  originSession?: string,
  reviewId?: string,
): string {
  const idToken = reviewId?.trim() || 'pending';
  const items = draft.items ?? [];
  const origin = originSession || draft.origin_session || draft.target_session;
  const lines: string[] = [];

  if (draft.route_mode === 'via_secretary') {
    lines.push(`[BatchReview ${idToken}] 用户批注转交秘书统筹（共 ${items.length} 条）`);
    lines.push(`- 原会话：\`${origin}\``);
  } else {
    lines.push(
      `[BatchReview ${idToken}] 划词批注反馈（目标：\`${draft.target_session}\`，共 ${items.length} 条）`,
    );
  }

  items.forEach((item, idx) => {
    const parts: string[] = [`\`${item.anchor.source_type}\``];
    if (item.anchor.file_path) {
      let loc = `\`${item.anchor.file_path}\``;
      if (item.anchor.line_start !== undefined) {
        loc +=
          item.anchor.line_end && item.anchor.line_end !== item.anchor.line_start
            ? ` L${item.anchor.line_start}-L${item.anchor.line_end}`
            : ` L${item.anchor.line_start}`;
      }
      parts.push(loc);
    } else if (item.anchor.turn_id) {
      let loc = `turn \`${item.anchor.turn_id}\``;
      if (item.anchor.block_index !== undefined) {
        loc += ` block #${item.anchor.block_index}`;
      }
      parts.push(loc);
    }
    if (item.anchor.section_heading) {
      parts.push(`节「${item.anchor.section_heading}」`);
    }

    const exact = String(item.anchor.quote?.exact || '').trim();
    const comment = String(item.comment || '').trim();
    const attPaths: string[] = [];
    if (Array.isArray(item.attachments) && item.attachments.length > 0) {
      for (const att of item.attachments) {
        const ref = att.remote_path || att.path || att.preview_data_url || att.filename || att.id;
        if (ref) attPaths.push(ref);
      }
    } else if (Array.isArray(item.attachment_ids) && item.attachment_ids.length > 0) {
      for (const aid of item.attachment_ids) {
        if (aid) attPaths.push(aid);
      }
    }

    lines.push('');
    lines.push(`### #${idx + 1} ${parts.join(' · ')}`);
    if (exact) {
      lines.push(
        exact
          .split('\n')
          .map((l) => (l ? `> ${l}` : '>'))
          .join('\n'),
      );
      if (comment || attPaths.length > 0) {
        lines.push('');
      }
    }
    if (comment) {
      lines.push(`**批注/指令**：${comment}`);
    }
    if (attPaths.length > 0) {
      if (comment) {
        lines.push('');
      }
      lines.push('**附图/附件**：');
      for (const p of attPaths) {
        lines.push(`- \`${p}\``);
      }
    }
  });

  if (draft.summary_note?.trim()) {
    lines.push('');
    lines.push('### 总体补充');
    lines.push(draft.summary_note.trim());
  }

  return lines.join('\n');
}

/**
 * Detect & parse a user `Turn` containing a `BatchReview` bundle (whether stored in
 * a single block or split across multiple blocks by backend `split_markdown_blocks`).
 */
export function parseBatchReviewTurn(turn: Turn): ParsedBatchReviewMessage | null {
  if (turn.role !== 'user') return null;
  const blocks = turn.blocks ?? [];
  if (blocks.length === 0) return null;

  const chunks: string[] = [];
  for (const block of blocks) {
    if (block.type !== 'markdown' && block.type !== 'code') {
      return null;
    }
    const raw = String(block.raw_markdown || '').trim();
    if (raw) chunks.push(raw);
  }
  if (chunks.length === 0) return null;

  const joined = chunks.join('\n\n');
  return parseBatchReviewText(joined);
}
