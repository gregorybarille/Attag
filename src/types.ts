// Mirrors src-tauri/src/model.rs and error.rs by hand. Change both together.

export type TrackId = number;
export type Format = "Mp3" | "Flac" | "M4a" | "Ogg" | "Opus" | "Wav" | "Aiff";

export interface Track {
  id: TrackId;
  path: string;
  file_name: string;
  folder: string;
  format: Format;
  tag_type: string | null;
  other_tags: string[];
  track_no: number | null;
  track_total: number | null;
  disc_no: number | null;
  disc_total: number | null;
  title: string | null;
  artists: string[];
  album_artist: string | null;
  album: string | null;
  date: string | null;
  genres: string[];
  has_cover: boolean;
  /** Hash of the picture the row shows (the front cover, else the first picture). */
  cover_hash: string | null;
  /** The primary tag holds a front cover (in MP4, any picture). */
  front_cover: boolean;
  duration_ms: number;
  bitrate_kbps: number | null;
  sample_rate_hz: number | null;
  size_bytes: number;
  modified_ms: number;
}

export interface ImportError {
  path: string;
  reason: string;
}

export type ImportEvent =
  | { kind: "scanning"; found: number }
  | { kind: "started"; total: number }
  | { kind: "batch"; tracks: Track[]; errors: ImportError[]; done: number }
  | { kind: "finished"; summary: ImportSummary };

export interface ImportSummary {
  imported: number;
  failed: number;
  cancelled: boolean;
}

export interface AppError {
  kind: "Busy" | "Stale" | "Conflicts" | "PreviewOutdated" | "Task" | "Settings";
  message: string;
}

/** Field names match `Track`; value types match the Rust `FieldEdit`. */
export type FieldEdit =
  | { field: "track_no" | "track_total" | "disc_no" | "disc_total"; value: number | null }
  | { field: "title" | "album_artist" | "album" | "date"; value: string | null }
  | { field: "artists" | "genres"; value: string[] };

export interface SaveItem {
  id: TrackId;
  edits: FieldEdit[];
}

export interface FileError {
  kind: "ChangedOnDisk" | "Missing" | "Write" | "Rename";
  message: string;
}

/** On success `track` is the file read back; for undo, `id` is 0 if the row is gone. */
export interface FileResult {
  id: TrackId;
  track: Track | null;
  error: FileError | null;
}

export interface TaskSummary {
  succeeded: number;
  failed: number;
  cancelled: boolean;
}

export type TaskEvent =
  | { kind: "started"; total: number }
  | { kind: "batch"; results: FileResult[]; done: number }
  | { kind: "finished"; summary: TaskSummary };

export interface OperationInfo {
  id: number;
  label: string;
  files: number;
  time_ms: number;
  kind: "save" | "rename";
}

// Power Rename (iteration 3). Rust evaluates every rule; see src-tauri/src/rename.rs.
export type RenameTarget =
  | "file_name" | "title" | "artists" | "album" | "album_artist" | "date" | "genres" | "track_no" | "disc_no";
export type RenameMode = "replace_text" | "replace_regex" | "keep_match" | "remove_match" | "pattern";
export type CaseTransform = "none" | "lower" | "upper" | "title" | "sentence";

export interface RenameRule {
  target: RenameTarget;
  mode: RenameMode;
  find: string;
  replace: string;
  /** Remove match: `find` is a regex. */
  regex: boolean;
  case_sensitive: boolean;
  trim: boolean;
  collapse_spaces: boolean;
  case: CaseTransform;
  dedupe: boolean;
  portable_warnings: boolean;
}

export interface RenameIssue {
  kind: string;
  message: string;
}

export interface RenameRow {
  id: TrackId;
  old: string;
  new: string;
  conflicts: RenameIssue[];
  warnings: RenameIssue[];
}

export interface RenamePreview {
  rows: RenameRow[];
  changed: number;
  unchanged: number;
  conflicts: number;
  /** A rule that cannot run, shown under its field. */
  error: { field: "find" | "mode"; message: string } | null;
}

// Covers ---------------------------------------------------------------------

export interface ImageInfo {
  width: number;
  height: number;
  /** "JPEG", "PNG", ... */
  format: string;
  bytes: number;
}

export interface CoverGroup {
  artist: string;
  album: string;
  ids: TrackId[];
  /** A file with a front cover already, as [row id, cover hash]. */
  current: [TrackId, string] | null;
}

export interface Candidate extends ImageInfo {
  /** Cache key of the downloaded image. */
  key: string;
  source: string;
}

export type SearchEvent =
  | { kind: "groups"; groups: CoverGroup[]; skipped: TrackId[] }
  | { kind: "searching"; group: number }
  | { kind: "found"; group: number; candidates: Candidate[] }
  | { kind: "failed"; group: number; message: string }
  | { kind: "finished"; summary: SearchSummary };

export interface SearchSummary {
  groups: number;
  found: number;
  failed: number;
  cancelled: boolean;
  /** Requests that went to the network; the rest came from the cache. */
  requests: number;
}

export type CoverSource = { kind: "candidate"; key: string } | { kind: "file"; path: string } | { kind: "remove" };

export interface CoverItem {
  ids: TrackId[];
  source: CoverSource;
}
