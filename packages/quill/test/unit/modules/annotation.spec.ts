import '../../../src/quill.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import Delta from 'quill-delta';
import Quill from '../../../src/core/quill.js';
import {
  coerceRange,
  findTextRange,
  mergeAnnotationLists,
  transformRange,
} from '../../../src/modules/annotation/index.js';
import type {
  AnnotationRecord,
  StorageLike,
  AnnotationModule,
} from '../../../src/modules/annotation/index.js';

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

const DOC_HTML =
  '<p>The quick brown fox jumps over the lazy dog. Target phrase stays put. End of document.</p>';
const DOC_TEXT =
  'The quick brown fox jumps over the lazy dog. Target phrase stays put. End of document.\n';
const TARGET = 'Target phrase stays put';
const targetStart = DOC_TEXT.indexOf(TARGET);

const editors: Quill[] = [];
const modules: AnnotationModule[] = [];
const containers: HTMLElement[] = [];
let storage: MemoryStorage;

const createContainer = (html: string = DOC_HTML): HTMLElement => {
  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);
  containers.push(container);
  return container;
};

interface CreatedEditor {
  quill: Quill;
  mod: AnnotationModule;
  container: HTMLElement;
}

const createEditor = (
  options: Record<string, unknown> = {},
  html: string = DOC_HTML,
  sharedStorage: StorageLike = storage,
): CreatedEditor => {
  const container = createContainer(html);
  const quill = new Quill(container, {
    modules: {
      annotation: {
        storage: sharedStorage,
        storageKey: 'doc-1',
        ...options,
      },
    },
  });
  const mod = quill.getModule('annotation') as AnnotationModule;
  editors.push(quill);
  modules.push(mod);
  return { quill, mod, container };
};

const notifyStorage = (key: string): void => {
  window.dispatchEvent(new StorageEvent('storage', { key }));
};

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  storage = new MemoryStorage();
  editors.length = 0;
  modules.length = 0;
  containers.length = 0;
});

