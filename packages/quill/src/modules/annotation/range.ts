import type Delta from 'quill-delta';
import type {
  AnnotationAnchor,
  AnnotationRange,
  AnnotationInputRange,
} from './types.js';

const ANCHOR_CONTEXT = 24;

const asNumber = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

/**
 * Normalize every range shape the feature ever stored:
 * current `{ index, length }`, Quill `Range`, legacy `{ start, end }`,
 * `{ startIndex, endIndex }`, `{ from, to }`, and tuples. Legacy `end` is
 * treated as an exclusive Quill offset (`[start, end)`).
 */
export function coerceRange(
  input: AnnotationInputRange | unknown,
): AnnotationRange | null {
  if (Array.isArray(input)) {
    const [start, end] = input as unknown[];
    const startIndex = asNumber(start);
    const endOffset = asNumber(end);
    if (startIndex != null && endOffset != null) {
      return { index: startIndex, length: Math.max(0, endOffset - startIndex) };
    }
    return null;
  }
  if (typeof input !== 'object' || input == null) return null;
  const value = input as Record<string, unknown>;

  if (typeof value.index === 'number' && typeof value.length === 'number') {
    return { index: value.index, length: value.length };
  }

  const start = asNumber(
    value.start ??
      value.startIndex ??
      value.from ??
      value.offset ??
      value.begin,
  );
  const end = asNumber(value.end ?? value.endIndex ?? value.to ?? value.finish);
  if (start != null && end != null) {
    return { index: start, length: Math.max(0, end - start) };
  }

  if (value.range && typeof value.range === 'object') {
    return coerceRange(value.range);
  }
  return null;
}

/** Transform a range through an applied Quill delta (same semantics as History). */
export function transformRange(
  range: AnnotationRange,
  delta: Delta,
): AnnotationRange {
  const start = delta.transformPosition(range.index);
  const end = delta.transformPosition(range.index + range.length);
  return { index: start, length: Math.max(0, end - start) };
}

/** Keep a range inside the current document length. */
export function clampRange(
  range: AnnotationRange,
  textLength: number,
): AnnotationRange | null {
  if (!Number.isFinite(range.index) || !Number.isFinite(range.length))
    return null;
  const index = Math.max(0, Math.min(Math.round(range.index), textLength));
  const maxLength = Math.max(0, textLength - index);
  const length = Math.max(0, Math.min(Math.round(range.length), maxLength));
  return { index, length };
}

export function sliceText(text: string, range: AnnotationRange): string {
  return text.slice(range.index, range.index + range.length);
}

/** Capture the quoted text plus surrounding context used for re-homing. */
export function captureAnchor(
  text: string,
  range: AnnotationRange,
): AnnotationAnchor {
  const index = Math.max(0, range.index);
  const end = Math.min(text.length, index + range.length);
  return {
    text: text.slice(index, end),
    prefix: text.slice(Math.max(0, index - ANCHOR_CONTEXT), index),
    suffix: text.slice(end, end + ANCHOR_CONTEXT),
  };
}

/**
 * Locate an anchor quote in the current document. Repeated quotes are
 * disambiguated with the stored prefix/suffix context.
 */
export function findTextRange(
  text: string,
  quote: string,
  anchor?: Pick<AnnotationAnchor, 'prefix' | 'suffix'>,
): AnnotationRange | null {
  if (!quote) return null;
  const positions: number[] = [];
  let searchFrom = 0;
  for (;;) {
    const position = text.indexOf(quote, searchFrom);
    if (position === -1) break;
    positions.push(position);
    searchFrom = position + Math.max(1, quote.length);
  }
  if (positions.length === 0) return null;
  if (positions.length === 1 || !anchor) {
    return { index: positions[0], length: quote.length };
  }

  const prefix = anchor.prefix ?? '';
  const suffix = anchor.suffix ?? '';
  let best = positions[0];
  let bestScore = -1;
  positions.forEach((position) => {
    let score = 0;
    if (prefix) {
      const before = text.slice(
        Math.max(0, position - prefix.length),
        position,
      );
      if (before === prefix) score += 2;
      else if (prefix.length >= 8 && before.endsWith(prefix.slice(-8)))
        score += 1;
    }
    if (suffix) {
      const after = text.slice(
        position + quote.length,
        position + quote.length + suffix.length,
      );
      if (after === suffix) score += 2;
      else if (suffix.length >= 8 && after.startsWith(suffix.slice(0, 8)))
        score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = position;
    }
  });
  return { index: best, length: quote.length };
}

interface DeltaOp {
  insert?: unknown;
  retain?: number;
  delete?: number;
  attributes?: Record<string, unknown>;
}

const opLength = (op: DeltaOp): number => {
  if (typeof op.insert === 'string') return op.insert.length;
  if (op.insert != null) return 1;
  if (typeof op.retain === 'number') return op.retain;
  if (typeof op.delete === 'number') return op.delete;
  return 0;
};

/**
 * Find the contiguous range carrying `attribute === value` in a Quill delta.
 * This is the document-model source of truth for a mark blot: Quill/Parchment
 * already moved the formatted text through every edit.
 */
export function rangeFromDelta(
  delta: Pick<Delta, 'ops'>,
  attribute: string,
  value: string,
): AnnotationRange | null {
  let position = 0;
  let start = -1;
  let end = -1;
  for (const rawOp of delta.ops) {
    const op = rawOp as DeltaOp;
    const length = opLength(op);
    const matched = op.attributes?.[attribute] === value;
    if (matched) {
      if (start === -1) start = position;
      end = position + length;
    } else if (start !== -1) {
      // The mark is one contiguous formatted region; its end is reached.
      break;
    }
    position += length;
  }
  if (start === -1 || end <= start) return null;
  return { index: start, length: end - start };
}

export const cloneRange = (range: AnnotationRange): AnnotationRange => ({
  index: range.index,
  length: range.length,
});
