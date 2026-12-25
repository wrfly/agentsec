/**
 * Deterministic, zero-latency (0ms) choice option extractor for desktop quick-choice buttons.
 *
 * Covers two high-frequency desktop scenarios without any LLM call:
 * 1. Assistant chat bubbles (e.g., `#122` with Markdown bullet lists `A/B/C` and reply hints)
 * 2. Right-inspector decision queue cards (e.g., `#121` inline `A（推荐）... / B ... / C ...` or `1. ... / 2. ...`)
 *
 * Strict anti-false-positive guardrails prevent ordinary prose lists, code snippets,
 * URL query strings, or non-consecutive enumerations from showing choice buttons.
 */

export interface ExtractedChoice {
  /** Canonical option key: 'A'..'F' or '1'..'6' */
  key: string;
  /** Concise, readable button label (cleaned of markdown & recommended tag, truncated with ellipsis) */
  label: string;
  /** Full readable explanation for hover tooltip and accessibility */
  fullText: string;
  /** Whether this option is explicitly marked as recommended */
  recommended: boolean;
}

export interface ExtractedChoiceSet {
  /** Optional decision queue number parsed from `#N` or `回 N A` */
  decisionNumber?: number;
  /** Consecutive choices (length 2..6) */
  choices: ExtractedChoice[];
  /** Key family */
  keyKind: 'letter' | 'number';
}

const LETTER_KEYS = ['A', 'B', 'C', 'D', 'E', 'F'] as const;
const NUMBER_KEYS = ['1', '2', '3', '4', '5', '6'] as const;
const MAX_CHOICES = 6;
const MAX_LABEL_VISUAL_UNITS = 24;

const FENCED_CODE_RE = /(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[ \t]*(?=\n|$)|$)/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const URL_RE = /https?:\/\/[^\s)）>]+/gi;

// Explicit reply instructions like "回 122 A / 122 B", "回复 #122 A", "reply 122 A"
const EXPLICIT_REPLY_NUM_RE =
  /(?:回复|直接回|回|reply(?:\s+with)?)\s*[`'"“「]?\s*#?(\d{1,5})\s*[Aa](?![A-Za-z0-9])/i;

const EXPLICIT_REPLY_INTENT_RE =
  /(?:回复|直接回|回)\s*[`'"“「]?\s*(?:#?\d{1,5}\s+)?[Aa](?![A-Za-z0-9])|\breply(?:\s+with)?\s+[`'"]?(?:#?\d{1,5}\s+)?a\b/i;

const PR_OR_ISSUE_PREFIX_RE =
  /(?:PR|pull\s*request|issue|MR|commit|bug|fix)\s*$/i;

const ZH_CHOICE_INTENT_RE =
  /(?:选哪|怎么选|选一个|请选择|你选|你倾向|更倾向|倾向于|偏好|拍板|待决|等你确认|请确认|需要你(?:决定|确认|选)|你怎么看|你更喜欢|哪一种|哪种方式|哪个方向|哪个方案|哪套方案|走哪|用哪|选\s*[Aa]\s*(?:还是|或|\/|／)|按\s*[Aa](?![A-Za-z0-9]))/;

const EN_CHOICE_INTENT_RE =
  /\b(?:which\s+(?:one|option|approach|way|direction|plan|path)|choose\s+(?:one|between|an?\s+option|from)|pick\s+(?:one|an?\s+option)|do\s+you\s+prefer|would\s+you\s+(?:like|prefer)|prefer\s+a\s+or\s+b|let\s+me\s+know\s+(?:which|your\s+(?:choice|preference)))\b/i;

const NEGATED_RECOMMENDED_RE = /(?:不[太很甚]?推荐|非推荐|\bnot\s+recommended\b)/i;
const PAREN_RECOMMENDED_RE =
  /[（(【\[]([^()（）【】\[\]]*?(?:推荐|recommended)[^()（）【】\[\]]*?)[）)\]】]/i;
const LEADING_RECOMMENDED_RE =
  /^(?:推荐|recommended)(?:[\s:：,，、·\-—–]|$)/i;

const STANDALONE_REC_PAREN_RE =
  /[（(【\[]\s*(?:推荐|recommended)\s*[）)\]】]/gi;

export function formatQuickChoiceReply(
  decisionNumber: number | undefined,
  key: string,
): string {
  return decisionNumber !== undefined ? `${decisionNumber} ${key}` : key;
}

function stripFencedCodeBlocks(raw: string): string {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(FENCED_CODE_RE, '\n');
}

function stripMarkdownFormatting(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s)），。,.!！?？:：;；]|$)/g, '$1$2')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function visualLength(str: string): number {
  let units = 0;
  for (const ch of str) {
    units += ch.charCodeAt(0) > 0x2e7f ? 1 : 0.55;
  }
  return units;
}

