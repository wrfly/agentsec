/**
 * Deterministic, linear-time message & structured-report Markdown formatter
 * for Desktop chat bubbles.
 *
 * Responsibilities:
 * 1. Formats structured AgentSec worker reports (`TYPE`, `DID`, `NEXT`, `RESULT`, `ISSUE`,
 *    `ASK`, `NOTIFY`, `DECISIONS`, `TODO`) into cleanly separated sections — supporting both
 *    standard multi-line reports and single-line collapsed reports without mis-splitting
 *    body text or list items in multi-line reports.
 * 2. Splits inline sequential numbered steps (e.g. `1) ...; 2) ...; 3) ...` or
 *    `1. ...; 2. ...`) onto separate lines so they render as readable ordered lists.
 * 3. Strictly protects fenced code blocks (` ``` ` / `~~~`), 4-space/tab indented code blocks,
 *    inline code spans (including unclosed streaming backticks), full Markdown links
 *    `[...](...)`, URLs (including balanced/embedded parentheses), tables, headings,
 *    blockquotes, parenthetical phrases (`(图 1)`, `foo(a, 1)`), unclosed inline formatting
 *    (`**`/`__`/`*`/`~~`), outer ordered list items, and ordinary prose numbers.
 */

const REPORT_TYPE_VALUES = new Set([
  'PROGRESS',
  'WAITING',
  'BLOCKED',
  'NEED_DECISION',
  'DONE',
  'FAILED',
  'UNTYPED',
]);

const REPORT_KEYS = new Set([
  'TYPE',
  'DID',
  'RESULT',
  'ISSUE',
  'ASK',
  'NEXT',
  'NOTIFY',
  'DECISIONS',
  'TODO',
]);

const REPORT_TYPE_START_RE =
  /^TYPE:\s*(PROGRESS|WAITING|BLOCKED|NEED_DECISION|DONE|FAILED|UNTYPED)(?:\b|$)/;

const REPORT_FIELD_LINE_RE =
  /^(TYPE|DID|RESULT|ISSUE|ASK|NEXT|NOTIFY|DECISIONS|TODO):[ \t]?(.*)$/;

// Negative lookbehind prevents quadratic backtracking on long whitespace runs
const INLINE_REPORT_KEY_RE =
  /(?<![ \t])[ \t]+(DID|RESULT|ISSUE|ASK|NEXT|NOTIFY|DECISIONS|TODO):(?=[ \t]|$)/g;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

const BLOCK_LEVEL_START_RE =
  /^(?:\d{1,2}[.)][ \t]|[-*+][ \t]|`{3,}|~{3,}|#{1,6}[ \t]|>|(?:\|[^\n]*\|))/;

const INDENTED_CODE_LINE_RE = /^(?: {4}|\t)/;
const SKIP_INLINE_SPLIT_LINE_RE = /^[ \t]*(?:#{1,6}[ \t]|>|\||[-*+][ \t])/;
const ORDERED_LIST_PREFIX_RE = /^[ \t]*\d{1,2}[.)][ \t]/;

const MARKER_RE = /(\d{1,2})([)）.\u3001])/g;
const INVALID_LEFT_CHAR_RE = /[A-Za-z0-9_/.@#$(（[\-]/;
const BARE_URL_START_RE = /(?:https?|file|mailto):\/\//gi;

interface Segment {
  kind: 'text' | 'fence';
  content: string;
}

interface NumberedMarker {
  num: number;
  style: ')' | '）' | '.' | '、';
  start: number;
  end: number;
}

function isFenceClose(line: string, fenceChar: string, fenceLen: number): boolean {
  let lead = 0;
  while (lead < line.length && lead < 4 && line[lead] === ' ') {
    lead += 1;
  }
  if (lead > 3) return false;
  if (lead >= line.length || line[lead] !== fenceChar) return false;
  let count = 0;
  while (lead + count < line.length && line[lead + count] === fenceChar) {
    count += 1;
  }
  if (count < fenceLen) return false;
  for (let i = lead + count; i < line.length; i += 1) {
    const ch = line[i];
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') return false;
  }
  return true;
}

function stripTrailingSeparators(s: string): string {
  let end = s.length;
  while (end > 0) {
    const ch = s[end - 1];
    if (ch === ';' || ch === '；' || ch === '。' || ch === ',' || ch === '.' || ch === '，') {
      end -= 1;
    } else {
      break;
    }
  }
  return end === s.length ? s : s.slice(0, end);
}

function stripTrailingSemicolons(s: string): string {
  let end = s.length;
  while (end > 0 && (s[end - 1] === ';' || s[end - 1] === '；')) {
    end -= 1;
  }
  if (end === s.length) return s;
  while (end > 0 && (s[end - 1] === ' ' || s[end - 1] === '\t')) {
    end -= 1;
  }
  return s.slice(0, end);
}

function splitFencedSegments(text: string): Segment[] {
  const lines = text.split('\n');
  const segments: Segment[] = [];
  let buf: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const flush = (kind: 'text' | 'fence') => {
    if (buf.length === 0) return;
    segments.push({ kind, content: buf.join('\n') });
    buf = [];
  };

  for (const line of lines) {
    if (inFence) {
      buf.push(line);
      if (isFenceClose(line, fenceChar, fenceLen)) {
        flush('fence');
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2];
      // CommonMark: backtick fence info strings cannot contain backticks
      if (!(marker[0] === '`' && info.includes('`'))) {
        flush('text');
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        buf.push(line);
        continue;
      }
    }

    buf.push(line);
  }

  flush(inFence ? 'fence' : 'text');
  return segments;
}

function isInsideRanges(pos: number, ranges: ReadonlyArray<[number, number]>): boolean {
  for (const [start, end] of ranges) {
    if (pos >= start && pos < end) {
      return true;
    }
  }
  return false;
}

/**
 * Find `[start, end)` ranges for:
 * 1. Inline code spans (including unclosed trailing backticks in streaming text)
 * 2. Complete Markdown links & images `[label](destination)` (protecting both label & URL)
 * 3. Bare URLs `https?://...`, `file://...`, `mailto:...` (preserving embedded parentheses)
 *
 * Strictly O(n) linear time with no backtracking regexes.
 */
