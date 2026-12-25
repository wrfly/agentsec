/**
 * Deterministic message & structured-report Markdown formatter for Desktop chat bubbles.
 *
 * Responsibilities:
 * 1. Formats structured AgentSec worker reports (`TYPE`, `DID`, `NEXT`, `RESULT`, `ISSUE`,
 *    `ASK`, `NOTIFY`, `DECISIONS`, `TODO`) into cleanly separated sections — supporting both
 *    standard multi-line reports and single-line collapsed reports.
 * 2. Splits inline sequential numbered steps (e.g. `1) ...; 2) ...; 3) ...` or
 *    `1. ...; 2. ...`) onto separate lines so they render as readable ordered lists.
 * 3. Strictly protects fenced code blocks (` ``` ` / `~~~`), inline code spans, URLs,
 *    Markdown links, tables, headings, blockquotes, and ordinary prose numbers (`(1)`,
 *    `1.2.3`, lone `1)`, non-consecutive numbers).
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

const INLINE_REPORT_KEY_RE =
  /[ \t]+(DID|RESULT|ISSUE|ASK|NEXT|NOTIFY|DECISIONS|TODO):(?=[ \t]|$)/g;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

const BLOCK_LEVEL_START_RE =
  /^(?:\d{1,2}[.)][ \t]|[-*+][ \t]|`{3,}|~{3,}|#{1,6}[ \t]|>|(?:\|.*\|))/;

const SKIP_INLINE_SPLIT_LINE_RE = /^(?:[ \t]*#{1,6}[ \t]|[ \t]*>|[ \t]*\|[ \t]?|[ \t]*[-*+][ \t])/;

const MARKER_RE = /(\d{1,2})([)）.\u3001])/g;
const INVALID_LEFT_CHAR_RE = /[A-Za-z0-9_/.@#$(（[\-]/;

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
  const stripped = line.replace(/^ {0,3}/, '');
  if (line.length - stripped.length > 3) return false;
  if (!stripped || stripped[0] !== fenceChar) return false;
  let count = 0;
  while (count < stripped.length && stripped[count] === fenceChar) {
    count += 1;
  }
  return count >= fenceLen && stripped.slice(count).trim() === '';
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

/**
 * Find `[start, end)` ranges for inline code spans, Markdown links, and bare URLs
 * so formatting scanners never touch their contents.
 */
function findProtectedInlineRanges(line: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];

  // 1. Inline code spans (supports single and multi-backtick delimiters)
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < line.length && line[i + tickLen] === '`') {
        tickLen += 1;
      }
      const closeDelim = '`'.repeat(tickLen);
      let searchIdx = i + tickLen;
      let closeIdx = -1;
      while (searchIdx < line.length) {
        const found = line.indexOf(closeDelim, searchIdx);
        if (found === -1) break;
        const prevTick = found > 0 && line[found - 1] === '`';
        const nextTick =
          found + tickLen < line.length && line[found + tickLen] === '`';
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
      i += tickLen;
      continue;
    }
    i += 1;
  }

  // 2. Markdown link destinations `](...)` and bare URLs `https?://...`, `file://...`
  const urlOrLinkRe = /\]\([^)\s]+\)|(?:https?|file|mailto):\/\/[^\s<>）)]+/gi;
  let m: RegExpExecArray | null;
  while ((m = urlOrLinkRe.exec(line)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (!isInsideRanges(start, ranges)) {
      ranges.push([start, end]);
    }
  }

  return ranges;
}

function isInsideRanges(pos: number, ranges: ReadonlyArray<[number, number]>): boolean {
  for (const [start, end] of ranges) {
    if (pos >= start && pos < end) {
      return true;
    }
  }
  return false;
}

function hasMarkdownTablePipe(line: string): boolean {
  // Lines with two or more unescaped pipes look like Markdown table rows
  let pipeCount = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '|' && (i === 0 || line[i - 1] !== '\\')) {
      pipeCount += 1;
      if (pipeCount >= 2) return true;
    }
  }
  return false;
}

function splitInlineNumberedLine(line: string): string {
  if (!line.trim()) return line;
  if (SKIP_INLINE_SPLIT_LINE_RE.test(line)) return line;
  if (hasMarkdownTablePipe(line)) return line;

  const protectedRanges = findProtectedInlineRanges(line);
  const candidates: NumberedMarker[] = [];

  MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MARKER_RE.exec(line)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (isInsideRanges(start, protectedRanges)) continue;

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
      const contentWithoutSep = betweenTrimmed.replace(/[;；。,.，]+$/, '').trim();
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

  const prefix = line.slice(0, bestSeq[0].start).trimEnd();
  const itemLines: string[] = [];

  for (let i = 0; i < bestSeq.length; i += 1) {
    const cur = bestSeq[i];
    const nextStart = i + 1 < bestSeq.length ? bestSeq[i + 1].start : line.length;
    let body = line.slice(cur.end, nextStart).trim();
    if (i + 1 < bestSeq.length) {
      body = body.replace(/[ \t]*[;；]+$/, '').trimEnd();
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
 * separate lines while leaving fenced code blocks, inline code, URLs, tables,
 * and normal prose untouched.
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
 * Detect and format a structured AgentSec worker report (`TYPE`, `DID`, `NEXT`,
 * `RESULT`, `ISSUE`, `ASK`, `NOTIFY`, `DECISIONS`, `TODO`) into cleanly separated
 * Markdown sections. Returns `null` when the input is not a structured report.
 */
export function formatStructuredReportMarkdown(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !REPORT_TYPE_START_RE.test(trimmed)) {
    return null;
  }

  // Expand single-line collapsed report keys (outside fenced code blocks)
  const expanded = splitFencedSegments(trimmed)
    .map((seg) => {
      if (seg.kind === 'fence') return seg.content;
      return seg.content
        .split('\n')
        .map((line) => expandInlineReportKeysOnLine(line))
        .join('\n');
    })
    .join('\n');

  // Parse into ordered fields while respecting fenced code blocks
  const fields: Array<{ key: string; lines: string[] }> = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of expanded.split('\n')) {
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
