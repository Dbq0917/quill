# Persistent history for sticky notes

`PersistentHistory` extends Quill's built-in `History` module so the undo
stack survives page reloads and is shared between tabs editing the same note.

## Usage

```js
import Quill from 'quill';
import PersistentHistory from 'quill/modules/stickyNote/persistentHistory.js';

Quill.register('modules/persistentHistory', PersistentHistory, true);

const quill = new Quill(editor, {
  modules: {
    persistentHistory: {
      storageKey: 'my-sticky-note',
      maxStack: 100,
      delay: 1000,
    },
  },
});
```

`localStorage` is used by default. Any object implementing `StorageLike`
(`getItem`, `setItem`, `removeItem`, `keys`) can be injected through the
`storage` option, which keeps the module testable and storage agnostic.

## Storage layout

All keys are prefixed with `${storageKey}:` and every history step is stored
independently so a single corrupted record cannot take down the rest:

- `content`: serialized Delta of the current document.
- `entry:<id>`: one undo/redo step (inverse Delta plus the saved range).
- `manifest`: version marker, a monotonic entry sequence, a revision that
  bumps on every save and the ordered entry ids of the undo and redo stacks.
- `note`: legacy content-only cache written by the previous implementation.
  It is imported once as document content and treated as having no history.

## Guarantees

- **Reload:** content and both stacks are restored on startup and Ctrl/Cmd-Z
  keeps working after a refresh.
- **Split screen:** tabs react to `storage` events and reload the shared
  state, so undo or redo in any tab counts for every tab.
- **Power loss:** unreadable entries are skipped individually; an unreadable
  manifest keeps the content and starts with empty stacks.
- **Bounded memory:** when the stack reaches `maxStack` the oldest steps are
  evicted first and their storage entries are pruned; the newest
  `maxStack` steps are always retained.
- **Non-blocking writes:** persistence is scheduled with
  `requestIdleCallback` (falling back to a timeout) instead of writing on
  every keystroke, and `flush()` is available for an explicit save.
