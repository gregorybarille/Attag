import type { Track } from "../types";
import type { Column } from "./columns";

/** Case-insensitive substring match across the given text columns. */
export function filterRows(rows: readonly Track[], query: string, columns: readonly Column[]): readonly Track[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  const cols = columns.filter((c) => !c.icon);
  return rows.filter((t) => cols.some((c) => c.text(t).toLowerCase().includes(q)));
}

/** What the "Missing" quick filter can look for: the cover and some tags. */
export type MissingField = "cover" | "title" | "artists" | "album" | "track_no";
export const MISSING_FIELDS: { field: MissingField; label: string }[] = [
  { field: "cover", label: "Cover" },
  { field: "title", label: "Title" },
  { field: "artists", label: "Artist" },
  { field: "album", label: "Album" },
  { field: "track_no", label: "Track number" },
];

export interface QuickFilters {
  /** A row matches when any of these is missing. */
  missing: MissingField[];
  unsaved: boolean;
}

export const NO_QUICK_FILTERS: QuickFilters = { missing: [], unsaved: false };

const blank = (s: string | null) => s == null || s.trim() === "";

export function isMissing(t: Track, f: MissingField): boolean {
  switch (f) {
    case "cover":
      return t.cover_hash == null;
    case "artists":
      return t.artists.every((a) => blank(a));
    case "track_no":
      return t.track_no == null;
    default:
      return blank(t[f]);
  }
}

/**
 * Whether a row passes every active quick filter. Like the text filter it
 * looks at the values on disk; `hasEdits` says whether the row has unsaved edits.
 */
export function quickFilter(t: Track, q: QuickFilters, hasEdits: boolean): boolean {
  if (q.missing.length && !q.missing.some((f) => isMissing(t, f))) return false;
  if (q.unsaved && !hasEdits) return false;
  return true;
}

export const quickFilterCount = (q: QuickFilters) => Number(q.missing.length > 0) + Number(q.unsaved);
