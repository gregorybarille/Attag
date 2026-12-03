import type { Track } from "../types";
import type { Field } from "./edits";

export type ColumnId =
  | "cover" | "tags" | "track" | "title" | "artist" | "album" | "albumArtist" | "year"
  | "genre" | "disc" | "duration" | "format" | "bitrate" | "sampleRate" | "fileName" | "folder";

export interface Column {
  id: ColumnId;
  label: string;
  width: number;
  /** Indicator columns show a mark, not text; they are not searched. */
  icon?: boolean;
  numeric?: boolean;
  /** The tag field the cell edits, if editable. */
  field?: Field;
  text: (t: Track) => string;
  sortKey: (t: Track) => string | number | null;
}

const join = (v: string[]) => v.join("; ");
const num = (n: number | null) => (n == null ? "" : String(n));
const year = (t: Track) => t.date?.match(/^\d{4}/)?.[0] ?? "";

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

export const COLUMNS: Column[] = [
  { id: "cover", label: "Cover", width: 28, icon: true, text: () => "", sortKey: (t) => (t.has_cover ? 1 : 0) },
  { id: "tags", label: "Other tags", width: 72, icon: true, text: () => "", sortKey: (t) => t.other_tags.length },
  { id: "track", label: "Track number", width: 112, numeric: true, field: "track_no", text: (t) => num(t.track_no), sortKey: (t) => t.track_no },
  { id: "title", label: "Title", width: 260, field: "title", text: (t) => t.title ?? "", sortKey: (t) => t.title },
  { id: "artist", label: "Artist", width: 200, field: "artists", text: (t) => join(t.artists), sortKey: (t) => join(t.artists) || null },
  { id: "album", label: "Album", width: 200, field: "album", text: (t) => t.album ?? "", sortKey: (t) => t.album },
  { id: "albumArtist", label: "Album artist", width: 160, field: "album_artist", text: (t) => t.album_artist ?? "", sortKey: (t) => t.album_artist },
  { id: "year", label: "Year", width: 56, numeric: true, field: "date", text: year, sortKey: (t) => (year(t) ? Number(year(t)) : null) },
  { id: "genre", label: "Genre", width: 120, field: "genres", text: (t) => join(t.genres), sortKey: (t) => join(t.genres) || null },
  { id: "disc", label: "Disc", width: 48, numeric: true, field: "disc_no", text: (t) => num(t.disc_no), sortKey: (t) => t.disc_no },
  { id: "duration", label: "Time", width: 60, numeric: true, text: (t) => formatDuration(t.duration_ms), sortKey: (t) => t.duration_ms },
  { id: "format", label: "Format", width: 64, text: (t) => t.format.toUpperCase(), sortKey: (t) => t.format },
  { id: "bitrate", label: "Bitrate", width: 72, numeric: true, text: (t) => (t.bitrate_kbps ? `${t.bitrate_kbps} kbps` : ""), sortKey: (t) => t.bitrate_kbps },
  { id: "sampleRate", label: "Sample rate", width: 88, numeric: true, text: (t) => (t.sample_rate_hz ? `${t.sample_rate_hz / 1000} kHz` : ""), sortKey: (t) => t.sample_rate_hz },
  { id: "fileName", label: "File name", width: 220, text: (t) => t.file_name, sortKey: (t) => t.file_name },
  { id: "folder", label: "Folder", width: 260, text: (t) => t.folder, sortKey: (t) => t.folder },
];

export const COLUMN_BY_ID = Object.fromEntries(COLUMNS.map((c) => [c.id, c])) as Record<ColumnId, Column>;
export const DEFAULT_VISIBLE: ColumnId[] = ["cover", "tags", "track", "title", "artist", "album"];
