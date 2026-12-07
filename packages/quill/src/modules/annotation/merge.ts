import type { AnnotationRecord } from './types.js';

/**
 * Total-ish version ordering for one annotation record. `rev` is a monotonic
 * per-record revision; the timestamp and writer id only break ties between
 * windows that derived the same revision from a common base.
 */
export function compareRecords(
  a: AnnotationRecord,
  b: AnnotationRecord,
): number {
  if (a.rev !== b.rev) return a.rev - b.rev;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
  return (a.writerId || '').localeCompare(b.writerId || '');
}

export function isNewer(
  candidate: AnnotationRecord,
  current: AnnotationRecord,
): boolean {
  return compareRecords(candidate, current) > 0;
}

export interface MergeResult {
  records: Map<string, AnnotationRecord>;
  changedIds: string[];
}

/**
 * Merge a local record map with incoming records. Every annotation id is
 * merged independently, so a stale window carrying an old full collection can
 * never roll back an annotation it does not know about. Newer records and
 * deletion tombstones win per id.
 */
export function mergeAnnotationRecords(
  current: Map<string, AnnotationRecord>,
  incoming: AnnotationRecord[],
): MergeResult {
  const records = new Map(current);
  const changedIds: string[] = [];
  incoming.forEach((record) => {
    const existing = records.get(record.id);
    if (!existing || isNewer(record, existing)) {
      records.set(record.id, record);
      if (!existing || compareRecords(record, existing) !== 0) {
        changedIds.push(record.id);
      }
    }
  });
  return { records, changedIds };
}

/** Active (non-tombstone) annotations sorted by their current position. */
export function activeAnnotations(
  records: Map<string, AnnotationRecord>,
): AnnotationRecord[] {
  return Array.from(records.values())
    .filter((record) => !record.deleted)
    .sort((a, b) => {
      if (a.range.index !== b.range.index) return a.range.index - b.range.index;
      return a.createdAt - b.createdAt;
    });
}

/**
 * Merge two plain lists (the shape a naive component keeps in memory) and
 * return the active union. This is the defensive core of the multi-window
 * fix: callers never replace the whole list with a stale snapshot.
 */
export function mergeAnnotationLists(
  local: AnnotationRecord[],
  remote: AnnotationRecord[],
): AnnotationRecord[] {
  const map = new Map<string, AnnotationRecord>();
  const localMerge = mergeAnnotationRecords(map, local);
  const merged = mergeAnnotationRecords(localMerge.records, remote);
  return activeAnnotations(merged.records);
}
