import type { Turn } from '../types/protocol';
import {
  parseBatchReviewTurn,
  type ParsedBatchReviewMessage,
} from './batchReviewParser';

export interface ReplyTarget {
  turnId: string;
  role: 'user' | 'assistant';
  excerpt: string;
  timestamp?: string;
}

export interface ParsedReplyQuoteMessage {
  quote: string;
  body: string;
  targetRole: 'user' | 'assistant';
}

export const REPLY_EXCERPT_MAX_CHARS = 140;

const REPLY_HEADER_SELF_RE =
  /^\s*>\s*↩\s*(?:回复\s*[（(]\s*(?:我的消息|我|自己)\s*[)）]|Reply\s*\(\s*(?:my message|mine|self|you)\s*\))\s*[:：]\s*(.*)$/i;
const REPLY_HEADER_GENERIC_RE =
  /^\s*>\s*↩\s*(?:回复(?:消息|引用)?|引用(?:消息)?|Reply(?:\s+to)?)\s*[:：]\s*(.*)$/i;
const REPLY_HEADING_NOISE_RE =
  /^>?\s*↩\s*(?:回复|引用|Reply\b)/i;

const ATT_HEADER_RE = /^\s*(?:附图[：:]|\[Attachments\])\s*$/i;
const ATT_BULLET_RE = /^\s*[-*]\s+(?:`([^`\n]+)`|(\S+))\s*$/;
const STANDALONE_UPLOADED_IMG_RE =
  /^\s*(?:[-*]\s+)?`?((?:\/|~\/)[^`\n]*\/(?:\.user_uploaded|attachments)\/[^`\n]+\.(?:png|jpe?g|webp|gif))`?\s*$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif);/i;

const MAX_HINT_ENTRIES = 128;
const replySourceHintMap = new Map<string, string>();

function normalizeMatchText(value: string): string {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeHintKey(sessionKey: string, excerpt: string): string {
  return `${sessionKey}::${normalizeMatchText(excerpt)}`;
}

/**
 * Record an in-memory mapping from `(sessionKey, excerpt)` to the exact source `turnId`
 * when the user sends a reply during this session, disambiguating identical earlier messages.
 */
export function rememberReplySourceHint(
  sessionKey: string,
  excerpt: string,
  turnId: string,
): void {
  const cleanKey = makeHintKey(sessionKey, excerpt);
  const cleanId = String(turnId || '').trim();
  if (!sessionKey || !excerpt.trim() || !cleanId) return;
  if (replySourceHintMap.has(cleanKey)) {
    replySourceHintMap.delete(cleanKey);
  }
  replySourceHintMap.set(cleanKey, cleanId);
  while (replySourceHintMap.size > MAX_HINT_ENTRIES) {
    const oldestKey = replySourceHintMap.keys().next().value;
    if (oldestKey === undefined) break;
    replySourceHintMap.delete(oldestKey);
  }
}

export function clearReplySourceHints(): void {
  replySourceHintMap.clear();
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

function stripAttachmentImageLines(rawMarkdown: string): string {
  const raw = String(rawMarkdown || '');
  if (!raw.trim()) return '';
  const lines = raw.split('\n');
  const kept: string[] = [];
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
        if (!isLocalOrDataImageRef(candidate)) {
          remainingBullets.push(nextLine);
        }
        j += 1;
      }
      if (sawAnyBullet) {
        if (remainingBullets.length > 0) {
          kept.push(line, ...remainingBullets);
        }
        i = j;
        continue;
      }
    }
    if (STANDALONE_UPLOADED_IMG_RE.test(line)) {
      i += 1;
      continue;
    }
    kept.push(line);
    i += 1;
  }
  return kept.join('\n').trim();
}

/**
 * Strip redundant Markdown syntax from message text and condense it into a clean
 * plain-text string suitable for reply previews and wire quotes.
 */
export function stripMarkdownForExcerpt(rawText: string): string {
  const input = String(rawText || '').replace(/\r\n/g, '\n');
  if (!input.trim()) return '';

  const cleanedLines: string[] = [];
  for (const rawLine of input.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Skip fence delimiter lines while preserving code inside fences
    if (/^(?:`{3,}|~{3,})[^`]*$/.test(trimmed)) continue;
    // Skip horizontal rules
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) continue;

    let line = rawLine;
    // Strip leading blockquote markers (possibly nested)
    line = line.replace(/^\s*(?:>\s*)+/, '');
    // Strip ATX heading markers
    line = line.replace(/^\s*#{1,6}\s+/, '');
    // Strip task-list / bullet / ordered-list markers
    line = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '');
    // Convert markdown images ![alt](url) -> alt
    line = line.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1');
    // Convert markdown links [label](url) -> label
    line = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    // Unwrap inline code spans `code`
    line = line.replace(/`+([^`\n]+?)`+/g, '$1');
    // Unwrap bold/italic/strikethrough without mangling identifiers like foo_bar_baz
    line = line.replace(/\*\*([^*\n]+?)\*\*/g, '$1');
    line = line.replace(/(?<![A-Za-z0-9_])__([^_\n]+?)__(?![A-Za-z0-9_])/g, '$1');
    line = line.replace(/~~([^~\n]+?)~~/g, '$1');
    line = line.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '$1');
    line = line.replace(/(?<![A-Za-z0-9_])_([^_\n]+?)_(?![A-Za-z0-9_])/g, '$1');

    const finalLine = line.trim();
    if (finalLine) cleanedLines.push(finalLine);
  }

  return cleanedLines.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Condense arbitrary Markdown/plain text into a concise, single-line summary
 * truncated cleanly with an ellipsis (`…`) when exceeding `maxChars`.
 */
