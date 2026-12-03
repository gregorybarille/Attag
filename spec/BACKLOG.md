# Backlog (not in v1)

Do not build any of this during iterations 1 to 5. Each item needs its own
spec before work starts.

## Tagging
- Auto-tagging from MusicBrainz by existing tags, with a per-field diff to
  accept or reject.
- Auto-tagging by audio fingerprint (AcoustID). Needs an AcoustID API key and
  an audio decoder bundled for every platform.
- Fill tags from file names with patterns, beyond a leading track number
  and title (built on 2026-12-03, see ARCHITECTURE.md).
- Repair wrong text encodings (mojibake) and normalize Unicode.
- Lyrics view and edit.
- More fields: composer, comment, compilation flag, BPM, and so on.
- Editing or removing secondary tags (ID3v1, APE), and converting between
  ID3v2 versions.
- ReplayGain and loudness display.

## Renaming
- Patterns that move files into folders (`{artist}/{album}/...`), including
  cross-device moves and cleanup of emptied folders.
- Chained rules (several rules applied in sequence).

## Covers
- Save `cover.jpg` next to the files, extract embedded art to a file.
- Paste a cover from the clipboard.
- Manage pictures other than the front cover.

## Library and views
- Duplicate track detection.
- Detect inconsistent spellings of the same artist or album.
- Detect folders that mix several albums.
- Export and import the table as CSV. Copy selection as text.

## Safety and history
- Automatic backup of original files before writing.
- Journal persisted across restarts.
- Redo of applied operations.
- Option to preserve the file's modified time when writing tags.

## Platform
- Localization (interface in other languages).
- Windows support.
- Linux on ARM64. Flatpak and distribution repositories (AUR and others).
- Code signing, notarization and auto-update.
- Watching opened folders for external changes.
