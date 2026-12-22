import type {
  AnchorSourceType,
  CommentAnchor,
  TextQuoteSelector,
} from '../types/protocol';

export type AnchorMatchKind = 'exact' | 'whitespace' | 'fuzzy' | 'orphaned';

export interface AnchorResolution {
  found: boolean;
  start: number;
  end: number;
  confidence: number;
  matchKind: AnchorMatchKind;
}

const DEFAULT_CONTEXT_LEN = 36;

export function extractTextQuoteSelector(
  fullText: string,
  startOffset: number,
  endOffset: number,
  contextLen = DEFAULT_CONTEXT_LEN,
): TextQuoteSelector {
  const start = Math.max(0, Math.min(startOffset, fullText.length));
  const end = Math.max(start, Math.min(endOffset, fullText.length));
  const exact = fullText.slice(start, end);
  const prefix = fullText.slice(Math.max(0, start - contextLen), start);
  const suffix = fullText.slice(end, Math.min(fullText.length, end + contextLen));
  return { exact, prefix, suffix };
}

function commonSuffixScore(a: string, b: string): number {
  if (!a || !b) return 0;
  const maxLen = Math.min(a.length, b.length);
  let matched = 0;
  for (let i = 1; i <= maxLen; i += 1) {
    if (a[a.length - i] === b[b.length - i]) {
      matched += 1;
    } else {
      break;
    }
  }
  return matched / Math.max(a.length, 1);
}

function commonPrefixScore(a: string, b: string): number {
  if (!a || !b) return 0;
  const maxLen = Math.min(a.length, b.length);
  let matched = 0;
  for (let i = 0; i < maxLen; i += 1) {
    if (a[i] === b[i]) {
      matched += 1;
    } else {
      break;
    }
  }
  return matched / Math.max(a.length, 1);
}

function scoreContext(
  fullText: string,
  start: number,
  end: number,
  selector: TextQuoteSelector,
): number {
  const before = fullText.slice(Math.max(0, start - selector.prefix.length - 8), start);
  const after = fullText.slice(end, Math.min(fullText.length, end + selector.suffix.length + 8));
  const preScore = selector.prefix ? commonSuffixScore(selector.prefix, before) : 0.5;
  const sufScore = selector.suffix ? commonPrefixScore(selector.suffix, after) : 0.5;
  return (preScore + sufScore) / 2;
}

function normalizeWithMap(input: string): { normalized: string; indexMap: number[] } {
  let normalized = '';
  const indexMap: number[] = [];
  let prevWasSpace = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      if (!prevWasSpace && normalized.length > 0) {
        normalized += ' ';
        indexMap.push(i);
        prevWasSpace = true;
      }
    } else {
      normalized += ch;
      indexMap.push(i);
      prevWasSpace = false;
    }
  }

  if (normalized.endsWith(' ')) {
    normalized = normalized.slice(0, -1);
    indexMap.pop();
  }

  return { normalized, indexMap };
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function textSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  const dist = levenshteinDistance(a, b);
  return Math.max(0, 1 - dist / maxLen);
}

function buildTrigrams(s: string): Set<string> {
  const lower = s.toLowerCase();
  const grams = new Set<string>();
  if (lower.length < 3) {
    if (lower) grams.add(lower);
    return grams;
  }
  for (let i = 0; i <= lower.length - 3; i += 1) {
    grams.add(lower.slice(i, i + 3));
  }
  return grams;
}

function trigramOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const g of a) {
    if (b.has(g)) hits += 1;
  }
  return (2 * hits) / (a.size + b.size);
}

/**
 * Drift-resistant W3C TextQuoteSelector re-anchoring:
 * 1. Exact substring search with prefix/suffix disambiguation
 * 2. Whitespace-normalized search (handles reflowed prose/indentation)
 * 3. Context-guided fuzzy sliding-window re-anchoring (survives local edits)
 */
