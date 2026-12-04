# Attag architecture

Describes the code as it is. Rules and decisions that apply to every iteration
live in `spec/SPEC.md`; this file records how they were implemented and any
decision taken along the way.

## Layout

```
src/                    Frontend (Solid 2, TypeScript, Tailwind 4)
  main.tsx              Entry: render(<App/>)
  Tooltip.tsx           The app-wide tooltip that replaces native title tooltips
  App.tsx               Shell: header, filter bar, quick filters, column menu, selection bar, side panels (batch edit,
                        history, log, settings), status bar, shortcuts and their overlay, drag-drop
  RenamePanel.tsx       Power Rename side panel: presets, rule form, live preview, apply
  CoverPanel.tsx        Find cover panel (search, choose, Replace or Keep, apply) and the cover preview
  ui.tsx                Shared button styles and the side panel shell
  Table.tsx             Hand-written virtualized table
  state.ts              App state (signals/memos) and actions; IPC calls
  types.ts              IPC payload types, mirrors src-tauri/src/model.rs by hand
  icons.tsx             A few inlined Lucide icons (no icon package)
  lib/                  Pure logic, unit tested: columns, sort, filter, virtual, selection,
                        edits (pending edits, undo/redo history, input parsing),
                        rename (cleanup pattern, tag results, request numbers), diff,
                        cover (choices to write, Replace/Keep, settings validation),
                        settings (saved settings parsing, presets), filter (text and quick filters)
src-tauri/src/          Backend (Rust, Tauri 2)
  lib.rs                Builder: plugins, state, command list
  commands.rs           Tauri commands and AppState
  import.rs             Import pipeline (scan -> parallel read -> streamed batches)
  save.rs               Save tags, undo and reload: parallel, streamed, journaled
  write.rs              Lossless tag writes and restores with lofty (SPEC 5.5)
  rename.rs             Power Rename: rule evaluation, name conflicts, renames on disk and their undo
  cover.rs              Cover art: shown picture, hash, thumbnails, resize for embedding, set/remove task
  search.rs             Cover search: album groups, rate limiter, HTTP disk cache, MusicBrainz/CAA parsing
  settings.rs           Settings files in the app config folder; window size and position
  log.rs                Append-only log of every tag write and rename
  scan.rs               Folder walk and filtering
  read.rs               Tag and property reading with lofty
  session.rs            TrackId -> path/size/mtime/last-read tags, and the journal of applied operations
  model.rs              IPC payload types (source of truth)
  error.rs              AppError, serialized as { kind, message }
src-tauri/examples/make_fixtures.rs   Writes tags into the fixture corpus
scripts/make-fixtures.sh              Regenerates tests/fixtures (needs ffmpeg)
scripts/build-linux.sh                Builds the Linux packages in Docker (packaging/linux/Dockerfile)
tests/fixtures/                       One tagged file per format + corrupt.mp3
```

## Commands

| Command | Args | Returns | Notes |
|---|---|---|---|
| `import_paths` | `paths: string[]`, `onEvent: Channel<ImportEvent>` | `ImportSummary` | Long task (see below) |
| `save_tags` | `items: { id, edits: FieldEdit[] }[]`, `safe: bool`, `onEvent: Channel<TaskEvent>` | `TaskSummary` | Long task; journals one "Save tags" operation |
| `undo_operation` | `id`, `safe: bool`, `onEvent: Channel<TaskEvent>` | `TaskSummary` | Long task; `Stale` unless `id` is the newest operation; not cancellable |
| `history_list` | — | `OperationInfo[]` | Newest first |
| `reload_tracks` | `ids: number[]` | `FileResult[]` | Long task; re-reads files skipped as `ChangedOnDisk` |
| `cancel_task` | — | — | Sets a flag checked before each walked entry and each file |
| `rename_preview` | `rule: RenameRule`, `ids: number[]`, `edits: SaveItem[]`, `seq: number` | `RenamePreview \| null` | Not a long task (runs beside them, reads only); `null` once a request with a higher `seq` arrived. `rows` holds only rows that change or have a conflict or warning (the counts cover all) |
| `rename_apply` | `rule: RenameRule`, `ids: number[]`, `edits: SaveItem[]`, `expected: { [id]: newName }`, `onEvent: Channel<TaskEvent>` | `TaskSummary` | Long task; recomputes the preview, `Conflicts` if it has an error or a conflict; journals one "Apply rename" operation |
| `cover_info` | `id` | `ImageInfo \| null` | Dimensions, format and byte size of the cover a row shows |
| `cover_search` | `ids`, `maxDim`, `onEvent: Channel<SearchEvent>` | `SearchSummary` | Not a long task (writes nothing); one search at a time (`Busy`); the only command that uses the network |
| `cover_search_cancel` | — | — | Checked between requests |
| `cover_write` | `items: { ids, source: candidate\|file\|remove }[]`, `embed: { max_dim, quality }`, `safe`, `onEvent` | `TaskSummary` | Long task; journals one "Set cover" or "Remove cover" operation |
| `settings_load` | — | `unknown` (JSON or `null`) | `null` when the file is missing or corrupt; `Settings` error when it exists but cannot be read; the frontend validates every value |
| `settings_save` | `settings` (JSON) | — | Atomic write; `Settings` error if the folder cannot be written |
| `clear_tracks` | — | — | Empties the session; also called when the frontend starts, so a webview reload cannot leave Rust holding rows the UI lost |

Long tasks run in `spawn_blocking`, one at a time across import, save, undo
and reload (`Busy` otherwise).

Plugin permissions: `core:default`, `core:window:allow-destroy` (the window
closes itself after the unsaved-edits check), `dialog:allow-open`,
`dialog:allow-message` (confirmation dialogs). No filesystem plugin.