function truncateVisual(str: string, maxUnits: number): string {
  if (visualLength(str) <= maxUnits) return str;
  let units = 0;
  let out = '';
  for (const ch of str) {
    const w = ch.charCodeAt(0) > 0x2e7f ? 1 : 0.55;
    if (units + w > maxUnits - 1) break;
    out += ch;
    units += w;
  }
  return `${out.replace(/[\s,，、·:：\-—–]+$/, '')}…`;
}

function isRecommendedText(text: string): boolean {
  if (!text) return false;
  if (NEGATED_RECOMMENDED_RE.test(text)) {
    // Check if there is still a non-negated recommended token elsewhere
    const withoutNegated = text.replace(NEGATED_RECOMMENDED_RE, '');
    return (
      PAREN_RECOMMENDED_RE.test(withoutNegated) ||
      LEADING_RECOMMENDED_RE.test(withoutNegated.trim())
    );
  }
  return (
    PAREN_RECOMMENDED_RE.test(text) ||
    LEADING_RECOMMENDED_RE.test(text.trim())
  );
}

function removeRecommendedTokenFromInsideParen(inside: string): string {
  return inside
    .replace(/(?:推荐|recommended)/gi, '')
    .replace(/^[\s,，、·;；:：\-—–]+|[\s,，、·;；:：\-—–]+$/g, '')
    .replace(/\s*[,，、·]\s*[,，、·]\s*/g, '，')
    .trim();
}

function unwrapOuterParens(text: string): string {
  const s = text.trim();
  if (
    (s.startsWith('（') && s.endsWith('）')) ||
    (s.startsWith('(') && s.endsWith(')'))
  ) {
    const inner = s.slice(1, -1).trim();
    // Only unwrap if there are no unbalanced parens inside
    let depth = 0;
    for (const ch of inner) {
      if (ch === '(' || ch === '（') depth += 1;
      else if (ch === ')' || ch === '）') depth -= 1;
      if (depth < 0) return s;
    }
    if (depth === 0 && inner.length > 0) return inner;
  }
  return s;
}

