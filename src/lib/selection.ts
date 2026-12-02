import type { TrackId } from "../types";

export interface Selection {
  ids: Set<TrackId>;
  /** Fixed end of a Shift range. */
  anchor: TrackId | null;
}

/**
 * Click on `view[index]`. `toggle` is Cmd (macOS) or Ctrl (Linux); `range` is Shift.
 * Shift extends from the anchor; with toggle too, the range is added to the selection.
 */
export function clickSelect(
  sel: Selection,
  view: readonly { id: TrackId }[],
  index: number,
  mods: { toggle: boolean; range: boolean },
): Selection {
  const id = view[index].id;
  if (mods.range) {
    const a = sel.anchor == null ? -1 : view.findIndex((t) => t.id === sel.anchor);
    const from = a < 0 ? index : a;
    const ids = mods.toggle ? new Set(sel.ids) : new Set<TrackId>();
    for (let i = Math.min(from, index); i <= Math.max(from, index); i++) ids.add(view[i].id);
    return { ids, anchor: a < 0 ? id : sel.anchor };
  }
  if (mods.toggle) {
    const ids = new Set(sel.ids);
    if (!ids.delete(id)) ids.add(id);
    return { ids, anchor: id };
  }
  return { ids: new Set([id]), anchor: id };
}
