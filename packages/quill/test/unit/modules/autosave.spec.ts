import '../../../src/quill.js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import Quill from '../../../src/core/quill.js';
import type { Autosave as AutosaveModule } from '../../../src/modules/autosave.js';
import { normalizeHTML } from '../__helpers__/utils.js';

const createContainer = (html = '') => {
  const container = document.createElement('div');
  container.innerHTML = normalizeHTML(html);
  document.body.appendChild(container);
  return container;
};

const createQuill = (key: string, html = '', extra = {}) =>
  new Quill(createContainer(html), {
    modules: {
      autosave: {
        key,
        broadcast: false,
        ...extra,
      },
    },
  });

const getAutosave = (quill: Quill) =>
  quill.getModule('autosave') as AutosaveModule;

const dispatchStorage = (key: string, value: string | null) => {
  window.dispatchEvent(
    new StorageEvent('storage', {
      key,
      newValue: value,
      storageArea: localStorage,
    }),
  );
};

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('Autosave', () => {
  test('restores the latest edit in a new editor', () => {
    const key = 'autosave:reload';
    const quill = createQuill(key);
    quill.insertText(0, 'hello');

    const saved = JSON.parse(localStorage.getItem(key) || '{}');
    expect(saved.contents.ops).toContainEqual({ insert: 'hello\n' });

    const reopened = createQuill(key);
    expect(reopened.getText()).toEqual('hello\n');
    expect(reopened.getContents()).toEqual(quill.getContents());
  });

  test('flushes pending DOM text when the page is closed', () => {
    const key = 'autosave:close';
    const quill = createQuill(key);
    quill.insertText(0, 'draft');

    const text = quill.root.firstChild?.firstChild as Text;
    text.data = 'drafted';
    window.dispatchEvent(new Event('beforeunload'));

    const reopened = createQuill(key);
    expect(reopened.getText()).toEqual('drafted\n');
  });

  test('migrates a legacy HTML body and fills missing metadata', () => {
    const key = 'autosave:legacy';
    localStorage.setItem(
      key,
      JSON.stringify({
        body: '<p><strong>Old</strong> body</p>',
        title: 'kept',
      }),
    );

    const quill = createQuill(key);
    expect(quill.getText()).toEqual('Old body\n');
    expect(quill.getFormat(0, 3)).toEqual({ bold: true });

    const migrated = JSON.parse(localStorage.getItem(key) || '{}');
    expect(migrated.schema).toEqual('quill-draft');
    expect(migrated.version).toEqual(2);
    expect(migrated.id).toEqual(key);
    expect(migrated.revision).toEqual(0);
    expect(migrated.log).toEqual([]);
    expect(migrated.title).toEqual('kept');
  });

  test('leaves an unrecognized record untouched and keeps initial content', () => {
    const key = 'autosave:unknown';
    const raw = JSON.stringify({ foo: 'bar' });
    localStorage.setItem(key, raw);

    const quill = createQuill(key, '<p>initial</p>');
    expect(quill.getText()).toEqual('initial\n');
    expect(localStorage.getItem(key)).toEqual(raw);
  });

  test('does not overwrite an unrecognized record while editing', () => {
    const key = 'autosave:unknown-edit';
    const raw = JSON.stringify({ foo: 'bar' });
    localStorage.setItem(key, raw);

    const quill = createQuill(key);
    quill.insertText(0, 'new');
    expect(localStorage.getItem(key)).toEqual(raw);
    expect(localStorage.getItem(`${key}:draft`)).toBeTruthy();

    const reopened = createQuill(key);
    expect(reopened.getText()).toEqual('new\n');
    expect(localStorage.getItem(key)).toEqual(raw);
  });

  test('repairs a recognized record with corrupt contents and log', () => {
    const key = 'autosave:corrupt';
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        contents: { ops: [{ insert: 1 }, { retain: 'x' }] },
        log: 'not-a-log',
        extra: 'kept',
      }),
    );

    const quill = createQuill(key);
    expect(quill.getText()).toEqual('\n');

    const repaired = JSON.parse(localStorage.getItem(key) || '{}');
    expect(repaired.schema).toEqual('quill-draft');
    expect(repaired.version).toEqual(2);
    expect(repaired.contents.ops).toEqual([{ insert: '\n' }]);
    expect(repaired.log).toEqual([]);
    expect(repaired.extra).toEqual('kept');
  });

  test('recognizes a raw HTML draft and rewrites it as a record', () => {
    const key = 'autosave:raw-html';
    localStorage.setItem(key, '<p><strong>Old</strong> body</p>');

    const quill = createQuill(key);
    expect(quill.getText()).toEqual('Old body\n');

    const migrated = JSON.parse(localStorage.getItem(key) || '{}');
    expect(migrated.schema).toEqual('quill-draft');
    expect(migrated.id).toEqual(key);
  });

  test('discovers a legacy draft when no storage key is configured', () => {
    const key = 'legacy-random-draft';
    localStorage.setItem(key, JSON.stringify({ body: '<p>Found</p>' }));

    const quill = new Quill(createContainer(), {
      modules: { autosave: { broadcast: false } },
    });
    expect(quill.getText()).toEqual('Found\n');
    expect(JSON.parse(localStorage.getItem(key) || '{}').schema).toEqual(
      'quill-draft',
    );
  });

  test('applies edits from another tab in both directions', () => {
    const key = 'autosave:sync';
    const first = createQuill(key);
    const second = createQuill(key);

    first.insertText(0, 'A');
    dispatchStorage(key, localStorage.getItem(key));
    expect(second.getText()).toEqual('A\n');

    second.insertText(0, 'B');
    dispatchStorage(key, localStorage.getItem(key));
    expect(first.getText()).toEqual('BA\n');
  });

  test('does not clear the focused editor when a remote edit arrives', () => {
    const key = 'autosave:focused';
    const first = createQuill(key);
    const second = createQuill(key);
    vi.spyOn(second, 'hasFocus').mockReturnValue(true);

    second.setSelection(0);
    second.insertText(0, 'local');
    first.insertText(0, 'remote');
    dispatchStorage(key, localStorage.getItem(key));

    expect(second.getText()).toContain('local');
    expect(second.getText()).toContain('remote');
    expect(second.getSelection()).toBeTruthy();
  });

  test('migrates one entry in a collection without dropping unknown entries', () => {
    const key = 'autosave:collection';
    const unknown = { foo: 'bar' };
    localStorage.setItem(
      key,
      JSON.stringify([
        { id: 'current', body: '<p><strong>Old</strong></p>', title: 'kept' },
        unknown,
      ]),
    );

    const quill = createQuill(key, '', { draftId: 'current' });
    expect(quill.getText()).toEqual('Old\n');

    quill.insertText(0, 'New ');
    const entries = JSON.parse(localStorage.getItem(key) || '[]');
    expect(entries).toHaveLength(2);
    expect(entries[0].schema).toEqual('quill-draft');
    expect(entries[0].version).toEqual(2);
    expect(entries[0].title).toEqual('kept');
    expect(entries[1]).toEqual(unknown);
  });

  test('keeps editing when storage quota is exhausted', () => {
    const key = 'autosave:quota';
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });

    const quill = createQuill(key);
    quill.setSelection(0);
    expect(() => quill.insertText(0, 'abc', Quill.sources.USER)).not.toThrow();

    expect(quill.getText()).toEqual('abc\n');
    expect(quill.getSelection()).toBeTruthy();
    expect(getAutosave(quill).quotaExceeded).toBe(true);
    expect(getAutosave(quill).getLog()).toHaveLength(1);
    setItem.mockRestore();
  });

  test('records one log entry for every text change', () => {
    const key = 'autosave:log';
    const quill = createQuill(key);
    quill.insertText(0, 'a');
    quill.insertText(1, 'b');
    quill.insertText(2, 'c');

    const autosave = getAutosave(quill);
    expect(autosave.getLog()).toHaveLength(3);

    const stored = JSON.parse(localStorage.getItem(key) || '{}');
    expect(stored.log).toHaveLength(3);
    expect(stored.log[2].delta.ops).toContainEqual({ insert: 'c' });
  });
});
