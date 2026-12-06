import Delta from 'quill-delta';
import type { Op } from 'quill-delta';
import Module from '../core/module.js';
import Quill from '../core/quill.js';
import type { EmitterSource } from '../core/emitter.js';

const SCHEMA = 'quill-draft';
const VERSION = 2;
const DEFAULT_NAMESPACE = 'quill';
const DEFAULT_KEY = 'quill-draft';
const FALLBACK_SUFFIX = ':draft';

const CONTENT_KEYS = [
  'contents',
  'content',
  'delta',
  'ops',
  'body',
  'html',
  'text',
  'value',
  'data',
] as const;

export interface DraftLogEntry {
  at: number;
  writer: string;
  revision: number;
  source: string;
  delta: { ops: Op[] };
}

export interface DraftRecord {
  schema: string;
  version: number;
  id: string;
  contents: { ops: Op[] };
  updatedAt: number;
  revision: number;
  writer: string;
  log: DraftLogEntry[];
  [key: string]: unknown;
}

export interface AutosaveOptions {
  key?: string;
  storageKey?: string;
  draftId?: string;
  id?: string;
  documentId?: string;
  namespace?: string;
  storage?: Storage;
  /**
   * Accepted for applications that used to throttle persistent writes. The
   * persistence module itself writes synchronously so closing the page cannot
   * lose the latest edit.
   */
  delay?: number;
  debounce?: number;
  interval?: number;
  maxLogEntries?: number;
  broadcast?: boolean;
  channelName?: string;
  legacyKeys?: string[];
}

interface ParseOptions {
  id?: string;
  convertHTML?: (html: string) => Delta;
}

export interface ParsedDraft {
  record: DraftRecord;
  legacy: boolean;
  migrated: boolean;
  recognized: true;
}

type UnknownRecord = Record<string, unknown>;

const isObject = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isDeltaOps = (value: unknown): value is Op[] =>
  Array.isArray(value) &&
  value.every(
    (op) =>
      isObject(op) && ('insert' in op || 'retain' in op || 'delete' in op),
  );

const hasHTMLTags = (value: string) => /<\/?[a-z][^>]*>/i.test(value);

const emptyDelta = () => new Delta().insert('\n');

const getString = (value: unknown) =>
  typeof value === 'string' ? value : null;

const isQuotaError = (error: unknown) => {
  if (!isObject(error)) return false;
  return (
    error.name === 'QuotaExceededError' ||
    error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    error.code === 22 ||
    error.code === 1014
  );
};

const sanitizeOp = (value: unknown): Op | null => {
  if (!isObject(value)) return null;
  const keys = Object.keys(value).filter((key) => key !== 'attributes');
  if (keys.length !== 1) return null;

  const key = keys[0];
  if (key === 'insert') {
    if (typeof value.insert === 'string') return value as unknown as Op;
    if (isObject(value.insert)) return value as unknown as Op;
    return null;
  }
  if (key === 'retain') {
    if (isFiniteNumber(value.retain) || isObject(value.retain)) {
      return value as unknown as Op;
    }
    return null;
  }
  if (key === 'delete') {
    return isFiniteNumber(value.delete) ? (value as unknown as Op) : null;
  }
  return null;
};

const sanitizeOps = (value: unknown): Op[] | null => {
  if (!isDeltaOps(value)) return null;
  return value
    .map(sanitizeOp)
    .filter((op): op is Op => op != null)
    .map((op) => ({
      ...op,
      ...(isObject(op.attributes) ? { attributes: { ...op.attributes } } : {}),
    }));
};

const textOnlyFromHTML = (html: string) => {
  if (typeof document === 'undefined') return html.replace(/<[^>]+>/g, '');
  const node = document.createElement('div');
  node.innerHTML = html;
  return node.textContent || node.innerText || '';
};

const fallbackHTMLConverter = (html: string) =>
  new Delta().insert(textOnlyFromHTML(html));

