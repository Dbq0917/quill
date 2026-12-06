import type Delta from 'quill-delta';
import Quill from '../../core/quill.js';
import History, { type HistoryOptions, type StackItem } from '../history.js';
import {
  StickyNoteStore,
  defaultStorage,
  type PersistedStackItem,
  type PersistedState,
  type StorageLike,
} from './stickyNoteStore.js';

export interface PersistentHistoryOptions extends HistoryOptions {
  storage: StorageLike | null;
  storageKey: string;
}

class PersistentHistory extends History {
  static DEFAULTS = {
    ...History.DEFAULTS,
    storage: null,
    storageKey: 'quill-sticky-note',
  } satisfies PersistentHistoryOptions;

  private declare store: StickyNoteStore;
  private sequence = 0;
  private revision = 0;
  private readonly itemIds = new WeakMap<StackItem, number>();
  private flushScheduled = false;

  constructor(quill: Quill, options: Partial<PersistentHistoryOptions>) {
    super(quill, options);
    const merged = { ...PersistentHistory.DEFAULTS, ...options };
    const storage = merged.storage === null ? defaultStorage() : merged.storage;
    this.store = new StickyNoteStore(
      storage ?? new MemoryStorage(),
      merged.storageKey,
    );
    this.restore();
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', this.handleStorageEvent);
    }
  }

  destroy() {
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', this.handleStorageEvent);
    }
  }

  private restore() {
    let state = this.store.load();
    if (!state) {
      const legacyContent = this.store.loadLegacyContent();
      if (legacyContent) {
        state = {
          content: legacyContent,
          undo: [],
          redo: [],
          sequence: 0,
          revision: 0,
        };
      }
    }
    if (!state) return;
    this.sequence = state.sequence;
    this.revision = state.revision;
    this.stack = {
      undo: this.withIds(state.undo),
      redo: this.withIds(state.redo),
    };
    this.ignoreChange = true;
    this.quill.setContents(state.content, Quill.sources.SILENT);
    this.ignoreChange = false;
  }

  private withIds(items: PersistedStackItem[]): StackItem[] {
    return items.map((item) => {
      const stackItem: StackItem = { delta: item.delta, range: item.range };
      this.itemIds.set(stackItem, item.id);
      return stackItem;
    });
  }

  private nextId(): number {
    this.sequence += 1;
    return this.sequence;
  }

  private handleStorageEvent = (event: StorageEvent) => {
    const storageKey = this.store.storageKey;
    if (!event.key || !event.key.startsWith(`${storageKey}:`)) {
      return;
    }
    const state = this.store.load();
    if (!state || state.revision === this.revision) return;
    this.applyRemoteState(state);
  };

  private applyRemoteState(state: PersistedState) {
    this.sequence = state.sequence;
    this.revision = state.revision;
    this.stack = {
      undo: this.withIds(state.undo),
      redo: this.withIds(state.redo),
    };
    this.lastRecorded = 0;
    this.ignoreChange = true;
    this.quill.setContents(state.content, Quill.sources.SILENT);
    this.ignoreChange = false;
  }

  private scheduleFlush() {
    if (typeof window === 'undefined') return;
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    const flush = () => {
      this.flushScheduled = false;
      this.flush();
    };
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(flush, { timeout: 500 });
    } else {
      setTimeout(flush, 0);
    }
  }

  flush() {
    this.revision += 1;
    const undo = this.stack.undo.map((item) => this.persistItem(item));
    const redo = this.stack.redo.map((item) => this.persistItem(item));
    const state: PersistedState = {
      content: this.quill.getContents(),
      undo,
      redo,
      sequence: this.sequence,
      revision: this.revision,
    };
    this.store.save(state);
    this.store.pruneEntries([
      ...undo.map((item) => item.id),
      ...redo.map((item) => item.id),
    ]);
  }

  private persistItem(item: StackItem): PersistedStackItem {
    let id = this.itemIds.get(item);
    if (id == null) {
      id = this.nextId();
      this.itemIds.set(item, id);
    }
    return { id, delta: item.delta, range: item.range };
  }

  record(changeDelta: Delta, oldDelta: Delta) {
    const undoLengthBefore = this.stack.undo.length;
    super.record(changeDelta, oldDelta);
    if (!this.ignoreChange && this.stack.undo.length !== undoLengthBefore) {
      this.scheduleFlush();
    }
  }

  transform(delta: Delta) {
    super.transform(delta);
    this.scheduleFlush();
  }

  change(source: 'undo' | 'redo', dest: 'redo' | 'undo') {
    super.change(source, dest);
    this.scheduleFlush();
  }

  clear() {
    super.clear();
    this.sequence = 0;
    this.revision = 0;
    this.scheduleFlush();
  }
}

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  keys(): string[] {
    return Array.from(this.map.keys());
  }
}

export { PersistentHistory as default, MemoryStorage };
