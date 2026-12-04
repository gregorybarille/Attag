import { describe, expect, it } from "vitest";
import type { Track } from "../types";
import {
  applyChanges, checkTotals, clearedTotals, current, forgetRows, makeChanges, parseValue, record, redoStep, revertChanges, undoStep,
  type History, type Pending,
} from "./edits";

let nextId = 1;
function track(p: Partial<Track>): Track {
  return {
    id: nextId++, path: "/m/x.mp3", file_name: "x.mp3", folder: "/m", format: "Mp3", tag_type: "ID3v2",
    other_tags: [], track_no: null, track_total: null, disc_no: null, disc_total: null, title: null,
    artists: [], album_artist: null, album: null, date: null, genres: [], has_cover: false, cover_hash: null, front_cover: false,
    duration_ms: 0, bitrate_kbps: null, sample_rate_hz: null, size_bytes: 0, modified_ms: 0, ...p,
  };
}
const empty = (): History => ({ undo: [], redo: [] });

describe("edit history", () => {
  it("records a cell edit, undoes and redoes it", () => {
    const t = track({ title: "Old" });
    const pending: Pending = {};
    let h = empty();
    const step = makeChanges([t], pending, "title", "New");
    applyChanges(pending, step, "after");
    h = record(h, step);
    expect(current(t, pending, "title")).toBe("New");

    const u = undoStep(h);
    applyChanges(pending, u.step!, "before");
    h = u.history;
    expect(current(t, pending, "title")).toBe("Old");
    expect(pending).toEqual({});

    const r = redoStep(h);
    applyChanges(pending, r.step!, "after");
    h = r.history;
    expect(current(t, pending, "title")).toBe("New");
    expect(h.redo).toHaveLength(0);
  });

  it("a batch edit is one step, and rows already at the value are skipped", () => {
    const rows = [track({ album: "A" }), track({ album: "B" }), track({ album: "C" })];
    const pending: Pending = {};
    const step = makeChanges(rows, pending, "album", "C");
    expect(step.map((c) => c.id)).toEqual([rows[0].id, rows[1].id]);
    applyChanges(pending, step, "after");
    const h = record(empty(), step);
    expect(h.undo).toHaveLength(1);
    applyChanges(pending, undoStep(h).step!, "before");
    expect(rows.map((t) => current(t, pending, "album"))).toEqual(["A", "B", "C"]);
  });

  it("setting a value back to the original clears the pending edit", () => {
    const t = track({ artists: ["A", "B"] });
    const pending: Pending = {};
    applyChanges(pending, makeChanges([t], pending, "artists", ["A"]), "after");
    expect(pending[t.id]).toEqual({ artists: ["A"] });
    applyChanges(pending, makeChanges([t], pending, "artists", ["A", "B"]), "after");
    expect(pending[t.id]).toBeUndefined();
  });

  it("a new edit clears redo", () => {
    const t = track({ title: "x" });
    const pending: Pending = {};
    let h = record(empty(), makeChanges([t], pending, "title", "y"));
    h = undoStep(h).history;
    expect(h.redo).toHaveLength(1);
    h = record(h, makeChanges([t], pending, "title", "z"));
    expect(h.redo).toHaveLength(0);
  });

  it("revert drops every pending edit of the rows, undoably", () => {
    const [a, b] = [track({ title: "a" }), track({ title: "b" })];
    const pending: Pending = {};
    applyChanges(pending, makeChanges([a, b], pending, "title", "z"), "after");
    applyChanges(pending, makeChanges([a], pending, "date", "2020"), "after");
    const step = revertChanges([a.id], pending);
    applyChanges(pending, step, "after");
    expect(pending[a.id]).toBeUndefined();
    expect(current(b, pending, "title")).toBe("z");
    applyChanges(pending, step, "before");
    expect(current(a, pending, "date")).toBe("2020");
  });

  it("forgetRows removes saved rows from every step and drops empty steps", () => {
    const [a, b] = [track({}), track({})];
    let h = record(empty(), makeChanges([a, b], {}, "title", "t"));
    h = record(h, makeChanges([a], {}, "album", "x"));
    h = forgetRows(h, new Set([a.id]));
    expect(h.undo).toHaveLength(1);
    expect(h.undo[0].map((c) => c.id)).toEqual([b.id]);
  });
});

