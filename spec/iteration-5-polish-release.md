# Iteration 5: polish and release

Read `SPEC.md` first. Build only what is listed here. This iteration adds no
new way of changing files.

## Goal

The app remembers its settings, is comfortable to use with the keyboard, is
accessible, and builds into installable packages for macOS and Linux.

## Scope

### Quick filters
Toggle buttons next to the filter box, combinable with the text filter:
- Missing cover.
- Missing title, artist, album or track number (one toggle each, or one
  "missing tags" toggle with a field menu).
- Has unsaved edits.

### Columns
- Reorder columns by dragging headers (pointer events, see `SPEC.md` 5.7).
- A "reset columns" action.

### Persistence
Store in the app config folder and restore on launch:
- Theme and density, column order, widths and visibility, sort.
- Last opened folder for the dialogs.
- Safe mode, cover settings, enabled providers.
- Window size and position.
- Power Rename presets: save the current rule under a name, load it, delete
  it.

The track list and the journal are not persisted.

### Keyboard and accessibility
- All shortcuts from `SPEC.md` section 6 work, and a shortcut help overlay
  lists them.
- Every action reachable by mouse is reachable by keyboard.
- The table exposes grid semantics that remain correct with virtualized rows
  (total row count and row indices).
- Visible focus states and sufficient contrast in both themes.

### Errors and feedback
- One consistent place for operation results: a log panel listing each
  operation with its per-file failures, with "copy details".
- No raw error codes shown without a readable message.

### Performance pass
Measure and report, on each OS you can test:
- Import time for 5,000 files.
- Idle CPU and idle memory with 10,000 rows loaded.
- Frontend bundle size and installer size.
Fix anything that regressed against the earlier iterations' checks.

### Packaging and docs
- macOS: one universal build covering Intel and Apple Silicon, as a `.app`
  inside a `.dmg`. Verify it launches on both architectures, or say which one
  you could not test.
- Linux (x86_64): AppImage, `.deb` and `.rpm`. Build them on the oldest
  distribution release that should be supported, because the binary links
  against that system's libraries. Install and launch each package on at
  least one matching distribution, or say which you could not test.
- One documented build command per platform. A CI workflow is optional.
- `README.md`: what the app does, how to build and install on macOS and on
  each Linux package type, the minimum macOS version, the supported Linux
  distribution releases and their runtime dependency, and how to open the
  unsigned app on a second Mac.
- `ARCHITECTURE.md` is complete and matches the code.

## Out of scope

Everything in `BACKLOG.md`. Code signing, notarization, auto-update, app
stores and package repositories.

## Required tests

- Settings round-trip: save, restart logic, restore; a corrupt or missing
  settings file falls back to defaults without an error dialog.
- Quick filter predicates.
- Preset save, load and delete.

## Acceptance checks

- Quit and relaunch: layout, theme, columns and presets are as they were left.
- A complete session (import, edit, save, rename, cover search, undo) can be
  done without the mouse.
- The full test suite and linters pass, and all acceptance checks from
  iterations 1 to 4 still pass.
