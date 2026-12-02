# Attag architecture

Describes the code as it is. Rules and decisions that apply to every iteration
live in `spec/SPEC.md`; this file records how they were implemented and any
decision taken along the way.

## Layout

```
src/                    Frontend (Solid 2, TypeScript, Tailwind 4)
  main.tsx              Entry: render(<App/>)
  App.tsx               Shell: header, filter bar, side panel, status bar, shortcuts, drag-drop
  Table.tsx             Hand-written virtualized table
  state.ts              App state (signals/memos) and actions; IPC calls
  types.ts              IPC payload types, mirrors src-tauri/src/model.rs by hand
  icons.tsx             A few inlined Lucide icons (no icon package)
  lib/                  Pure logic, unit tested: columns, sort, filter, virtual, selection
src-tauri/src/          Backend (Rust, Tauri 2)
  lib.rs                Builder: plugins, state, command list
  commands.rs           Tauri commands and AppState
  import.rs             Import pipeline (scan -> parallel read -> streamed batches)
  scan.rs               Folder walk and filtering
  read.rs               Tag and property reading with lofty
  session.rs            TrackId -> path/size/mtime map
  model.rs              IPC payload types (source of truth)
  error.rs              AppError, serialized as { kind, message }
src-tauri/examples/make_fixtures.rs   Writes tags into the fixture corpus
scripts/make-fixtures.sh              Regenerates tests/fixtures (needs ffmpeg)
tests/fixtures/                       One tagged file per format + corrupt.mp3
```

## Commands

| Command | Args | Returns | Notes |
|---|---|---|---|
| `import_paths` | `paths: string[]`, `onEvent: Channel<ImportEvent>` | `ImportSummary` | Runs in `spawn_blocking`; one import at a time (`Busy` otherwise) |
| `cancel_import` | — | — | Sets a flag checked before each walked entry and each file |
| `remove_tracks` | `ids: number[]` | — | Forgets ids in the session; never touches files |
| `clear_tracks` | — | — | Empties the session; also called when the frontend starts, so a webview reload cannot leave Rust holding rows the UI lost |

Plugin permissions: `core:default`, `dialog:allow-open`. No filesystem plugin.

## Events (channel)

`ImportEvent` is tagged by `kind`:
- `scanning { found }` every 500 new files found while walking folders.
- `started { total }` after the scan.
- `batch { tracks, errors, done }` every 256 files (and once for scan errors).
- `finished { summary }`, always last. The frontend ends an import on this
  event, not on the command's reply: Tauri fetches channel payloads over 8 KB
  in a second round trip, so the reply can overtake the last batches, while
  channel messages keep their order.

## Data flow: import

1. The frontend gets paths from the dialog or from Tauri's native drag-drop
   event (`getCurrentWebview().onDragDropEvent`), and calls `import_paths`.
2. `scan::collect` walks inputs with walkdir (`follow_links(false)`,
   `follow_root_links(false)`), skips hidden entries (an explicitly opened
   hidden folder is allowed) and unsupported extensions, and drops paths
   already in the session or repeated in the input.
3. `import::run` reads chunks of 256 files with rayon. Each file goes through
   `read::read_track`: `Probe::open` + `guess_file_type` (content first,
   extension as fallback), then the primary tag for the format.
4. After each chunk the session lock is taken once to assign ids and record
   path, size and modified time; then a `batch` event is sent.
5. The frontend buffers batches and appends them to the track list at most
   once per animation frame, so a fast import never queues more renders than
   frames. A file reported as failed again replaces its earlier error entry,
   and a file that later imports removes it.
6. A drop or open during an import is queued and starts when it ends.

## Frontend state

`createAppState()` (in `state.ts`) is created once in `App` and shared through
`AppContext`. Tracks are one signal holding an array; `view` is a memo:
`sortRows(filterRows(tracks, query, visibleColumns), sort)`.
`selectedInView` is the selected ids that the current view shows; the status
bar count and "Remove from list" use it, so hidden rows are never acted on.

## Table

- Fixed row height (26 px). `visibleRange()` computes `[start, end)` from
  `scrollTop` and the viewport height (from a ResizeObserver), plus 8 rows of
  overscan. Rows are absolutely positioned with `translateY` inside a spacer
  of full height.
- Rows render with `<For keyed={false}>`, so scrolling reuses DOM nodes and
  only updates their text.
- Column widths are CSS variables (`--w-<id>`) on the table root, set with
  `style.setProperty` during a pointer-event drag, so resizing never
  re-renders rows. No HTML5 drag and drop anywhere (SPEC 5.7).
- Sort: `Intl.Collator(undefined, { numeric: true, sensitivity: "base" })`
  for text, numeric for numbers, empty values last in both directions, stable.
- Filter: case-insensitive substring over visible text columns, debounced
  150 ms.
- Grid semantics: `role=grid` with `aria-rowcount`, rows carry
  `aria-rowindex` and `aria-selected`.

## Decisions

- **IPC types**: one hand-written `src/types.ts` mirrors `src-tauri/src/model.rs`
  (SPEC 5.2 allows either this or generation; this needs no extra dependency).
- **Scaffolding**: the project was set up by hand with Solid 2.0.4,
  `@solidjs/vite-plugin` 3 and Vite 8, then `tauri init` added `src-tauri`.
  create-tauri-app was not used because its Solid template may install 1.x.
- **Bundle identifier**: `local.attag.app`.
- **Primary tag only** (SPEC 5.4): a file whose only tag is a secondary type
  (for example an MP3 with only ID3v1, or a WAV with only RIFF INFO) shows
  empty fields; the extra tag types appear in the Tags indicator.
- **Date** comes from `RecordingDate`, falling back to `Year`.
- **Cover hash** (SPEC 5.3) is not computed yet; it is only needed for the
  thumbnail cache in iteration 4.
- **Errors** from the folder walk (for example permission denied) go to the
  same error list as parse failures.
- **Frontend tests** use Vitest (pure logic only, node environment).
- **UI**: flat slate theme modelled on the owner's ssix app (monospace UI
  font, blue primary, 1 px borders), light and dark following the system.
  Theme tokens are HSL variables in `src/index.css`.

## Testing

- `cargo test` copies fixtures into a fresh temp dir per test; fixtures are
  never written. `tests/import.rs` has an ignored benchmark:
  `ATTAG_BENCH_DIR=<folder> cargo test --release --test import -- --ignored --nocapture`.
- `npm test` runs the pure-logic tests in `src/lib/*.test.ts`.
