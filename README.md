# Attag

A personal desktop app for batch-editing audio tags and file names.
macOS (universal) and Linux x86_64. Tauri 2, Rust, Solid 2.

Current state: iteration 4. Open files and folders and see their tags in a
fast, sortable, filterable table. Edit tags in the table or for many files at
once, save them without losing other metadata, and undo a save from History.
Rename files or change a tag in bulk with text, regex or tag-pattern rules
(Power Rename), with a live preview and conflict checks; undo a rename from
History. See cover thumbnails, find covers for whole albums on MusicBrainz and
the Cover Art Archive, set a cover from a file or remove it, and undo it.

## Formats

MP3, FLAC, M4A/M4B, OGG Vorbis, Opus, WAV, AIFF.

## Develop

Requirements: Rust stable, Node.js 22.12 or later. On Linux, the Tauri 2
system packages (WebKitGTK 4.1 and friends, see the Tauri prerequisites).

```sh
npm install
npm run tauri dev
```

Checks:

```sh
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run typecheck
npm test
scripts/check-solid2.sh
```

Fixtures: `scripts/make-fixtures.sh` regenerates `tests/fixtures/` (needs ffmpeg).

## Minimum webview

Tailwind CSS 4 needs Safari 16.4 features. On macOS this means macOS 13.3 or
later (or an older macOS with Safari 16.4+ installed, which updates the system
WebKit). On Linux, WebKitGTK 2.40 or later.

Build and installation instructions per platform arrive in iteration 5.
