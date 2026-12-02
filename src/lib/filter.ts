import type { Track } from "../types";
import type { Column } from "./columns";

/** Case-insensitive substring match across the given text columns. */
export function filterRows(rows: readonly Track[], query: string, columns: readonly Column[]): readonly Track[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  const cols = columns.filter((c) => !c.icon);
  return rows.filter((t) => cols.some((c) => c.text(t).toLowerCase().includes(q)));
}