function buildChoice(key: string, rawBody: string): ExtractedChoice | null {
  const cleanedRaw = stripMarkdownFormatting(rawBody)
    .replace(/^[\s.、)）:：\-—–·]+/, '')
    .trim();
  if (!cleanedRaw) return null;
  // Reject bare numbers (e.g. accidental leftover from "122 A / 122 B")
  if (/^\d+$/.test(cleanedRaw)) return null;

  const recommended = isRecommendedText(cleanedRaw);
  const fullText = cleanedRaw;

  let candidate = cleanedRaw;

  // Case 1: Starts with parenthetical title/marker, e.g.
  // "（推荐，类比 VS Code 集成真 Shell 面板）：底部抽屉..."
  // or "（推荐）：类比 VS Code 集成真 Shell 面板"
  // or "（推荐）类比 VS Code 集成真 Shell 面板"
  const leadingParenMatch = candidate.match(
    /^[（(【\[]([^()（）【】\[\]]+)[）)\]】]\s*(?:[:：\-—–]+\s*)?([\s\S]*)$/,
  );
  if (leadingParenMatch) {
    const inside = leadingParenMatch[1].trim();
    const rest = (leadingParenMatch[2] || '').trim();
    const cleanedInside = NEGATED_RECOMMENDED_RE.test(inside)
      ? inside
      : removeRecommendedTokenFromInsideParen(inside);

    if (cleanedInside && rest) {
      // e.g. "（推荐，类比 VS Code 集成真 Shell 面板）：底部..." -> use cleanedInside as concise label
      candidate = cleanedInside;
    } else if (cleanedInside && !rest) {
      candidate = cleanedInside;
    } else if (!cleanedInside && rest) {
      // e.g. "（推荐）：类比 VS Code 集成真 Shell 面板" -> fall through to rest
      candidate = rest;
    }
  }

  // Strip standalone or comma-joined recommended markers inside parens,
  // while preserving negated forms like "（不推荐，风险高）" or "(not recommended, high risk)".
  candidate = candidate
    .replace(STANDALONE_REC_PAREN_RE, '')
    .replace(/[（(]([^()（）]*?)[）)]/g, (full, inner: string) => {
      if (NEGATED_RECOMMENDED_RE.test(inner)) {
        return full;
      }
      if (!/(?:推荐|recommended)/i.test(inner)) {
        return full;
      }
      const cleaned = removeRecommendedTokenFromInsideParen(inner);
      return cleaned ? `（${cleaned}）` : '';
    })
    .replace(/\s+/g, ' ')
    .trim();

  // If candidate has a clear "Short Title：Long description" or "Short Title — Long description" split,
  // prefer the concise title part.
  const titleSplitMatch = candidate.match(/^([^：:——\n]+?)(?:：|:\s+|——|\s+[—–-]\s+)(.+)$/);
  if (titleSplitMatch) {
    const left = unwrapOuterParens(titleSplitMatch[1].trim());
    const right = titleSplitMatch[2].trim();
    if (left.length >= 2 && visualLength(left) <= 28 && right.length > 0) {
      candidate = left;
    }
  }

  candidate = unwrapOuterParens(candidate)
    .replace(/^[\s:：\-—–·,，、]+|[\s:：\-—–·,，、。.;；]+$/g, '')
    .trim();

  if (!candidate) {
    candidate = cleanedRaw;
  }

  const label = truncateVisual(candidate, MAX_LABEL_VISUAL_UNITS);
  if (!label) return null;

  return {
    key,
    label,
    fullText,
    recommended,
  };
}

function hasChatChoiceIntent(noCodeText: string): boolean {
  if (EXPLICIT_REPLY_INTENT_RE.test(noCodeText)) return true;

  const withoutInlineCode = noCodeText
    .replace(INLINE_CODE_RE, ' ')
    .replace(URL_RE, ' ');

  if (/[?？]/.test(withoutInlineCode)) return true;
  if (ZH_CHOICE_INTENT_RE.test(withoutInlineCode)) return true;
  if (EN_CHOICE_INTENT_RE.test(withoutInlineCode)) return true;
  return false;
}

function extractDecisionNumber(
  noCodeText: string,
  headerText?: string,
): number | undefined {
  // 1. Explicit reply instruction has highest priority: "回 122 A / 122 B"
  const explicitMatch = noCodeText.match(EXPLICIT_REPLY_NUM_RE);
  if (explicitMatch && explicitMatch[1]) {
    const n = Number.parseInt(explicitMatch[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }

  const collectHashNumbers = (src: string): number[] => {
    const cleanSrc = src.replace(URL_RE, ' ');
    const found = new Set<number>();
    const re = /#(\d{1,5})(?!\w)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleanSrc)) !== null) {
      const idx = m.index;
      // Reject word char immediately before `#` (e.g. `foo#12`)
      if (idx > 0 && /[A-Za-z0-9_]/.test(cleanSrc[idx - 1])) continue;
      // Reject PR / issue / MR / commit references
      const before = cleanSrc.slice(Math.max(0, idx - 24), idx);
      if (PR_OR_ISSUE_PREFIX_RE.test(before)) continue;
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n > 0) found.add(n);
    }
    return Array.from(found);
  };

  // 2. Unique `#N` in the question header before options
  if (headerText) {
    const headerNums = collectHashNumbers(headerText);
    if (headerNums.length === 1) return headerNums[0];
  }

  // 3. Unique `#N` across the entire message
  const allNums = collectHashNumbers(noCodeText);
  if (allNums.length === 1) return allNums[0];

  return undefined;
}

