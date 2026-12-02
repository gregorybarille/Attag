# Iteration 1: import and read-only table

Read `SPEC.md` first. Build only what is listed here.

## Goal

The user drops or opens files and folders and sees their tags in a fast,
sortable, filterable table. Nothing is written to disk in this iteration.

## Scope

### Project setup
- Scaffold Tauri 2 with Solid 2, TypeScript, Vite and Tailwind as described
  in `SPEC.md` sections 3 and 4. Confirm the installed Solid version is 2.x.
- Pin dependency versions. Create `ARCHITECTURE.md` and `README.md`.
- Create the fixture corpus and its generation script (`SPEC.md` section 7).
- Decide and record how IPC types are shared (`SPEC.md` 5.2).

### Import
- Drop files and folders onto the window (native Tauri drag-drop events),
  with a visible drop-zone highlight while dragging over the window.
- "Open files" and "Open folder" through the dialog plugin.
- Folders are scanned recursively. Skip hidden files. Do not follow symlinks.
- Accepted extensions: mp3, flac, m4a, m4b, ogg, oga, opus, wav, aif, aiff.
  Anything else is ignored silently (`.mp4` is left out so video files are
  not picked up).
- A path already in the session is not imported twice.
- Tags are read in parallel and streamed to the frontend in batches, so rows
  appear while the import is still running. The UI stays responsive.
- Import shows progress and can be cancelled.
- Files that fail to parse are collected in an error list the user can open
  (file, reason). They do not appear in the table.

### Table
- Hand-written fixed-row-height virtualizer (`SPEC.md` 5.8).
- Default columns: track number, title, artist, album.
- Optional columns, toggled from a column menu: album artist, year, genre,
  disc number, duration, format, bitrate, sample rate, file name, folder.
- A small cover indicator column shows whether a file has embedded art
  (indicator only; thumbnails arrive in iteration 4).
- A small indicator marks files with more than one tag type.
- Click a header to sort, click again to reverse. Sorting is numeric-aware
  and locale-aware. Track number sorts numerically.
- Column resize by dragging header edges (pointer events).
- One filter box: case-insensitive match across the visible text columns,
  debounced.
- Selection: click, Ctrl/Cmd+click, Shift+click range, Ctrl/Cmd+A selects all
  rows in the current filtered view. Arrow keys move the row cursor.
- "Remove from list" for the selection and "Clear list". These never delete
  files.

### Shell
- Layout, themes, empty state and status bar as in `SPEC.md` section 6.
- Shortcuts that apply so far: open, focus filter, select all.

## Out of scope

Editing, saving, renaming, thumbnails, cover search, settings persistence,
column reordering.

## Required tests

- Rust: reading each fixture format returns the expected `Track` fields,
  including multi-value artists and genres, track and disc totals, and
  `other_tags`.
- Rust: folder scan skips hidden files and unsupported extensions, does not
  follow symlinks, and de-duplicates paths.
- Rust: a corrupt file lands in the error list and does not stop the import.
- Frontend: sort comparators, filter matching, visible-range calculation.

## Acceptance checks

- Dropping a folder of 5,000 files fills the table progressively with no UI
  freeze. Report the measured import time and the machine it ran on.
- Scrolling 10,000 rows is smooth. Report the result on macOS and on Linux,
  and say which one you could not test.
- Dropping files and folders works from Finder on macOS and from a file
  manager on Linux under both X11 and Wayland. Say which you could not test.
- With the list loaded and nothing happening, CPU use is about 0%.
- Cancelling an import leaves the already-loaded rows usable.
- No file on disk has changed (compare modified times before and after).