function findProtectedInlineRanges(line: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const len = line.length;

  // 1. Inline code spans (supports single and multi-backtick delimiters + unclosed streaming spans)
  let i = 0;
  while (i < len) {
    if (line[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < len && line[i + tickLen] === '`') {
        tickLen += 1;
      }
      const closeDelim = '`'.repeat(tickLen);
      let searchIdx = i + tickLen;
      let closeIdx = -1;
      while (searchIdx < len) {
        const found = line.indexOf(closeDelim, searchIdx);
        if (found === -1) break;
        const prevTick = found > 0 && line[found - 1] === '`';
        const nextTick = found + tickLen < len && line[found + tickLen] === '`';
        if (!prevTick && !nextTick) {
          closeIdx = found;
          break;
        }
        searchIdx = found + 1;
      }
      if (closeIdx !== -1) {
        ranges.push([i, closeIdx + tickLen]);
        i = closeIdx + tickLen;
        continue;
      }
      // Unclosed backtick (e.g. streaming inline code): protect remainder of line
      ranges.push([i, len]);
      break;
    }
    i += 1;
  }

  // 2. Complete Markdown links `[text](url)` and images `![alt](url)` (linear scan)
  const lastCloseBracket = line.lastIndexOf(']');
  const lastCloseParen = line.lastIndexOf(')');
  if (lastCloseBracket !== -1 && lastCloseParen > lastCloseBracket) {
    let idx = 0;
    while (idx < lastCloseBracket) {
      if (isInsideRanges(idx, ranges)) {
        idx += 1;
        continue;
      }
      if (line[idx] === '[') {
        const linkStart = idx > 0 && line[idx - 1] === '!' ? idx - 1 : idx;
        let depth = 1;
        let j = idx + 1;
        while (j <= lastCloseBracket && depth > 0) {
          if (line[j] === '\\' && j + 1 < len) {
            j += 2;
            continue;
          }
          if (isInsideRanges(j, ranges)) {
            j += 1;
            continue;
          }
          if (line[j] === '[') depth += 1;
          else if (line[j] === ']') depth -= 1;
          j += 1;
        }
        // j now points right after the matching `]`
        if (depth === 0 && j < len && line[j] === '(') {
          let pDepth = 1;
          let k = j + 1;
          let validDest = true;
          while (k <= lastCloseParen && pDepth > 0) {
            const ch = line[k];
            if (ch === '\\' && k + 1 < len) {
              k += 2;
              continue;
            }
            if (ch === '\n' || ch === '\r') {
              validDest = false;
              break;
            }
            if (ch === '(') pDepth += 1;
            else if (ch === ')') pDepth -= 1;
            k += 1;
          }
          if (validDest && pDepth === 0) {
            ranges.push([linkStart, k]);
            idx = k;
            continue;
          }
        }
      }
      idx += 1;
    }
  }

  // 3. Bare URLs `https?://...`, `file://...`, `mailto:...`
  BARE_URL_START_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BARE_URL_START_RE.exec(line)) !== null) {
    const start = m.index;
    if (isInsideRanges(start, ranges)) continue;

    let end = start + m[0].length;
    let openParens = 0;
    let closeParens = 0;
    while (end < len) {
      const ch = line[end];
      if (
        ch === ' ' ||
        ch === '\t' ||
        ch === '\r' ||
        ch === '\n' ||
        ch === '<' ||
        ch === '>' ||
        ch === '）' ||
        ch === '】' ||
        ch === '」'
      ) {
        break;
      }
      if (ch === '(') openParens += 1;
      else if (ch === ')') closeParens += 1;
      end += 1;
    }

    // Trim only trailing unmatched `)` at the very end of the URL (e.g. `(see https://a.com/x)`)
    // while preserving embedded parens like `https://example.com/foo(x)?a=1)foo;2)bar`
    while (end > start + m[0].length && line[end - 1] === ')' && closeParens > openParens) {
      closeParens -= 1;
      end -= 1;
    }

    ranges.push([start, end]);
    BARE_URL_START_RE.lastIndex = end;
  }

  return ranges;
}

