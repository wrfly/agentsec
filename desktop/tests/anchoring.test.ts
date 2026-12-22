import { describe, expect, it } from 'vitest';
import {
  createDomRangeFromOffsets,
  extractTextQuoteSelector,
  getDomRangeTextOffsets,
  resolveTextQuoteSelector,
} from '../src/review/anchoring';

describe('TextQuoteSelector anchoring & drift-resistant re-anchoring', () => {
  it('resolves exact matches and disambiguates duplicate quotes via prefix/suffix', () => {
    const doc = [
      'Section A: use retry_count = 3 for short HTTP calls.',
      'Section B: use retry_count = 3 for SSH ProxyJump handshakes.',
      'Section C: use retry_count = 3 for websocket reconnects.',
    ].join('\n');

    const secondIdx = doc.indexOf('retry_count = 3', doc.indexOf('Section B'));
    const selector = extractTextQuoteSelector(
      doc,
      secondIdx,
      secondIdx + 'retry_count = 3'.length,
    );

    const res = resolveTextQuoteSelector(doc, selector);
    expect(res.found).toBe(true);
    expect(res.matchKind).toBe('exact');
    expect(res.start).toBe(secondIdx);
    expect(doc.slice(res.start, res.end)).toBe('retry_count = 3');
  });

  it('re-anchors after whitespace reflow and indentation edits', () => {
    const original = 'We must flush the ring buffer before closing the PTY socket cleanly.';
    const start = original.indexOf('flush the ring buffer');
    const selector = extractTextQuoteSelector(
      original,
      start,
      start + 'flush the ring buffer'.length,
    );

    const reflowed = 'We must flush   the\n  ring\tbuffer before closing the PTY socket cleanly.';
    const res = resolveTextQuoteSelector(reflowed, selector);
    expect(res.found).toBe(true);
    expect(res.matchKind).toBe('whitespace');
    expect(reflowed.slice(res.start, res.end)).toContain('flush');
    expect(reflowed.slice(res.start, res.end)).toContain('buffer');
  });

  it('fuzzy re-anchors when local edits occur inside the quoted text', () => {
    const original =
      'Architecture note: CSS Custom Highlights API avoids mutating React DOM nodes during selection.';
    const phrase = 'CSS Custom Highlights API avoids mutating React DOM nodes';
    const start = original.indexOf(phrase);
    const selector = extractTextQuoteSelector(original, start, start + phrase.length);

    // Local typo / wording update inside the quoted span
    const edited =
      'Architecture note: CSS Custom Highlights API prevents mutating React DOM nodes during selection.';
    const res = resolveTextQuoteSelector(edited, selector);
    expect(res.found).toBe(true);
    expect(res.matchKind).toBe('fuzzy');
    expect(res.confidence).toBeGreaterThanOrEqual(0.65);
    expect(edited.slice(res.start, res.end)).toContain('Custom Highlights API');
  });

  it('marks anchor as orphaned when target content is deleted', () => {
    const selector = {
      exact: 'completely unrelated paragraph that vanished',
      prefix: 'before ',
      suffix: ' after',
    };
    const res = resolveTextQuoteSelector('Short new document without match.', selector);
    expect(res.found).toBe(false);
    expect(res.matchKind).toBe('orphaned');
  });

  it('round-trips DOM Range offsets across nested elements without mutating DOM', () => {
    const container = document.createElement('div');
    container.innerHTML = '<p>Hello <strong>bold <em>world</em></strong> from AgentSec!</p>';
    document.body.appendChild(container);
    const initialHtml = container.innerHTML;

    const fullText = container.textContent ?? '';
    const start = fullText.indexOf('bold world');
    const end = start + 'bold world'.length;

    const range = createDomRangeFromOffsets(container, start, end);
    expect(range).not.toBeNull();
    expect(range!.toString()).toBe('bold world');

    const offsets = getDomRangeTextOffsets(container, range!);
    expect(offsets).toEqual({ start, end, fullText });
    expect(container.innerHTML).toBe(initialHtml);
    container.remove();
  });
});
