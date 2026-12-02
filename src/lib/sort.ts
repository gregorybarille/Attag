import type { Track } from "../types";
import type { Column } from "./columns";

export type SortDir = "asc" | "desc";
export interface SortState {
  column: Column;
  dir: SortDir;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Numbers numerically, text locale- and number-aware. Empty values sort last in either direction. */
export function compareKeys(a: string | number | null, b: string | number | null, dir: SortDir): number {
  const ea = a == null || a === "";
  const eb = b == null || b === "";
  if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
  const c = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
  return dir === "asc" ? c : -c;
}

/** Returns a new sorted array; equal keys keep their input order. */
export function sortRows(rows: readonly Track[], sort: SortState | null): Track[] {
  if (!sort) return rows.slice();
  const keyed = rows.map((t) => ({ t, k: sort.column.sortKey(t) }));
  keyed.sort((x, y) => compareKeys(x.k, y.k, sort.dir));
  return keyed.map((x) => x.t);
}