function hasMarkdownTablePipe(line: string): boolean {
  let pipeCount = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '|' && (i === 0 || line[i - 1] !== '\\')) {
      pipeCount += 1;
      if (pipeCount >= 2) return true;
    }
  }
  return false;
}

interface LineDelimiterState {
  asciiParenDepth: Int32Array;
  fullParenDepth: Int32Array;
  unclosedFormatting: Uint8Array;
}

/**
 * Single linear O(n) pass recording at every character index:
 * - active unclosed ASCII `(` depth
 * - active unclosed full-width `（` depth
 * - whether any inline Markdown emphasis/strike delimiter (`**`, `__`, `*`, `~~`) is open
 */
function computeLineDelimiterState(
  line: string,
  protectedRanges: ReadonlyArray<[number, number]>,
): LineDelimiterState {
  const len = line.length;
  const asciiParenDepth = new Int32Array(len + 1);
  const fullParenDepth = new Int32Array(len + 1);
  const unclosedFormatting = new Uint8Array(len + 1);

  let asciiDepth = 0;
  let fullDepth = 0;
  let strongStarOpen = false;
  let strongUnderOpen = false;
  let emStarOpen = false;
  let strikeOpen = false;

  const isWordChar = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);

  let i = 0;
  while (i < len) {
    asciiParenDepth[i] = asciiDepth;
    fullParenDepth[i] = fullDepth;
    unclosedFormatting[i] =
      strongStarOpen || strongUnderOpen || emStarOpen || strikeOpen ? 1 : 0;

    if (isInsideRanges(i, protectedRanges)) {
      i += 1;
      continue;
    }

    const ch = line[i];
    if (ch === '\\' && i + 1 < len) {
      asciiParenDepth[i + 1] = asciiDepth;
      fullParenDepth[i + 1] = fullDepth;
      unclosedFormatting[i + 1] = unclosedFormatting[i];
      i += 2;
      continue;
    }

    if (ch === '(') {
      asciiDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (asciiDepth > 0) asciiDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === '（') {
      fullDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '）') {
      if (fullDepth > 0) fullDepth -= 1;
      i += 1;
      continue;
    }

    if (ch === '*' && i + 1 < len && line[i + 1] === '*') {
      strongStarOpen = !strongStarOpen;
      asciiParenDepth[i + 1] = asciiDepth;
      fullParenDepth[i + 1] = fullDepth;
      unclosedFormatting[i + 1] =
        strongStarOpen || strongUnderOpen || emStarOpen || strikeOpen ? 1 : 0;
      i += 2;
      continue;
    }

    if (ch === '~' && i + 1 < len && line[i + 1] === '~') {
      strikeOpen = !strikeOpen;
      asciiParenDepth[i + 1] = asciiDepth;
      fullParenDepth[i + 1] = fullDepth;
      unclosedFormatting[i + 1] =
        strongStarOpen || strongUnderOpen || emStarOpen || strikeOpen ? 1 : 0;
      i += 2;
      continue;
    }

    if (ch === '_' && i + 1 < len && line[i + 1] === '_') {
      const prevCh = i > 0 ? line[i - 1] : '';
      const nextCh = i + 2 < len ? line[i + 2] : '';
      // Ignore intraword double-underscores like `foo__bar`
      if (!(isWordChar(prevCh) && isWordChar(nextCh))) {
        strongUnderOpen = !strongUnderOpen;
      }
      asciiParenDepth[i + 1] = asciiDepth;
      fullParenDepth[i + 1] = fullDepth;
      unclosedFormatting[i + 1] =
        strongStarOpen || strongUnderOpen || emStarOpen || strikeOpen ? 1 : 0;
      i += 2;
      continue;
    }

    if (ch === '*') {
      // Skip obvious math spacing `a * b` (surrounded by spaces on both sides)
      const prevSpace = i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t';
      const nextSpace = i + 1 >= len || line[i + 1] === ' ' || line[i + 1] === '\t';
      if (!(prevSpace && nextSpace)) {
        emStarOpen = !emStarOpen;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  asciiParenDepth[len] = asciiDepth;
  fullParenDepth[len] = fullDepth;
  unclosedFormatting[len] =
    strongStarOpen || strongUnderOpen || emStarOpen || strikeOpen ? 1 : 0;

  return { asciiParenDepth, fullParenDepth, unclosedFormatting };
}

function splitInlineNumberedLine(line: string): string {
  if (!line.trim()) return line;
  if (INDENTED_CODE_LINE_RE.test(line)) return line;
  if (SKIP_INLINE_SPLIT_LINE_RE.test(line)) return line;
  if (hasMarkdownTablePipe(line)) return line;

  const protectedRanges = findProtectedInlineRanges(line);
  const delimState = computeLineDelimiterState(line, protectedRanges);
  const candidates: NumberedMarker[] = [];

  MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MARKER_RE.exec(line)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (isInsideRanges(start, protectedRanges)) continue;

    // Never split inside unclosed parentheses (e.g. `(图 1) 和 (图 2)`, `foo(a, 1) 和 foo(b, 2)`)
    if (delimState.asciiParenDepth[start] > 0 || delimState.fullParenDepth[start] > 0) {
      continue;
    }

    // Never split inside unclosed inline formatting (e.g. `**步骤：1) 拉代码; 2) 跑测试**`)
    if (delimState.unclosedFormatting[start] !== 0) {
      continue;
    }

    // Left boundary: reject digits, letters, paths, decimals, or opening parens like `(1)`
    if (start > 0 && INVALID_LEFT_CHAR_RE.test(line[start - 1])) {
      continue;
    }

    const num = Number.parseInt(m[1], 10);
    if (!Number.isFinite(num) || num < 1 || num > 99) continue;

    const style = m[2] as NumberedMarker['style'];
    const nextChar = end < line.length ? line[end] : '';
    if (!nextChar) continue;

    if (style === '.') {
      // `1.` must be followed by space/tab (never `1.2` or `1.x`)
      if (nextChar !== ' ' && nextChar !== '\t') continue;
    } else if (style === ')' || style === '）') {
      // Reject punctuation immediately after `)` such as `1))`, `1);`, `1).`, `1),`
      if (/[)）;；.,，!?！？:]/.test(nextChar)) continue;
    }

    candidates.push({ num, style, start, end });
  }

  if (candidates.length < 2) return line;

  // Find the first valid consecutive sequence starting at 1 with length >= 2
  let bestSeq: NumberedMarker[] | null = null;

  for (let i = 0; i < candidates.length; i += 1) {
    const first = candidates[i];
    if (first.num !== 1) continue;

    const seq: NumberedMarker[] = [first];
    let expected = 2;

    for (let j = i + 1; j < candidates.length; j += 1) {
      const cand = candidates[j];
      if (cand.style !== first.style || cand.num !== expected) continue;

      const prev = seq[seq.length - 1];
      const betweenRaw = line.slice(prev.end, cand.start);
      const betweenTrimmed = betweenRaw.trim();
      if (!betweenTrimmed) continue;

      // Require substantive item content (not just a lone separator)
      const contentWithoutSep = stripTrailingSeparators(betweenTrimmed).trim();
      if (!contentWithoutSep) continue;

      // For `.` style, require an explicit clause separator (`;`, `；`, `。`) before `2.`, `3.`, ...
      // to avoid false positives in prose like "On Jan 1. We met 2. times".
      if (first.style === '.') {
        const beforeMarker = betweenRaw.trimEnd();
        const sepChar = beforeMarker[beforeMarker.length - 1] ?? '';
        if (sepChar !== ';' && sepChar !== '；' && sepChar !== '。') {
          continue;
        }
      } else {
        // For `)` / `）` / `、`, require whitespace or punctuation immediately before the number
        const prevChar = cand.start > 0 ? line[cand.start - 1] : '';
        if (prevChar && !/[\s;；。,.，:：—\-]/.test(prevChar)) {
          continue;
        }
      }

      seq.push(cand);
      expected += 1;
    }

    if (seq.length >= 2) {
      bestSeq = seq;
      break;
    }
  }

  if (!bestSeq) return line;

  // If the line already begins with an outer ordered list marker (e.g. `2. 方案：1) a; 2) b`),
  // do not split nested inline markers and corrupt the outer `<ol>`.
  if (bestSeq[0].start > 0 && ORDERED_LIST_PREFIX_RE.test(line)) {
    return line;
  }

  const prefix = line.slice(0, bestSeq[0].start).trimEnd();
  const itemLines: string[] = [];

  for (let i = 0; i < bestSeq.length; i += 1) {
    const cur = bestSeq[i];
    const nextStart = i + 1 < bestSeq.length ? bestSeq[i + 1].start : line.length;
    let body = line.slice(cur.end, nextStart).trim();
    if (i + 1 < bestSeq.length) {
      body = stripTrailingSemicolons(body);
    }
    const markerPrefix =
      cur.style === ')' || cur.style === '.'
        ? `${cur.num}${cur.style} `
        : `${cur.num}${cur.style}`;
    itemLines.push(`${markerPrefix}${body}`);
  }

  if (prefix) {
    return `${prefix}\n\n${itemLines.join('\n')}`;
  }
  return itemLines.join('\n');
}