export function summarizeReplyText(
  rawText: string,
  maxChars = REPLY_EXCERPT_MAX_CHARS,
): string {
  const plain = stripMarkdownForExcerpt(rawText);
  if (!plain) return '';
  if (plain.length <= maxChars) return plain;
  const limit = Math.max(12, maxChars - 1);
  return `${plain.slice(0, limit).trimEnd()}…`;
}

/**
 * Parse a user message string formatted as a message-level reply quote.
 *
 * Canonical wire format (human-readable in CLI/transcript, zero machine IDs):
 *   > ↩ 回复：<excerpt>
 *
 *   <user reply body>
 *
 * Or when replying to the user's own earlier message:
 *   > ↩ 回复（我的消息）：<excerpt>
 *
 *   <user reply body>
 */
export function parseReplyQuoteText(rawText: string): ParsedReplyQuoteMessage | null {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;

  const lines = normalized.split('\n');
  let targetRole: 'user' | 'assistant' = 'assistant';
  let firstQuotePart = '';

  const selfMatch = lines[0].match(REPLY_HEADER_SELF_RE);
  if (selfMatch) {
    targetRole = 'user';
    firstQuotePart = (selfMatch[1] || '').trim();
  } else {
    const genericMatch = lines[0].match(REPLY_HEADER_GENERIC_RE);
    if (!genericMatch) return null;
    firstQuotePart = (genericMatch[1] || '').trim();
  }

  const quoteLines: string[] = [];
  if (firstQuotePart) quoteLines.push(firstQuotePart);

  let idx = 1;
  while (idx < lines.length) {
    const line = lines[idx];
    if (!line.trim()) {
      idx += 1;
      break;
    }
    if (/^\s*>/.test(line)) {
      const stripped = line.replace(/^\s*>\s?/, '').trim();
      if (stripped) quoteLines.push(stripped);
      idx += 1;
      continue;
    }
    // Non-blockquote line immediately following quote header starts the body
    break;
  }

  // Skip additional blank lines between quote and body
  while (idx < lines.length && !lines[idx].trim()) {
    idx += 1;
  }

  const quote = quoteLines.join(' ').replace(/\s+/g, ' ').trim();
  if (!quote) return null;

  const body = lines.slice(idx).join('\n').trim();
  return {
    quote,
    body,
    targetRole,
  };
}

/**
 * Detect & parse a user `Turn` containing a message-level reply quote, whether stored in
 * one optimistic block or split across multiple blocks by backend `split_markdown_blocks`.
 */
export function parseReplyQuoteTurn(turn: Turn): ParsedReplyQuoteMessage | null {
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

  return parseReplyQuoteText(chunks.join('\n\n'));
}

export function isReplyQuoteTurn(turn: Turn): boolean {
  return parseReplyQuoteTurn(turn) !== null;
}

export function isReplyQuoteHeading(heading: string): boolean {
  const trimmed = String(heading || '').trim();
  if (!trimmed) return false;
  return REPLY_HEADING_NOISE_RE.test(trimmed);
}

export interface PreParsedTurnReplyInfo {
  parsedReply?: ParsedReplyQuoteMessage | null;
  parsedBatch?: ParsedBatchReviewMessage | null;
}

/**
 * Extract the primary text body of a `Turn` for replying, intentionally unwrapping
 * nested reply quotes and BatchReview annotations so replying to a reply never
 * recursively nests older quotes.
 */
