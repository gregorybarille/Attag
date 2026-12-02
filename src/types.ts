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
  kind: "Busy" | "Task";
  message: string;
}