const valueToDelta = (
  value: unknown,
  convertHTML: (html: string) => Delta,
  depth = 0,
): Delta | null => {
  if (depth > 3 || value == null) return null;

  if (value instanceof Delta) return value;

  if (Array.isArray(value)) {
    const ops = sanitizeOps(value);
    return ops ? new Delta(ops) : null;
  }

  if (typeof value === 'string') {
    if (!hasHTMLTags(value) && /^(?:\[|\{)/.test(value.trim())) {
      try {
        return valueToDelta(JSON.parse(value), convertHTML, depth + 1);
      } catch {
        // Treat JSON-looking text as text when it cannot be parsed.
      }
    }
    if (hasHTMLTags(value)) return convertHTML(value);
    return new Delta().insert(value);
  }

  if (!isObject(value)) return null;

  if (Array.isArray(value.ops)) {
    const ops = sanitizeOps(value.ops);
    return ops ? new Delta(ops) : null;
  }

  for (const key of ['contents', 'content', 'delta', 'data', 'value']) {
    if (value[key] != null) {
      const delta = valueToDelta(value[key], convertHTML, depth + 1);
      if (delta && delta.length() > 0) return delta;
    }
  }

  for (const key of ['body', 'html', 'text']) {
    const candidate = getString(value[key]);
    if (candidate == null) continue;
    const delta = valueToDelta(candidate, convertHTML, depth + 1);
    if (delta && delta.length() > 0) return delta;
  }

  return null;
};

const hasContentKey = (value: UnknownRecord) =>
  value.schema === SCHEMA ||
  CONTENT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(value, key));

const isRecordLike = (value: unknown) =>
  isObject(value) && hasContentKey(value);

interface CollectionContext {
  kind: 'array' | 'wrapped' | 'map';
  root: unknown;
  field?: string;
  entries: unknown[];
  keys?: string[];
  index: number;
  key?: string;
}

const COLLECTION_FIELDS = [
  'drafts',
  'records',
  'items',
  'documents',
  'entries',
];

const isCollectionArray = (value: unknown): value is unknown[] =>
  Array.isArray(value) &&
  !isDeltaOps(value) &&
  value.length > 0 &&
  value.every(isObject) &&
  value.some(isRecordLike);

const detectCollection = (root: unknown): CollectionContext | null => {
  if (isCollectionArray(root)) {
    return {
      kind: 'array',
      root,
      entries: root.slice(),
      index: -1,
    };
  }

  if (!isObject(root) || hasContentKey(root)) return null;

  for (const field of COLLECTION_FIELDS) {
    const value = root[field];
    if (isCollectionArray(value)) {
      return {
        kind: 'wrapped',
        root,
        field,
        entries: value.slice(),
        index: -1,
      };
    }
  }

  const entries = Object.entries(root);
  if (
    entries.length > 0 &&
    entries.every(([, value]) => isObject(value)) &&
    entries.some(([, value]) => isRecordLike(value))
  ) {
    return {
      kind: 'map',
      root,
      entries: entries.map(([, value]) => value),
      keys: entries.map(([key]) => key),
      index: -1,
    };
  }

  return null;
};

const normalizeLog = (
  value: unknown,
  writer: string,
): { log: DraftLogEntry[]; changed: boolean } => {
  if (!Array.isArray(value)) return { log: [], changed: true };
  let changed = false;
  const log = value.map((entry) => {
    if (!isObject(entry)) {
      changed = true;
      return {
        at: 0,
        writer,
        revision: 0,
        source: 'unknown',
        delta: { ops: [] },
        raw: entry,
      } as DraftLogEntry;
    }
    const delta = valueToDelta(entry.delta, fallbackHTMLConverter);
    if (
      !isFiniteNumber(entry.at) ||
      typeof entry.writer !== 'string' ||
      !isFiniteNumber(entry.revision) ||
      typeof entry.source !== 'string' ||
      JSON.stringify(delta?.ops || []) !==
        JSON.stringify(
          isObject(entry.delta) && Array.isArray(entry.delta.ops)
            ? entry.delta.ops
            : [],
        )
    ) {
      changed = true;
    }
    return {
      ...entry,
      at: isFiniteNumber(entry.at) ? entry.at : 0,
      writer: typeof entry.writer === 'string' ? entry.writer : writer,
      revision: isFiniteNumber(entry.revision) ? entry.revision : 0,
      source: typeof entry.source === 'string' ? entry.source : 'unknown',
      delta: { ops: delta?.ops || [] },
    } as DraftLogEntry;
  });
  return { log, changed };
};

export const normalizeDraftValue = (
  value: unknown,
  options: ParseOptions = {},
): ParsedDraft | null => {
  const convertHTML = options.convertHTML || fallbackHTMLConverter;
  let parsed = value;
  let legacy = false;
  let migrated = false;

  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
      legacy = true;
      migrated = true;
    } catch {
      if (/^(?:\[|\{)/.test(value.trim()) && !hasHTMLTags(value)) {
        return null;
      }
      parsed = value;
      legacy = true;
      migrated = true;
    }
  }

  if (parsed instanceof Delta) {
    parsed = { contents: parsed.ops };
    legacy = true;
    migrated = true;
  }

  if (Array.isArray(parsed)) {
    const ops = sanitizeOps(parsed);
    if (!ops) return null;
    parsed = { contents: ops };
    legacy = true;
    migrated = true;
  }

  if (typeof parsed === 'string') {
    parsed = { contents: parsed };
    legacy = true;
    migrated = true;
  }

  if (!isObject(parsed)) return null;

  const original = parsed as UnknownRecord;
  if (!hasContentKey(original)) return null;

  const delta = valueToDelta(original, convertHTML);
  if (!delta) migrated = true;

  if (original.schema !== SCHEMA || original.version !== VERSION) {
    migrated = true;
  }
  if (original.schema !== SCHEMA) legacy = true;

  const defaultId =
    typeof original.id === 'string' || typeof original.id === 'number'
      ? `${original.id}`
      : options.id || '';
  const id =
    typeof original.id === 'string' && original.id.length > 0
      ? original.id
      : defaultId;
  const contents = delta || emptyDelta();
  const writer = typeof original.writer === 'string' ? original.writer : '';
  const normalizedLog = normalizeLog(original.log, writer);

  if (!isFiniteNumber(original.updatedAt)) migrated = true;
  if (!isFiniteNumber(original.revision)) migrated = true;
  if (normalizedLog.changed) migrated = true;
  if (typeof original.writer !== 'string') migrated = true;
  if (typeof original.id !== 'string' || original.id.length === 0) {
    migrated = true;
  }
  const rawContents =
    original.contents ?? original.delta ?? original.ops ?? original.content;
  const rawOps = Array.isArray(rawContents)
    ? rawContents
    : isObject(rawContents) && Array.isArray(rawContents.ops)
      ? rawContents.ops
      : null;
  if (rawOps && rawOps.length > contents.ops.length) migrated = true;
  if (contents.ops.length === 0) migrated = true;
  const lastOp = contents.ops[contents.ops.length - 1];
  if (typeof lastOp?.insert === 'string' && !lastOp.insert.endsWith('\n')) {
    migrated = true;
  }

  const record: DraftRecord = {
    ...original,
    schema: SCHEMA,
    version: VERSION,
    id,
    contents: { ops: contents.ops },
    updatedAt: isFiniteNumber(original.updatedAt)
      ? original.updatedAt
      : Date.now(),
    revision: isFiniteNumber(original.revision) ? original.revision : 0,
    writer,
    log: normalizedLog.log,
  };

  return {
    record,
    legacy,
    migrated,
    recognized: true,
  };
};

const inspectDraftValue = (value: string) => {
  try {
    const parsed = normalizeDraftValue(value);
    if (parsed) return parsed;
    const root = JSON.parse(value);
    const collection = detectCollection(root);
    if (!collection) return null;
    const records = collection.entries
      .map((entry, index) =>
        normalizeDraftValue(entry, {
          id: collection.keys?.[index],
        }),
      )
      .filter((entry): entry is ParsedDraft => entry != null);
    if (records.length === 0) return null;
    records.sort(
      (left, right) => right.record.updatedAt - left.record.updatedAt,
    );
    return records[0];
  } catch {
    return null;
  }
};

const isStorage = (value: unknown): value is Storage => {
  if (!isObject(value)) return false;
  return (
    typeof (value as Partial<Storage>).getItem === 'function' &&
    typeof (value as Partial<Storage>).setItem === 'function' &&
    typeof (value as Partial<Storage>).removeItem === 'function'
  );
};

const createWriterId = () => {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
};

class Autosave extends Module<AutosaveOptions> {
  static DEFAULTS = {
    key: '',
    storageKey: '',
    draftId: '',
    namespace: DEFAULT_NAMESPACE,
    delay: 0,
    debounce: 0,
    interval: 0,
    maxLogEntries: 1000,
    broadcast: true,
    channelName: '',
    legacyKeys: [] as string[],
  } satisfies AutosaveOptions;
  static events = {
    LOAD: 'autosave:load',
    SAVE: 'autosave:save',
    REMOTE: 'autosave:remote',
    ERROR: 'autosave:error',
  } as const;

  active = false;
  quotaExceeded = false;
  lastError: unknown = null;

  private writer = createWriterId();
  private key = '';
  private originalKey = '';
  private record: DraftRecord | null = null;
  private collection: CollectionContext | null = null;
  private base: Delta | null = null;
  private lastPersisted: Delta | null = null;
  private revision = 0;
  private log: DraftLogEntry[] = [];
  private channel: BroadcastChannel | null = null;
  private storageEventHandler: ((event: StorageEvent) => void) | null = null;
  private pageHideHandler: (() => void) | null = null;
  private textChangeHandler: (
    eventName: string,
    delta: Delta,
    oldDelta: Delta,
    source: EmitterSource,
  ) => void;

  constructor(quill: Quill, options: Partial<AutosaveOptions>) {
    super(quill, options);

    this.textChangeHandler = (eventName, delta, _oldDelta, source) => {
      if (
        eventName === Quill.events.TEXT_CHANGE &&
        source !== Quill.sources.SILENT
      ) {
        try {
          this.persist(this.quill.getContents(), source, delta);
        } catch (error) {
          this.recordError(error);
        }
      }
    };

    this.quill.on(Quill.events.EDITOR_CHANGE, this.textChangeHandler);
  }

  getLog() {
    return this.log.slice();
  }

  getRecord() {
    return this.record;
  }

  restore(): boolean {
    const storage = this.getStorage();
    if (!storage) return false;

    let key = this.resolveKey(storage);
    if (!key) return false;
    this.originalKey = key;

    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch (error) {
      this.recordError(error);
      return false;
    }
    if (raw == null) return false;

    let parsed = this.parse(raw);
    let collection: CollectionContext | null = null;
    let migrated = false;
    if (!parsed) {
      const context = this.parseCollection(raw);
      if (context) {
        collection = context.context;
        parsed = context.parsed;
        migrated = context.changed;
      }
    }
    if (!parsed) {
      const fallbackKey = `${key}${FALLBACK_SUFFIX}`;
      let fallbackRaw: string | null = null;
      try {
        fallbackRaw = storage.getItem(fallbackKey);
      } catch (error) {
        this.recordError(error);
      }
      if (fallbackRaw != null) {
        const fallback = this.parse(fallbackRaw);
        const fallbackCollection = fallback
          ? null
          : this.parseCollection(fallbackRaw);
        if (fallback || fallbackCollection) {
          key = fallbackKey;
          this.key = key;
          raw = fallbackRaw;
          parsed = fallback || fallbackCollection?.parsed || null;
          collection = fallbackCollection?.context || null;
          migrated = fallbackCollection?.changed || false;
        }
      }
    }
    if (!parsed) {
      this.key = `${key}${FALLBACK_SUFFIX}`;
      this.emit('autosave:error', {
        reason: 'unrecognized',
        key: this.originalKey,
        value: raw,
      });
      return false;
    }

    const contents = new Delta(parsed.record.contents.ops);
    this.applyContents(contents);
    const applied = this.quill.getContents();

    this.record = {
      ...parsed.record,
      contents: { ops: applied.ops },
    };
    this.collection = collection;
    if (collection) {
      collection.entries[collection.index] = this.record;
    }
    this.revision = parsed.record.revision;
    this.log = parsed.record.log;
    this.base = applied;
    this.lastPersisted = applied;
    this.quill.history.clear();

    if (parsed.migrated || migrated) {
      this.writeRecord(this.record, true, key);
    }

    this.emit('autosave:load', this.record, {
      legacy: parsed.legacy,
      migrated: migrated || parsed.migrated,
    });
    return true;
  }

  load() {
    return this.restore();
  }

  activate() {
    if (this.active) return;
    if (!this.base) {
      this.base = this.quill.getContents();
    }
    this.active = true;

    if (typeof window !== 'undefined') {
      this.storageEventHandler = (event: StorageEvent) => {
        if (event.key !== this.key || event.newValue == null) return;
        this.receive(event.newValue);
      };
      window.addEventListener('storage', this.storageEventHandler);

      this.pageHideHandler = () => {
        try {
          this.quill.update();
        } catch (error) {
          this.recordError(error);
        }
        const contents = this.quill.getContents();
        if (
          !this.record ||
          !this.lastPersisted ||
          this.lastPersisted.diff(contents).length() > 0
        ) {
          try {
            this.persist(contents, Quill.sources.USER);
          } catch (error) {
            this.recordError(error);
          }
        }
      };
      window.addEventListener('pagehide', this.pageHideHandler);
      window.addEventListener('beforeunload', this.pageHideHandler);
      document.addEventListener('visibilitychange', this.pageHideHandler);
    }

    if (
      this.options.broadcast !== false &&
      typeof BroadcastChannel !== 'undefined'
    ) {
      const channelName =
        this.options.channelName ||
        `${this.options.namespace || DEFAULT_NAMESPACE}:${this.key}`;
      try {
        this.channel = new BroadcastChannel(channelName);
        this.channel.addEventListener('message', (event) => {
          const data = event.data as unknown;
          if (!isObject(data) || data.key !== this.key) return;
          if (isObject(data.record)) {
            this.receiveRecord(data.record as unknown as DraftRecord);
          } else if (typeof data.value === 'string') {
            this.receive(data.value);
          }
        });
      } catch (error) {
        this.recordError(error);
      }
    }
  }

  start() {
    this.activate();
  }

  save(source: EmitterSource = Quill.sources.API) {
    if (!this.active) return null;
    return this.persist(this.quill.getContents(), source);
  }

  flush = () => this.save(Quill.sources.USER);

  clear() {
    const storage = this.getStorage();
    if (storage) {
      try {
        storage.removeItem(this.key);
        if (this.originalKey && this.originalKey !== this.key) {
          storage.removeItem(this.originalKey);
        }
        if (this.options.storageKey)
          storage.removeItem(this.options.storageKey);
        (this.options.legacyKeys || []).forEach((legacyKey) => {
          storage.removeItem(legacyKey);
        });
      } catch (error) {
        this.recordError(error);
      }
    }
    this.record = null;
    this.collection = null;
    this.originalKey = '';
    this.base = null;
    this.lastPersisted = null;
    this.revision = 0;
    this.log = [];
  }

  destroy() {
    this.quill.off(Quill.events.EDITOR_CHANGE, this.textChangeHandler);
    if (this.storageEventHandler && typeof window !== 'undefined') {
      window.removeEventListener('storage', this.storageEventHandler);
    }
    if (this.pageHideHandler && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.pageHideHandler);
      window.removeEventListener('beforeunload', this.pageHideHandler);
      document.removeEventListener('visibilitychange', this.pageHideHandler);
    }
    this.channel?.close();
    this.channel = null;
    this.active = false;
  }

  stop() {
    this.destroy();
  }

  private getStorage(): Storage | null {
    const injected = this.options.storage;
    if (isStorage(injected)) return injected;
    if (typeof window === 'undefined') return null;
    try {
      return window.localStorage;
    } catch (error) {
      this.recordError(error);
      return null;
    }
  }

  private configuredKey() {
    const storageKey = this.options.storageKey;
    const key = this.options.key;
    const draftId =
      this.options.draftId || this.options.id || this.options.documentId;
    const namespace = this.options.namespace || DEFAULT_NAMESPACE;

    if (typeof storageKey === 'string' && storageKey.length > 0) {
      return storageKey;
    }
    if (typeof key === 'string' && key.length > 0) {
      return key;
    }
    if (typeof draftId === 'string' && draftId.length > 0) {
      return `${namespace}:draft:${draftId}`;
    }

    const dataId =
      this.quill.container.dataset?.draftId ||
      this.quill.container.dataset?.id ||
      this.quill.container.id;
    if (dataId) return `${namespace}:draft:${dataId}`;
    return null;
  }

  private resolveKey(storage: Storage) {
    const configured = this.configuredKey();
    if (configured) {
      this.key = configured;
      return configured;
    }

    const prefix = `${this.options.namespace || DEFAULT_NAMESPACE}:draft`;
    const defaultKey = DEFAULT_KEY;
    const candidates = new Map<
      string,
      { key: string; updatedAt: number; revision: number; score: number }
    >();

    const consider = (candidateKey: string, raw: string | null) => {
      if (raw == null) return;
      const parsed = inspectDraftValue(raw);
      if (!parsed) return;
      const keyLooksRelevant =
        candidateKey === defaultKey ||
        candidateKey.startsWith(prefix) ||
        /quill|draft|autosave|persist/i.test(candidateKey);
      const valueLooksStructured =
        raw.trim().startsWith('<') ||
        raw.trim().startsWith('[') ||
        raw.trim().startsWith('{') ||
        (!parsed.legacy &&
          parsed.record.schema === SCHEMA &&
          parsed.record.version === VERSION);
      if (!keyLooksRelevant && !valueLooksStructured) return;
      candidates.set(candidateKey, {
        key: candidateKey,
        updatedAt: parsed.record.updatedAt,
        revision: parsed.record.revision,
        score: (keyLooksRelevant ? 10 : 0) + (parsed.legacy ? 1 : 0),
      });
    };

    try {
      const defaultRaw = storage.getItem(defaultKey);
      consider(defaultKey, defaultRaw);
      for (let index = 0; index < storage.length; index += 1) {
        const candidateKey = storage.key(index);
        if (candidateKey == null || candidateKey === defaultKey) continue;
        consider(candidateKey, storage.getItem(candidateKey));
      }
    } catch (error) {
      this.recordError(error);
    }

    const selected = Array.from(candidates.values()).sort((left, right) => {
      if (left.updatedAt !== right.updatedAt) {
        return right.updatedAt - left.updatedAt;
      }
      if (left.revision !== right.revision) {
        return right.revision - left.revision;
      }
      return right.score - left.score;
    })[0];

    this.key = selected?.key || defaultKey;
    return this.key;
  }

  private parse(raw: string) {
    try {
      return normalizeDraftValue(raw, {
        id: this.key,
        convertHTML: (html) => {
          const contents = this.quill.clipboard.convert({
            html: `${html}<p><br></p>`,
            text: textOnlyFromHTML(html),
          });
          return new Delta(contents.ops);
        },
      });
    } catch (error) {
      this.recordError(error);
      return null;
    }
  }

  private preferredDraftId() {
    const configured =
      this.options.draftId || this.options.id || this.options.documentId;
    if (configured) return configured;
    return (
      this.quill.container.dataset?.draftId ||
      this.quill.container.dataset?.id ||
      this.quill.container.id ||
      ''
    );
  }

  private normalizeCollection(root: unknown) {
    const context = detectCollection(root);
    if (!context) return null;

    const preferred = this.preferredDraftId();
    const normalized = context.entries.map((entry, index) => {
      const entryId =
        context.keys?.[index] || preferred || `${this.key}:${index}`;
      return this.parseValue(entry, entryId);
    });

    let selectedIndex = -1;
    if (preferred) {
      selectedIndex = normalized.findIndex((entry, index) => {
        if (entry == null) return false;
        return (
          context.keys?.[index] === preferred || entry.record.id === preferred
        );
      });
    }
    if (selectedIndex < 0) {
      const known = normalized
        .map((entry, index) => ({ entry, index }))
        .filter(
          (item): item is { entry: ParsedDraft; index: number } =>
            item.entry != null,
        );
      if (known.length === 1) {
        selectedIndex = known[0].index;
      } else if (known.length > 1) {
        known.sort(
          (left, right) =>
            right.entry.record.updatedAt - left.entry.record.updatedAt,
        );
        selectedIndex = known[0].index;
      }
    }
    if (selectedIndex < 0) return null;

    const parsed = normalized[selectedIndex];
    if (!parsed) return null;

    normalized.forEach((entry, index) => {
      if (entry) context.entries[index] = entry.record;
    });
    context.index = selectedIndex;
    context.key = context.keys?.[selectedIndex];

    return {
      context,
      parsed,
      changed: normalized.some((entry) => entry?.migrated),
    };
  }

  private parseCollection(raw: string) {
    try {
      return this.normalizeCollection(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  private parseValue(value: unknown, id?: string) {
    try {
      return normalizeDraftValue(value, {
        id,
        convertHTML: (html) => {
          const contents = this.quill.clipboard.convert({
            html: `${html}<p><br></p>`,
            text: textOnlyFromHTML(html),
          });
          return new Delta(contents.ops);
        },
      });
    } catch (error) {
      this.recordError(error);
      return null;
    }
  }

  private applyContents(contents: Delta) {
    this.quill.setContents(contents, Quill.sources.SILENT);
  }

  private persist(
    contents: Delta,
    source: EmitterSource | string,
    change?: Delta,
  ) {
    if (!this.active) return null;

    const now = Date.now();
    const revision = this.revision + 1;
    const delta =
      change ||
      (this.base ? this.base.diff(contents) : contents.diff(emptyDelta()));
    const entry: DraftLogEntry = {
      at: now,
      writer: this.writer,
      revision,
      source,
      delta: { ops: delta.ops },
    };
    const maxLogEntries = Math.max(
      1,
      Number(this.options.maxLogEntries) || Autosave.DEFAULTS.maxLogEntries,
    );
    const log = [...this.log, entry].slice(-maxLogEntries);
    const record: DraftRecord = {
      ...(this.record || {}),
      schema: SCHEMA,
      version: VERSION,
      id: this.record?.id || this.preferredDraftId() || this.key,
      contents: { ops: contents.ops },
      updatedAt: now,
      revision,
      writer: this.writer,
      log,
    };

    this.record = record;
    if (this.collection) {
      this.collection.entries[this.collection.index] = record;
    }
    this.revision = revision;
    this.log = log;

    const stored = this.writeRecord(record, true, this.key);
    if (stored) {
      this.lastPersisted = contents;
      this.quotaExceeded = false;
    }
    this.broadcast(record);
    this.emit('autosave:save', record, { stored });
    return record;
  }

  private writeRecord(record: DraftRecord, compact: boolean, key: string) {
    const storage = this.getStorage();
    if (!storage) return false;
    const collection = this.collectionForWrite(storage, key, record);

    const variants: DraftRecord[] = compact
      ? [
          record,
          { ...record, log: record.log.slice(-10) },
          { ...record, log: [] },
          {
            schema: SCHEMA,
            version: VERSION,
            id: record.id,
            contents: record.contents,
            updatedAt: record.updatedAt,
            revision: record.revision,
            writer: record.writer,
            log: [],
          },
        ]
      : [record];

    for (const variant of variants) {
      try {
        const value = collection
          ? this.collectionPayload(collection, variant)
          : variant;
        storage.setItem(key, JSON.stringify(value));
        if (collection) {
          collection.entries[collection.index] = variant;
        }
        return true;
      } catch (error) {
        this.recordError(error);
        if (!compact) return false;
      }
    }
    this.quotaExceeded = true;
    return false;
  }

  private collectionForWrite(
    storage: Storage,
    key: string,
    record: DraftRecord,
  ) {
    try {
      const raw = storage.getItem(key);
      if (raw != null) {
        const normalized = this.normalizeCollection(JSON.parse(raw));
        if (normalized) {
          const target = record.id;
          if (
            !target ||
            normalized.parsed.record.id === target ||
            this.collection?.index === normalized.context.index
          ) {
            this.collection = normalized.context;
          }
        }
      }
    } catch {
      // A missing or malformed collection falls back to the last good context.
    }
    return this.collection;
  }

  private collectionPayload(
    collection: CollectionContext,
    record: DraftRecord,
  ) {
    const entries = collection.entries.slice();
    entries[collection.index] = record;
    if (collection.kind === 'array') return entries;
    if (collection.kind === 'wrapped') {
      return {
        ...(collection.root as UnknownRecord),
        [collection.field as string]: entries,
      };
    }
    return {
      ...(collection.root as UnknownRecord),
      [collection.key as string]: record,
    };
  }

  private broadcast(record: DraftRecord) {
    if (!this.channel) return;
    try {
      this.channel.postMessage({ key: this.key, record });
    } catch (error) {
      this.recordError(error);
    }
  }

  private receive(raw: string) {
    let parsed = this.parse(raw);
    if (!parsed) {
      const collection = this.parseCollection(raw);
      if (collection) {
        this.collection = collection.context;
        parsed = collection.parsed;
      }
    }
    if (parsed) this.receiveRecord(parsed.record);
  }

  private receiveRecord(remote: DraftRecord) {
    if (!this.active) return;
    if (remote.writer === this.writer) return;
    if (remote.revision < this.revision) return;
    if (
      remote.revision === this.revision &&
      remote.updatedAt < (this.record?.updatedAt || 0)
    ) {
      return;
    }

    const remoteContents = new Delta(remote.contents.ops);
    const localContents = this.quill.getContents();
    if (remoteContents.ops.length === 0) return;

    if (localContents.diff(remoteContents).length() === 0) {
      this.record = {
        ...remote,
        contents: { ops: localContents.ops },
      };
      this.setCollectionRecord(this.record);
      this.revision = remote.revision;
      this.log = remote.log;
      this.base = localContents;
      this.lastPersisted = localContents;
      return;
    }

    const focused = this.quill.hasFocus() || this.quill.composition.isComposing;
    const base = this.base;
    if (!focused || !base || base.diff(localContents).length() === 0) {
      this.applyContents(remoteContents);
      const applied = this.quill.getContents();
      this.record = { ...remote, contents: { ops: applied.ops } };
      this.setCollectionRecord(this.record);
      this.revision = remote.revision;
      this.log = remote.log;
      this.base = applied;
      this.lastPersisted = applied;
      this.emit('autosave:remote', this.record);
      return;
    }

    const localChange = base.diff(localContents);
    const remoteChange = base.diff(remoteContents);
    if (remoteChange.length() === 0) return;

    const merged = localContents.compose(
      localChange.transform(remoteChange, true),
    );
    if (merged.diff(localContents).length() === 0) return;

    this.applyContents(new Delta(merged.ops));
    const applied = this.quill.getContents();
    this.base = remoteContents;
    this.record = { ...remote, contents: { ops: applied.ops } };
    this.setCollectionRecord(this.record);
    this.revision = remote.revision;
    this.log = remote.log;
    this.emit('autosave:remote', this.record, { merged: true });

    this.persist(applied, 'remote', remoteChange);
  }

  private setCollectionRecord(record: DraftRecord | null) {
    if (this.collection && record) {
      this.collection.entries[this.collection.index] = record;
    }
  }

  private emit(...args: unknown[]) {
    try {
      this.quill.emitter.emit(...(args as [string, ...unknown[]]));
    } catch {
      // Persistence must never break the editor's event pipeline.
    }
  }

  private recordError(error: unknown) {
    this.lastError = error;
    if (isQuotaError(error)) this.quotaExceeded = true;
    this.emit('autosave:error', error);
  }
}

export {
  Autosave as default,
  Autosave,
  Autosave as Draft,
  Autosave as DraftStore,
  Autosave as LocalStorage,
  Autosave as Persistence,
};
export {
  normalizeDraftValue as migrateDraft,
  normalizeDraftValue as parseDraft,
};
export { DEFAULT_KEY, DEFAULT_NAMESPACE, SCHEMA, VERSION, createWriterId };
