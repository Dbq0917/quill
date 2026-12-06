import Delta from 'quill-delta';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import '../../../../src/quill.js';
import Quill from '../../../../src/core/quill.js';
import PersistentHistory from '../../../../src/modules/stickyNote/persistentHistory.js';
import MemoryStorage from './memoryStorage.js';

Quill.register('modules/persistentHistory', PersistentHistory, true);

const STORAGE_KEY = 'test-sticky-note';
const editors: Quill[] = [];

const createContainer = () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  return container;
};

const createEditor = (
  storage: MemoryStorage,
  options: { maxStack?: number; delay?: number } = {},
) => {
  const quill = new Quill(createContainer(), {
    modules: {
      persistentHistory: {
        storage,
        storageKey: STORAGE_KEY,
        maxStack: options.maxStack ?? 100,
        delay: options.delay ?? 0,
      },
    },
  });
  editors.push(quill);
  return quill;
};

const historyOf = (quill: Quill): PersistentHistory =>
  quill.getModule('persistentHistory') as PersistentHistory;

const idle = () =>
  new Promise((resolve) => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => resolve(undefined), { timeout: 500 });
    } else {
      setTimeout(resolve, 0);
    }
  });

const notifyStorage = (key: string) => {
  window.dispatchEvent(new StorageEvent('storage', { key }));
};