afterEach(() => {
  modules.forEach((mod) => mod.destroy());
  modules.length = 0;
  editors.length = 0;
  containers.forEach((container) => container.remove());
  containers.length = 0;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('Annotation range stability', () => {
  test('creates an annotation from an explicit range and renders a mark', () => {
    const { quill, mod } = createEditor();
    const annotation = mod.addAnnotation({
      range: { index: targetStart, length: TARGET.length },
      note: '重点标注',
    });

    expect(annotation.id).toMatch(/^ann_/);
    expect(annotation.schema).toBe(2);
    expect(annotation.range).toEqual({
      index: targetStart,
      length: TARGET.length,
    });
    expect(annotation.quote).toBe(TARGET);

    const mark = quill.root.querySelector<HTMLElement>(
      `[data-annotation-id="${annotation.id}"]`,
    );
    expect(mark).toBeTruthy();
    expect(mark?.classList.contains('ql-annotation')).toBe(true);
    expect(mark?.textContent).toBe(TARGET);
  });

  test('creates an annotation from the current selection', () => {
    const { quill, mod } = createEditor();
    quill.setSelection(targetStart, TARGET.length);
    const annotation = mod.addAnnotation({ note: 'selection' });
    expect(annotation.range).toEqual({
      index: targetStart,
      length: TARGET.length,
    });
    expect(
      quill.root.querySelector(`[data-annotation-id="${annotation.id}"]`),
    ).toBeTruthy();
  });

  test('inserting two lines before the quote moves the mark with the text', () => {
    const { quill, mod } = createEditor();
    const annotation = mod.addAnnotation({
      range: { index: targetStart, length: TARGET.length },
      note: 'before insert',
    });

    quill.insertText(0, 'First inserted line\nSecond inserted line\n');

    const restored = mod.getAnnotation(annotation.id) as AnnotationRecord;
    const newStart = quill.getText().indexOf(TARGET);
    expect(newStart).toBeGreaterThan(targetStart);
    expect(restored.range.index).toBe(newStart);
    expect(quill.getText(restored.range.index, restored.range.length)).toBe(
      TARGET,
    );

    const mark = quill.root.querySelector<HTMLElement>(
      `[data-annotation-id="${annotation.id}"]`,
    );
    expect(mark).toBeTruthy();
    expect(mark?.textContent).toBe(TARGET);
    const paragraph = mark?.closest('p');
    expect(paragraph?.textContent).toContain(TARGET);
    expect(paragraph?.textContent).not.toContain('First inserted line');
    expect(paragraph?.textContent).not.toContain('Second inserted line');
  });

  test('a boundary insertion is re-homed to the original quote on reconcile', () => {
    const { quill, mod } = createEditor();
    const annotation = mod.addAnnotation({
      range: { index: targetStart, length: TARGET.length },
    });

    quill.insertText(targetStart, 'XX');
    mod.reconcile();

    const restored = mod.getAnnotation(annotation.id) as AnnotationRecord;
    const newStart = quill.getText().indexOf(TARGET);
    expect(restored.range).toEqual({ index: newStart, length: TARGET.length });
    expect(quill.getText(restored.range.index, restored.range.length)).toBe(
      TARGET,
    );
    expect(
      quill.root.querySelector(`[data-annotation-id="${annotation.id}"]`)
        ?.textContent,
    ).toBe(TARGET);
  });

  test('deleting text before and inside the quote tracks the surviving block', () => {
    const { quill, mod } = createEditor();
    const annotation = mod.addAnnotation({
      range: { index: targetStart, length: TARGET.length },
    });

    quill.deleteText(0, 10); // removes "The quick "
    let restored = mod.getAnnotation(annotation.id) as AnnotationRecord;
    expect(quill.getText(restored.range.index, restored.range.length)).toBe(
      TARGET,
    );

    const currentStart = quill.getText().indexOf(TARGET);
    const phraseOffset = TARGET.indexOf('phrase');
    quill.deleteText(currentStart + phraseOffset, 'phrase'.length);

    restored = mod.getAnnotation(annotation.id) as AnnotationRecord;
    const expected = TARGET.replace('phrase', '');
    expect(quill.getText(restored.range.index, restored.range.length)).toBe(
      expected,
    );
    expect(
      quill.root.querySelector(`[data-annotation-id="${annotation.id}"]`)
        ?.textContent,
    ).toBe(expected);
  });

  test('pure range transform matches Quill OT semantics', () => {
    const change = new Delta().insert('ab\ncd\n');
    const mapped = transformRange({ index: 10, length: 5 }, change);
    expect(mapped.index).toBe(10 + 'ab\ncd\n'.length);
    expect(mapped.length).toBe(5);
  });
});

describe('Persistence and reopening', () => {
  test('annotations survive closing and reopening the document', () => {
    const key = 'reload-doc';
    const shared = new MemoryStorage();
    const first = createEditor({ storageKey: key }, DOC_HTML, shared);
    const annotation = first.mod.addAnnotation({
      range: { index: targetStart, length: TARGET.length },
      note: '重开后还要在',
    });
    first.mod.flush();
    first.mod.destroy();

    expect(shared.keys()).toContain(`${key}:item:${annotation.id}`);
    expect(shared.keys()).toContain(`${key}:index`);

    const second = createEditor({ storageKey: key }, DOC_HTML, shared);
    const restored = second.mod.getAnnotations();
    expect(restored).toHaveLength(1);
    expect(restored[0].id).toBe(annotation.id);
    expect(restored[0].note).toBe('重开后还要在');

    const newStart = second.quill.getText().indexOf(TARGET);
    expect(restored[0].range).toEqual({
      index: newStart,
      length: TARGET.length,
    });

    const mark = second.quill.root.querySelector<HTMLElement>(
      `[data-annotation-id="${annotation.id}"]`,
    );
    expect(mark).toBeTruthy();
    expect(mark?.textContent).toBe(TARGET);
  });

  test('removes stale DOM marks and stale index entries on open', () => {
    const key = 'stale-cleanup';
    const shared = new MemoryStorage();
    const first = createEditor({ storageKey: key }, DOC_HTML, shared);
    const valid = first.mod.addAnnotation({
      range: { index: targetStart, length: TARGET.length },
      note: '有效标注',
    });
    first.mod.flush();
    first.mod.destroy();

    const indexContainer = document.createElement('div');
    indexContainer.id = 'annotation-index';
    indexContainer.innerHTML =
      '<li data-annotation-id="ghost-old"><span>索引里的旧条目</span></li>';
    document.body.appendChild(indexContainer);
    containers.push(indexContainer);

    const second = createEditor(
      { storageKey: key, indexContainer },
      DOC_HTML,
      shared,
    );

    const indexIds = Array.from(
      indexContainer.querySelectorAll('[data-annotation-id]'),
    ).map((node) => (node as HTMLElement).dataset.annotationId);
    expect(indexIds).toEqual([valid.id]);

    const ghost = document.createElement('span');
    ghost.className = 'ql-annotation';
    ghost.setAttribute('data-annotation-id', 'ghost-dom');
    ghost.textContent = '旧范围残留';
    second.quill.root.appendChild(ghost);

    second.mod.reconcile();

    expect(
      second.quill.root.querySelector('[data-annotation-id="ghost-dom"]'),
    ).toBeNull();
    expect(
      second.quill.root.querySelector(`[data-annotation-id="${valid.id}"]`),
    ).toBeTruthy();
  });
});

describe('Legacy v1 offsets', () => {
  const legacyHtml = '<p>HELLO WORLD legacy span tail</p>';
  const legacyText = 'HELLO WORLD legacy span tail\n';
  const legacyTarget = 'legacy';
  const legacyStart = legacyText.indexOf(legacyTarget);

  test('recognizes { start, end } offset-only records and migrates them', () => {
    const key = 'legacy-offsets';
    const shared = new MemoryStorage();
    shared.setItem(
      `${key}:annotations`,
      JSON.stringify([
        {
          id: 'old-1',
          start: legacyStart,
          end: legacyStart + legacyTarget.length,
          note: '旧版批注',
        },
      ]),
    );

    const { quill, mod } = createEditor(
      { storageKey: key },
      legacyHtml,
      shared,
    );
    const annotations = mod.getAnnotations();
    expect(annotations).toHaveLength(1);
    expect(annotations[0].id).toBe('legacy-old-1');
    expect(annotations[0].migratedFrom).toBe(1);
    expect(annotations[0].note).toBe('旧版批注');
    expect(annotations[0].range).toEqual({
      index: legacyStart,
      length: legacyTarget.length,
    });

    const mark = quill.root.querySelector<HTMLElement>(
      '[data-annotation-id="legacy-old-1"]',
    );
    expect(mark?.textContent).toBe(legacyTarget);
    expect(shared.keys()).toContain(`${key}:item:legacy-old-1`);

    quill.insertText(0, 'NEW LINE\n');
    const moved = mod.getAnnotation('legacy-old-1') as AnnotationRecord;
    expect(quill.getText(moved.range.index, moved.range.length)).toBe(
      legacyTarget,
    );
  });

  test('recognizes { startIndex, endIndex } and { index, length } shapes', () => {
    const key = 'legacy-shapes';
    const shared = new MemoryStorage();
    shared.setItem(
      `${key}:legacy`,
      JSON.stringify({
        annotations: [
          {
            id: 'a',
            startIndex: legacyStart,
            endIndex: legacyStart + 6,
            note: 'first',
          },
          { id: 'b', index: legacyStart + 7, length: 4, note: 'span' },
        ],
      }),
    );

    const { mod } = createEditor({ storageKey: key }, legacyHtml, shared);
    const ids = mod
      .getAnnotations()
      .map((annotation) => annotation.id)
      .sort();
    expect(ids).toEqual(['legacy-a', 'legacy-b']);
    const first = mod.getAnnotation('legacy-a') as AnnotationRecord;
    expect(
      legacyText.slice(
        first.range.index,
        first.range.index + first.range.length,
      ),
    ).toBe(legacyTarget);
    const second = mod.getAnnotation('legacy-b') as AnnotationRecord;
    expect(
      legacyText.slice(
        second.range.index,
        second.range.index + second.range.length,
      ),
    ).toBe('span');
  });

  test('re-homes stale offsets using the stored quote anchor', () => {
    const key = 'legacy-anchor';
    const shared = new MemoryStorage();
    const quoted = 'unique anchored phrase';
    const html = `<p>Old body with ${quoted} somewhere later.</p>`;
    const text = `Old body with ${quoted} somewhere later.\n`;
    shared.setItem(
      `${key}:list`,
      JSON.stringify([
        { id: 'q1', start: 0, end: 3, text: quoted, note: '偏移已过期' },
      ]),
    );

    const { quill, mod } = createEditor({ storageKey: key }, html, shared);
    const annotation = mod.getAnnotation('legacy-q1') as AnnotationRecord;
    const expectedStart = text.indexOf(quoted);
    expect(annotation.range).toEqual({
      index: expectedStart,
      length: quoted.length,
    });
    const mark = quill.root.querySelector<HTMLElement>(
      '[data-annotation-id="legacy-q1"]',
    );
    expect(mark?.textContent).toBe(quoted);
  });

  test('coerceRange accepts every historical range shape', () => {
    expect(coerceRange({ start: 2, end: 5 })).toEqual({ index: 2, length: 3 });
    expect(coerceRange({ startIndex: 2, endIndex: 5 })).toEqual({
      index: 2,
      length: 3,
    });
    expect(coerceRange({ index: 4, length: 2 })).toEqual({
      index: 4,
      length: 2,
    });
    expect(coerceRange([3, 7])).toEqual({ index: 3, length: 4 });
    expect(coerceRange({ range: { from: 1, to: 4 } })).toEqual({
      index: 1,
      length: 3,
    });
    expect(coerceRange('nope')).toBeNull();
  });

  test('findTextRange disambiguates repeated quotes with context', () => {
    const text = 'apple and apple pie; apple sauce';
    const range = findTextRange(text, 'apple', {
      prefix: '; ',
      suffix: ' sauce',
    });
    expect(range?.index).toBe(text.lastIndexOf('apple'));
  });
});

describe('Multi-window sync and merge', () => {
  const syncHtml = '<p>Shared document with sync target words.</p>';
  const syncText = 'Shared document with sync target words.\n';
  const syncTarget = 'sync target';
  const syncStart = syncText.indexOf(syncTarget);

  test('additions in one window appear in the other via storage events', () => {
    const key = 'two-windows';
    const left = createEditor({ storageKey: key }, syncHtml);
    const right = createEditor({ storageKey: key }, syncHtml);

    const leftAnnotation = left.mod.addAnnotation({
      range: { index: syncStart, length: syncTarget.length },
      note: 'left says hello',
    });
    notifyStorage(`${key}:item:${leftAnnotation.id}`);

    const rightAnnotations = right.mod.getAnnotations();
    expect(rightAnnotations).toHaveLength(1);
    expect(rightAnnotations[0].id).toBe(leftAnnotation.id);
    expect(rightAnnotations[0].note).toBe('left says hello');
    expect(
      right.quill.root.querySelector(
        `[data-annotation-id="${leftAnnotation.id}"]`,
      ),
    ).toBeTruthy();

    const rightAnnotation = right.mod.addAnnotation({
      range: { index: syncStart + syncTarget.length + 1, length: 5 },
      note: 'words',
    });
    notifyStorage(`${key}:item:${rightAnnotation.id}`);

    expect(
      left.mod
        .getAnnotations()
        .map((a) => a.id)
        .sort(),
    ).toEqual([leftAnnotation.id, rightAnnotation.id].sort());
    expect(left.quill.root.querySelectorAll('.ql-annotation')).toHaveLength(2);
    expect(right.quill.root.querySelectorAll('.ql-annotation')).toHaveLength(2);
  });

  test('a stale full snapshot cannot overwrite newer annotations', () => {
    const oldA: AnnotationRecord = {
      id: 'a',
      schema: 2,
      range: { index: 0, length: 1 },
      quote: 'a',
      note: 'old note',
      createdAt: 1,
      updatedAt: 1,
      rev: 1,
      writerId: 'stale-window',
    };
    const newA: AnnotationRecord = {
      ...oldA,
      note: 'new note',
      rev: 2,
      updatedAt: 20,
    };
    const b: AnnotationRecord = {
      id: 'b',
      schema: 2,
      range: { index: 5, length: 2 },
      quote: 'bb',
      note: 'added by the other window',
      createdAt: 2,
      updatedAt: 21,
      rev: 1,
      writerId: 'fresh-window',
    };

    const merged = mergeAnnotationLists([oldA], [newA, b]);
    expect(merged).toHaveLength(2);
    const mergedA = merged.find(
      (record) => record.id === 'a',
    ) as AnnotationRecord;
    expect(mergedA.note).toBe('new note');
    expect(mergedA.rev).toBe(2);

    const tombstone: AnnotationRecord = {
      ...newA,
      deleted: true,
      rev: 3,
      updatedAt: 30,
    };
    const afterDelete = mergeAnnotationLists([oldA, b], [tombstone]);
    expect(afterDelete.some((record) => record.id === 'a')).toBe(false);
    expect(afterDelete.some((record) => record.id === 'b')).toBe(true);
  });

  test('a late-opened window reconnects to the shared set', () => {
    const key = 'late-window';
    const shared = new MemoryStorage();
    const first = createEditor({ storageKey: key }, syncHtml, shared);
    first.mod.addAnnotation({
      range: { index: syncStart, length: syncTarget.length },
      note: 'already there',
    });
    first.mod.flush();

    const late = createEditor({ storageKey: key }, syncHtml, shared);
    expect(late.mod.getAnnotations()).toHaveLength(1);
    expect(late.quill.root.querySelector('.ql-annotation')?.textContent).toBe(
      syncTarget,
    );
  });

  test('BroadcastChannel delivers live updates between windows', async () => {
    const key = 'broadcast-windows';
    const shared = new MemoryStorage();
    const left = createEditor(
      { storageKey: key, broadcast: true },
      syncHtml,
      shared,
    );
    const right = createEditor(
      { storageKey: key, broadcast: true },
      syncHtml,
      shared,
    );

    left.mod.addAnnotation({
      range: { index: syncStart, length: syncTarget.length },
      note: 'via channel',
    });
    await wait(150);

    expect(right.mod.getAnnotations()).toHaveLength(1);
    expect(right.mod.getAnnotations()[0].note).toBe('via channel');
  });
});

describe('Draft recovery', () => {
  test('persists half-typed note and restores it after reopening', () => {
    const key = 'draft-recovery';
    const shared = new MemoryStorage();
    const html = '<p>Draft target sentence for typing here.</p>';
    const text = 'Draft target sentence for typing here.\n';
    const target = 'Draft target sentence';
    const start = text.indexOf(target);

    const first = createEditor({ storageKey: key }, html, shared);
    first.mod.startDraft({ index: start, length: target.length });
    first.mod.setDraftNote('打字打到一半');
    window.dispatchEvent(new Event('beforeunload'));
    first.mod.destroy();

    const rawDraft = JSON.parse(shared.getItem(`${key}:draft`) as string) as {
      draft: { note: string; range: { index: number; length: number } };
    };
    expect(rawDraft.draft.note).toBe('打字打到一半');
    expect(rawDraft.draft.range).toEqual({
      index: start,
      length: target.length,
    });

    const second = createEditor({ storageKey: key }, html, shared);
    const draft = second.mod.getDraft();
    expect(draft).not.toBeNull();
    expect(draft?.note).toBe('打字打到一半');
    expect(draft?.range).toEqual({
      index: second.quill.getText().indexOf(target),
      length: target.length,
    });

    const annotation = second.mod.commitDraft();
    expect(annotation?.note).toBe('打字打到一半');
    expect(second.mod.getAnnotations()).toHaveLength(1);
    expect(shared.getItem(`${key}:draft`)).toBeNull();
    expect(
      second.quill.root.querySelector(
        `[data-annotation-id="${annotation?.id}"]`,
      )?.textContent,
    ).toBe(target);
  });

  test('cancelDraft discards the stored composer note', () => {
    const key = 'draft-cancel';
    const shared = new MemoryStorage();
    const { mod } = createEditor({ storageKey: key }, DOC_HTML, shared);
    mod.startDraft({ index: targetStart, length: TARGET.length });
    mod.setDraftNote('changed mind');
    expect(shared.getItem(`${key}:draft`)).toBeTruthy();
    mod.cancelDraft();
    expect(mod.getDraft()).toBeNull();
    expect(shared.getItem(`${key}:draft`)).toBeNull();
  });
});

describe('Index UI and lifecycle events', () => {
  test('renders index items, jumps to the quote, and deletes with tombstone', () => {
    const indexContainer = document.createElement('div');
    document.body.appendChild(indexContainer);
    containers.push(indexContainer);

    const { quill, mod } = createEditor({ indexContainer });
    const annotation = mod.addAnnotation({
      range: { index: targetStart, length: TARGET.length },
      note: '索引条目',
    });

    const items = indexContainer.querySelectorAll('.ql-annotation-index__item');
    expect(items).toHaveLength(1);
    expect(
      indexContainer.querySelector('.ql-annotation-index__note')?.textContent,
    ).toBe('索引条目');
    expect(
      indexContainer.querySelector('.ql-annotation-index__quote')?.textContent,
    ).toBe(TARGET);

    (
      indexContainer.querySelector('[data-action="jump"]') as HTMLElement
    ).click();
    const selection = quill.getSelection();
    expect(selection?.index).toBe(targetStart);
    expect(selection?.length).toBe(TARGET.length);

    (
      indexContainer.querySelector('[data-action="delete"]') as HTMLElement
    ).click();
    expect(mod.getAnnotations()).toHaveLength(0);
    expect(
      quill.root.querySelector(`[data-annotation-id="${annotation.id}"]`),
    ).toBeNull();
    const tombstone = JSON.parse(
      storage.getItem(`doc-1:item:${annotation.id}`) as string,
    ) as AnnotationRecord;
    expect(tombstone.deleted).toBe(true);
    expect(
      indexContainer.querySelector('.ql-annotation-index__empty'),
    ).toBeTruthy();
  });

  test('emits add/update/remove change events', () => {
    const { mod } = createEditor();
    const events: string[] = [];
    const unsubscribe = mod.onChange((event) => {
      events.push(event.kind);
    });

    const annotation = mod.addAnnotation({
      range: { index: targetStart, length: TARGET.length },
      note: 'event test',
    });
    mod.updateAnnotation(annotation.id, { note: 'updated' });
    mod.removeAnnotation(annotation.id);

    expect(events).toContain('add');
    expect(events).toContain('update');
    expect(events).toContain('remove');
    unsubscribe();
  });

  test('destroy stops reacting to storage events', () => {
    const key = 'destroyed';
    const { mod } = createEditor({ storageKey: key });
    mod.destroy();
    expect(() => notifyStorage(`${key}:index`)).not.toThrow();
    expect(mod.getAnnotations()).toHaveLength(0);
  });
});
