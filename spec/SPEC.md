# Attag: core spec

Attag is a desktop app for batch-editing audio file metadata and file names.
It is a personal tool: it will not be distributed or advertised. This file holds everything that applies to every iteration.
Each iteration has its own file in this folder. `BACKLOG.md` lists what is
deliberately out of v1.

## 0. Fill in before starting

- Bundle identifier: `local.attag.app`
- Primary development OS: `macOS` (the app must build on both)
- Contact string for the HTTP User-Agent (needed in iteration 4): a GitHub repo URL, to be given at iteration 4

## 1. How to work

- Work on ONE iteration at a time. Read this file and that iteration's file.
  Do not start the next iteration.
- At the end of an iteration, stop and report: what was built, how to test it
  by hand, any deviation from the spec, and open questions.
- Sections 3 to 5 are decisions, not suggestions. Ask before changing one.
- Do not build anything listed in `BACKLOG.md`, even if it looks easy.
- Pin exact versions of every dependency. Read the documentation of the
  versions actually installed instead of coding from memory. This matters most
  for Solid 2 (section 4), lofty (0.x, its API changes between minors) and
  Tauri 2.
- Keep `ARCHITECTURE.md` current: commands, events, data flow, and any
  decision made along the way.
- Before reporting an iteration as done: `cargo test`, `cargo clippy` with no
  warnings, and the TypeScript type check must all pass.
- Commit at the end of each iteration.

## 2. Product summary

1. Drop or open audio files and folders.
2. See them in a fast table: track number, title, artist, album, and more.
3. Edit tags inline or in bulk, then save.
4. Power Rename: change file names or tag values with text or regex rules,
   with a live preview before anything changes.
5. Find and embed cover art, with a replace-or-keep choice when art exists.

Formats: MP3, FLAC, M4A, OGG Vorbis, Opus, WAV, AIFF.
Platforms: macOS (Intel and Apple Silicon) and Linux (major distributions).
Windows is not a target. See 5.13.

## 3. Stack

Backend
- Tauri 2, Rust stable.
- `lofty` for tags and pictures (pin the exact version).
- `walkdir` (folder scan), `rayon` (parallel tag reads), `fancy-regex`
  (the only regex engine, see 5.9), `serde`, `thiserror`.
- `image` (thumbnails, cover resize) and `reqwest` + `tokio` (cover search),
  both added in iteration 4, not before.
- Tauri plugins: `dialog`. Add others only when an iteration calls for them.

Frontend
- SolidJS 2.x (stable), TypeScript, Vite, Tailwind CSS.
- No TanStack packages. No UI component library unless it declares Solid 2
  support in its peer dependencies, and ask first.
- No router, no SSR. It is a single-window client-rendered app.

Tailwind note: check which webview versions the installed Tailwind major
needs, and state the resulting minimum macOS version in the README.

## 4. Solid 2 rules

Solid 2.0 is a recent major release and its public API differs from Solid 1.x.
Most examples you know are 1.x and will be wrong.

- Packages: `solid-js` and `@solidjs/web` at 2.x, built with
  `@solidjs/vite-plugin`. In `tsconfig.json`: `"jsx": "preserve"` and
  `"jsxImportSource": "@solidjs/web"`.
- Scaffolding: the create-tauri-app Solid template may still install Solid
  1.x. After scaffolding, check the installed version. If it is 1.x, move to
  2.x following the official migration guide BEFORE writing any UI code, or
  start from an official Solid 2 template and add Tauri to it. Report which
  path you took.
- Before writing UI code, read `node_modules/solid-js/CHEATSHEET.md` (it ships
  inside the package) and the official migration guide. Treat them as the
  source of truth. If the cheatsheet is missing, use the official 2.0 docs.
- Differences to expect. This list comes from pre-release notes, so verify
  each item against the cheatsheet:
  - `solid-js/web` and `solid-js/store` subpaths are gone. Rendering comes
    from `@solidjs/web`, stores from `solid-js`.
  - `createEffect` is split into a tracking part and an apply part.
  - Batching semantics changed.
  - `Loading` and `Errored` boundaries replace `Suspense` and `ErrorBoundary`.
  - Store setters are draft-first (mutate a draft) instead of path arguments.
  - Several helpers were renamed (`mergeProps`, `splitProps`, `onMount`).
  - `use:` directives are removed in favour of ref-based directives.
  - `<For>` callback arguments may be accessors.
- Rules that hold in any Solid version:
  - Components run once. Never destructure props or read signals outside a
    tracking scope.
  - Updating one cell must update only that cell's DOM node.
  - Clean up every event listener and Tauri subscription on disposal.
- The frontend does little async work (data arrives from Rust over IPC). Do
  not reach for the new async primitives without a reason.

## 5. Architecture decisions

### 5.1 Who owns what

