# Iteration 4: cover art

Read `SPEC.md` first, especially 5.10 (images) and 5.11 (network).
Build only what is listed here.

## Goal

The user sees cover thumbnails, searches for missing art automatically, and
chooses whether to replace or keep art that already exists.

## Scope

### Thumbnails and preview
- Add the `image` crate. Implement the custom URI scheme for images.
- Replace the cover indicator column with a thumbnail. Thumbnails are
  generated on first request, cached on disk by cover hash, with limited
  concurrency so fast scrolling does not flood the backend.
- Clicking a thumbnail opens a larger preview showing dimensions, image
  format and size in bytes.

### Search
- Add `reqwest` and `tokio`. "Find cover" works on the selection.
- Group the selected files by (album artist, or first artist if none) and
  album. One lookup per group, never one per track. Groups with no album tag
  are listed as skipped.
- Providers, in order: MusicBrainz with the Cover Art Archive, then the
  iTunes Search API, then Deezer. None of these needs an API key.
- Before implementing each provider, read its current documentation for its
  rate limit and usage terms, follow them, and record them in
  `ARCHITECTURE.md`. MusicBrainz allows at most one request per second and
  requires an identifying User-Agent.
- Cache provider responses and downloaded images on disk. A repeated search
  for the same album makes no network request.
- Search shows progress per group and can be cancelled. Being offline or a
  provider failing produces a clear message per group, not a crash.
- Each provider can be turned off in Settings.

### Choosing
- For each group, show the candidates (thumbnail, dimensions, source) with
  the first one preselected. The user can pick another or skip the group.
- If any file in the group already has a front cover, show the current cover
  next to the chosen candidate, with their dimensions, and ask: Replace or
  Keep.
- "Apply this choice to all remaining groups" covers both Replace-all and
  Keep-all.
- If nothing in the group has a cover, no question is asked.

### Manual actions
- "Set cover from file" for the selection (PNG or JPEG chosen with the
  dialog).
- "Remove cover" for the selection, with confirmation.

### Embedding
- Settings: maximum dimension (default 1200 px on the longer side) and JPEG
  quality (default 85).
- An image within the limit that is already JPEG or PNG is embedded as is.
  Otherwise it is resized and encoded as JPEG.
- Only the front cover picture is replaced or removed. Other embedded
  pictures are left untouched.
- Writes use the same lossless path and changed-on-disk check as tag saves
  (`SPEC.md` 5.5).
- "Set or remove cover" is an applied operation: journaled with the previous
  picture bytes stored on disk in the cache folder, and undoable from History.

## Out of scope

Saving `cover.jpg` to the album folder, extracting embedded art to a file,
pasting an image from the clipboard, auto-tagging.

## Required tests

- Grouping: files of one album form one group, missing album is skipped,
  album artist takes precedence over artist.
- Provider response parsing against saved JSON fixtures. No live network.
- Rate limiter never exceeds the configured rate.
- Resize and re-encode rules.
- For every fixture format: set a cover, re-read, picture matches; all other
  metadata and other pictures unchanged; undo restores the previous picture
  or its absence.

## Acceptance checks

- Scrolling quickly through 10,000 rows with thumbnails stays smooth, and
  memory use stays bounded. Report idle memory with the list loaded.
- Searching covers for 20 albums makes at most 20 lookups to the first
  provider, visibly respects the rate limit, and a second run makes none.
- A selection mixing files with and without art asks Replace or Keep only for
  groups that already have art.
- No network request happens at any time other than an explicit cover search.
