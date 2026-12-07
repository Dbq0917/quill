import type { Range } from '../../core/selection.js';
import type { StorageLike } from './store.js';

/** A character range inside a Quill document (Quill index space). */
export interface AnnotationRange {
  index: number;
  length: number;
}

/**
 * Content anchor used to re-home an annotation after the document changed or
 * after a reload. The quoted text is the exact slice that was annotated;
 * prefix/suffix disambiguate repeated quotes.
 */
export interface AnnotationAnchor {
  text: string;
  prefix?: string;
  suffix?: string;
}

/**
 * The persisted annotation record. Records are stored one per key so that
 * windows can merge without ever overwriting each other's collections.
 */
export interface AnnotationRecord {
  id: string;
  schema: 2;
  /** Current tracked range (transformed through every applied edit). */
  range: AnnotationRange;
  anchor?: AnnotationAnchor;
  /** Snapshot of the annotated text, used by the index and migration. */
  quote: string;
  /** The annotation note authored by the user. */
  note: string;
  author?: string;
  createdAt: number;
  updatedAt: number;
  /** Per-record revision, bumped on semantic updates and deletions. */
  rev: number;
  /** Stable id of the window/component that last wrote the record. */
  writerId: string;
  /** Deletion tombstone; kept so stale windows cannot resurrect the note. */
  deleted?: boolean;
  /** Set when the record was imported from a v1 offset-only payload. */
  migratedFrom?: 1;
  /** Set when the range cannot be located in the current document. */
  orphaned?: boolean;
}

/** An in-progress annotation note that must survive closing the window. */
export interface AnnotationDraft {
  id: string;
  range: AnnotationRange;
  anchor?: AnnotationAnchor;
  quote: string;
  note: string;
  author?: string;
  updatedAt: number;
  writerId: string;
}

export type AnnotationInputRange =
  | AnnotationRange
  | Range
  | { start: number; end: number };

export interface AddAnnotationInput {
  /** Explicit range; defaults to the current selection. */
  range?: AnnotationInputRange;
  note?: string;
  quote?: string;
  author?: string;
  id?: string;
}

export interface UpdateAnnotationInput {
  note?: string;
  range?: AnnotationInputRange;
  author?: string;
}

export type AnnotationChangeKind =
  | 'add'
  | 'update'
  | 'remove'
  | 'sync'
  | 'draft'
  | 'restore';

export interface AnnotationChangeEvent {
  kind: AnnotationChangeKind;
  annotations: AnnotationRecord[];
  annotation?: AnnotationRecord;
  draft?: AnnotationDraft | null;
  source: 'local' | 'storage' | 'broadcast' | 'load' | 'focus';
}

export interface AnnotationOptions {
  /**
   * Document namespace used for every storage key and the broadcast channel.
   * Two windows using the same key share one annotation set.
   */
  storageKey: string;
  /** Injectable storage; defaults to window.localStorage with an in-memory fallback. */
  storage: StorageLike | null | undefined;
  /** Render inline highlight marks through the registered `annotation` format. */
  enableMarks: boolean;
  /** Optional element/selector that receives the annotation index list. */
  indexContainer: HTMLElement | string | null;
  /** Sync live changes across contexts via BroadcastChannel. */
  broadcast: boolean;
  /** Re-sync from storage when the window regains focus/visibility. */
  syncOnFocus: boolean;
  /** Inject the minimal highlight stylesheet once. */
  injectStyles: boolean;
  /** Default author stored on new annotations. */
  author?: string;
  /** Debounce for persisting range movement after text edits (ms). */
  persistDebounceMs: number;
}
