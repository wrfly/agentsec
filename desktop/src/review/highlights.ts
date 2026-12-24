import type { ReviewItem } from '../types/protocol';
import {
  createDomRangeFromOffsets,
  resolveTextQuoteSelector,
  type AnchorResolution,
} from './anchoring';

export interface ResolvedHighlightEntry {
  item: ReviewItem;
  resolution: AnchorResolution;
  range: Range | null;
}

const HIGHLIGHT_NAME = 'agentsec-review';
const HIGHLIGHT_ACTIVE_NAME = 'agentsec-review-active';
const PENDING_SELECTION_HIGHLIGHT_NAME = 'agentsec-selection-pending';

export function supportsCssCustomHighlights(): boolean {
  if (typeof globalThis === 'undefined' || typeof CSS === 'undefined') {
    return false;
  }
  const cssAny = CSS as unknown as {
    highlights?: { set?: unknown; delete?: unknown };
  };
  return (
    typeof cssAny.highlights?.set === 'function' &&
    typeof cssAny.highlights?.delete === 'function' &&
    typeof (globalThis as unknown as { Highlight?: unknown }).Highlight === 'function'
  );
}

/**
 * Synchronize multi-selection annotations onto Chromium's native CSS Custom Highlights API
 * without mutating a single DOM node (preserves code copy & React reconciliation).
 */
export function applyCssReviewHighlights(
  containers: Array<{
    element: HTMLElement;
    matchesAnchor: (item: ReviewItem) => boolean;
  }>,
  items: ReviewItem[],
  focusedItemId?: string | null,
): ResolvedHighlightEntry[] {
  const resolvedEntries: ResolvedHighlightEntry[] = [];
  const normalRanges: Range[] = [];
  const activeRanges: Range[] = [];

  for (const item of items) {
    const matchContainer = containers.find((c) => c.matchesAnchor(item));
    if (!matchContainer) {
      resolvedEntries.push({
        item,
        resolution: {
          found: false,
          start: -1,
          end: -1,
          confidence: 0,
          matchKind: 'orphaned',
        },
        range: null,
      });
      continue;
    }

    const fullText = matchContainer.element.textContent ?? '';
    const resolution = resolveTextQuoteSelector(fullText, item.anchor.quote);
    const range = resolution.found
      ? createDomRangeFromOffsets(matchContainer.element, resolution.start, resolution.end)
      : null;

    if (range) {
      if (focusedItemId && item.id === focusedItemId) {
        activeRanges.push(range);
      } else {
        normalRanges.push(range);
      }
    }

    resolvedEntries.push({ item, resolution, range });
  }

  if (supportsCssCustomHighlights()) {
    const cssAny = CSS as unknown as {
      highlights: Map<string, unknown>;
    };
    const HighlightCtor = (globalThis as unknown as { Highlight: new (...ranges: AbstractRange[]) => unknown }).Highlight;

    if (normalRanges.length > 0) {
      cssAny.highlights.set(HIGHLIGHT_NAME, new HighlightCtor(...normalRanges));
    } else {
      cssAny.highlights.delete(HIGHLIGHT_NAME);
    }

    if (activeRanges.length > 0) {
      cssAny.highlights.set(HIGHLIGHT_ACTIVE_NAME, new HighlightCtor(...activeRanges));
    } else {
      cssAny.highlights.delete(HIGHLIGHT_ACTIVE_NAME);
    }
  }

  return resolvedEntries;
}

export function clearCssReviewHighlights(): void {
  if (!supportsCssCustomHighlights()) return;
  const cssAny = CSS as unknown as { highlights: Map<string, unknown> };
  cssAny.highlights.delete(HIGHLIGHT_NAME);
  cssAny.highlights.delete(HIGHLIGHT_ACTIVE_NAME);
}

/**
 * Keep the user's selected DOM Range visually highlighted via CSS Custom Highlights API
 * while the annotation textarea takes focus (avoiding native selection collapse hiding the quote).
 */
export function applyPendingSelectionHighlight(range: Range | null | undefined): void {
  if (!supportsCssCustomHighlights()) return;
  const cssAny = CSS as unknown as { highlights: Map<string, unknown> };
  if (!range || range.collapsed) {
    try {
      cssAny.highlights.delete(PENDING_SELECTION_HIGHLIGHT_NAME);
    } catch {
      // Ignore non-standard highlight registry errors
    }
    return;
  }
  const HighlightCtor = (
    globalThis as unknown as { Highlight: new (...ranges: AbstractRange[]) => unknown }
  ).Highlight;
  try {
    cssAny.highlights.set(PENDING_SELECTION_HIGHLIGHT_NAME, new HighlightCtor(range));
  } catch {
    try {
      cssAny.highlights.delete(PENDING_SELECTION_HIGHLIGHT_NAME);
    } catch {
      // Ignore cleanup errors
    }
  }
}

export function clearPendingSelectionHighlight(): void {
  if (!supportsCssCustomHighlights()) return;
  const cssAny = CSS as unknown as { highlights: Map<string, unknown> };
  try {
    cssAny.highlights.delete(PENDING_SELECTION_HIGHLIGHT_NAME);
  } catch {
    // Ignore non-standard highlight registry errors
  }
}

export function scrollToResolvedAnnotation(range: Range | null): void {
  if (!range) return;
  const node = range.startContainer;
  const el =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as HTMLElement)
      : node.parentElement;
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}