Errors: commands return `AppError { kind, message }` with kind `Busy`,
`Stale`, `Conflicts`, `PreviewOutdated` or `Task`. Per-file failures are `FileError` with kind `ChangedOnDisk`, `Missing`,
`Write` or `Rename`.

## Events (channel)

`ImportEvent` is tagged by `kind`:
- `scanning { found }` every 500 new files found while walking folders.
- `started { total }` after the scan.
- `batch { tracks, errors, done }` every 256 files (and once for scan errors).
- `finished { summary }`, always last. The frontend ends an import on this
  event, not on the command's reply: Tauri fetches channel payloads over 8 KB
  in a second round trip, so the reply can overtake the last batches, while
  channel messages keep their order. If no message at all has come for 3 s
  after the reply (a lost `finished`), the reply's summary is used; every
  message restarts that wait, so a busy webview never ends a task early.

`TaskEvent` (save and undo) has the same shape: `started { total }`,
`batch { results: FileResult[], done }` every 64 files, `finished { summary }`.
A `FileResult` carries the row id and either the file read back after the
write or an error. The frontend applies result batches once per animation
frame (like import batches), or at most every 300 ms while a sort is active,
since each apply re-sorts the list; the end of the task applies the rest. After a save, a saved row drops only the pending
values that were sent, so an edit made meanwhile stays pending.

## Data flow: import

1. The frontend gets paths from the dialog or from Tauri's native drag-drop
   event (`getCurrentWebview().onDragDropEvent`), and calls `import_paths`.
2. `scan::collect` resolves each input to its real path (so `a/../a` and
   `/tmp` vs `/private/tmp` give one row per file; hard links still give one
   row per name), walks it with walkdir (`follow_links(false)`), skips hidden
   entries (an explicitly opened hidden folder is allowed) and unsupported
   extensions, and drops paths already in the session or repeated in the
   input. The session's paths are built from its rows when an import asks
   (no separate set to keep in step, which a chain rename such as a -> b,
   b -> c used to break, adding a duplicate row on the next import). A dropped symlink is not followed and is reported as an error.
3. `import::run` reads chunks of 256 files with rayon. Each file goes through
   `read::read_track`: `Probe::open` + `guess_file_type` (content first,
   extension as fallback), then the primary tag for the format.
4. After each chunk the session lock is taken once to assign ids and record
   path, size and modified time; then a `batch` event is sent.
5. The frontend buffers batches and appends them to the track list at most
   once per animation frame (every 300 ms while a sort is active), so a fast
   import never queues more renders than frames. A file reported as failed again replaces its earlier error entry,
   and a file that later imports removes it.
6. A drop or open during an import is queued and starts when it ends.

## Data flow: save and undo

1. Pending edits are a store keyed by row id (`Pending` in `lib/edits.ts`).
   The frontend sends each edited row's changed fields, nothing else.
