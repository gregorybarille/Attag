import type { RenameRow, RenameTarget, TrackId } from "../types";
import type { ColumnId } from "./columns";
import { parseValue, type Field, type Value } from "./edits";

/** Phrases the "Remove bracketed junk" cleanup removes, in ( ) or [ ]. Editable in the panel. */
export const DEFAULT_PHRASES = ["Official Video", "Official Music Video", "Official Audio", "Lyrics", "Lyric Video", "HD", "HQ"];

/** Escapes text for fancy-regex (Rust `regex` syntax). */
export function escapeRegex(s: string): string {
  return s.replace(/[\\.+*?()|[\]{}^$#&\-~]/g, "\\$&");
}

/** The regex of the bracketed-junk cleanup: any phrase in ( ) or [ ], with the spaces before it. */
export function cleanupPattern(phrases: readonly string[]): string {
  const list = phrases.map((p) => p.trim()).filter(Boolean).map(escapeRegex).join("|");
  return list ? `\\s*(?:\\((?:${list})\\)|\\[(?:${list})\\])` : "";
}

/**
 * Tag-field results as pending values, parsed exactly like typed text.
 * Rows whose new text the field rejects (a number or date) get an error instead.
 */
export function tagResults(rows: readonly RenameRow[], field: Field) {
  const values = new Map<TrackId, Value>();
  const errors = new Map<TrackId, string>();
  for (const r of rows) {
    if (r.new === r.old) continue;
    const p = parseValue(field, r.new);
    if ("error" in p) errors.set(r.id, p.error);
    else values.set(r.id, p.value);
  }
  return { values, errors };
}

/**
 * The track number a text starts with, and the text after it: "01 - Intro" → 1, "Intro";
 * "[#29 - Album] Song" → 29, "[Album] Song"; "(12) Song" → 12, "Song".
 * A number with no separator after it counts only when zero-padded or after "#" ("01 Intro", "#7 Song"),
 * so titles like "99 Luftballons" are left alone. Null for a disc-track form ("1-01", "1.01"), a year,
 * "1st", 0, or no leading number.
 */
export function splitTrack(text: string): { track: number; rest: string } | null {
  const m = /^\s*([[(]?)\s*(#?)\s*(\d{1,3})(?![\p{L}\d])\s*([-–—._)\]]?)(\s*)/u.exec(text);
  if (!m) return null;
  const [all, bracket, hash, digits, sep, gap] = m;
  const track = Number(digits);
  const rest = text.slice(all.length);
  if (track === 0) return null;
  if (sep && !gap && /^\d/.test(rest)) return null;
  if (!sep && !hash && !digits.startsWith("0")) return null;
  // A bracket opened before the number stays unless the number closed it: "[#29 - A] B" keeps "[A] B".
  const close = bracket === "[" ? "]" : bracket === "(" ? ")" : "";
  const open = bracket && sep !== close ? bracket : "";
  return { track, rest: (open + rest).trim() };
}

/** A file name without its extension. */
export function stem(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/** Power Rename's live result for one table cell. */
export interface RenameCell {
  old: string;
  new: string;
  /** The first conflict (blocks Apply) or warning, shown as the cell's tooltip. */
  problem?: string;
  conflict: boolean;
}
/** The result for one table column, keyed by row; rows outside the rule's scope are absent. */
export interface RenameView {
  column: ColumnId;
  rows: Map<TrackId, RenameCell>;
}

/** The table column that shows each target's result. */
export const TARGET_COLUMN: Record<RenameTarget, ColumnId> = {
  file_name: "fileName", title: "title", artists: "artist", album: "album", album_artist: "albumArtist",
  date: "year", genres: "genre", track_no: "track", disc_no: "disc",
};

/** A preview as table cells. A tag value its field rejects counts as a conflict, as it blocks Apply. */
export function renameView(rows: readonly RenameRow[], target: RenameTarget): RenameView {
  const parseErrors = target === "file_name" ? null : tagResults(rows, target).errors;
  const cells = new Map<TrackId, RenameCell>();
  for (const r of rows) {
    const conflict = parseErrors?.get(r.id) ?? r.conflicts[0]?.message;
    cells.set(r.id, { old: r.old, new: r.new, problem: conflict ?? r.warnings[0]?.message, conflict: !!conflict });
  }
  return { column: TARGET_COLUMN[target], rows: cells };
}

/** Request numbers that keep growing across webview reloads (Rust keeps the highest one it saw). */
let lastSeq = 0;
export function nextSeq(): number {
  lastSeq = Math.max(lastSeq + 1, Math.floor((performance.timeOrigin + performance.now()) * 1000));
  return lastSeq;
}
