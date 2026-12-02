# Iteration 3: Power Rename

Read `SPEC.md` first, especially 5.6 (applied operations) and 5.9 (regex).
Build only what is listed here.

## Goal

The user changes file names or tag values in bulk with text or regex rules,
and sees exactly what will change before applying it.

## Scope

### Panel
- Opens in the side panel. Works on the selection, or on all rows in the
  current view when nothing is selected. The panel states which.
- Target: file name, or one editable tag field.
- For file names, rules apply to the name without its extension. The
  extension is never changed.

### Modes
1. Replace text: find a literal string, replace with another (may be empty).
2. Replace regex: find a pattern, replace with a template (`$1`, `${name}`).
3. Keep match: keep only the part that matches the pattern.
4. Remove match: delete every part that matches the pattern or text.
5. Pattern from tags (file name target only): build the name from tags, for
   example `{track:02} - {title}`.
   - Tokens: `{track}`, `{disc}`, `{title}`, `{artist}`, `{albumartist}`,
     `{album}`, `{year}`, `{genre}`. `{track:02}` pads with zeros.
     Multi-value tokens are joined with `, `.
   - A file missing a tag used by the pattern is a conflict for that file,
     not an empty string.
   - Path separators are not allowed in patterns. Moving files between
     folders is out of scope.

### Options
- Case sensitive (off by default).
- Post-processing, applied after the rule: trim, collapse repeated spaces,
  and one case transform (none, lower, upper, Title Case, Sentence case).
- Quick cleanups: buttons that fill in a ready-made rule. Ship one: remove
  bracketed junk such as `(Official Video)`, `[Official Video]`,
  `(Official Audio)`, `(Lyrics)`, `[HD]`, `(HQ)`. The phrase list is editable.

### Live preview
- The preview is computed in Rust by the same function that Apply uses.
  Apply recomputes in Rust from the rule and the track ids. It never trusts
  values sent back by the frontend.
- Preview updates as the user types, debounced by about 150 ms. A newer
  request supersedes an older one, and stale results are discarded.
- Preview list: old value, new value, with the changed parts highlighted.
  Unchanged rows are dimmed. A "changed only" toggle hides them.
- Summary line: how many will change, how many are unchanged, how many have
  conflicts.
- An invalid regex shows its error inline next to the field.

### Conflicts (file name target)
Detect and list each of these per file:
- Two files in the batch would get the same name in the same folder.
- The new name already exists on disk and is not part of the batch.
- Empty name, or a name that is only `.` or `..`.
- The name contains `/` or a NUL character.
- The name exceeds 255 bytes in UTF-8.

"Same name" is decided the way the file's volume decides it (`SPEC.md` 5.13):
on a default macOS volume, names differing only by case or Unicode
normalization collide.

Warnings (shown, but they do not block Apply):
- The name starts with a dot, which hides the file.
- The name contains `:` on macOS, where Finder displays it as `/`.
- The name contains a character that exFAT, FAT and Windows shares reject
  (`\ : * ? " < > |`) or ends with a dot or space. Music often ends up on USB
  drives and network shares. A setting turns this warning off.

Rules:
- Text typed by the user that contains `/` or NUL is a conflict.
- Values coming from tags in pattern mode are sanitized automatically (`/`,
  NUL and `:` become `_`), and the preview shows the sanitized result.
- Apply is disabled while any conflict remains. Offer one automatic fix for
  duplicates: append ` (2)`, ` (3)`, and so on.

### Apply
- File name target: after confirmation, rename on disk. This is the applied
  operation "Apply rename", recorded in the journal and undoable from History.
  - Renames stay in the same folder.
  - Never overwrite an existing file. Re-check existence immediately before
    each rename.
  - Swaps, chains (A to B while B to C) and case-only changes on
    case-insensitive filesystems go through temporary names.
  - A per-file result is reported. One failure does not stop the batch.
  - Row ids stay the same. Paths and file names in the table update.
- Tag field target: the results become pending edits (one undo step), exactly
  as if typed by hand. They reach disk only on Save.

## Out of scope

Moving files into folders, filling tags from file names, saved rule presets
(iteration 5), encoding repair.

## Required tests

- Table-driven tests for each mode, including Unicode, empty replacement,
  capture groups, case-insensitive matching and each post-processing option.
- A pattern that would backtrack excessively returns an error, not a hang.
- Pattern tokens, zero padding, missing-tag conflict, sanitization.
- Each conflict type, each warning type, and the duplicate auto-fix.
- Name comparison: case-only and normalization-only differences collide on a
  case-insensitive volume and do not on a case-sensitive one.
- Rename on disk in a temporary folder: plain rename, swap, chain, case-only
  change, target appearing on disk between preview and apply.
- Undo of a rename restores every original name.
- Preview output equals Apply output for the same rule and tracks.

## Acceptance checks

- Typing a rule with 10,000 rows in scope keeps the UI responsive and the
  preview current.
- The example from the original request works: removing a fixed string from
  many file names, previewing, then applying.
- After Apply, the files on disk match the preview exactly, and Undo puts
  them back.
