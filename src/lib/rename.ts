import type { RenameRow, TrackId } from "../types";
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

/** Request numbers that keep growing across webview reloads (Rust keeps the highest one it saw). */
let lastSeq = 0;
export function nextSeq(): number {
  lastSeq = Math.max(lastSeq + 1, Math.floor((performance.timeOrigin + performance.now()) * 1000));
  return lastSeq;
}