/**
 * Split inline sequential numbered steps (e.g. `1) ...; 2) ...; 3) ...`) onto
 * separate lines while leaving fenced/indented code blocks, inline code, links,
 * URLs, tables, parentheticals, and normal prose untouched.
 */
export function splitInlineNumberedItems(text: string): string {
  if (!text) return text;
  const segments = splitFencedSegments(text);
  return segments
    .map((seg) => {
      if (seg.kind === 'fence') return seg.content;
      return seg.content
        .split('\n')
        .map((line) => splitInlineNumberedLine(line))
        .join('\n');
    })
    .join('\n');
}

function expandInlineReportKeysOnLine(line: string): string {
  const protectedRanges = findProtectedInlineRanges(line);
  const splitPositions: number[] = [];

  INLINE_REPORT_KEY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_REPORT_KEY_RE.exec(line)) !== null) {
    const keyStart = m.index + (m[0].length - m[1].length - 1);
    if (!isInsideRanges(keyStart, protectedRanges)) {
      splitPositions.push(m.index);
    }
  }

  if (splitPositions.length === 0) return line;

  const parts: string[] = [];
  let cursor = 0;
  for (const pos of splitPositions) {
    parts.push(line.slice(cursor, pos).trimEnd());
    let nextStart = pos;
    while (nextStart < line.length && (line[nextStart] === ' ' || line[nextStart] === '\t')) {
      nextStart += 1;
    }
    cursor = nextStart;
  }
  parts.push(line.slice(cursor));
  return parts.join('\n');
}