interface ParsedLineOption {
  key: string;
  keyKind: 'letter' | 'number';
  body: string;
}

function parseOptionLine(
  rawLine: string,
  allowNumbers: boolean,
): ParsedLineOption | null {
  // Strip blockquote & list bullet prefixes
  const line = rawLine
    .replace(/^\s*(?:>\s*)?/, '')
    .replace(/^(?:[-*+•·▪▸]\s+)?/, '')
    .trim();
  if (!line) return null;

  // Pattern 1: Parenthesized/bracketed letter: `(A) ...`, `[A] ...`, `（A）...`, `【A】...`
  const wrappedLetter = line.match(
    /^(?:\*\*|__)?[([（【]\s*([A-F])\s*[)\]）】](?:\*\*|__)?(?:\s*[:：.、\-—–]\s*|\s+|$)(.*)$/,
  );
  if (wrappedLetter && wrappedLetter[2].trim()) {
    return {
      key: wrappedLetter[1],
      keyKind: 'letter',
      body: wrappedLetter[2].trim(),
    };
  }

  // Pattern 2: Bold-isolated letter: `**A** ...` or `__A__ ...`
  const boldLetter = line.match(
    /^(?:\*\*|__)([A-F])(?:\*\*|__)(?:\s*[:：.、)）\-—–]\s*|\s+)(.+)$/,
  );
  if (boldLetter && boldLetter[2].trim()) {
    return {
      key: boldLetter[1],
      keyKind: 'letter',
      body: boldLetter[2].trim(),
    };
  }

  // Pattern 3: Letter with explicit delimiter, optional space + paren/bracket (`A (Recommended)`),
  // or space + CJK (`A 独立标签页`). For `.`, require whitespace/CJK/paren/bold after `.` so `A.ts` is rejected.
  const letterDelim = line.match(
    /^(?:\*\*|__)?([A-F])(?:\*\*|__)?(?:(\.(?=\s|[\u4e00-\u9fff（(【\[]|\*\*|__))|([)）:：、])|(\s+[-—–]\s+)|(?=\s*[（(【\[])|(?=\s+[\u4e00-\u9fff]))(.*)$/,
  );
  if (letterDelim) {
    const key = letterDelim[1];
    const body = (letterDelim[5] || '').trim();
    if (body) {
      return { key, keyKind: 'letter', body };
    }
  }

  if (allowNumbers) {
    // Numbered line options require an explicit punctuation delimiter (`.`, `)`, `）`, `:`, `：`, `、`, `（`, `(`)
    const numDelim = line.match(
      /^(?:\*\*|__)?([1-6])(?:\*\*|__)?(?:(\.(?=\s|[\u4e00-\u9fff（(【\[]|\*\*|__))|([)）:：、])|(?=\s*[（(【\[]))(.*)$/,
    );
    if (numDelim) {
      const key = numDelim[1];
      const body = (numDelim[4] || '').trim();
      if (body) {
        return { key, keyKind: 'number', body };
      }
    }
  }

  return null;
}

interface LineRunResult {
  choices: ExtractedChoice[];
  keyKind: 'letter' | 'number';
  startLineIdx: number;
}

function extractLineChoicesByKind(
  noCodeText: string,
  targetKind: 'letter' | 'number',
): LineRunResult | null {
  const lines = noCodeText.split('\n');
  const seq = targetKind === 'letter' ? LETTER_KEYS : NUMBER_KEYS;
  let bestRun: LineRunResult | null = null;

  let current: Array<{ key: string; body: string }> = [];
  let currentStart = -1;
  let nonOptionGap = 0;
  let poisoned = false;

  const flushCurrent = () => {
    if (!poisoned && current.length >= 2 && current.length <= MAX_CHOICES) {
      const built = current
        .map((item) => buildChoice(item.key, item.body))
        .filter((c): c is ExtractedChoice => c !== null);
      if (built.length === current.length) {
        bestRun = {
          choices: built,
          keyKind: targetKind,
          startLineIdx: currentStart,
        };
      }
    }
    current = [];
    currentStart = -1;
    nonOptionGap = 0;
    poisoned = false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const parsed = parseOptionLine(line, targetKind === 'number');

    if (parsed && parsed.keyKind === targetKind) {
      const expectedKey = seq[current.length];
      if (!poisoned && parsed.key === expectedKey) {
        if (current.length === 0) currentStart = i;
        current.push({ key: parsed.key, body: parsed.body });
        nonOptionGap = 0;
      } else if (parsed.key === seq[0]) {
        // If immediately following a run with no blank line separation, duplicate A breaks sequence;
        // if separated by blank lines / prose, flush previous and start a new run.
        if (current.length > 0 && nonOptionGap === 0) {
          poisoned = true;
          current = [];
          currentStart = -1;
        } else {
          flushCurrent();
          current = [{ key: parsed.key, body: parsed.body }];
          currentStart = i;
          nonOptionGap = 0;
          poisoned = false;
        }
      } else {
        // Non-consecutive option key (e.g., A -> C or A -> B -> D) invalidates current run!
        poisoned = true;
        current = [];
        currentStart = -1;
        nonOptionGap = 0;
      }
    } else if (!trimmed) {
      // Blank line: allow single blank line between options, otherwise flush
      if (current.length > 0) {
        nonOptionGap += 1;
        if (nonOptionGap > 2) {
          flushCurrent();
        }
      } else if (poisoned) {
        poisoned = false;
      }
    } else {
      // Regular non-option line
      if (/^#{1,6}\s+/.test(trimmed)) {
        flushCurrent();
      } else if (current.length > 0) {
        nonOptionGap += 1;
        if (nonOptionGap > 2) {
          flushCurrent();
        }
      } else if (poisoned) {
        poisoned = false;
      }
    }
  }

  flushCurrent();
  return bestRun;
}

function extractLineChoices(
  noCodeText: string,
  allowNumbers: boolean,
): LineRunResult | null {
  const letterRun = extractLineChoicesByKind(noCodeText, 'letter');
  if (letterRun) return letterRun;
  if (allowNumbers) {
    return extractLineChoicesByKind(noCodeText, 'number');
  }
  return null;
}

function trimTrailingPromptCue(lastBody: string): string {
  // Trim trailing reply hints like "。回 122 A / 122 B 就行" or "，你选哪个？"
  return lastBody
    .replace(/(?:[。；;]\s*|\s+)(?:回复|直接回|回)\s*[`'"“「]?\s*(?:#?\d+\s+)?[Aa]\b[\s\S]*$/i, '')
    .replace(/(?:[。；;]\s*)(?:你选|倾向|怎么选|请选择|which|choose)[\s\S]*$/i, '')
    .trim();
}

function extractInlineSlashChoicesFromSegment(
  segment: string,
  targetKind: 'letter' | 'number',
): ExtractedChoice[] | null {
  const seq = targetKind === 'letter' ? LETTER_KEYS : NUMBER_KEYS;

  // Match the start of key[0] ('A' or '1') at a clean boundary
  const startRe =
    targetKind === 'letter'
      ? /(?:^|[\s？?：:。！!；;，,—–(\[（【\]）)])(?:\*\*|__)?(?:[(\[（【]\s*)?A(?:\s*[)\]）】])?(?:\*\*|__)?(?=(?:\s*[（(【\[]|[)）:：、\-—–]|\.(?=\s|[\u4e00-\u9fff（(【\[])|\s+[\u4e00-\u9fffA-Z]))/g
      : /(?:^|[\s？?：:。！!；;，,—–(\[（【\]）)])(?:\*\*|__)?(?:[(\[（【]\s*)?1(?:\s*[)\]）】])?(?:\*\*|__)?(?=(?:\s*[（(【\[]|[)）:：、]|\.(?=\s|[\u4e00-\u9fff（(【\[A-Za-z])))/g;

  let startMatch: RegExpExecArray | null;
  while ((startMatch = startRe.exec(segment)) !== null) {
    // Advance past any leading boundary char to find where key[0] ends
    const matchEnd = startMatch.index + startMatch[0].length;
    const rawBodies: Array<{ key: string; body: string }> = [];
    let bodyStart = matchEnd;
    let currentKeyIdx = 0;

    while (currentKeyIdx + 1 < seq.length) {
      const nextKey = seq[currentKeyIdx + 1];
      const nextRe =
        targetKind === 'letter'
          ? new RegExp(
              `\\s*(?:\\/|／|\\|)\\s*(?:\\*\\*|__)?(?:[([（【]\\s*)?${nextKey}(?:\\s*[)\\]）】])?(?:\\*\\*|__)?(?=(?:[（(【\\[)）:：、\\-—–]|\\.(?=\\s|[\\u4e00-\\u9fff（(【\\[])|\\s+[\\u4e00-\\u9fffA-Za-z0-9（(]))`,
              'g',
            )
          : new RegExp(
              `\\s*(?:\\/|／|\\|)\\s*(?:\\*\\*|__)?(?:[([（【]\\s*)?${nextKey}(?:\\s*[)\\]）】])?(?:\\*\\*|__)?(?=(?:[（(【\\[)）:：、]|\\.(?=\\s|[\\u4e00-\\u9fff（(【\\[A-Za-z])))`,
              'g',
            );
      nextRe.lastIndex = bodyStart;
      const nextMatch = nextRe.exec(segment);
      if (!nextMatch) break;

      const body = segment.slice(bodyStart, nextMatch.index).trim();
      if (!body) {
        // Empty option body (e.g. "122 A / 122 B") -> abort this candidate
        rawBodies.length = 0;
        break;
      }
      rawBodies.push({ key: seq[currentKeyIdx], body });
      bodyStart = nextMatch.index + nextMatch[0].length;
      currentKeyIdx += 1;
    }

    if (rawBodies.length >= 1) {
      // Push the final matched option
      const tail = trimTrailingPromptCue(segment.slice(bodyStart).trim());

      // Guard against skipped consecutive keys in the tail (e.g. "A ... / B ... / D ...")
      const remainingKeys = seq.slice(currentKeyIdx + 2);
      const hasSkippedKey = remainingKeys.some((skipped) => {
        const skippedRe =
          targetKind === 'letter'
            ? new RegExp(
                `\\s*(?:\\/|／|\\|)\\s*(?:\\*\\*|__)?${skipped}(?:\\*\\*|__)?(?=(?:[（(【\\[)）:：、]|\\.(?=\\s|[\\u4e00-\\u9fff])|\\s+[\\u4e00-\\u9fff]))`,
              )
            : new RegExp(
                `\\s*(?:\\/|／|\\|)\\s*(?:\\*\\*|__)?${skipped}(?:\\*\\*|__)?(?=[（(【\\[)）:：、.])`,
              );
        return skippedRe.test(tail);
      });

      if (!hasSkippedKey && tail) {
        rawBodies.push({ key: seq[currentKeyIdx], body: tail });
        const built = rawBodies
          .map((item) => buildChoice(item.key, item.body))
          .filter((c): c is ExtractedChoice => c !== null);
        if (built.length === rawBodies.length && built.length >= 2) {
          return built;
        }
      }
    }
  }

  return null;
}

function extractInlineSlashChoicesByKind(
  noCodeText: string,
  targetKind: 'letter' | 'number',
): { choices: ExtractedChoice[]; keyKind: 'letter' | 'number' } | null {
  const lines = noCodeText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  // Prefer single-line matches first (most accurate for chat & decision cards)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const res = extractInlineSlashChoicesFromSegment(lines[i], targetKind);
    if (res) return { choices: res, keyKind: targetKind };
  }
  // Fallback: collapsed text if options were wrapped across lines
  const collapsed = lines.join(' ');
  if (lines.length > 1) {
    const res = extractInlineSlashChoicesFromSegment(collapsed, targetKind);
    if (res) return { choices: res, keyKind: targetKind };
  }
  return null;
}

function extractInlineSlashChoices(
  noCodeText: string,
  allowNumbers: boolean,
): { choices: ExtractedChoice[]; keyKind: 'letter' | 'number' } | null {
  const letterRes = extractInlineSlashChoicesByKind(noCodeText, 'letter');
  if (letterRes) return letterRes;
  if (allowNumbers) {
    return extractInlineSlashChoicesByKind(noCodeText, 'number');
  }
  return null;
}

/**
 * Extract A/B[/C[/D]] quick choices from an assistant chat message bubble.
 * Requires explicit asking/choice semantics and consecutive letter keys starting at `A`.
 */
export function extractChatChoices(
  rawMarkdown: string,
): ExtractedChoiceSet | null {
  const raw = String(rawMarkdown || '').trim();
  if (!raw) return null;

  const noCode = stripFencedCodeBlocks(raw);
  if (!hasChatChoiceIntent(noCode)) return null;

  // 1. Line-based list options (`- **A（...）**：...`, `* A. ...`, `A）...`, `A: ...`)
  const lineRun = extractLineChoices(noCode, false);
  if (lineRun) {
    const headerText = noCode
      .split('\n')
      .slice(0, lineRun.startLineIdx)
      .join('\n');
    const decisionNumber = extractDecisionNumber(noCode, headerText);
    return {
      decisionNumber,
      choices: lineRun.choices,
      keyKind: lineRun.keyKind,
    };
  }

  // 2. Inline slash-separated options (`A（推荐）... / B ... / C ...`)
  const inlineRun = extractInlineSlashChoices(noCode, false);
  if (inlineRun) {
    const decisionNumber = extractDecisionNumber(noCode);
    return {
      decisionNumber,
      choices: inlineRun.choices,
      keyKind: inlineRun.keyKind,
    };
  }

  return null;
}

/**
 * Extract A/B[/C...] or 1/2[/3...] quick choices from a pending Decision Queue card.
 * Because queue cards are inherently pending decisions, no explicit `?` is required.
 */
export function extractDecisionCardChoices(
  question: string,
  details?: string[],
): ExtractedChoiceSet | null {
  const parts = [question, ...(details ?? [])]
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const combined = stripFencedCodeBlocks(parts.join('\n'));

  // 1. Prefer explicit letter choices (line-based, then inline slash) so numbered background details
  //    never shadow inline A/B/C options in the question.
  const letterLineRun = extractLineChoicesByKind(combined, 'letter');
  if (letterLineRun) {
    return {
      choices: letterLineRun.choices,
      keyKind: letterLineRun.keyKind,
    };
  }
  const letterInlineRun = extractInlineSlashChoicesByKind(combined, 'letter');
  if (letterInlineRun) {
    return {
      choices: letterInlineRun.choices,
      keyKind: letterInlineRun.keyKind,
    };
  }

  // 2. Fall back to numbered options (line-based, then inline slash)
  const numberLineRun = extractLineChoicesByKind(combined, 'number');
  if (numberLineRun) {
    return {
      choices: numberLineRun.choices,
      keyKind: numberLineRun.keyKind,
    };
  }
  const numberInlineRun = extractInlineSlashChoicesByKind(combined, 'number');
  if (numberInlineRun) {
    return {
      choices: numberInlineRun.choices,
      keyKind: numberInlineRun.keyKind,
    };
  }

  return null;
}
