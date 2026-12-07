import type Delta from 'quill-delta';
import Module from '../../core/module.js';
import Quill from '../../core/quill.js';
import AnnotationMark, {
  ANNOTATION_CLASS,
  ANNOTATION_DATA_ID,
  ANNOTATION_FORMAT,
  injectAnnotationStyles,
} from './mark.js';
import { activeAnnotations, mergeAnnotationRecords } from './merge.js';
import {
  captureAnchor,
  clampRange,
  coerceRange,
  findTextRange,
  rangeFromDelta,
  transformRange,
} from './range.js';
import {
  AnnotationStore,
  MemoryStorage,
  defaultStorage,
  type StorageLike,
} from './store.js';
import type {
  AddAnnotationInput,
  AnnotationChangeEvent,
  AnnotationDraft,
  AnnotationOptions,
  AnnotationRecord,
  AnnotationRange,
  UpdateAnnotationInput,
} from './types.js';

type ChangeListener = (event: AnnotationChangeEvent) => void;
type SyncSource = AnnotationChangeEvent['source'];

const newAnnotationId = (): string =>
  `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

const newWriterId = (): string =>
  `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const escapeAttributeId = (id: string): string => {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(id);
  }
  return id.replace(/(["\\])/g, '\\$1');
};

/**
 * Annotation module for Quill documents.
 *
 * Guarantees:
 * - Ranges are tracked through every text-change with OT transform and are
 *   additionally anchored to a real inline mark blot, so insert/delete anywhere
 *   (including lines before the quote) keeps the highlight on the same text.
 * - Records are persisted one-per-id and merged per id across windows, so a
 *   stale component snapshot can never overwrite newer annotations.
 * - `storage` events and BroadcastChannel give live cross-window updates;
 *   focus/visibility re-sync reconnects a window that was opened earlier.
 * - v1 offset-only payloads (`{ start, end }` / `{ index, length }`) are
 *   recognized and migrated; quotes are re-homed by content anchor.
 * - The in-progress composer note is persisted as a draft and flushed on
 *   `beforeunload`/`pagehide`, so closing mid-typing does not lose it.
 */
class AnnotationModule extends Module<AnnotationOptions> {
  static DEFAULTS: AnnotationOptions = {
    storageKey: 'quill-annotations',
    storage: undefined,
    enableMarks: true,
    indexContainer: null,
    broadcast: true,
    syncOnFocus: true,
    injectStyles: true,
    persistDebounceMs: 120,
  };

  private readonly config: AnnotationOptions;
  private readonly store: AnnotationStore;
  private readonly writerId = newWriterId();

  private records = new Map<string, AnnotationRecord>();
  private draft: AnnotationDraft | null = null;
  private indexContainer: HTMLElement | null = null;
  private channel: BroadcastChannel | null = null;

  private initialized = false;
  private tracking = false;
  private destroyed = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<ChangeListener>();

  constructor(quill: Quill, options: Partial<AnnotationOptions> = {}) {
    super(quill, options);
    this.config = { ...AnnotationModule.DEFAULTS, ...options };

    const storage: StorageLike =
      this.config.storage === undefined || this.config.storage === null
        ? defaultStorage()
        : this.config.storage;
    this.store = new AnnotationStore(
      storage ?? new MemoryStorage(),
      this.config.storageKey,
    );

    if (this.config.injectStyles) {
      injectAnnotationStyles();
    }
    Quill.register({ [`formats/${ANNOTATION_FORMAT}`]: AnnotationMark }, true);

    this.indexContainer =
      typeof this.config.indexContainer === 'string'
        ? document.querySelector<HTMLElement>(this.config.indexContainer)
        : this.config.indexContainer ?? null;
    this.indexContainer?.addEventListener('click', this.handleIndexClick);

    this.quill.on(Quill.events.TEXT_CHANGE, this.handleTextChange);
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', this.handleStorageEvent);
      window.addEventListener('beforeunload', this.handleUnload);
      window.addEventListener('pagehide', this.handleUnload);
      if (this.config.syncOnFocus) {
        window.addEventListener('focus', this.handleFocus);
        document.addEventListener('visibilitychange', this.handleVisibility);
      }
    }
    this.openChannel();

    // Lifecycle hooks (restore/activate) are invoked by Quill after the initial
    // HTML is loaded. This microtask fallback keeps the module usable with a
    // stock Quill construction path as well.
    queueMicrotask(() => {
      if (!this.initialized && !this.destroyed) {
        this.initialize();
        this.tracking = true;
      }
    });
  }

  /** Quill lifecycle hook: initial document content is now available. */
  restore(): void {
    this.initialize();
  }

  /** Quill lifecycle hook: history has been cleared; start tracking edits. */
  activate(): void {
    this.tracking = true;
  }

  get ready(): boolean {
    return this.initialized;
  }

  /** Subscribe to annotation lifecycle events. Returns an unsubscribe fn. */
  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** All active annotations (index order), as detached copies. */
  getAnnotations(): AnnotationRecord[] {
    return activeAnnotations(this.records).map((record) =>
      this.toPublic(record),
    );
  }

  getAnnotation(id: string): AnnotationRecord | null {
    const record = this.records.get(id);
    return record && !record.deleted ? this.toPublic(record) : null;
  }

  getDraft(): AnnotationDraft | null {
    return this.draft
      ? {
          ...this.draft,
          range: { ...this.draft.range },
          anchor: this.draft.anchor ? { ...this.draft.anchor } : undefined,
        }
      : null;
  }

  /** Create a persisted annotation over the given range or current selection. */
  addAnnotation(input: AddAnnotationInput = {}): AnnotationRecord {
    this.initialize();
    const range = this.resolveInputRange(input.range);
    const text = this.quill.getText();
    const clamped = range ? clampRange(range, text.length) : null;
    if (!clamped || clamped.length <= 0) {
      throw new Error(
        'AnnotationModule: an annotation requires a non-empty text range',
      );
    }

    const quote =
      input.quote ?? text.slice(clamped.index, clamped.index + clamped.length);
    const now = Date.now();
    const record: AnnotationRecord = {
      id: input.id ?? newAnnotationId(),
      schema: 2,
      range: clamped,
      anchor: captureAnchor(text, clamped),
      quote,
      note: input.note ?? '',
      author: input.author ?? this.config.author,
      createdAt: now,
      updatedAt: now,
      rev: 1,
      writerId: this.writerId,
    };

    this.records.set(record.id, record);
    this.persistRecord(record);
    if (this.config.enableMarks) {
      this.renderAnnotationMark(record);
    }
    this.renderIndex();
    this.postChannel({ type: 'upsert', id: record.id, at: now });
    this.emit('add', 'local', { annotation: this.toPublic(record) });
    return this.toPublic(record);
  }

  /** Update the note/author or move an annotation to a new range. */
  updateAnnotation(id: string, patch: UpdateAnnotationInput): AnnotationRecord {
    this.initialize();
    const existing = this.requireActive(id);
    const text = this.quill.getText();
    const next: AnnotationRecord = {
      ...existing,
      range: { ...existing.range },
      anchor: existing.anchor ? { ...existing.anchor } : undefined,
    };
    let semanticChange = false;

    if (patch.note !== undefined) {
      next.note = patch.note;
      semanticChange = true;
    }
    if (patch.author !== undefined) {
      next.author = patch.author;
      semanticChange = true;
    }
    if (patch.range !== undefined) {
      const range = coerceRange(patch.range);
      const clamped = range ? clampRange(range, text.length) : null;
      if (clamped && clamped.length > 0) {
        next.range = clamped;
        next.quote = text.slice(clamped.index, clamped.index + clamped.length);
        next.anchor = captureAnchor(text, clamped);
        semanticChange = true;
      }
    }

    next.rev = existing.rev + (semanticChange ? 1 : 0);
    next.updatedAt = Date.now();
    next.writerId = this.writerId;

    this.records.set(id, next);
    this.persistRecord(next);
    if (this.config.enableMarks) {
      this.renderAnnotationMark(next);
    }
    this.renderIndex();
    this.postChannel({ type: 'upsert', id, at: next.updatedAt });
    this.emit('update', 'local', { annotation: this.toPublic(next) });
    return this.toPublic(next);
  }

  /** Remove an annotation: unwrap its mark and write a deletion tombstone. */
  removeAnnotation(id: string): void {
    this.initialize();
    const existing = this.requireActive(id);
    this.removeMarkFromDocument(id);

    const tombstone: AnnotationRecord = {
      ...existing,
      deleted: true,
      orphaned: false,
      rev: existing.rev + 1,
      updatedAt: Date.now(),
      writerId: this.writerId,
    };
    this.records.set(id, tombstone);
    try {
      this.store.deleteRecord(id, tombstone);
    } catch (error) {
      this.handleError(error);
    }
    this.renderIndex();
    this.postChannel({ type: 'delete', id, at: tombstone.updatedAt });
    this.emit('remove', 'local', { annotation: this.toPublic(existing) });
  }

  /** Begin an in-progress annotation composer anchored at a range/selection. */
  startDraft(rangeInput?: AddAnnotationInput['range']): AnnotationDraft {
    this.initialize();
    const range = this.resolveInputRange(rangeInput);
    const text = this.quill.getText();
    const clamped = range ? clampRange(range, text.length) : null;
    if (!clamped || clamped.length <= 0) {
      throw new Error(
        'AnnotationModule: a draft requires a non-empty text range',
      );
    }
    const now = Date.now();
    this.draft = {
      id: `draft-${this.writerId}`,
      range: clamped,
      anchor: captureAnchor(text, clamped),
      quote: text.slice(clamped.index, clamped.index + clamped.length),
      note: '',
      author: this.config.author,
      updatedAt: now,
      writerId: this.writerId,
    };
    this.persistDraft();
    this.emit('draft', 'local', { draft: this.getDraft() });
    return this.getDraft() as AnnotationDraft;
  }

  /** Update the composer note (call on every input event). */
  setDraftNote(note: string): AnnotationDraft {
    if (!this.draft) {
      this.startDraft();
    }
    if (this.draft) {
      this.draft.note = note;
      this.draft.updatedAt = Date.now();
      this.persistDraft();
      this.emit('draft', 'local', { draft: this.getDraft() });
    }
    return this.getDraft() as AnnotationDraft;
  }

  /** Synchronously persist the current draft (also called on window close). */
  saveDraft(): void {
    this.persistDraft();
  }

  /** Turn the draft into a real annotation and clear the draft store. */
  commitDraft(): AnnotationRecord | null {
    if (!this.draft) return null;
    const draft = this.draft;
    const annotation = this.addAnnotation({
      range: draft.range,
      note: draft.note,
      quote: draft.quote,
      author: draft.author,
    });
    this.draft = null;
    try {
      this.store.clearDraft();
    } catch (error) {
      this.handleError(error);
    }
    this.emit('draft', 'local', { draft: null });
    return annotation;
  }

  /** Discard the in-progress composer note. */
  cancelDraft(): void {
    this.draft = null;
    try {
      this.store.clearDraft();
    } catch (error) {
      this.handleError(error);
    }
    this.emit('draft', 'local', { draft: null });
  }

  /** Re-read storage and merge remote changes into this component. */
  syncFromStorage(source: SyncSource = 'storage'): void {
    if (this.destroyed) return;
    if (!this.initialized) this.initialize();
    try {
      const stored = this.store.loadAllRecords();
      const legacy = this.store.findLegacyRecords();
      const merged = mergeAnnotationRecords(this.records, [
        ...stored,
        ...legacy,
      ]);
      this.records = merged.records;
      this.reconcile();
      this.renderIndex();
      this.emit('sync', source);
    } catch (error) {
      this.handleError(error);
    }
  }

  /** Synchronously write every tracked record and the draft to storage. */
  flush(): void {
    if (this.persistTimer != null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    try {
      this.store.flushRecords(Array.from(this.records.values()));
      if (this.draft) this.store.saveDraft(this.draft);
    } catch (error) {
      this.handleError(error);
    }
  }

  /** Jump the editor selection to an annotation and scroll it into view. */
  jumpToAnnotation(id: string): void {
    const record = this.records.get(id);
    if (!record || record.deleted) return;
    this.quill.focus();
    this.quill.setSelection(record.range.index, record.range.length);
    this.quill.scrollSelectionIntoView();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.persistTimer != null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.quill.off(Quill.events.TEXT_CHANGE, this.handleTextChange);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', this.handleStorageEvent);
      window.removeEventListener('beforeunload', this.handleUnload);
      window.removeEventListener('pagehide', this.handleUnload);
      window.removeEventListener('focus', this.handleFocus);
      document.removeEventListener('visibilitychange', this.handleVisibility);
    }
    this.indexContainer?.removeEventListener('click', this.handleIndexClick);
    try {
      this.channel?.close();
    } catch {
      // channel already closed
    }
    this.channel = null;
    this.listeners.clear();
  }

  // ---------------------------------------------------------------------------
  // Initialization and persistence
  // ---------------------------------------------------------------------------

  private initialize(): void {
    if (this.initialized) return;
    this.initialized = true;

    const stored = this.store.loadAllRecords();
    const legacy = this.store.findLegacyRecords();
    const merged = mergeAnnotationRecords(new Map(), [...stored, ...legacy]);
    this.records = merged.records;

    // Promote recognized v1 payloads into the v2 record layout.
    legacy.forEach((legacyRecord) => {
      if (!stored.some((storedRecord) => storedRecord.id === legacyRecord.id)) {
        this.persistRecord(legacyRecord);
      }
    });

    const draft = this.store.loadDraft();
    if (draft) {
      draft.range = this.resolveRangeForText(
        draft.range,
        draft.anchor?.text,
        draft.anchor,
      );
      this.draft = draft;
    }

    this.reconcile();
    this.renderIndex();
    this.emit('restore', 'load', { draft: this.getDraft() });
  }

  private persistRecord(record: AnnotationRecord): void {
    try {
      this.store.upsert(record);
    } catch (error) {
      this.handleError(error);
    }
  }

  private persistDraft(): void {
    if (!this.draft) return;
    try {
      this.store.saveDraft(this.draft);
    } catch (error) {
      this.handleError(error);
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer != null) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flush();
    }, this.config.persistDebounceMs);
  }

  private openChannel(): void {
    if (!this.config.broadcast || typeof BroadcastChannel === 'undefined')
      return;
    try {
      this.channel = new BroadcastChannel(
        `quill-annotations:${this.store.storageKey}`,
      );
      this.channel.onmessage = () => {
        this.syncFromStorage('broadcast');
      };
    } catch {
      this.channel = null;
    }
  }

  private postChannel(message: Record<string, unknown>): void {
    try {
      this.channel?.postMessage(message);
    } catch {
      // BroadcastChannel is best-effort; storage events still synchronize.
    }
  }

  // ---------------------------------------------------------------------------
  // Range tracking and rendering
  // ---------------------------------------------------------------------------

  private handleTextChange = (delta: Delta): void => {
    if (!this.tracking || this.destroyed) return;
    let moved = false;
    this.records.forEach((record) => {
      if (record.deleted) return;
      // OT mapping keeps the range on the original character block. The mark
      // blot itself is moved by Parchment through the same edit; anchor
      // reconciliation (on load/sync) re-homes any boundary ambiguity.
      record.range = transformRange(record.range, delta);
      moved = true;
      if (record.range.length === 0) {
        record.orphaned = true;
      }
    });
    if (moved) {
      this.schedulePersist();
      this.renderIndex();
      this.emit('update', 'local');
    }
  };

  /** Re-resolve every range and reconcile marks and the index with storage. */
  reconcile(): void {
    if (this.destroyed) return;
    const active = activeAnnotations(this.records);
    const activeIds = new Set(active.map((record) => record.id));

    this.quill.root
      .querySelectorAll<HTMLElement>(
        `.${ANNOTATION_CLASS}[${ANNOTATION_DATA_ID}]`,
      )
      .forEach((node) => {
        const id = node.getAttribute(ANNOTATION_DATA_ID) ?? '';
        if (!activeIds.has(id)) {
          this.removeMarkFromDocument(id);
        }
      });

    active.forEach((record) => {
      record.range = this.resolveRecordRange(record);
      record.orphaned = record.range.length <= 0;
      if (!record.orphaned && this.config.enableMarks) {
        this.renderAnnotationMark(record);
      }
    });
  }

  private resolveRecordRange(record: AnnotationRecord): AnnotationRange {
    return this.resolveRangeForText(
      record.range,
      record.anchor?.text,
      record.anchor,
    );
  }

  private resolveRangeForText(
    fallback: AnnotationRange,
    quote?: string,
    anchor?: AnnotationRecord['anchor'],
  ): AnnotationRange {
    const text = this.quill.getText();
    if (quote) {
      const located = findTextRange(text, quote, anchor);
      if (located) return located;
    }
    const clamped = clampRange(fallback, text.length);
    if (clamped && clamped.length > 0) return clamped;
    return clamped ?? { index: 0, length: 0 };
  }

  private renderAnnotationMark(record: AnnotationRecord): void {
    const target = record.range;
    if (target.length <= 0) return;
    const current = rangeFromDelta(
      this.quill.getContents(),
      ANNOTATION_FORMAT,
      record.id,
    );
    if (current) {
      if (current.index === target.index && current.length === target.length)
        return;
      this.quill.formatText(
        current.index,
        current.length,
        ANNOTATION_FORMAT,
        false,
        Quill.sources.SILENT,
      );
    }
    const textLength = this.quill.getText().length;
    const clamped = clampRange(target, textLength);
    if (!clamped || clamped.length <= 0) return;
    this.quill.formatText(
      clamped.index,
      clamped.length,
      ANNOTATION_FORMAT,
      record.id,
      Quill.sources.SILENT,
    );
  }

  private removeMarkFromDocument(id: string): void {
    const marked = rangeFromDelta(
      this.quill.getContents(),
      ANNOTATION_FORMAT,
      id,
    );
    if (marked) {
      this.quill.formatText(
        marked.index,
        marked.length,
        ANNOTATION_FORMAT,
        false,
        Quill.sources.SILENT,
      );
      return;
    }
    this.quill.root
      .querySelectorAll<HTMLElement>(
        `.${ANNOTATION_CLASS}[${ANNOTATION_DATA_ID}="${escapeAttributeId(id)}"]`,
      )
      .forEach((node) => {
        const parent = node.parentNode;
        if (parent) {
          parent.replaceChild(
            document.createTextNode(node.textContent ?? ''),
            node,
          );
        }
      });
  }

  private renderIndex(): void {
    const container = this.indexContainer;
    if (!container) return;
    container.classList.add('ql-annotation-index');
    container.innerHTML = '';

    const list = document.createElement('ul');
    list.className = 'ql-annotation-index__list';
    const annotations = this.getAnnotations();

    if (annotations.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'ql-annotation-index__empty';
      empty.textContent = '暂无标注';
      list.appendChild(empty);
    }

    annotations.forEach((annotation) => {
      const item = document.createElement('li');
      item.className = 'ql-annotation-index__item';
      item.dataset.annotationId = annotation.id;
      item.dataset.orphaned = String(!!annotation.orphaned);

      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'ql-annotation-index__quote';
      jump.dataset.action = 'jump';
      jump.dataset.id = annotation.id;
      jump.textContent = annotation.quote || '（空文本）';

      const note = document.createElement('span');
      note.className = 'ql-annotation-index__note';
      note.textContent = annotation.note || '（无说明）';

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'ql-annotation-index__delete';
      remove.dataset.action = 'delete';
      remove.dataset.id = annotation.id;
      remove.setAttribute('aria-label', '删除标注');
      remove.textContent = '×';

      item.append(jump, note, remove);
      list.appendChild(item);
    });
    container.appendChild(list);
  }

  private handleIndexClick = (event: MouseEvent): void => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '[data-action]',
    );
    if (!target || !this.indexContainer?.contains(target)) return;
    const id = target.dataset.id ?? '';
    if (target.dataset.action === 'delete') {
      this.removeAnnotation(id);
    } else if (target.dataset.action === 'jump') {
      this.jumpToAnnotation(id);
    }
  };

  // ---------------------------------------------------------------------------
  // Cross-window and lifecycle listeners
  // ---------------------------------------------------------------------------

  private handleStorageEvent = (event: StorageEvent): void => {
    if (this.destroyed || !this.store.isOwnKey(event.key)) return;
    this.syncFromStorage('storage');
  };

  private handleFocus = (): void => {
    if (this.config.syncOnFocus) this.syncFromStorage('focus');
  };

  private handleVisibility = (): void => {
    if (document.visibilityState === 'visible') this.syncFromStorage('focus');
  };

  private handleUnload = (): void => {
    this.flush();
  };

  private resolveInputRange(
    input: AddAnnotationInput['range'],
  ): AnnotationRange | null {
    if (input !== undefined) {
      const range = coerceRange(input);
      if (range) return range;
    }
    const selection =
      this.quill.getSelection() ?? this.quill.getSelection(true);
    return selection
      ? { index: selection.index, length: selection.length }
      : null;
  }

  private requireActive(id: string): AnnotationRecord {
    const record = this.records.get(id);
    if (!record || record.deleted) {
      throw new Error(`AnnotationModule: unknown annotation "${id}"`);
    }
    return record;
  }

  private toPublic(record: AnnotationRecord): AnnotationRecord {
    return {
      ...record,
      range: { ...record.range },
      anchor: record.anchor ? { ...record.anchor } : undefined,
    };
  }

  private emit(
    kind: AnnotationChangeEvent['kind'],
    source: SyncSource,
    extra: Partial<Pick<AnnotationChangeEvent, 'annotation' | 'draft'>> = {},
  ): void {
    const event: AnnotationChangeEvent = {
      kind,
      source,
      annotations: this.getAnnotations(),
      ...extra,
    };
    this.listeners.forEach((listener) => {
      try {
        listener(event);
      } catch (error) {
        this.handleError(error);
      }
    });
  }

  private handleError(error: unknown): void {
    if (typeof console !== 'undefined' && console.warn) {
      console.warn('[AnnotationModule]', error);
    }
  }
}

export { AnnotationModule, MemoryStorage, AnnotationStore };
export type { StorageLike } from './store.js';
export {
  ANNOTATION_CLASS,
  ANNOTATION_DATA_ID,
  ANNOTATION_FORMAT,
  default as AnnotationMark,
  injectAnnotationStyles,
} from './mark.js';
export * from './types.js';
export * from './range.js';
export * from './merge.js';

export default AnnotationModule;