- The frontend holds the full track list as lightweight rows (text and
  numbers only, never image bytes). Sorting, filtering and search run in the
  frontend in plain TypeScript. At 10,000 to 50,000 rows this takes
  milliseconds.
- The frontend also holds view state: selection, sort, filter, column
  layout, pending (unsaved) edits and their undo history.
- Rust owns everything that touches disk or network: scanning, reading and
  writing tags, renaming, cover extraction and search, thumbnails, and the
  journal of applied operations (5.6).
- Rust keeps a session map from `TrackId` to path, size and modified time as
  last read. Commands take track ids, not paths, so the frontend can never
  point a write at an arbitrary file.

### 5.2 IPC

- Tauri commands for requests. Tauri channels for streamed results
  (import batches, progress).
- Long operations (import, save, rename, cover search) report progress and
  can be cancelled between files.
- Blocking work (file I/O, lofty, rayon) never runs on the async runtime's
  core threads.
- Errors are a typed, serializable enum with a stable `kind` and a readable
  message. No stringly-typed errors, no panics across IPC.
- Rust and TypeScript types for IPC payloads have one source of truth. Either
  generate the TypeScript from Rust or keep one hand-written `types.ts` that
  mirrors one Rust module. Pick one and record it in `ARCHITECTURE.md`.
- Capabilities: grant the frontend the minimum. It needs no filesystem
  plugin, because all file access goes through our own commands.

### 5.3 Track model

```
Track {
  id            TrackId, assigned at import, stable across renames
  path, file_name, folder
  format        Mp3 | Flac | M4a | Ogg | Opus | Wav | Aiff
  tag_type      primary tag type found, or none
  other_tags    other tag types present in the file (for example ID3v1, APE)
  track_no, track_total, disc_no, disc_total    optional integers
  title         optional text
  artists       list of text (a file can have several)
  album_artist  optional text
  album         optional text
  date          optional text as stored: "2019" or "2019-03-01"
  genres        list of text
  has_cover, cover_hash
  duration_ms, bitrate_kbps, sample_rate_hz
  size_bytes, modified_time
}
```

- Editable in v1: track and disc numbers and totals, title, artists, album
  artist, album, date, genres.
- Multi-value fields are shown joined with `; ` and split on `;` when edited.
- The Year column is derived from `date`.

### 5.4 Reading tags

- Read the file's primary tag for its format. Record which other tag types
  exist. v1 neither edits nor removes those other tags, and the UI shows a
  small indicator when a file has more than one tag type.
- A file that fails to parse goes into an error list with its reason. It never
  aborts the import.

### 5.5 Writing tags (must be lossless)

Editing one field must not change anything else in the file's metadata.

- Do not round-trip through lofty's generic `Tag` alone: that conversion
  loses frames the generic model cannot represent. Use the concrete tag type
  with lofty's split and merge mechanism (`SplitTag` / `MergeTag`), or edit
  the concrete tag directly, so unknown frames, extra pictures and
  format-specific items survive.
- Touch only the fields that changed. Keep the existing tag type. Keep the
  existing ID3v2 version if the installed lofty lets you choose it; if it does
  not, say so in the report.
- A file with no tag gets the default tag type for its format.
- Multi-value fields are written in each format's native multi-value form.
  Verify this per format with a test and report any format where it does not
  round-trip.
- Before writing, compare the file's size and modified time with the values
  recorded at read. If they differ, skip the file with a `ChangedOnDisk`
  error and offer to reload it.
- Default write mode is in place (fast, no full-file copy). A "safe mode"
  setting writes to a temporary copy in the same folder and then renames it
  over the original. Safe mode is slower and off by default.
- After a write, re-read the file to refresh the row and the recorded size
  and modified time.
- One file failing never stops the batch. Every write is logged.

### 5.6 Changes, applied operations and undo

There are two layers. Keep them separate.

1. Pending edits (frontend). Cell edits, batch edits and Power Rename results
   that target a tag field are pending. They mark cells dirty and are not on
   disk. They have full undo and redo (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z).
2. Applied operations (Rust). There are exactly three: Save tags, Apply
   rename, Set or remove cover. Each is started explicitly by the user, runs
   through the backend, and is recorded in a session journal.

Journal rules:
- Each entry stores, per file, enough to restore the previous state exactly:
  the previous tag in full (including frames the app does not display), the
  previous path, or the previous picture bytes (kept on disk in the app cache
  folder, not in memory).
- A History panel lists applied operations, newest first, with an Undo button
  on the newest one. Operations are undone in reverse order.
- Undo checks that each file is unchanged since the operation. Files that
  changed are skipped and reported.
- Ctrl/Cmd+Z never undoes an applied operation. That only happens from the
  History panel.
- The journal lasts for the session.

### 5.7 Drag and drop

- Use Tauri's native drag-and-drop events to receive dropped files and
  folders, because they provide absolute paths. Leave the window's native
  drag-drop handling enabled.
