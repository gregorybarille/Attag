# Iteration 2: edit and save

Read `SPEC.md` first, especially 5.5 (lossless writes) and 5.6 (undo).
Build only what is listed here.

## Goal

The user edits tags in the table or in bulk, saves them to disk without
losing any other metadata, and can undo.

## Scope

### Inline editing
- F2, Enter or double-click opens the cell editor on an editable field
  (`SPEC.md` 5.3). Enter commits, Esc cancels, Tab commits and moves to the
  next editable cell.
- Validation: number fields accept non-negative integers or empty. Date
  accepts `YYYY`, `YYYY-MM` or `YYYY-MM-DD` or empty. Invalid input is shown
  inline and cannot be committed.
- Multi-value fields (artists, genres) are edited as text joined with `; `.

### Batch edit
- With two or more rows selected, the side panel shows the editable fields.
- A field whose value differs across the selection shows the placeholder
  "(multiple values)".
- Only fields the user actually changes are applied, to every selected row.

### Pending edits
- Edited cells and rows are visibly marked as unsaved. The status bar shows
  the unsaved count.
- Undo and redo of pending edits (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z). A batch edit
  is one history step.
- "Revert" discards pending edits for the selection.
- Closing the window, clearing the list or removing rows with pending edits
  asks for confirmation.

### Save
- Ctrl/Cmd+S saves all pending edits. "Save selected" saves only selected
  rows.
- Writes follow `SPEC.md` 5.5: lossless, changed fields only, changed-on-disk
  check, in-place by default.
- Progress is shown and the save can be cancelled between files.
- A per-file result is reported. Files that failed stay marked as unsaved
  with the error visible on the row.
- A minimal Settings panel with one toggle: safe mode.

### Journal and History
- Save tags is the first applied operation. Record it in the journal with the
  full previous tag of each file.
- A History panel lists applied operations with Undo on the newest
  (`SPEC.md` 5.6).

## Out of scope

Renaming files, Power Rename, covers, settings persistence across restarts
(the safe mode toggle may reset on restart for now).

## Required tests

For every fixture format:
- Edit only the title, save, re-read: every other field, every frame or item
  the app does not display, and every embedded picture are byte-for-byte or
  value-for-value identical to before.
- Multi-value artists and genres round-trip. Report any format where they do
  not.
- A file with no tag gets a tag of the format's default type.
- Undo of a save restores the previous tag exactly.

Also:
- A file modified on disk after import is skipped with `ChangedOnDisk`.
- A read-only file reports an error and the batch continues.
- Safe mode produces the same resulting tag as in-place mode.
- Frontend: edit history (undo, redo, batch edit as one step).

## Acceptance checks

- Editing a cell among 10,000 rows updates only that cell (no visible
  re-render or scroll jump).
- Saving 1,000 edited files completes with a progress indicator and a
  summary. Report the measured time in both write modes.
- After Save, opening a file in another tag editor shows the new values and
  all previously present metadata.
- Undo from the History panel restores the files, and the table reflects it.
