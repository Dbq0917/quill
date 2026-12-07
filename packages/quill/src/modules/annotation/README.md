# Annotation module

Stable, persistent, multi-window annotations for Quill documents.

## Usage

```ts
import Quill from 'quill';
import AnnotationModule from 'quill/modules/annotation.js';

Quill.register('modules/annotation', AnnotationModule, true);

const indexContainer = document.querySelector('#annotation-index');
const quill = new Quill('#editor', {
  modules: {
    annotation: {
      // Same key = same document; every window sharing the key syncs.
      storageKey: 'article-42',
      indexContainer, // optional element that receives the index list
      broadcast: true, // BroadcastChannel live sync (storage events always work)
    },
  },
});

const annotations = quill.getModule('annotation') as AnnotationModule;

// Annotate the current selection (or pass an explicit range).
const note = annotations.addAnnotation({ note: '这里需要核实' });

// In-progress composer: persist on every input, survive window close.
annotations.startDraft();
annotations.setDraftNote('写到一半…');
annotations.commitDraft();

annotations.updateAnnotation(note.id, { note: '改好了' });
annotations.removeAnnotation(note.id);
```

The module is also registered under the aliases `modules/annotations` and
`modules/annotate`, and exported as `Annotation` from the Quill core entry.

## How each reported failure is fixed

- **Inserting lines before the quote moves the highlight.** Every range is
  transformed through each applied `text-change` delta with Quill/OT
  semantics (the same transform `History` uses). The highlight is rendered by
  a real Parchment inline blot (`formats/annotation`, `<span
  class="ql-annotation" data-annotation-id>`), so Quill moves the mark with
  the text instead of keeping a stale offset or DOM range. Content anchors
  (quoted text plus surrounding prefix/suffix) re-home the range after reload
  or boundary edits via `reconcile()`.
- **Reopening loses all annotations / leaves stale ranges and index rows.**
  Annotations are persisted one record per key
  (`<storageKey>:item:<id>`) plus an `<storageKey>:index` id list. On open
  the module loads and migrates records, resolves ranges against the current
  document, renders marks, and rebuilds the index. Orphan mark nodes and
  unknown index entries are removed during reconciliation.
- **Two windows each keep their own copy and a stale write rolls back new
  annotations.** Records are merged per id with monotonic `rev` /
  `updatedAt` / `writerId` ordering and deletion tombstones. Writes are
  record-level upserts, never whole-collection snapshots. `storage` events
  (across windows/tabs) and `BroadcastChannel` (same-origin live push) call
  `syncFromStorage()`; `focus`/`visibilitychange` re-sync reconnects a
  long-lived window.
- **Old builds only stored start/end characters and drift after edits.**
  `coerceRange` accepts `{ start, end }`, `{ startIndex, endIndex }`,
  `{ index, length }`, `{ from, to }`, tuples and Quill `Range`. Legacy
  payloads under the document namespace (arrays/objects named `annotations`,
  `legacy`, `list`, `records`, `index`, ...) are imported as schema v2 records
  with deterministic `legacy-<id>` ids and `migratedFrom: 1`; quotes are
  relocated by anchor search while offset-only records keep their offsets and
  immediately start OT tracking.
- **Closing mid-typing loses the last annotation.** The composer note is
  stored at `<storageKey>:draft` on every `setDraftNote` and flushed
  synchronously on `beforeunload`/`pagehide`/`flush()`. A reopened editor
  restores the draft (with its anchored range); `commitDraft()` turns it into
  a normal annotation and clears the draft.

## Storage layout

All keys are prefixed with `${storageKey}:`:

- `item:<id>`: one `AnnotationRecord` (including `deleted: true` tombstones).
- `index`: `{ schema: 'quill-annotations', version: 2, ids, seq, updatedAt }`.
- `draft`: the in-progress `AnnotationDraft` envelope.

Any object implementing `StorageLike` (`getItem`, `setItem`, `removeItem`,
`keys`) can be injected through the `storage` option; `null`/`undefined`
uses `window.localStorage` with an in-memory fallback. Writes are
best-effort: a full or blocked storage never freezes the editor.

## Events

`module.onChange(listener)` receives `AnnotationChangeEvent` with kind
`add | update | remove | sync | draft | restore` and the current index.

## Tests

`packages/quill/test/unit/modules/annotation.spec.ts` runs in the
repository Chromium vitest setup and covers range stability through
insert/delete, reload cleanup, v1 migration, anchor re-homing, two-window
storage/BroadcastChannel sync, stale-snapshot merge and tombstones, draft
recovery, and the index UI.

```bash
cd packages/quill
npx vitest --config test/unit/vitest.config.ts --run modules/annotation.spec.ts
```