- Consequence: with native handling on, HTML5 drag-and-drop events inside the
  webview are unreliable, and they have known problems in WebKitGTK. Do not
  use HTML5 drag and drop anywhere in the UI. Column resizing and reordering
  use pointer events.

### 5.8 Table rendering

- Rows have a fixed height. Write the virtualizer by hand: from the scroll
  offset compute the first and last visible index, render only those rows
  plus a small overscan, and position them inside a spacer of full height.
- Column widths live in CSS variables on the table root, so resizing a column
  does not re-render rows.
- Target: smooth scrolling with 10,000+ rows on both platforms. Linux
  (WebKitGTK) is the slower webview, so measure there.

### 5.9 Regex

- `fancy-regex` is the only engine, for both matching and replacing, so
  syntax is the same everywhere in the app. Set a backtracking limit so a bad
  pattern returns an error instead of hanging.
- Replacement syntax is `$1` and `${name}`. The UI shows a short syntax help.
- An invalid pattern is shown inline next to the field. It is never a crash
  or a toast.

### 5.10 Images

- Image bytes never cross IPC as base64 and never sit in frontend state.
- Rust serves images through a custom URI scheme: thumbnails by cover hash,
  full-size covers by track id. Check the Tauri 2 docs for registering a
  custom protocol and for the Content Security Policy entry it needs.
- Thumbnails are generated on first request, cached on disk in the app cache
  folder keyed by cover hash, and never generated during import.

### 5.11 Network

- The app makes network requests only for cover search, and only when the
  user asks for it.
- Every request carries an identifying User-Agent
  (`Attag/<version> (<contact>)`).
- Respect each provider's rate limit and cache responses on disk.

### 5.12 Efficiency

- No polling and no idle timers. The app sits at about 0% CPU when idle.
- No file watching and no background scanning.
- Parallelism in bursts only (rayon during import), then release.
- Minimal animation. No blur or heavy shadow effects.

### 5.13 Platforms

- macOS: Intel (x86_64) and Apple Silicon (aarch64), delivered as one
  universal build. State the minimum macOS version in the README.
- Linux: x86_64, packaged as AppImage, `.deb` and `.rpm` so it installs on
  Debian and Ubuntu, Fedora and openSUSE, and runs on Arch and others through
  the AppImage. Tauri 2 needs the WebKitGTK 4.1 runtime on the system, so list
  the distribution releases that provide it in the README.
- Both targets render with WebKit (WKWebView on macOS, WebKitGTK on Linux).
  Do not rely on Chromium-only CSS or JavaScript features.
- On Linux, test under both X11 and Wayland sessions, including dropping
  files from a file manager.
- Filesystems differ. Default macOS volumes are case-insensitive and treat
  differently normalized Unicode names as the same file. Linux filesystems are
  case-sensitive and byte-exact. Anything that compares file names (duplicate
  detection, rename conflicts) must compare them the way the volume holding
  the file does.
- No code signing or notarization. The app is built and run on the owner's
  own machines.
- Use `std::path` throughout and never build paths by joining strings, so a
  Windows port stays possible later.

## 6. UI baseline

- Clean, modern, compact. Light and dark themes following the system.
- Layout: toolbar on top, table in the centre, one side panel on the right
  (batch edit, Power Rename, cover search, history), status bar at the bottom.
- Status bar: file count, selected count, unsaved edit count, progress.
- Empty state: "Drop files or folders here", plus Open buttons.
- Every destructive or disk-changing action is explicit and confirmed.
- Keyboard: Ctrl/Cmd+O open, +S save, +Z undo edit, +Shift+Z redo edit,
  +F focus filter, +A select all, F2 or Enter edit cell, Esc close panel or
  cancel edit, arrow keys move the row cursor.

## 7. Tests

- A small fixture corpus: one short audio file per supported format, with
  tags, a cover, and at least one frame or item the app does not display.
  Generate them with a script (for example ffmpeg) or commit tiny files.
  Tests copy fixtures to a temporary folder and never modify the originals.
- Rust unit and integration tests are required for all backend logic. Each
  iteration file lists the cases that must be covered.
- Frontend: unit tests for pure logic only (sort, filter, visible-range
  maths, edit history).
- No test makes a live network call.

## 8. Iterations

| # | File | Result |
|---|------|--------|
| 1 | `iteration-1-import-table.md` | Open files, see them in a fast read-only table |
| 2 | `iteration-2-edit-save.md` | Edit tags, save losslessly, undo |
| 3 | `iteration-3-power-rename.md` | Rename files and tag values with preview |
| 4 | `iteration-4-cover-art.md` | Thumbnails, cover search, replace or keep |
| 5 | `iteration-5-polish-release.md` | Filters, settings, accessibility, packaging |

v1 is complete after iteration 5.