export function resolveTextQuoteSelector(
  fullText: string,
  selector: TextQuoteSelector,
): AnchorResolution {
  const exact = selector.exact;
  if (!exact || !fullText) {
    return { found: false, start: -1, end: -1, confidence: 0, matchKind: 'orphaned' };
  }

  // Pass 1: Exact substring match (disambiguated by prefix/suffix)
  const exactHits: number[] = [];
  let cursor = fullText.indexOf(exact, 0);
  while (cursor !== -1) {
    exactHits.push(cursor);
    cursor = fullText.indexOf(exact, cursor + 1);
  }

  if (exactHits.length === 1) {
    const start = exactHits[0];
    return {
      found: true,
      start,
      end: start + exact.length,
      confidence: 1,
      matchKind: 'exact',
    };
  }

  if (exactHits.length > 1) {
    let bestStart = exactHits[0];
    let bestScore = -1;
    for (const hit of exactHits) {
      const score = scoreContext(fullText, hit, hit + exact.length, selector);
      if (score > bestScore) {
        bestScore = score;
        bestStart = hit;
      }
    }
    return {
      found: true,
      start: bestStart,
      end: bestStart + exact.length,
      confidence: Math.max(0.85, Math.min(1, 0.8 + bestScore * 0.2)),
      matchKind: 'exact',
    };
  }

  // Pass 2: Whitespace-normalized match
  const normDoc = normalizeWithMap(fullText);
  const normExact = normalizeWithMap(exact).normalized;
  if (normExact.length > 0) {
    const normHits: number[] = [];
    let nc = normDoc.normalized.indexOf(normExact, 0);
    while (nc !== -1) {
      normHits.push(nc);
      nc = normDoc.normalized.indexOf(normExact, nc + 1);
    }

    if (normHits.length > 0) {
      let bestStart = normDoc.indexMap[normHits[0]];
      let bestEnd = normDoc.indexMap[normHits[0] + normExact.length - 1] + 1;
      let bestScore = -1;
      for (const hit of normHits) {
        const origStart = normDoc.indexMap[hit];
        const origEnd = normDoc.indexMap[hit + normExact.length - 1] + 1;
        const score = scoreContext(fullText, origStart, origEnd, selector);
        if (score > bestScore) {
          bestScore = score;
          bestStart = origStart;
          bestEnd = origEnd;
        }
      }
      return {
        found: true,
        start: bestStart,
        end: bestEnd,
        confidence: Math.max(0.8, 0.78 + bestScore * 0.17),
        matchKind: 'whitespace',
      };
    }
  }

  // Pass 3: Fuzzy re-anchoring (survives local edits inside or around quote)
  const targetLen = exact.length;
  if (targetLen < 3 || targetLen > 1200) {
    return { found: false, start: -1, end: -1, confidence: 0, matchKind: 'orphaned' };
  }

  // 3a: Try locating via prefix/suffix anchors first (fast & accurate when quote was edited)
  const candidates: Array<{ start: number; end: number }> = [];
  const prefixProbe = selector.prefix.trim().slice(-18);
  const suffixProbe = selector.suffix.trim().slice(0, 18);

  if (prefixProbe.length >= 4) {
    let pIdx = fullText.indexOf(prefixProbe);
    while (pIdx !== -1) {
      const estStart = pIdx + prefixProbe.length;
      // Search around estStart for suffixProbe if present
      if (suffixProbe.length >= 4) {
        const searchEnd = Math.min(fullText.length, estStart + Math.ceil(targetLen * 1.8) + 40);
        const sIdx = fullText.indexOf(suffixProbe, estStart);
        if (sIdx !== -1 && sIdx <= searchEnd) {
          candidates.push({ start: estStart, end: sIdx });
        }
      }
      candidates.push({
        start: estStart,
        end: Math.min(fullText.length, estStart + targetLen),
      });
      pIdx = fullText.indexOf(prefixProbe, pIdx + 1);
    }
  }

  // 3b: Sliding window candidate generation using trigram overlap
  const targetGrams = buildTrigrams(exact);
  const step = Math.max(1, Math.floor(targetLen / 6));
  for (let i = 0; i <= Math.max(0, fullText.length - Math.floor(targetLen * 0.7)); i += step) {
    const winEnd = Math.min(fullText.length, i + targetLen);
    const slice = fullText.slice(i, winEnd);
    if (trigramOverlap(targetGrams, buildTrigrams(slice)) >= 0.35) {
      candidates.push({ start: i, end: winEnd });
    }
  }

  let bestStart = -1;
  let bestEnd = -1;
  let bestCombined = 0;

  for (const cand of candidates) {
    // Trim leading/trailing whitespace drift if exact didn't have it
    let s = cand.start;
    let e = cand.end;
    if (!/^\s/.test(exact)) {
      while (s < e && /\s/.test(fullText[s])) s += 1;
    }
    if (!/\s$/.test(exact)) {
      while (e > s && /\s/.test(fullText[e - 1])) e -= 1;
    }
    if (e <= s) continue;

    // Fine-tune start/end locally by ±4 chars to maximize similarity
    let localBestS = s;
    let localBestE = e;
    let localBestSim = textSimilarity(exact, fullText.slice(s, e));
    const delta = Math.min(4, Math.max(1, Math.floor(targetLen * 0.15)));
    for (let ds = -delta; ds <= delta; ds += 1) {
      const ns = Math.max(0, s + ds);
      for (let de = -delta; de <= delta; de += 1) {
        const ne = Math.min(fullText.length, e + de);
        if (ne <= ns) continue;
        const sim = textSimilarity(exact, fullText.slice(ns, ne));
        if (sim > localBestSim) {
          localBestSim = sim;
          localBestS = ns;
          localBestE = ne;
        }
      }
    }

    const ctx = scoreContext(fullText, localBestS, localBestE, selector);
    const combined = localBestSim * 0.78 + ctx * 0.22;
    if (combined > bestCombined && localBestSim >= 0.62) {
      bestCombined = combined;
      bestStart = localBestS;
      bestEnd = localBestE;
    }
  }

  if (bestStart >= 0 && bestEnd > bestStart && bestCombined >= 0.62) {
    return {
      found: true,
      start: bestStart,
      end: bestEnd,
      confidence: Number(bestCombined.toFixed(3)),
      matchKind: 'fuzzy',
    };
  }

  return { found: false, start: -1, end: -1, confidence: 0, matchKind: 'orphaned' };
}

