import type { CoverGroup, CoverItem, Track, TrackId } from "../types";

export type Decision = "replace" | "keep";

/** A group asks Replace or Keep when one of its files already has a front cover. */
export function hasArt(g: CoverGroup, byId: ReadonlyMap<TrackId, Track>): boolean {
  return g.ids.some((id) => byId.get(id)?.front_cover);
}

/**
 * What to write: each group's chosen candidate (`null` skips it). Keep leaves
 * files that have a front cover alone and still gives the others the new one.
 */
export function planCovers(
  groups: readonly CoverGroup[],
  chosen: readonly (string | null | undefined)[],
  decisions: readonly (Decision | undefined)[],
  byId: ReadonlyMap<TrackId, Track>,
): CoverItem[] {
  const items: CoverItem[] = [];
  groups.forEach((g, i) => {
    const key = chosen[i];
    if (!key) return;
    const ids = decisions[i] === "keep" ? g.ids.filter((id) => !byId.get(id)?.front_cover) : g.ids;
    if (ids.length) items.push({ ids: [...ids], source: { kind: "candidate", key } });
  });
  return items;
}

/** Groups with a chosen candidate and art, still waiting for Replace or Keep. */
export function undecided(
  groups: readonly CoverGroup[],
  chosen: readonly (string | null | undefined)[],
  decisions: readonly (Decision | undefined)[],
  byId: ReadonlyMap<TrackId, Track>,
): number[] {
  return groups.flatMap((g, i) => (chosen[i] && hasArt(g, byId) && !decisions[i] ? [i] : []));
}

/**
 * Sets the decision of group `i`; with `all`, also every later group with art
 * that has none yet ("Apply this choice to all remaining groups").
 */
export function decide(
  decisions: readonly (Decision | undefined)[],
  i: number,
  d: Decision,
  all: boolean,
  groups: readonly CoverGroup[],
  byId: ReadonlyMap<TrackId, Track>,
): (Decision | undefined)[] {
  const out = groups.map((_, j) => decisions[j]);
  out[i] = d;
  if (all) for (let j = i + 1; j < groups.length; j++) if (!out[j] && hasArt(groups[j], byId)) out[j] = d;
  return out;
}

function whole(text: string, min: number, max: number, what: string): { value: number } | { error: string } {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return { error: `Enter a whole number from ${min} to ${max}.` };
  const n = Number(t);
  if (n < min || n > max) return { error: `${what} must be from ${min} to ${max}.` };
  return { value: n };
}

/** Longer side of an embedded cover, in pixels. */
export const parseMaxDim = (text: string) => whole(text, 100, 5000, "The size");
/** JPEG quality. */
export const parseQuality = (text: string) => whole(text, 1, 100, "The quality");

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