describe('PersistentHistory', () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
    editors.length = 0;
  });

  afterEach(() => {
    editors.forEach((quill) => {
      historyOf(quill).destroy();
    });
  });

  test('undo history survives a reload and restores rich formats', async () => {
    const quill = createEditor(storage);
    quill.setText('Hello world\n');
    quill.formatText(0, 5, 'bold', true);
    historyOf(quill).flush();

    expect(quill.root.innerHTML).toContain('<strong>Hello</strong>');

    const reloaded = createEditor(storage);
    expect(reloaded.root.innerHTML).toContain('<strong>Hello</strong>');
    historyOf(reloaded).undo();
    expect(reloaded.root.innerHTML).not.toContain('<strong>');

    historyOf(reloaded).redo();
    expect(reloaded.root.innerHTML).toContain('<strong>Hello</strong>');
  });

  test('two split-screen editors share one history across tabs', async () => {
    const left = createEditor(storage);
    left.setText('one two three\n');
    historyOf(left).flush();

    const right = createEditor(storage);
    expect(right.getText()).toBe('one two three\n');

    right.deleteText(4, 4);
    historyOf(right).flush();
    notifyStorage(`${STORAGE_KEY}:content`);

    expect(left.getText()).toBe('one three\n');

    historyOf(left).undo();
    historyOf(left).flush();
    notifyStorage(`${STORAGE_KEY}:content`);

    expect(right.getText()).toBe('one two three\n');
  });

  test('redo performed in one tab is visible in the other tab', () => {
    const left = createEditor(storage);
    left.setText('shared text\n');
    historyOf(left).flush();
    historyOf(left).undo();
    historyOf(left).flush();

    const right = createEditor(storage);
    expect(historyOf(right).stack.redo.length).toBeGreaterThan(0);
    historyOf(right).redo();
    historyOf(right).flush();
    notifyStorage(`${STORAGE_KEY}:manifest`);

    expect(left.getText()).toBe('shared text\n');
  });

  test('a corrupted entry only drops its own step', async () => {
    const quill = createEditor(storage);
    quill.setText('first\n');
    historyOf(quill).flush();
    quill.setText('second\n');
    historyOf(quill).flush();
    quill.setText('third\n');
    historyOf(quill).flush();

    const entryKey = storage
      .keys()
      .find((key) => key.startsWith(`${STORAGE_KEY}:entry:`));
    expect(entryKey).toBeTruthy();
    storage.setItem(entryKey as string, '{broken json');

    const reloaded = createEditor(storage);
    expect(reloaded.getText()).toBe('third\n');
    const history = historyOf(reloaded);
    const stepsBefore = history.stack.undo.length;
    expect(stepsBefore).toBeGreaterThan(0);
    expect(stepsBefore).toBeLessThan(3);

    let previousText = reloaded.getText();
    while (history.stack.undo.length > 0) {
      history.undo();
      expect(reloaded.getText()).not.toBe(previousText);
      previousText = reloaded.getText();
    }
  });

  test('a corrupted manifest keeps content and treats history as empty', () => {
    const quill = createEditor(storage);
    quill.setText('persisted text\n');
    historyOf(quill).flush();
    storage.setItem(`${STORAGE_KEY}:manifest`, 'not json');

    const reloaded = createEditor(storage);
    expect(reloaded.getText()).toBe('persisted text\n');
    expect(historyOf(reloaded).stack.undo).toHaveLength(0);
  });

  test('corrupted content falls back to legacy content without history', () => {
    const legacy = new Delta().insert('safe legacy\n');
    storage.setItem(`${STORAGE_KEY}:note`, JSON.stringify(legacy));
    storage.setItem(`${STORAGE_KEY}:content`, '{broken');

    const quill = createEditor(storage);
    expect(quill.getContents()).toEqual(legacy);
    expect(historyOf(quill).stack.undo).toHaveLength(0);
  });

  test('legacy content-only cache is treated as having no history', () => {
    const legacy = new Delta().insert('legacy note\n');
    storage.setItem(`${STORAGE_KEY}:note`, JSON.stringify(legacy));

    const quill = createEditor(storage);
    expect(quill.getContents()).toEqual(legacy);
    expect(historyOf(quill).stack.undo).toHaveLength(0);

    historyOf(quill).flush();
    expect(storage.getItem(`${STORAGE_KEY}:content`)).toContain('legacy note');
  });

  test('evicts the oldest steps and keeps the most recent maxStack steps', () => {
    const quill = createEditor(storage, { maxStack: 3, delay: 0 });
    for (let index = 0; index < 10; index += 1) {
      quill.insertText(quill.getLength() - 1, `${index}`);
      historyOf(quill).flush();
    }

    const history = historyOf(quill);
    expect(history.stack.undo).toHaveLength(3);

    const reloaded = createEditor(storage, { maxStack: 3 });
    expect(historyOf(reloaded).stack.undo).toHaveLength(3);

    historyOf(reloaded).undo();
    expect(reloaded.getText()).not.toContain('9');
    expect(reloaded.getText()).toContain('8');
  });

  test('redo stack is cleared once a new change is recorded', () => {
    const quill = createEditor(storage);
    quill.setText('abc\n');
    historyOf(quill).flush();
    historyOf(quill).undo();
    expect(historyOf(quill).stack.redo.length).toBeGreaterThan(0);

    quill.insertText(0, 'x');
    expect(historyOf(quill).stack.redo).toHaveLength(0);
  });

  test('flushes asynchronously without blocking each keystroke', async () => {
    const quill = createEditor(storage);
    quill.setText('type a lot\n');
    expect(storage.getItem(`${STORAGE_KEY}:manifest`)).toBeNull();

    await idle();
    expect(storage.getItem(`${STORAGE_KEY}:manifest`)).not.toBeNull();
    expect(storage.getItem(`${STORAGE_KEY}:content`)).toContain('type a lot');
  });

  test('a huge paste stays bounded and prunes evicted entries', () => {
    const quill = createEditor(storage, { maxStack: 50, delay: 0 });
    const table = Array.from(
      { length: 1000 },
      (_, row) => `${row},${'cell,'.repeat(14)}row${row}`,
    ).join('\n');
    expect(table.length).toBeGreaterThan(30000);

    quill.insertText(0, table);
    for (let index = 0; index < 80; index += 1) {
      quill.insertText(0, 'x');
      historyOf(quill).cutoff();
      historyOf(quill).flush();
    }

    const history = historyOf(quill);
    expect(history.stack.undo).toHaveLength(50);
    const entryCount = storage
      .keys()
      .filter((key) => key.startsWith(`${STORAGE_KEY}:entry:`)).length;
    expect(entryCount).toBe(50);

    const reloaded = createEditor(storage, { maxStack: 50 });
    expect(historyOf(reloaded).stack.undo).toHaveLength(50);
    for (let index = 0; index < 50; index += 1) {
      historyOf(reloaded).undo();
    }
    expect(historyOf(reloaded).stack.undo).toHaveLength(0);
    expect(reloaded.getText().startsWith('x'.repeat(30))).toBe(true);
    expect(reloaded.getText().startsWith('x'.repeat(31))).toBe(false);
  });
});