/**
 * Compute character offsets of a DOM Range inside a container element's textContent
 * without modifying the DOM.
 */
export function getDomRangeTextOffsets(
  container: HTMLElement,
  range: Range,
): { start: number; end: number; fullText: string } | null {
  if (!container.contains(range.commonAncestorContainer)) {
    return null;
  }
  const fullText = container.textContent ?? '';
  const preRange = document.createRange();
  preRange.selectNodeContents(container);
  preRange.setEnd(range.startContainer, range.startOffset);
  const start = preRange.toString().length;

  const selRange = document.createRange();
  selRange.selectNodeContents(container);
  selRange.setEnd(range.endContainer, range.endOffset);
  const end = selRange.toString().length;

  if (end <= start) return null;
  return { start, end, fullText };
}

/**
 * Convert character offsets within `container.textContent` back into a live DOM Range
 * across arbitrary nested text nodes (zero DOM mutation!).
 */
export function createDomRangeFromOffsets(
  container: HTMLElement,
  startOffset: number,
  endOffset: number,
): Range | null {
  if (startOffset < 0 || endOffset <= startOffset) return null;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let currentOffset = 0;
  let startNode: Text | null = null;
  let startNodeOffset = 0;
  let endNode: Text | null = null;
  let endNodeOffset = 0;

  let node = walker.nextNode() as Text | null;
  while (node) {
    const len = node.nodeValue?.length ?? 0;
    const nextOffset = currentOffset + len;

    if (!startNode && startOffset >= currentOffset && startOffset <= nextOffset) {
      startNode = node;
      startNodeOffset = startOffset - currentOffset;
    }
    if (startNode && endOffset >= currentOffset && endOffset <= nextOffset) {
      endNode = node;
      endNodeOffset = endOffset - currentOffset;
      break;
    }
    currentOffset = nextOffset;
    node = walker.nextNode() as Text | null;
  }

  if (!startNode || !endNode) return null;
  const range = document.createRange();
  range.setStart(startNode, startNodeOffset);
  range.setEnd(endNode, endNodeOffset);
  return range;
}

export function buildCommentAnchor(params: {
  sourceType: AnchorSourceType;
  fullText: string;
  startOffset: number;
  endOffset: number;
  sourceId?: string;
  turnId?: string;
  blockIndex?: number;
  sectionHeading?: string;
  filePath?: string;
  fileSha256?: string;
  lineStart?: number;
  lineEnd?: number;
}): CommentAnchor {
  return {
    source_type: params.sourceType,
    ...(params.sourceId !== undefined ? { source_id: params.sourceId } : {}),
    ...(params.turnId !== undefined ? { turn_id: params.turnId } : {}),
    ...(params.blockIndex !== undefined ? { block_index: params.blockIndex } : {}),
    ...(params.sectionHeading !== undefined
      ? { section_heading: params.sectionHeading }
      : {}),
    ...(params.filePath !== undefined ? { file_path: params.filePath } : {}),
    ...(params.fileSha256 !== undefined ? { file_sha256: params.fileSha256 } : {}),
    ...(params.lineStart !== undefined ? { line_start: params.lineStart } : {}),
    ...(params.lineEnd !== undefined ? { line_end: params.lineEnd } : {}),
    quote: extractTextQuoteSelector(
      params.fullText,
      params.startOffset,
      params.endOffset,
    ),
  };
}