describe("parseValue", () => {
  it("numbers: non-negative integers or empty", () => {
    expect(parseValue("track_no", " 7 ")).toEqual({ value: 7 });
    expect(parseValue("track_no", "")).toEqual({ value: null });
    expect("error" in parseValue("track_no", "-1")).toBe(true);
    expect("error" in parseValue("disc_total", "1.5")).toBe(true);
    expect("error" in parseValue("disc_total", "abc")).toBe(true);
    expect("error" in parseValue("disc_total", "99999999999")).toBe(true);
  });
  it("dates: YYYY, YYYY-MM, YYYY-MM-DD or empty, and real dates only", () => {
    expect(parseValue("date", "2019")).toEqual({ value: "2019" });
    expect(parseValue("date", "2019-03")).toEqual({ value: "2019-03" });
    expect(parseValue("date", "2020-02-29")).toEqual({ value: "2020-02-29" });
    expect(parseValue("date", "")).toEqual({ value: null });
    for (const bad of ["19", "2019-3", "2019-13", "2019-02-30", "2019/03/01", "2019-03-01T00:00"]) {
      expect("error" in parseValue("date", bad), bad).toBe(true);
    }
  });
  it("lists split on ; and drop empty parts", () => {
    expect(parseValue("artists", " A ;B;; ")).toEqual({ value: ["A", "B"] });
    expect(parseValue("genres", "")).toEqual({ value: [] });
  });
  it("text is trimmed and empty becomes null", () => {
    expect(parseValue("title", "  Hi  ")).toEqual({ value: "Hi" });
    expect(parseValue("album", "   ")).toEqual({ value: null });
  });
});

describe("totals in MP3, WAV and AIFF", () => {
  it("refuses a total on a row with no number, and accepts it with a number or in FLAC", () => {
    const mp3 = track({});
    expect(checkTotals([mp3], {}, { track_total: 12 }).errors.track_total).toMatch(/Set the track number first/);
    expect(checkTotals([mp3], {}, { track_total: 12, track_no: 3 }).errors).toEqual({});
    expect(checkTotals([mp3], { [mp3.id]: { track_no: 3 } }, { track_total: 12 }).errors).toEqual({});
    expect(checkTotals([track({ format: "Flac" })], {}, { track_total: 12 }).errors).toEqual({});
    // Clearing a total is always fine.
    expect(checkTotals([mp3], {}, { track_total: null }).errors).toEqual({});
  });

  it("counts the files without a number in a batch", () => {
    const rows = [track({ track_no: 1 }), track({}), track({ format: "Wav" }), track({ format: "M4a" })];
    expect(checkTotals(rows, {}, { disc_total: 2 }).errors.disc_total).toMatch(/^3 of these files have no disc number/);
    expect(checkTotals(rows, {}, { track_total: 9 }).errors.track_total).toMatch(/^2 of these files/);
  });

  it("notes and clears the total when a number is cleared", () => {
    const mp3 = track({ track_no: 3, track_total: 12 });
    const flac = track({ format: "Flac", track_no: 3, track_total: 12 });
    expect(checkTotals([mp3], {}, { track_no: null }).notes.track_no).toMatch(/total is cleared too/);
    expect(checkTotals([flac], {}, { track_no: null }).notes).toEqual({});
    expect(checkTotals([mp3], {}, { track_no: null, track_total: null }).notes).toEqual({});
    expect(clearedTotals([mp3, flac], {}, { track_no: null })).toEqual([{ id: mp3.id, field: "track_total", before: undefined, after: null }]);
    expect(clearedTotals([mp3], {}, { track_no: 4 })).toEqual([]);
  });
});
