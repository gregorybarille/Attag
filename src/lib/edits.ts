import type { Track, TrackId } from "../types";

/** Tag fields editable in v1 (SPEC 5.3). Names match `Track` and Rust's `FieldEdit`. */
export type Field =
  | "track_no" | "track_total" | "disc_no" | "disc_total"
  | "title" | "artists" | "album_artist" | "album" | "date" | "genres";
export type Value = number | string | string[] | null;
export type Pending = Record<TrackId, Partial<Record<Field, Value>>>;

export const NUMBER_FIELDS: Field[] = ["track_no", "track_total", "disc_no", "disc_total"];
export const LIST_FIELDS: Field[] = ["artists", "genres"];
export const FIELD_LABELS: Record<Field, string> = {
  title: "Title", artists: "Artist", album: "Album", album_artist: "Album artist", date: "Date",
  genres: "Genre", track_no: "Track", track_total: "Track total", disc_no: "Disc", disc_total: "Disc total",
};

/** One field of one row: the pending value before and after. `undefined` means no pending edit. */
export interface Change {
  id: TrackId;
  field: Field;
  before: Value | undefined;
  after: Value | undefined;
}
export interface History {
  undo: Change[][];
  redo: Change[][];
}

export function sameValue(a: Value | undefined, b: Value | undefined): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i]);
  return a === b;
}

export function current(track: Track, pending: Pending, field: Field): Value {
  const p = pending[track.id];
  return p && field in p ? (p[field] as Value) : (track[field] as Value);
}

/** Changes for setting `field` to `value` on `tracks`; one undo step. Rows already at that value are skipped. */
export function makeChanges(tracks: readonly Track[], pending: Pending, field: Field, value: Value): Change[] {
  const out: Change[] = [];
  for (const t of tracks) {
    const before = pending[t.id]?.[field];
    // Setting a field back to what is on disk clears the edit instead of storing it.
    const after = sameValue(value, t[field] as Value) ? undefined : value;
    if (!sameValue(before, after)) out.push({ id: t.id, field, before, after });
  }
  return out;
}

/** Changes that drop every pending edit of the given rows. */
export function revertChanges(ids: Iterable<TrackId>, pending: Pending): Change[] {
  const out: Change[] = [];
  for (const id of ids) {
    for (const [field, before] of Object.entries(pending[id] ?? {})) {
      out.push({ id, field: field as Field, before: before as Value, after: undefined });
    }
  }
  return out;
}

/** Writes one side of `changes` into a pending map (a store draft or a plain object). */
/** Applies one side of `changes`; returns the change in the number of pending fields. */
export function applyChanges(pending: Pending, changes: readonly Change[], side: "before" | "after"): number {
  let n = 0;
  for (const c of changes) {
    const v = c[side];
    const had = !!pending[c.id] && c.field in pending[c.id];
    n += (v === undefined ? 0 : 1) - (had ? 1 : 0);
    if (v === undefined) {
      if (pending[c.id]) {
        delete pending[c.id][c.field];
        if (Object.keys(pending[c.id]).length === 0) delete pending[c.id];
      }
    } else {
      (pending[c.id] ??= {})[c.field] = v;
    }
  }
  return n;
}

export function record(h: History, changes: Change[]): History {
  return changes.length ? { undo: [...h.undo, changes], redo: [] } : h;
}

/** Pops the newest step; the caller applies its `before` side. */
export function undoStep(h: History): { history: History; step: Change[] | null } {
  const step = h.undo.at(-1);
  if (!step) return { history: h, step: null };
  return { history: { undo: h.undo.slice(0, -1), redo: [...h.redo, step] }, step };
}

/** Pops the newest undone step; the caller applies its `after` side. */
export function redoStep(h: History): { history: History; step: Change[] | null } {
  const step = h.redo.at(-1);
  if (!step) return { history: h, step: null };
  return { history: { undo: [...h.undo, step], redo: h.redo.slice(0, -1) }, step };
}