/**
 * Return true if any non-fenced line after line 0 starts at column 0 with a
 * canonical AgentSec report key (`DID:`, `NEXT:`, `RESULT:`, etc.).
 */
function hasSubsequentLineStartReportKey(text: string): boolean {
  let lineIndex = 0;
  for (const seg of splitFencedSegments(text)) {
    const lines = seg.content.split('\n');
    if (seg.kind === 'fence') {
      lineIndex += lines.length;
      continue;
    }
    for (const line of lines) {
      if (lineIndex > 0) {
        const m = REPORT_FIELD_LINE_RE.exec(line);
        if (m && REPORT_KEYS.has(m[1])) {
          return true;
        }
      }
      lineIndex += 1;
    }
  }
  return false;
}

/**
 * Detect and format a structured AgentSec worker report (`TYPE`, `DID`, `NEXT`,
 * `RESULT`, `ISSUE`, `ASK`, `NOTIFY`, `DECISIONS`, `TODO`) into cleanly separated
 * Markdown sections. Returns `null` when the input is not a structured report.
 */
export function formatStructuredReportMarkdown(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !REPORT_TYPE_START_RE.test(trimmed)) {
    return null;
  }

  // Only expand inline `DID:`/`NEXT:`/... keys on line 0 when this is a single-line
  // collapsed report (i.e., no subsequent line starts with a report key). This prevents
  // multi-line report prose or bullet items like `- TODO: ...` or `ISSUE: #85` from
  // being mis-split into fake top-level report fields.
  let prepared = trimmed;
  if (!hasSubsequentLineStartReportKey(trimmed)) {
    const firstNl = trimmed.indexOf('\n');
    if (firstNl === -1) {
      prepared = expandInlineReportKeysOnLine(trimmed);
    } else {
      const firstLine = expandInlineReportKeysOnLine(trimmed.slice(0, firstNl));
      prepared = `${firstLine}${trimmed.slice(firstNl)}`;
    }
  }

  // Parse into ordered fields while respecting fenced code blocks
  const fields: Array<{ key: string; lines: string[] }> = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of prepared.split('\n')) {
    if (inFence) {
      if (fields.length > 0) {
        fields[fields.length - 1].lines.push(line);
      }
      if (isFenceClose(line, fenceChar, fenceLen)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen && !(fenceOpen[1][0] === '`' && fenceOpen[2].includes('`'))) {
      inFence = true;
      fenceChar = fenceOpen[1][0];
      fenceLen = fenceOpen[1].length;
      if (fields.length > 0) {
        fields[fields.length - 1].lines.push(line);
      }
      continue;
    }

    const fieldMatch = REPORT_FIELD_LINE_RE.exec(line);
    if (fieldMatch && REPORT_KEYS.has(fieldMatch[1])) {
      fields.push({ key: fieldMatch[1], lines: [fieldMatch[2]] });
    } else if (fields.length > 0) {
      fields[fields.length - 1].lines.push(line);
    }
  }

  if (fields.length === 0 || fields[0].key !== 'TYPE') {
    return null;
  }

  const typeValue = fields[0].lines.join('\n').trim();
  const typeTokenMatch = /^([A-Z_]+)([\s\S]*)$/.exec(typeValue);
  if (!typeTokenMatch || !REPORT_TYPE_VALUES.has(typeTokenMatch[1])) {
    return null;
  }

  // Require at least 2 report fields OR a standalone `TYPE: <STATUS>` line
  if (fields.length < 2 && typeTokenMatch[2].trim() !== '') {
    return null;
  }

  const sections: string[] = [];

  for (const field of fields) {
    const rawVal = field.lines.join('\n').trim();

    if (field.key === 'TYPE') {
      const m = /^([A-Z_]+)([\s\S]*)$/.exec(rawVal);
      if (m && REPORT_TYPE_VALUES.has(m[1])) {
        const rest = m[2].trim();
        sections.push(
          rest ? `**TYPE:** \`${m[1]}\` ${splitInlineNumberedItems(rest)}` : `**TYPE:** \`${m[1]}\``,
        );
      } else {
        sections.push(rawVal ? `**TYPE:** ${rawVal}` : '**TYPE:**');
      }
      continue;
    }

    if (!rawVal) {
      sections.push(`**${field.key}:**`);
      continue;
    }

    const formattedVal = splitInlineNumberedItems(rawVal);

    if (BLOCK_LEVEL_START_RE.test(formattedVal)) {
      sections.push(`**${field.key}:**\n\n${formattedVal}`);
    } else if (/^[^\n]+\n\n/.test(formattedVal)) {
      // Lead-in sentence followed by a blank line and block (e.g. numbered list)
      sections.push(`**${field.key}:** ${formattedVal}`);
    } else if (formattedVal.includes('\n')) {
      sections.push(`**${field.key}:**\n${formattedVal}`);
    } else {
      sections.push(`**${field.key}:** ${formattedVal}`);
    }
  }

  return sections.join('\n\n');
}

/**
 * Normalize chat/report Markdown for readable rendering in Desktop message bubbles:
 * - Normalizes CRLF/CR to LF
 * - Formats structured AgentSec worker reports (`TYPE`/`DID`/`NEXT`/`RESULT`/...)
 * - Splits inline sequential numbered steps (`1) ...; 2) ...`) onto separate lines
 */
export function formatMessageMarkdown(raw: string): string {
  if (!raw) return raw;
  const normalized = raw.replace(/\r\n?/g, '\n');
  const structured = formatStructuredReportMarkdown(normalized);
  if (structured !== null) {
    return structured;
  }
  return splitInlineNumberedItems(normalized);
}