export function extractTurnReplyBody(
  turn: Turn,
  preParsed?: PreParsedTurnReplyInfo,
): string {
  if (turn.role !== 'user' && turn.role !== 'assistant') return '';

  if (turn.role === 'user') {
    const parsedReply =
      preParsed && 'parsedReply' in preParsed
        ? preParsed.parsedReply
        : parseReplyQuoteTurn(turn);
    if (parsedReply) {
      const bodyClean = stripAttachmentImageLines(parsedReply.body);
      return bodyClean || parsedReply.quote;
    }

    const parsedBatch =
      preParsed && 'parsedBatch' in preParsed
        ? preParsed.parsedBatch
        : parseBatchReviewTurn(turn);
    if (parsedBatch) {
      const parts: string[] = [];
      for (const item of parsedBatch.items) {
        const c = item.comment.trim();
        if (c) parts.push(c);
      }
      if (parsedBatch.summaryNote?.trim()) {
        parts.push(parsedBatch.summaryNote.trim());
      }
      return parts.join(' ').trim();
    }
  }

  const textParts: string[] = [];
  for (const block of turn.blocks ?? []) {
    const blockType = String(block.type || '');
    if (
      blockType === 'tool_group' ||
      blockType === 'tool_call' ||
      blockType === 'tool_result' ||
      blockType === 'report'
    ) {
      continue;
    }
    if (blockType === 'code') {
      const raw = String(block.raw_markdown || '').trim();
      if (raw) textParts.push(raw);
      continue;
    }
    const cleaned = stripAttachmentImageLines(block.raw_markdown);
    if (cleaned) textParts.push(cleaned);
  }

  return textParts.join('\n\n').trim();
}

/**
 * Build a `ReplyTarget` for an eligible text-bearing `user` or `assistant` turn.
 * Returns `null` for system turns, tool-only turns, or turns with no textual body.
 */
export function buildReplyTargetFromTurn(
  turn: Turn,
  preParsed?: PreParsedTurnReplyInfo,
): ReplyTarget | null {
  if (turn.role !== 'user' && turn.role !== 'assistant') return null;
  const rawBody = extractTurnReplyBody(turn, preParsed);
  if (!rawBody) return null;
  const excerpt = summarizeReplyText(rawBody);
  if (!excerpt) return null;
  return {
    turnId: turn.turn_id,
    role: turn.role,
    excerpt,
    timestamp: turn.timestamp,
  };
}

/**
 * Format a reply quote + user reply body into the canonical CLI/transcript-friendly
 * wire format with zero ugly internal IDs.
 */
export function formatReplyQuoteMessage(
  target: ReplyTarget,
  replyBody: string,
): string {
  const cleanExcerpt = summarizeReplyText(target.excerpt);
  const cleanBody = String(replyBody || '').trim();
  const prefix =
    target.role === 'user' ? '> ↩ 回复（我的消息）：' : '> ↩ 回复：';
  if (!cleanExcerpt) return cleanBody;
  if (!cleanBody) return `${prefix}${cleanExcerpt}`;
  return `${prefix}${cleanExcerpt}\n\n${cleanBody}`;
}

/**
 * Locate the original `turn_id` in `turns` (strictly preceding `replyTurnIndex`) that
 * matches `parsed.quote`. Uses the in-memory hint map first, then searches backwards
 * by role preference and normalized excerpt/body match so jump-to-original also works
 * after page reloads or historical session loads.
 */
export function findReplySourceTurnId(
  turns: Turn[],
  replyTurnIndex: number,
  parsed: ParsedReplyQuoteMessage,
  sessionKey?: string,
): string | null {
  if (replyTurnIndex <= 0) return null;
  const normalizedQuote = normalizeMatchText(parsed.quote);
  if (!normalizedQuote) return null;

  const priorTurns = turns.slice(0, replyTurnIndex);

  // 1. Check exact in-memory hint from same-session send
  if (sessionKey) {
    const hintedId = replySourceHintMap.get(makeHintKey(sessionKey, normalizedQuote));
    if (hintedId && priorTurns.some((t) => t.turn_id === hintedId)) {
      return hintedId;
    }
  }

  const unellipsized = normalizedQuote.replace(/(?:…|\.\.\.)\s*$/, '').trim();

  const matchCandidate = (candidate: Turn): boolean => {
    if (candidate.role !== 'user' && candidate.role !== 'assistant') return false;
    const rawBody = extractTurnReplyBody(candidate);
    if (!rawBody) return false;
    const candidateExcerpt = normalizeMatchText(summarizeReplyText(rawBody));
    if (candidateExcerpt === normalizedQuote) return true;
    const candidatePlain = normalizeMatchText(stripMarkdownForExcerpt(rawBody));
    if (candidatePlain === normalizedQuote) return true;
    if (unellipsized.length >= 6 && candidatePlain.startsWith(unellipsized)) {
      return true;
    }
    if (unellipsized.length >= 12 && candidatePlain.includes(unellipsized)) {
      return true;
    }
    return false;
  };

  // 2. Prefer turns matching the expected role (searching newest -> oldest)
  for (let i = priorTurns.length - 1; i >= 0; i -= 1) {
    const candidate = priorTurns[i];
    if (candidate.role === parsed.targetRole && matchCandidate(candidate)) {
      return candidate.turn_id;
    }
  }

  // 3. Fallback across either role
  for (let i = priorTurns.length - 1; i >= 0; i -= 1) {
    const candidate = priorTurns[i];
    if (candidate.role !== parsed.targetRole && matchCandidate(candidate)) {
      return candidate.turn_id;
    }
  }

  return null;
}