/** Saved rows have new values on disk: their old steps no longer apply. */
export function forgetRows(h: History, ids: Set<TrackId>): History {
  const keep = (steps: Change[][]) =>
    steps.map((s) => s.filter((c) => !ids.has(c.id))).filter((s) => s.length > 0);
  return { undo: keep(h.undo), redo: keep(h.redo) };
}

// Parsing and validation of typed text, shared by the cell editor and the batch panel.

export function displayValue(v: Value): string {
  if (v == null) return "";
  return Array.isArray(v) ? v.join("; ") : String(v);
}

/** Parses editor text into a value, or returns an error message for the field. */
export function parseValue(field: Field, text: string): { value: Value } | { error: string } {
  const t = text.trim();
  if (NUMBER_FIELDS.includes(field)) {
    if (!t) return { value: null };
    if (!/^\d+$/.test(t)) return { error: "Enter a whole number of 0 or more, or leave it empty." };
    const n = Number(t);
    if (n > 4294967295) return { error: "This number is too large." };
    return { value: n };
  }
  if (LIST_FIELDS.includes(field)) {
    return { value: t.split(";").map((s) => s.trim()).filter(Boolean) };
  }
  if (field === "date") {
    if (!t) return { value: null };
    const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(t);
    if (!m) return { error: "Use YYYY, YYYY-MM or YYYY-MM-DD." };
    const month = m[2] ? Number(m[2]) : 1;
    const day = m[3] ? Number(m[3]) : 1;
    const valid = new Date(Date.UTC(Number(m[1]), month - 1, day));
    if (month < 1 || month > 12 || valid.getUTCMonth() !== month - 1 || valid.getUTCDate() !== day) {
      return { error: "This date does not exist." };
    }
    return { value: t };
  }
  return { value: t || null };
}

/** Number fields and their totals. */
const TOTALS: [Field, Field][] = [["track_no", "track_total"], ["disc_no", "disc_total"]];
/** MP3, WAV and AIFF keep the total in the number's frame ("3/12"): a total cannot stand alone. */
const totalNeedsNumber = (t: Track) => t.format === "Mp3" || t.format === "Wav" || t.format === "Aiff";
type Values = Partial<Record<Field, Value>>;

/**
 * What setting `values` on these rows does to their totals: an error on a total that would stand
 * alone (refused, as Rust refuses it), a note on a number whose clearing clears the total too.
 */
export function checkTotals(rows: readonly Track[], pending: Pending, values: Values) {
  const errors: Partial<Record<Field, string>> = {};
  const notes: Partial<Record<Field, string>> = {};
  for (const [no, total] of TOTALS) {
    const label = no === "track_no" ? "track" : "disc";
    const paired = rows.filter(totalNeedsNumber);
    if (total in values && values[total] !== null) {
      const n = paired.filter((t) => (no in values ? values[no] : current(t, pending, no)) === null).length;
      if (n) {
        errors[total] =
          rows.length === 1
            ? `Set the ${label} number first: MP3, WAV and AIFF store the total with the number.`
            : `${n} of these files have no ${label} number. MP3, WAV and AIFF store the total with the number: set it too.`;
      }
    }
    if (no in values && values[no] === null && !(total in values) && paired.some((t) => current(t, pending, total) !== null)) {
      notes[no] = `The ${label} total is cleared too: MP3, WAV and AIFF cannot keep a total without a number.`;
    }
  }
  return { errors, notes };
}

/** The total clears that go with clearing a number on MP3, WAV and AIFF rows (see `checkTotals`). */
export function clearedTotals(rows: readonly Track[], pending: Pending, values: Values): Change[] {
  return TOTALS.flatMap(([no, total]) =>
    no in values && values[no] === null && !(total in values) ? makeChanges(rows.filter(totalNeedsNumber), pending, total, null) : [],
  );
}
