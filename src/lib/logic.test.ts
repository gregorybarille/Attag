import { describe, expect, it } from "vitest";
import type { Track } from "../types";
import { COLUMN_BY_ID, formatDuration } from "./columns";
import { filterRows } from "./filter";
import { clickSelect, type Selection } from "./selection";
import { compareKeys, sortRows } from "./sort";
import { visibleRange } from "./virtual";

let nextId = 1;
function track(p: Partial<Track>): Track {
  return {
    id: nextId++, path: "/m/x.mp3", file_name: "x.mp3", folder: "/m", format: "Mp3", tag_type: "ID3v2",
    other_tags: [], track_no: null, track_total: null, disc_no: null, disc_total: null, title: null,
    artists: [], album_artist: null, album: null, date: null, genres: [], has_cover: false, cover_hash: null, front_cover: false,
    duration_ms: 0, bitrate_kbps: null, sample_rate_hz: null, size_bytes: 0, modified_ms: 0, ...p,
  };
}
const titles = (rows: readonly Track[]) => rows.map((t) => t.title);

describe("sort", () => {
  it("sorts track numbers numerically, empties last both ways", () => {
    const rows = [track({ track_no: 10, title: "a" }), track({ title: "none" }), track({ track_no: 2, title: "b" }), track({ track_no: 1, title: "c" })];
    const col = COLUMN_BY_ID.track;
    expect(titles(sortRows(rows, { column: col, dir: "asc" }))).toEqual(["c", "b", "a", "none"]);
    expect(titles(sortRows(rows, { column: col, dir: "desc" }))).toEqual(["a", "b", "c", "none"]);
  });
  it("sorts text numeric-aware and case/accent-insensitive", () => {
    const rows = ["Track 10", "track 2", "Écho", "echo b", "apple"].map((title) => track({ title }));
    expect(titles(sortRows(rows, { column: COLUMN_BY_ID.title, dir: "asc" }))).toEqual(["apple", "Écho", "echo b", "track 2", "Track 10"]);
  });
  it("is stable and does not mutate input", () => {
    const rows = [track({ title: "x", album: "1" }), track({ title: "x", album: "2" })];
    const out = sortRows(rows, { column: COLUMN_BY_ID.title, dir: "desc" });
    expect(out.map((t) => t.album)).toEqual(["1", "2"]);
    expect(out).not.toBe(rows);
  });
  it("sorts year derived from date", () => {
    const rows = [track({ date: "2019-03-01", title: "a" }), track({ date: "1999", title: "b" }), track({ title: "c" })];
    expect(titles(sortRows(rows, { column: COLUMN_BY_ID.year, dir: "asc" }))).toEqual(["b", "a", "c"]);
  });
  it("compareKeys treats empty string as empty", () => {
    expect(compareKeys("", "a", "asc")).toBe(1);
    expect(compareKeys("", "a", "desc")).toBe(1);
    expect(compareKeys(null, "", "asc")).toBe(0);
  });
});

describe("filter", () => {
  const rows = [
    track({ title: "Hello World", artists: ["Björk"] }),
    track({ title: "Other", album: "WORLDS" }),
    track({ title: "Nope", file_name: "world.mp3" }),
  ];
  const visible = [COLUMN_BY_ID.cover, COLUMN_BY_ID.title, COLUMN_BY_ID.artist, COLUMN_BY_ID.album];
  it("matches case-insensitively across visible text columns only", () => {
    expect(titles(filterRows(rows, "world", visible))).toEqual(["Hello World", "Other"]);
    expect(titles(filterRows(rows, "BJÖRK", visible))).toEqual(["Hello World"]);
  });
  it("empty or blank query returns all rows", () => {
    expect(filterRows(rows, "  ", visible)).toBe(rows);
  });
  it("matches multi-value text as displayed", () => {
    const r = [track({ title: "t", artists: ["A", "B"] })];
    expect(filterRows(r, "a; b", visible)).toHaveLength(1);
  });
});

describe("visibleRange", () => {
  it("computes the window with overscan", () => {
    expect(visibleRange(0, 100, 20, 1000, 3)).toEqual({ start: 0, end: 8 });
    expect(visibleRange(200, 100, 20, 1000, 3)).toEqual({ start: 7, end: 18 });
  });
  it("clamps to the row count and handles partial rows", () => {
    expect(visibleRange(19900, 100, 20, 1000, 3)).toEqual({ start: 992, end: 1000 }); // max scroll offset
    expect(visibleRange(10, 15, 20, 1000, 0)).toEqual({ start: 0, end: 2 });
  });
  it("still shows the last rows when the list shrinks below the scroll offset", () => {
    // Scrolled to row 1000, then a filter leaves 10 rows: the viewport must not go blank.
    expect(visibleRange(26000, 600, 26, 10, 8)).toEqual({ start: 0, end: 10 });
    expect(visibleRange(26000, 260, 26, 100, 2)).toEqual({ start: 88, end: 100 });
  });
  it("handles empty lists and negative scroll (rubber band)", () => {
    expect(visibleRange(0, 500, 20, 0, 3)).toEqual({ start: 0, end: 0 });
    expect(visibleRange(-50, 100, 20, 1000, 0)).toEqual({ start: 0, end: 5 });
  });
});

describe("selection", () => {
  const view = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }];
  const none = { ids: new Set<number>(), anchor: null };
  const plain = { toggle: false, range: false };
  it("click selects one, toggle adds/removes", () => {
    let s = clickSelect(none, view, 1, plain);
    expect([...s.ids]).toEqual([2]);
    s = clickSelect(s, view, 3, { toggle: true, range: false });
    expect([...s.ids].sort()).toEqual([2, 4]);
    s = clickSelect(s, view, 1, { toggle: true, range: false });
    expect([...s.ids]).toEqual([4]);
  });
  it("shift selects a range from the anchor, in either direction", () => {
    let s = clickSelect(none, view, 3, plain);
    s = clickSelect(s, view, 1, { toggle: false, range: true });
    expect([...s.ids].sort()).toEqual([2, 3, 4]);
    expect(s.anchor).toBe(4);
    s = clickSelect(s, view, 4, { toggle: false, range: true });
    expect([...s.ids].sort()).toEqual([4, 5]);
  });
  it("shift+toggle adds a range; missing anchor starts at the click", () => {
    let s: Selection = { ids: new Set([1]), anchor: 99 };
    s = clickSelect(s, view, 2, { toggle: true, range: true });
    expect([...s.ids].sort()).toEqual([1, 3]);
    s = clickSelect(s, view, 4, { toggle: true, range: true });
    expect([...s.ids].sort()).toEqual([1, 3, 4, 5]);
  });
});

it("formats durations", () => {
  expect(formatDuration(0)).toBe("0:00");
  expect(formatDuration(61_400)).toBe("1:01");
  expect(formatDuration(3_725_000)).toBe("1:02:05");
});