2. `save::save` checks each file's size and modified time against the
   session (`ChangedOnDisk` otherwise), then `write::save`:
   - opens the file as its concrete lofty type (`MpegFile`, `FlacFile`, ...)
     with implicit conversions off, so fields nobody edited stay as stored
     (lofty would otherwise turn `TRACKNUMBER=03` into `3`, split
     `DISCNUMBER=1/2`, merge v2.3 dates or drop MP4 `gnre`). For FLAC the
     stored comment count is compared with what lofty read: a tag with items
     it skipped (bad UTF-8, no `=`) is refused rather than saved without them
     (Ogg and Opus are not checked yet). A Vorbis number stored with its
     total (`TRACKNUMBER=3/12`) is split into `TRACKNUMBER` and `TRACKTOTAL`
     only when the number or the total is edited, so the other one survives;
     any other edit keeps `3/12` as written. Strict parsing is not used: it also
     refuses files whose only fault is elsewhere (an odd picture block);
     takes the primary tag out as its concrete type (`Id3v2Tag`,
     `VorbisComments`, `Ilst`), or an empty one of the format's default type;
   - ID3v2: only the frames of the edited fields (TIT2, TPE1, TPE2, TALB,
     TCON, TRCK, TPOS, and TDRC/TYER/TDAT/TIME/TRDA for a date) go through
     split and merge; every other frame keeps its value and text encoding.
     MP4: a genre edit also removes `gnre`;
   - ID3v2 and MP4: `split_tag()` into a generic `Tag` plus a remainder
     holding everything the generic model cannot, edits only the changed keys
     on the generic part (`remove_key` then one item per value, so lists use
     the format's native multi-value form), and `merge_tag()`s it back;
   - Vorbis comments (FLAC, Ogg, Opus): edited directly. lofty's Vorbis merge
     turns ENCODER into the vendor string (dropping the item), renames alias
     keys (TOTALTRACKS to TRACKTOTAL, ORGANIZATION to LABEL) and reorders
     values, so the item list is rebuilt in its original order with only the
     edited keys (and their aliases, such as TOTALTRACKS or ALBUM ARTIST)
     replaced;
   - saves the whole concrete file, so other tags and FLAC picture blocks are
     written back as read. ID3v2.3 tags stay 2.3 (`WriteOptions::use_id3v23`).
3. Safe mode writes to `.attag-tmp-<pid>-<n>` in the same folder (a full copy),
   `fsync`s it and renames it over the original; the temp file is removed on
   failure. In place is the default.
4. Each written file is read back; its size and modified time go into the
   session and the row is replaced. Failed rows keep their pending edits and
   show the error. One journal entry per save holds, per written file, the
   previous primary tag in full (concrete type, unknown frames included)
   minus picture data (APIC frames, the covr atom or Vorbis pictures, removed
   through the concrete type), and the size and time after the write.
   Every write attempt is appended to `writes.log` in the app log folder
   (`<unix ms> save|undo ok|<error kind> <path> [message]`). Paths and
   messages have newlines, carriage returns and tabs replaced, so a line is one write. At
   startup a log over 10 MB is renamed to `writes.log.1` (replacing the
   previous one). A failed undo (of a save, a cover or a rename) of a file no longer in the
   list puts its path in the message, since the frontend has no row to name it by.
5. Undo takes the newest operation, skips files whose size or time changed
   since (`ChangedOnDisk`), and puts the previous tag back with the file's
   current pictures (a save never changes pictures, so the journal does not
   hold image bytes in memory). A file that had no tag before has its tag
   removed (for a FLAC with PICTURE blocks, by saving the file without its
   comment block, since lofty's `remove_from_path` drops the pictures too).
   Rows still in the list are replaced with the restored files. Each entry
   also records the file's size and time just before its write; an older
   entry that matched that state takes the restored file's new size and
   time, so a file saved twice can have both saves undone in turn, while an
   older entry made stale by an outside change stays stale and is skipped.

## Data flow: covers

- **Which picture**: the front cover is the first picture typed
  `CoverFront`; MP4 pictures have no type, so there the first `covr` image
  is the front cover. A row shows its front cover, else its first picture.
  `Track.cover_hash` hashes those bytes at import (std `DefaultHasher`, so a
  toolchain update only refills the cache); `front_cover` says whether a
  front cover exists.
- **Images never cross IPC** (SPEC 5.10). Rust serves them on the `cover:`
  scheme (`register_asynchronous_uri_scheme_protocol`): `thumb/<id>/<hash>`
  (48 px JPEG; `thumb/<id>/<hash>/192` and `/320` for larger rows, the hover zoom and the cover panel; any other size is refused), `full/<id>/<hash>`, `candthumb/<key>` (192 px) and
  `cand/<key>` for downloaded candidates. The frontend builds URLs with
  `convertFileSrc(path, "cover")` (`cover://localhost/...` on macOS,
  `http://cover.localhost/...` on Linux); the CSP's `img-src` allows both.
  The hash in the URL makes every response immutable
  (`Cache-Control: max-age=31536000, immutable`); a `thumb` request whose
  hash no longer matches the file's picture gets a 404, never the new image.
- **Thumbnails** are made on first request and cached in
  `<app cache>/thumbs/<hash>-<size>.jpg`, never at import; at startup a
  background thread deletes thumbnails older than 90 days (made again on
  demand) and download-cache entries past their 30 days. At most 4 image
  requests are decoded at once (a tokio semaphore). The table gives a
  thumbnail it has not shown before its URL only once scrolling has paused
  for 150 ms, so a fast scroll requests nothing; seen thumbnails come from the
  webview cache.
- **Search**: `search::group` groups the selection by (album artist, or first
  artist) and album, in selection order; files with no album are skipped and
  counted. Per group: one MusicBrainz release-group search
  (`releasegroup:"…" AND artist:"…"`, matches with score ≥ 90, at most 3),
  then the Cover Art Archive's JSON for each release group, then its front
  image (the 1200 px thumbnail when the size setting allows, else or if it is
  missing the original). Each candidate is downloaded and measured, and
  offered with its dimensions. A failure (offline, HTTP error) is a message
  on that group; the search goes on.
- **HTTP**: every request carries `Attag/<version> ( https://github.com/gregorybarille/Attag )`.
  Requests are spaced per host by `RateLimiter` (MusicBrainz 1.1 s, other
  hosts 250 ms) and cached in `<app cache>/http/<hash of URL>` with their
  status (200 or 404) for 30 days, so a repeated search makes no request
  (`SearchSummary.requests` counts the real ones; the panel shows it).
  Timeout 20 s; a body over 25 MB is refused as it streams in, with or
  without a length header. A chosen image file is refused over 50 MB before
  it is read. One release whose cover request fails (a timeout, a server
  error) does not drop the covers already found for the album; only an
  album with no cover and a failure reports the failure. Cache files are written atomically and read and
  written on blocking threads. The rate limiters live in the app state, so a
  search started right after another still waits its turn.
- **Decoding**: images over 10,000 px on a side are refused before decoding
  (thumbnails and embedding), so a small file cannot expand into gigabytes.
- **Choosing**: the first candidate of each group is preselected; the user
  can pick another or skip the album. A group whose files already include a
  front cover shows the current cover next to the chosen one, with both
  dimensions, and asks Replace or Keep; "Apply this choice to all remaining
  albums" sets the same answer on every later undecided group. Apply stays
  disabled until each such group has an answer. Keep leaves files that have a
  front cover alone; files of that album without one still get the new cover.
- **Embedding** (`cover::prepare`): a JPEG or PNG whose longer side is within
  the size setting (default 1200 px) is embedded byte for byte; anything
  else is resized to fit (Lanczos3) and encoded as JPEG at the quality
  setting (default 85). Transparency is dropped, not blended.
- **Writing** (`write::set_front`): the concrete tag is edited, like tag
  saves: ID3v2 `APIC` frames typed front cover, Vorbis/Ogg picture blocks,
  FLAC `PICTURE` blocks (a front cover inside the comments is removed too),
  MP4 `covr` with its first image replaced. The new cover takes the old
  one's place in the picture list, so order survives a set and its undo.
  Other pictures, frames and items are untouched. Removing from a file with nothing to remove writes nothing;
  a file without a tag gets one only if it must hold the picture. The
  changed-on-disk check, safe mode, the log (`cover`) and read-back are those
  of saves (`save::run_batches`).
- **Undo**: the replaced pictures are stored whole (FLAC picture layout:
  type, MIME type, description, data) in `<app cache>/undo/<hash>.pic`
  before the file is written (`write::set_front_checked`); if storing fails
  the file is not touched. One copy per distinct picture, so an album's
  shared cover is stored once. The journal entry holds the paths
  (`Change::Cover`). For MP4 the whole picture list
  is stored, because removing the first picture moves the next one into its
  place. Undo puts them back with `write::restore_front` and deletes the
  stored files no remaining operation refers to. Each running instance
  keeps its pictures in `undo/<pid>`; at startup the folders of instances
  that are no longer running are deleted, since the journal does not survive
  a restart.
- **Undo limits** (found in review, left as is): the picture data, type,
  MIME type and description come back exactly, but not always the bytes
  around them. With several front covers, the extra ones return at the end
  of the list. FLAC/Vorbis picture headers (width, height, colour depth)
  are recomputed from the image, so a tagger's zeros become real values.
  MP4's `covr` atom moves to the end of `ilst`.

## Data flow: Power Rename

1. The panel builds a `RenameRule` (target, mode, find, replace, options) and
   the scope: the selected rows in the view, or every row in the view. On
   each change it waits 150 ms, then calls `rename_preview` with a request
   number that keeps growing across webview reloads (`nextSeq`). Rust keeps
   the highest number seen; an older request stops between rows and returns
   `null`, and the panel ignores any reply that is not its newest request.
2. `rename::compute` is the only evaluator. It compiles the rule once
   (fancy-regex, backtrack limit 100,000 steps per value; literal text is
   escaped; an empty find changes nothing), applies it to each row in
   parallel (to the stem for file names, the extension is kept), then trim,
   collapse spaces and one case transform. Pattern mode fills tokens from
   the tags Rust holds (`FileRecord::track`, the last read), sanitizing `/`,
   NUL and `:` to `_`; a missing tag is a per-row conflict. A pattern or
   regex error, including a runtime backtrack overflow, is a `RuleError`
   for the form field, never a per-row result. Every rule runs once, on
   the composed (NFC) value with its find and replace text composed too, so
   typed accents match names stored decomposed (NFD) and a precomposed
   letter is one character (a mark with no precomposed form stays
   separate). A changed result is written composed. The preview diff compares composed text too. A result that differs from the old value
   only in Unicode form counts as unchanged and keeps the original bytes.
   Title Case keeps combining accents inside their word. A file name that is
   not UTF-8 is left alone with a warning.
3. For file names it then numbers duplicates if asked (" (2)", " (3)", ...,
   skipping names taken in the batch or on disk), and checks each changed
   name: empty, `.` or `..`; `/` or NUL; over 255 bytes; the same name as
   another file of the batch in its folder; an existing file outside the
   batch. Names are compared the way each folder's volume does
   (`name_key`): on macOS `pathconf(_PC_CASE_SENSITIVE)`, and a
   case-insensitive volume compares lowercased NFD (final sigma folded to
   σ); Linux compares bytes. The duplicate fix remembers the next suffix per
   wanted name, so it stays linear, and stops when superseded.
   Warnings (hidden, `:` on macOS, characters exFAT/FAT/Windows reject or a
   trailing dot or space, the last one switchable in Settings) never block.
4. Apply on file names calls `rename_apply` with the rule, the ids and the
   new names the preview showed. Rust runs `compute` again from the rule and
   the ids and refuses (`Conflicts`) on any conflict, or if its names differ
   from the ones shown (`PreviewOutdated`, for example a duplicate fix that
   would now pick another suffix); the shown names are only compared, never
   used. The
   panel requests a fresh preview after every Apply. `rename_all` renames
   with an exclusive rename (`renamex_np(RENAME_EXCL)` on macOS,
   `renameat2(RENAME_NOREPLACE)` on Linux, check-then-rename where the
   filesystem has neither), so an existing file is never replaced. A target
   that is another move's source (swap, chain) or the file itself under
   another case goes through a hidden temporary name in the same folder
   (`.attag-rename-<pid>-<n>`). Before any second step, moves whose target
   is still held by a file that could not move are sent back, repeated
   until settled, so a cycle with one stuck file leaves every file at its
   own name; a failed second step also moves the file back. Every rename on
   disk, temporary steps included, is logged as it happens. Failures are
   `FileError` kind `Rename`; a later successful rename clears them. Each file gets a result; rows
   keep their ids and take the new path. The journal entry per file is
   `Change::Renamed { from }` with the size and time after the rename.
5. Undo of a rename checks each file is unchanged and runs the reverse moves
   through the same `rename_all`. Older journal entries for a moved-back file
   that match its state when the rename ran take its current size and time,
   so save, rename, save can be undone all the way. `OperationInfo.kind` tells the
   frontend a rename from a save: undoing a rename re-reads no tags, so it
   leaves the rows' other errors (such as changed on disk) in place. Rename lines go to `writes.log` too.
6. The preview shows in the table, not in a list in the panel: the panel
   turns its newest preview into a `RenameView` (`renameView` in
   `lib/rename.ts`: the target's column and a cell per row in scope) and puts
   it in app state while it is open. That column's changed cells show the
   removed text struck through in red and the added text in green; a
   conflict gives the cell a red background, a warning a yellow underline,
   and the message is the cell's tooltip. When the target or the panel
   opens, the table scrolls sideways to bring that column into view (the
   column order is not changed); if the column is hidden the panel offers to
   show it. The panel lists the rows with conflicts (message and old value,
   first 50), so rows that block Apply can be found in a long list. Removed
   and added text carry screen-reader labels and no tinted background, so
   they keep 4.5:1 contrast on selected rows. "Track number from title"
   sets the track number of each row in scope from the number its title
   starts with; "Track number and title from file name" sets the track number from
   the number the file name starts with and the title from the rest
   (`splitTrack`: `01 - Intro` → 1, "Intro"; `[#29 - A] B` → 29, "[A] B"). A
   number with no separator after it counts only when zero-padded or after
   `#`, so "99 Luftballons" is left alone; disc-track forms (`1-01`, `1.01`),
   years and `1st` are skipped. Both work on the rows in scope and add unsaved edits in
   one undo step (`editRows`).
7. Apply on a tag field fetches a fresh preview (Rust again), parses each new
   text with the cell editor's `parseValue` (rows it rejects, such as a
   non-number for Track, are conflicts), and sets the values as pending
   edits in one undo step. They reach disk on Save.

## Settings

- **Files** (app config folder, `~/Library/Application Support/local.attag.app`
  on macOS, `~/.config/local.attag.app` on Linux): `settings.json` belongs to
  the frontend, `window.json` to Rust. Two files, so neither side can
  overwrite the other's keys.
- **settings.json** holds theme, row height (22 to 96 px; an old `density` maps to 26 or 32), visible columns in order, widths,
  sort, last dialog folder, safe mode, cover size and quality, the
  portable-names warning, cleanup phrases and Power Rename presets. Rust
  stores and returns it without reading it. `parseSettings` (`lib/settings.ts`)
  checks each value on its own and replaces an invalid one with its default,
  so a corrupt, old or hand-edited file never stops the app and shows no
  error. The track list and the journal are not kept.
- **Saving**: an effect serializes the settings and saves 300 ms after the
  last change (a column drag saves once, on release); a change back to what
  is on disk cancels the pending save. Loading saves nothing. Nothing is
  saved until the saved settings have been applied, so defaults never
  overwrite them. If the file exists but cannot be read (permissions, I/O
  error), the app uses defaults, says so in the status bar, and saves nothing
  that session, so the file is never replaced. A change made less than 300 ms before quitting is lost.
- **Window**: Rust saves size and position (logical pixels) when the window
  is asked to close and when the app quits (`RunEvent::ExitRequested` and
  `RunEvent::Exit`), and restores them in `setup` before showing the
  window (it starts hidden, so it does not jump). `settings::fit` keeps a
  saved position only if it is still on a screen (else the window is
  centred), no bigger than that screen, moved up if it would run off the
  bottom. A maximized window keeps the
  size it had before, and opens maximized. macOS full screen is saved as a
  plain window of that size. The theme is applied once the frontend has
  loaded the settings, so a forced theme can show the system theme for a
  moment at launch.
- **Last folder**: the folder holding the first picked file or folder; Open
  files, Open folder and Set cover from file open there.

## Log

`runTask` adds an entry for every streamed task (import, save, undo,
rename, cover write) when it ends, with the summary line and each failed
file (path and readable message). The log panel lists them newest first;
"Copy details" copies one entry as text (clipboard API, falling back to a
hidden text area). It keeps the newest 200 entries and shows the first 100
failures of an entry until asked for all. The status bar's error count
counts the failures in the log and opens it. Import errors no longer have a
panel of their own; clearing the log clears the count. A file that fails in
two imports is listed in both entries.

## Frontend state

`createAppState()` (in `state.ts`) is created once in `App` and shared through
`AppContext`. Tracks are one signal holding an array; `view` is a memo:
`filterRows(sorted, query, visibleColumns) ∩ quickFilter`, where `sorted` is
a memo of `sortRows(tracks, sort)`: the sort is stable, so the result is the
same as filtering first, and a filter keystroke does not re-sort (43 ms by
title at 50,000 rows); the cost is that a sort sorts every row even while a
narrow filter shows few.
Quick filters (Missing cover/title/artist/album/track number; the cover is one of the Missing choices since 2026-12-03, at the owner's request)
combine with the text filter by AND; several missing fields
match a row missing any of them. Like the text filter they use the values on
disk.
`selectedInView` is the selected ids that the current view shows; the status
bar count, the selection bar and its actions use it, so hidden rows are never
acted on.

Pending edits are a store (`pending[id][field]`), so a cell edit updates only
that cell and its row marker. The undo history is a list of steps, each a list
of `{ id, field, before, after }`; a batch edit over many rows and fields is one
step. Saving a row drops it from every step, since its old values are no longer
pending. Sorting and filtering use the values on disk, so an edit never moves
rows; the new value sorts after it is saved.

While a save or undo runs, editing, undo, redo, revert and remove are
disabled: those tasks replace rows and clear pending edits as results arrive.
During an import, editing goes on (an import only adds rows); clear waits. A cell editor left with its text unchanged commits nothing (no
trimming or list re-splitting of stored values).

`runTask` in `state.ts` runs every streaming command: busy flag, progress,
summary message, and a queue for files dropped during a task. Clearing the
list or removing rows with unsaved edits asks first, and so does closing the
window (`onCloseRequested`): first an open cell editor is committed (blur),
then it asks if files are being written (quitting can leave one
half-written) or edits are unsaved. **Quit (Cmd+Q)** is Attag's own menu item (macOS
only; as with Tauri's default, Linux windows get no menu bar, whose Undo item
would take Ctrl+Z from the app), in place of Tauri's default one: the standard item makes macOS terminate the
app with no close request, so the question was skipped. Attag's item closes
the window, which asks first; the app quits when the window is gone.

## Table

- Fixed row height, set by the Settings slider (22 to 96 px, default 26). The cover thumbnail is the row height minus 6 px, served at the smallest size sharp at 2x (48 px at the default height, else 192 or 320 px), and the cover column widens to fit it; hovering a thumbnail for 150 ms zooms it to about 160 px (CSS `scale`; the 320 px picture is requested only while hovered and covers the small one once loaded), and the row whose thumbnail is hovered rises above the other rows (not above the sticky header) so the zoom is not covered. The zoom grows downward near the header and upward near the bottom edge, so the scroll area does not clip it. `visibleRange()` computes `[start, end)` from
  `scrollTop` and the viewport height (from a ResizeObserver), plus 8 rows of
  overscan. Rows are absolutely positioned with `translateY` inside a spacer
  of full height.
- Rows render with `<For keyed={(t) => t.id}>`: an open cell editor stays
  with its row while rows scroll or re-sort (with `keyed={false}` it moved to
  another row's slot and lost the typed text). Rows that scroll out are
  re-created (about 40 rows on screen; the scroll cost was not measured).
- Column widths are CSS variables (`--w-<id>`) on the table root, set with
  `style.setProperty` during a pointer-event drag, so resizing never
  re-renders rows; the width is stored once the drag ends. No HTML5 drag and
  drop anywhere (SPEC 5.7).
- The header row follows the row height, within 28 to 40 px.
- Auto-fit: double-clicking a header's edge (or Alt+Enter on a focused
  header) sets the width to the widest value among all rows in the view,
  unsaved edits included, or the header label if wider. Text is measured
  with a canvas in the cells' font (each distinct value once), not from the
  DOM, since only the visible rows are rendered.
- Column order: pressing a header and moving 4 px starts a drag (pointer
  capture); a line shows where the column lands and release moves it. A
  press without movement sorts. The Columns menu lists shown columns in
  order with move buttons, hidden ones below, and "Reset columns" (default
  set, order and widths). The last shown column cannot be hidden.
- Keyboard: headers are focusable; Enter or Space sorts, Alt+←/→ resizes by
  16 px, Alt+Shift+←/→ moves the column (focus follows it). On the grid,
  Space adds or removes the cursor row from the selection, Home and End jump,
  Shift+Enter opens the cursor row's cover (a dialog that takes focus, keeps
  Tab on its close button and gives focus back on close). Thumbnails are out of the Tab
  order. `?` or Cmd/Ctrl+/ shows the shortcut overlay, which takes focus and
  gives it back on close; while it is open Tab stays on its close button and
  global shortcuts are ignored. A mouse click on a header leaves the focus on
  the grid, so the arrow keys keep moving the cursor.
- Sort: `Intl.Collator(undefined, { numeric: true, sensitivity: "base" })`
  for text, numeric for numbers, empty values last in both directions, stable.
- Filter: case-insensitive substring over visible text columns, debounced
  150 ms.
- Grid semantics: `role=grid` with `aria-rowcount`, rows carry
  `aria-rowindex` and `aria-selected`.
- Editing: F2 or Enter edits the active cell of the cursor row, double-click
  edits a cell. Enter commits, Esc cancels, Tab and Shift+Tab commit and move
  across editable columns, wrapping rows. Invalid text shows a message under
  the cell and cannot be committed; clicking away keeps valid text and drops
  invalid text. Editable columns name their field (`Column.field`); Year
  edits the full date. An editor whose row scrolls out of view (and so is
  removed) commits its text the same way, unless its row is gone (cleared
  or removed), where there is nothing to edit.
- Each row starts with a status dot and a tick box (a fixed lead cell, not a
  column in the Columns menu). Dot: faint grey as opened, blue while a cell
  of the row is being edited, orange with unsaved edits, green once written
  this session (`writes`: each successful save, rename or cover write adds
  one, an undo takes one back), red when the last write failed (its error is
  the row's tooltip). A tick adds or removes the row from the selection
  (Shift extends a range); the header box selects every row in view, shows a
  dash when only some are, and clears the selection when all are. An edited
  cell keeps its warning background; the cursor row keeps its blue bar.

## Decisions

- **IPC types**: one hand-written `src/types.ts` mirrors `src-tauri/src/model.rs`
  (SPEC 5.2 allows either this or generation; this needs no extra dependency).
- **Scaffolding**: the project was set up by hand with Solid 2.0.4,
  `@solidjs/vite-plugin` 3 and Vite 8, then `tauri init` added `src-tauri`.
  create-tauri-app was not used because its Solid template may install 1.x.
- **Bundle identifier**: `local.attag.app`.
- **Primary tag only** (SPEC 5.4): a file whose only tag is a secondary type
  (for example an MP3 with only ID3v1, or a WAV with only RIFF INFO) shows
  empty fields; the extra tag types appear in the "Other tags" column (for
  example `ID3v1`), whose tooltip says Attag edits only the main tag.
- **Date** comes from `RecordingDate`, falling back to `Year`.
- **Cover providers**: only MusicBrainz with the Cover Art Archive. The
  spec named iTunes Search and Deezer as fallbacks; their terms (read
  2026-12-03) conflict with embedding and caching covers (Apple: artwork only
  to promote store content, beside a store badge; Deezer: no local copy, an
  approved developer account), so the owner decided on 2026-12-03 to remove
  both. With one provider there is no per-provider on/off setting.
- **Provider terms** (read 2026-12-03): MusicBrainz allows at most one call
  per second per client, requires an identifying User-Agent, and is free for
  non-commercial use (musicbrainz.org/doc/MusicBrainz_API and
  /Rate_Limiting); the app waits 1.1 s between calls. The Cover Art Archive
  states no rate limit (musicbrainz.org/doc/Cover_Art_Archive/API); the app
  waits 250 ms per host. Neither states caching rules; responses are cached
  30 days.
- **Dependencies for iteration 4**, named in the spec: `image` 0.25 (default
  features off; jpeg, png, gif, webp, bmp), `reqwest` 0.13 (default features
  off, `rustls`), `tokio` 1 (`sync`, `time`, `rt`).
- **Errors** from the folder walk (for example permission denied) go to the
  same error list as parse failures.
- **Frontend tests** use Vitest in the node environment: the pure logic in
  `src/lib`, and `state.test.ts` for the import and editing flows with
  mocked IPC. In test mode `vite.config.ts` aliases `solid-js` to its browser
  build, because Node resolves it to the server build, where signals and
  stores do not react.
- **Track and disc totals**: ID3v2 (`TRCK`, `TPOS`) and MP4 (`trkn`, `disk`)
  store the number and the total in one frame. A total without a number is
  written by lofty as `0/total` and reads back as number 0, so for MP3, WAV and
  AIFF a total cannot stand alone. **Decision (owner, 2026-12-04):** clearing
  the number clears the total too, as a visible pending edit (one undo step),
  and the cell editor and batch panel say so under the field; a total set on
  a file with no number is refused under the field (`checkTotals` in
  `lib/edits.ts`), and Rust refuses it too (`WriteError::TotalWithoutNumber`)
  rather than write `0/total`. MP4 reads `0` back as no number and keeps the
  total; FLAC and Ogg store it separately. A number typed as 0 is a number:
  `0/12` stays possible on purpose.
- **ID3v2 frame order** after a write is not stable between two identical
  writes (lofty); the order has no meaning in ID3v2. Tests compare tags as
  frame lists sorted by key (stable, so the order of values within one key
  is still checked), not bytes.
- **Dependencies for iteration 3** (asked 2026-12-03, approved by the
  owner): `icu_normalizer` 2.4 (default features off, `compiled_data` only)
  for Unicode normalization in name comparison, and `libc` 0.2 for
  `pathconf(_PC_CASE_SENSITIVE)`, `renamex_np` and `renameat2`. Both were
  already in the tree through Tauri. `fancy-regex` 0.20 is named in the spec.
- **Power Rename reads the values the table shows (owner's decision,
  2026-12-03, replacing "reads the values on disk").** The panel sends the
  unsaved edits of the rows in scope with each preview and Apply
  (`edits: SaveItem[]`); Rust applies them to its copy of each row's tags
  before the rule runs (`Track::apply_edit`), so a rule on an edited title,
  or a pattern using it, starts from the edited value. A change to those
  edits requests a new preview.
- **Rules see composed Unicode.** A changed name is written composed
  (NFC); an unchanged one keeps its bytes. So a rule cannot strip accents
  with `\p{M}` (in composed text there are no separate marks). Unicode
  normalization and accent folding are out of scope (BACKLOG); an earlier
  attempt to also match decomposed bytes split accents from their letters.
- **Keep match** keeps the first match; a value without a match is left
  unchanged. **Remove match** takes literal text unless "Regex" is ticked.
- **Volume model**: a folder is either case-insensitive and
  normalization-insensitive (macOS default) or neither (case-sensitive macOS
  volumes, and every Linux folder, as SPEC 5.13 states).
- **Cleanup phrases, the portable-names setting and safe mode** are saved
  with the other settings (iteration 5).
- **Contrast**: primary is `210 83% 42%` in light mode and `210 83% 65%`
  with dark text on primary buttons in dark mode, so every text pair meets
  WCAG AA (4.5:1) in both themes; the ssix values gave 3.3 to 4.0 for white
  on primary.
- **Theme**: "Follow the system", Light or Dark; a choice sets
  `data-theme` on `<html>`, which overrides the media query.
- **Presets** save the rule without the portable-names warning (a setting).
  Saving under an existing name replaces that preset; the form says so.
- **Rename preview in the table (owner's decision, 2026-12-03, changing
  iteration 3 "Preview list")**: changes show in the table cells instead of
  an old-over-new list under the rule form; the "Changed only" option went
  with the list.
- **Toolbar (owner's decisions, 2026-12-03)**: by scope. The top bar holds
  library actions: Open folder, Open files, a ⋯ menu (Clear list, Log,
  History), Settings and Help (keyboard shortcuts). The table bar holds a
  fixed-width filter, Missing, Columns, Power Rename (it works on all rows
  when none is selected), undo, redo and Save, the bar's one primary button.
  Actions on the selection (Edit tags, Cover, Revert, Save selected, Clear
  selection) are in a bar that floats over the bottom of the table while any
  row is selected, with the count; floating, so selecting a row (a plain
  click does) never shifts the table, and the table gets room under its
  last row while it shows. Emptying the selection closes the batch panel;
  a filter that only hides the selected rows does not. A tick adds or
  removes its row, Shift-tick adds the range from the last one. Buttons follow one rule: icon and text for every app action,
  icon only for well-known symbols (undo, redo, ⋯, Settings, Help, close).
  "Remove from list" (iteration 1) and the "Has unsaved edits" quick filter
  (iteration 5) were removed; the `remove_tracks` command went with them.
- **Batch edit panel**: opens by itself when two or more rows are selected
  and no other panel is open (iteration 2). "Edit tags" in the selection bar
  also opens it for one row or in place of another panel; that panel has a
  close button.
- **Track and title from file names (owner's decision, 2026-12-03, taking
  part of a backlog item)**: only a leading track number and the rest as
  the title; other patterns stay in the backlog.
- **Power Rename opens on Title** (owner's decision, 2026-12-03): the
  preview then shows in the Title cells; File name stays in the menu.
- **Row height slider (owner's decision, 2026-12-03, changing iteration 5
  "density")**: a continuous row height replaces Compact/Comfortable, so
  thumbnails can be made larger.
- **Undo is not cancellable**: an operation half undone could not be undone
  again, and a restore is as fast as a save.
- **Session generation**: `clear` bumps a counter; an import started before
  a clear stops adding rows (a webview reload clears the session while an
  import from the old page may still run).
- **Tooltips** (`Tooltip.tsx`): one tooltip for the whole app replaces the
  native `title` tooltip, which takes about a second in WebKit and cannot be
  tuned. Code writes a `data-tip` attribute instead of `title`, so Solid
  adds and removes it like any attribute; while a tip shows, its element
  points at it with `aria-describedby`. It shows after 300 ms, at once
  within 500 ms of the previous one hiding (scanning a row of icons) and
  when the element itself gets keyboard focus, and hides on leave, press,
  click, Escape and scroll.
- **Disabled buttons keep their tooltip**: they are not `pointer-events:
  none`, so hovering a greyed-out icon still says what it does (the Edit
  button also says to select rows first); they only do not highlight.
- **UI**: flat slate theme modelled on the owner's ssix app (monospace UI
  font, blue primary, 1 px borders), light and dark following the system.
  Theme tokens are HSL variables in `src/index.css`.

## Packaging

- **Dev builds** are optimized (`[profile.dev]` in `src-tauri/Cargo.toml`):
  dependencies at level 3, Attag at level 1, because the image crate's
  generic decode and resize code compiles into Attag. A cover thumbnail
  takes 8 ms instead of 242 ms (M2 Max); an Attag rebuild about 2 s. Step
  debugging shows fewer variables.

- **macOS**: `npm run tauri build -- --target aarch64-apple-darwin` gives
  an Apple Silicon `.app` and `.dmg`; `bundle.macOS.minimumSystemVersion` is
  11.0 (Tailwind 4 needs Safari 16.4's WebKit, available from Big Sur, the
  first macOS for Apple Silicon). Not signed or notarized.
- **Targets (owner's decision, 2026-12-03, changing SPEC 5.13)**: Apple
  Silicon only, Intel Macs dropped; Linux targets the latest release of each
  distribution. The Linux build runs on Ubuntu 24.04 (glibc 2.39), chosen
  over 26.04 LTS (glibc 2.43) so the binary also runs on Debian 13 (2.41)
  and openSUSE Leap 16.0 (2.40).
- **Linux**: `scripts/build-linux.sh` builds in Docker on Ubuntu 24.04
  (`packaging/linux/Dockerfile`), so the binary needs glibc 2.39 or later. `.deb` and
  `.rpm` depend on the system WebKitGTK 4.1; the AppImage bundles it. Under
  emulation (Docker on Apple Silicon) Tauri's AppImage step cannot start the
  linuxdeploy tools, which are AppImages, so `packaging/linux/appimage.sh`
  extracts them and runs linuxdeploy on the AppDir Tauri prepared.
- **Icon**: `src-tauri/icons/app-icon.svg` is the source (a tag with a
  music note, flat, in the colours of the ssix icon, on Apple's grid: an
  824 px rounded square on a 1024 px canvas). `npx tauri icon
  src-tauri/icons/app-icon.svg` regenerates the PNG, `.icns` and `.ico`
  files; its Android and iOS sets are not kept.
- The bundle identifier `local.attag.app` makes Tauri warn that it ends in
  `.app`; it was the owner's choice and is kept.

## Testing

- `cargo test` copies fixtures into a fresh temp dir per test; fixtures are
  never written. `tests/import.rs` has an ignored benchmark:
  `ATTAG_BENCH_DIR=<folder> cargo test --release --test import -- --ignored --nocapture`.
- `tests/write.rs` checks every fixture format: editing the title leaves every
  other frame, item and picture (bytes included) identical, in both write
  modes; lists round-trip; a file without a tag gets the default type; restore
  is exact. `tests/save.rs` covers the batch (changed and read-only files do
  not stop it), safe mode equivalence, undo, cancel and reload, plus an
  ignored benchmark: `cargo test --release --test save -- --ignored --nocapture`.
- `tests/rename.rs` covers every mode, post-processing, pattern tokens,
  backtracking, each conflict and warning, the duplicate fix, name
  comparison on both volume kinds, and renames in a temp dir (plain, swap,
  chain, case-only, a target appearing after the preview, undo, a changed
  file skipped on undo, rename then save then both undone), plus an ignored
  benchmark: `cargo test --release --test rename -- --ignored --nocapture`.
- `tests/cover.rs`: grouping, MusicBrainz and Cover Art Archive parsing
  against saved JSON in `src-tauri/tests/data`, the rate limiter (calls at
  least the interval apart), resize and re-encode rules, thumbnails, a whole
  search served from the seeded cache with zero requests, and for every
  fixture format (a back cover added to the copy): set a cover from a file,
  front cover equals the new image, other pictures and all other metadata
  unchanged, undo exact; remove, set, undo to no cover, undo the removal;
  both write modes. No test touches the network.
- `tests/settings.rs`: settings round-trip; missing, corrupt and non-text
  files give `null`; window state round-trip and rejection of nonsense; the
  on-screen check for a restored position.
- `npm test` runs `src/lib/*.test.ts` and `src/state.test.ts`, including
  settings parsing (every invalid value falls back on its own), presets,
  quick filter predicates, and a save-restart-restore cycle through the app
  state with mocked IPC.
- Component tests (`src/*.test.tsx`, first line `// @vitest-environment
  happy-dom`) render the whole `<App>` into happy-dom with the Tauri modules
  mocked (`vi.mock`), load tracks through the real Open files button and
  drive the UI with DOM events: the rename preview in the Title cells, unsaved
  edits sent with previews (and none re-requested for edits outside the
  scope), the file-name quick fill, the batch panel and the Other tags
  indicator. In test mode `vite.config.ts` points `solid-js` and
  `@solidjs/web` at their browser builds. Two things to know when writing
  one: Solid 2 applies an update only after a flush, so wait (`settle()`)
  between events the browser would deliver separately (a click then a
  Shift-click, typing then Enter); and the file patches happy-dom 21's
  `textContent` setter, which drops the number 0. happy-dom does no layout,
  so hover zoom, layering and contrast are not covered.
