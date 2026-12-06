import Delta from 'quill-delta';
import type { Range } from '../../core/selection.js';
import type { StackItem } from '../history.js';

export interface PersistedStackItem extends StackItem {
  id: number;
}

export interface PersistedState {
  content: Delta;
  undo: PersistedStackItem[];
  redo: PersistedStackItem[];
  sequence: number;
  revision: number;
}

export interface PersistedManifest {
  version: 2;
  sequence: number;
  revision: number;
  undo: number[];
  redo: number[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys(): string[];
}

const CONTENT_KEY = 'content';
const MANIFEST_KEY = 'manifest';
const ENTRY_PREFIX = 'entry:';
const LEGACY_KEY = 'note';

interface PersistedEntry {
  delta: Delta;
  range: Range | null;
}

const serialize = (value: unknown): string => JSON.stringify(value);

const parseJSON = (raw: string | null): unknown | undefined => {
  if (raw == null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const isRange = (value: unknown): value is Range => {
  if (typeof value !== 'object' || value == null) return false;
  const range = value as { index?: unknown; length?: unknown };
  return typeof range.index === 'number' && typeof range.length === 'number';
};

const reviveDelta = (value: unknown): Delta | undefined => {
  if (typeof value !== 'object' || value == null) return undefined;
  const delta = value as { ops?: unknown };
  if (!Array.isArray(delta.ops)) return undefined;
  return new Delta(delta.ops as ConstructorParameters<typeof Delta>[0]);
};

const reviveEntry = (value: unknown): PersistedEntry | undefined => {
  if (typeof value !== 'object' || value == null) return undefined;
  const entry = value as { delta?: unknown; range?: unknown };
  const delta = reviveDelta(entry.delta);
  if (!delta) {
    return undefined;
  }
  return {
    delta,
    range: isRange(entry.range) ? entry.range : null,
  };
};

export class StickyNoteStore {
  private storage: StorageLike;
  readonly storageKey: string;
  private keyPrefix: string;

  constructor(storage: StorageLike, storageKey = 'quill-sticky-note') {
    this.storage = storage;
    this.storageKey = storageKey;
    this.keyPrefix = `${storageKey}:`;
  }

  private key(name: string): string {
    return `${this.keyPrefix}${name}`;
  }

  private entryKey(id: number): string {
    return this.key(`${ENTRY_PREFIX}${id}`);
  }

  private readEntry(id: number): PersistedStackItem | undefined {
    const parsed = parseJSON(this.storage.getItem(this.entryKey(id)));
    const entry = reviveEntry(parsed);
    if (!entry) return undefined;
    return { id, delta: entry.delta, range: entry.range };
  }

  private readManifest(): PersistedManifest | undefined {
    const parsed = parseJSON(this.storage.getItem(this.key(MANIFEST_KEY)));
    if (typeof parsed !== 'object' || parsed == null) return undefined;
    const manifest = parsed as {
      version?: unknown;
      sequence?: unknown;
      revision?: unknown;
      undo?: unknown;
      redo?: unknown;
    };
    const toIds = (value: unknown): number[] | undefined => {
      if (!Array.isArray(value)) return undefined;
      if (!value.every((id) => typeof id === 'number')) return undefined;
      return value as number[];
    };
    const undo = toIds(manifest.undo);
    const redo = toIds(manifest.redo);
    if (
      manifest.version !== 2 ||
      typeof manifest.sequence !== 'number' ||
      typeof manifest.revision !== 'number' ||
      !undo ||
      !redo
    ) {
      return undefined;
    }
    return {
      version: 2,
      sequence: manifest.sequence,
      revision: manifest.revision,
      undo,
      redo,
    };
  }

  private readContent(): Delta | undefined {
    const parsed = parseJSON(this.storage.getItem(this.key(CONTENT_KEY)));
    return reviveDelta(parsed);
  }

  load(): PersistedState | undefined {
    const content = this.readContent();
    if (!content) return undefined;
    const manifest = this.readManifest();
    if (!manifest) {
      return { content, undo: [], redo: [], sequence: 0, revision: 0 };
    }
    const loadStack = (ids: number[]): PersistedStackItem[] => {
      const stack: PersistedStackItem[] = [];
      ids.forEach((id) => {
        const item = this.readEntry(id);
        if (item) stack.push(item);
      });
      return stack;
    };
    return {
      content,
      undo: loadStack(manifest.undo),
      redo: loadStack(manifest.redo),
      sequence: manifest.sequence,
      revision: manifest.revision,
    };
  }

  loadLegacyContent(): Delta | undefined {
    const parsed = parseJSON(this.storage.getItem(this.key(LEGACY_KEY)));
    return reviveDelta(parsed);
  }

  save(state: PersistedState): void {
    const write = (key: string, value: string) => {
      try {
        this.storage.setItem(key, value);
      } catch {
        // Storage may be full or unavailable; in-memory state stays usable.
      }
    };

    write(this.key(CONTENT_KEY), serialize(state.content));
    state.undo.forEach((item) => {
      write(
        this.entryKey(item.id),
        serialize({ delta: item.delta, range: item.range }),
      );
    });
    state.redo.forEach((item) => {
      write(
        this.entryKey(item.id),
        serialize({ delta: item.delta, range: item.range }),
      );
    });
    write(
      this.key(MANIFEST_KEY),
      serialize({
        version: 2,
        sequence: state.sequence,
        revision: state.revision,
        undo: state.undo.map((item) => item.id),
        redo: state.redo.map((item) => item.id),
      }),
    );
  }

  pruneEntries(activeIds: number[]): void {
    const active = new Set(activeIds);
    const prefix = this.key(ENTRY_PREFIX);
    this.storedKeys()
      .filter((key) => key.startsWith(prefix))
      .forEach((key) => {
        const id = Number(key.slice(prefix.length));
        if (!Number.isNaN(id) && !active.has(id)) {
          this.storage.removeItem(key);
        }
      });
  }

  private storedKeys(): string[] {
    return this.storage.keys();
  }
}

export const defaultStorage = (): StorageLike | undefined => {
  try {
    const storage = window.localStorage;
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
      keys: () => {
        const keys: string[] = [];
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (key) keys.push(key);
        }
        return keys;
      },
    };
  } catch {
    return undefined;
  }
};
