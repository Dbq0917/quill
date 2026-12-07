import { coerceRange } from './range.js';
import type { AnnotationDraft, AnnotationRecord } from './types.js';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys(): string[];
}

/** In-memory storage used when no DOM storage is available (and in tests). */
export class MemoryStorage implements StorageLike {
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

export const defaultStorage = (): StorageLike => {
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
    return new MemoryStorage();
  }
};

export const ANNOTATION_SCHEMA = 'quill-annotations';
export const ANNOTATION_VERSION = 2;

const ITEM_PREFIX = 'item:';
const INDEX_KEY = 'index';
const DRAFT_KEY = 'draft';

/** Keys that early (v1) builds used for the whole annotation collection. */
const LEGACY_BLOB_NAMES = [
  'legacy',
  'list',
  'annotations',
  'annotation',
  'records',
  'data',
  'index',
];

export interface AnnotationIndex {
  schema: typeof ANNOTATION_SCHEMA;
  version: typeof ANNOTATION_VERSION;
  ids: string[];
  seq: number;
  updatedAt: number;
}

const parseJSON = (raw: string | null): unknown => {
  if (raw == null) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value != null && !Array.isArray(value);

const stringField = (
  value: Record<string, unknown>,
  ...names: string[]
): string => {
  for (const name of names) {
    const candidate = value[name];
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return '';
};

const numberField = (
  value: Record<string, unknown>,
  ...names: string[]
): number | null => {
  for (const name of names) {
    const candidate = value[name];
    if (typeof candidate === 'number' && Number.isFinite(candidate))
      return candidate;
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      const parsed = Number(candidate);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
};

const hashString = (input: string): string => {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
};

export class AnnotationStore {
  readonly storageKey: string;
  private readonly prefix: string;
  private readonly storage: StorageLike;
  private seq = 0;

  constructor(storage: StorageLike, storageKey = 'quill-annotations') {
    this.storage = storage;
    this.storageKey = storageKey;
    this.prefix = `${storageKey}:`;
  }

  key(name: string): string {
    return `${this.prefix}${name}`;
  }

  private itemKey(id: string): string {
    return this.key(`${ITEM_PREFIX}${id}`);
  }

  private allKeys(): string[] {
    try {
      return this.storage.keys();
    } catch {
      return [];
    }
  }

  /** True when a storage event key belongs to this document namespace. */
  isOwnKey(key: string | null): boolean {
    return !!key && (key.startsWith(this.prefix) || key === this.storageKey);
  }

  readItem(id: string): AnnotationRecord | null {
    const parsed = parseJSON(this.storage.getItem(this.itemKey(id)));
    // Item records carry the numeric schema version (`schema: 2`); the string
    // ANNOTATION_SCHEMA marker is only used by envelope payloads (index/draft).
    if (!isRecord(parsed) || parsed.schema !== ANNOTATION_VERSION) {
      return null;
    }
    const range = coerceRange(parsed.range);
    if (!range) return null;
    return parsed as unknown as AnnotationRecord;
  }

  writeItem(record: AnnotationRecord): void {
    this.storage.setItem(this.itemKey(record.id), JSON.stringify(record));
  }

  removeItem(id: string): void {
    this.storage.removeItem(this.itemKey(id));
  }

  loadIndex(): AnnotationIndex | null {
    const parsed = parseJSON(this.storage.getItem(this.key(INDEX_KEY)));
    if (
      !isRecord(parsed) ||
      parsed.version !== 2 ||
      !Array.isArray(parsed.ids)
    ) {
      return null;
    }
    return {
      schema: ANNOTATION_SCHEMA,
      version: ANNOTATION_VERSION,
      ids: parsed.ids.filter((id): id is string => typeof id === 'string'),
      seq: typeof parsed.seq === 'number' ? parsed.seq : 0,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    };
  }

  writeIndex(ids: string[]): void {
    this.seq += 1;
    const index: AnnotationIndex = {
      schema: ANNOTATION_SCHEMA,
      version: ANNOTATION_VERSION,
      ids: Array.from(new Set(ids)),
      seq: this.seq,
      updatedAt: Date.now(),
    };
    this.storage.setItem(this.key(INDEX_KEY), JSON.stringify(index));
  }

  /** All v2 records reachable via item keys (the source of truth). */
  loadAllRecords(): AnnotationRecord[] {
    const records = new Map<string, AnnotationRecord>();
    this.allKeys()
      .filter((key) => key.startsWith(this.prefix + ITEM_PREFIX))
      .forEach((key) => {
        const id = key.slice((this.prefix + ITEM_PREFIX).length);
        const record = this.readItem(id);
        if (record) records.set(record.id, record);
      });
    const index = this.loadIndex();
    index?.ids.forEach((id) => {
      if (!records.has(id)) {
        const record = this.readItem(id);
        if (record) records.set(id, record);
      }
    });
    this.seq = index?.seq ?? 0;
    return Array.from(records.values());
  }

  /** Upsert one record and keep the index id list in sync. */
  upsert(record: AnnotationRecord): void {
    this.writeItem(record);
    const index = this.loadIndex();
    const ids = index?.ids ?? this.currentItemIds();
    if (!ids.includes(record.id)) ids.push(record.id);
    this.writeIndex(ids);
  }

  /** Write a deletion tombstone and drop the id from the active index. */
  deleteRecord(id: string, tombstone: AnnotationRecord): void {
    this.writeItem(tombstone);
    const index = this.loadIndex();
    const ids = (index?.ids ?? this.currentItemIds()).filter(
      (existing) => existing !== id,
    );
    this.writeIndex(ids);
  }

  /** Rewrite every known record plus the index (used by explicit flush). */
  flushRecords(records: AnnotationRecord[]): void {
    const ids: string[] = [];
    records.forEach((record) => {
      this.writeItem(record);
      if (!record.deleted && !ids.includes(record.id)) ids.push(record.id);
    });
    this.writeIndex(ids);
  }

  private currentItemIds(): string[] {
    const prefix = this.prefix + ITEM_PREFIX;
    return this.allKeys()
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  }

  saveDraft(draft: AnnotationDraft): void {
    this.storage.setItem(
      this.key(DRAFT_KEY),
      JSON.stringify({
        schema: ANNOTATION_SCHEMA,
        version: ANNOTATION_VERSION,
        draft,
      }),
    );
  }

  loadDraft(): AnnotationDraft | null {
    const parsed = parseJSON(this.storage.getItem(this.key(DRAFT_KEY)));
    if (!isRecord(parsed) || parsed.schema !== ANNOTATION_SCHEMA) return null;
    const draft = parsed.draft;
    if (!isRecord(draft)) return null;
    const range = coerceRange(draft.range);
    if (!range) return null;
    return {
      id: stringField(draft, 'id') || 'draft',
      range,
      anchor: isRecord(draft.anchor)
        ? { text: stringField(draft.anchor, 'text') }
        : undefined,
      quote: stringField(draft, 'quote', 'text'),
      note: stringField(draft, 'note', 'content'),
      author: stringField(draft, 'author') || undefined,
      updatedAt: numberField(draft, 'updatedAt') ?? Date.now(),
      writerId: stringField(draft, 'writerId') || 'unknown',
    };
  }

  clearDraft(): void {
    this.storage.removeItem(this.key(DRAFT_KEY));
  }

  /**
   * Discover v1 payloads: a single JSON array/object stored under legacy
   * namespaced keys or under the bare document key. Every candidate that has
   * a start/end pair is converted to a v2 record.
   */
  findLegacyRecords(): AnnotationRecord[] {
    const candidateKeys = new Set<string>();
    this.allKeys().forEach((key) => {
      if (key.startsWith(this.prefix)) {
        const suffix = key.slice(this.prefix.length);
        if (
          LEGACY_BLOB_NAMES.includes(suffix) ||
          suffix.includes('annotation')
        ) {
          candidateKeys.add(key);
        }
      }
    });
    candidateKeys.add(this.storageKey);
    LEGACY_BLOB_NAMES.forEach((name) => candidateKeys.add(name));

    const records: AnnotationRecord[] = [];
    const seenIds = new Set<string>();
    candidateKeys.forEach((key) => {
      const parsed = parseJSON(this.storage.getItem(key));
      if (parsed == null) return;
      const candidates: unknown[] = [];
      if (Array.isArray(parsed)) {
        candidates.push(...parsed);
      } else if (isRecord(parsed)) {
        const nested =
          parsed.annotations ??
          parsed.items ??
          parsed.list ??
          parsed.records ??
          parsed.data;
        if (Array.isArray(nested)) candidates.push(...nested);
        candidates.push(parsed);
      }
      candidates.forEach((candidate, index) => {
        if (!isRecord(candidate)) return;
        const range = coerceRange(candidate);
        if (!range) return;
        const quote = stringField(
          candidate,
          'text',
          'quote',
          'content',
          'selectedText',
        );
        const note = stringField(
          candidate,
          'note',
          'comment',
          'body',
          'content',
        );
        const rawId = stringField(candidate, 'id', 'uid');
        const id = rawId
          ? `legacy-${rawId}`
          : `legacy-${hashString(`${key}:${index}:${range.index}:${range.length}:${quote}`)}`;
        if (seenIds.has(id)) return;
        seenIds.add(id);
        const createdAt =
          numberField(
            candidate,
            'createdAt',
            'created_at',
            'time',
            'timestamp',
          ) ?? Date.now();
        const record: AnnotationRecord = {
          id,
          schema: ANNOTATION_VERSION,
          range,
          quote,
          note,
          author: stringField(candidate, 'author', 'user') || undefined,
          createdAt,
          updatedAt:
            numberField(candidate, 'updatedAt', 'updated_at') ?? createdAt,
          rev: 1,
          writerId: 'legacy',
          migratedFrom: 1,
          anchor: quote ? { text: quote } : undefined,
        };
        records.push(record);
      });
    });
    return records;
  }
}
