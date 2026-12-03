import { describe, expect, it } from "vitest";
import { cleanupPattern, escapeRegex, nextSeq, renameView, splitTrack, stem, tagResults } from "./rename";
import type { RenameRow } from "../types";

describe("cleanupPattern", () => {
  it("matches the phrases in either bracket", () => {
    // The same string is checked against fancy-regex in src-tauri/tests/rename.rs (cleanup_pattern).
    expect(cleanupPattern(["Official Video", " Lyrics ", "", "HD"])).toBe(
      "\\s*(?:\\((?:Official Video|Lyrics|HD)\\)|\\[(?:Official Video|Lyrics|HD)\\])",
    );
    expect(cleanupPattern([])).toBe("");
  });
  it("escapes regex syntax", () => {
    expect(escapeRegex("a.b (c) [d] $1")).toBe("a\\.b \\(c\\) \\[d\\] \\$1");
    expect(new RegExp(escapeRegex("x+y?")).test("x+y?")).toBe(true);
  });
});

describe("tagResults", () => {
  const row = (id: number, old: string, n: string) => ({ id, old, new: n, conflicts: [], warnings: [] });
  it("parses changed rows like typed text", () => {
    const r = tagResults([row(1, "a; b", "a; c"), row(2, "same", "same")], "artists");
    expect([...r.values]).toEqual([[1, ["a", "c"]]]);
    expect(r.errors.size).toBe(0);
  });
  it("rejects what the field rejects", () => {
    const r = tagResults([row(1, "3", "3a"), row(2, "4", "")], "track_no");
    expect(r.errors.get(1)).toMatch(/whole number/);
    expect(r.values.get(2)).toBeNull();
  });
});

describe("nextSeq", () => {
  it("always grows", () => {
    const a = nextSeq();
    const b = nextSeq();
    expect(b).toBeGreaterThan(a);
    expect(Number.isSafeInteger(b)).toBe(true);
  });
});

describe("renameView", () => {
  const issue = (message: string) => ({ kind: "Duplicate", message });
  it("puts each row in the target's column with its first problem", () => {
    const v = renameView(
      [
        { id: 1, old: "a", new: "b", conflicts: [], warnings: [] },
        { id: 2, old: "c", new: "c", conflicts: [issue("Same name as row 3")], warnings: [issue("USB")] },
        { id: 3, old: "d", new: "e", conflicts: [], warnings: [issue("USB")] },
      ] as RenameRow[],
      "file_name",
    );
    expect(v.column).toBe("fileName");
    expect(v.rows.get(1)).toEqual({ old: "a", new: "b", problem: undefined, conflict: false });
    expect(v.rows.get(2)).toMatchObject({ problem: "Same name as row 3", conflict: true });
    expect(v.rows.get(3)).toMatchObject({ problem: "USB", conflict: false });
  });
  it("counts a value the tag field rejects as a conflict", () => {
    const v = renameView([{ id: 1, old: "3", new: "three", conflicts: [], warnings: [] }], "track_no");
    expect(v.column).toBe("track");
    expect(v.rows.get(1)?.conflict).toBe(true);
  });
});

describe("splitTrack", () => {
  it("reads the number a text starts with and keeps the rest", () => {
    expect(splitTrack("[#29 - Saint Seiya Symphonic Orchestra HD] Pegasus")).toEqual({ track: 29, rest: "[Saint Seiya Symphonic Orchestra HD] Pegasus" });
    expect(splitTrack("01 - Intro")).toEqual({ track: 1, rest: "Intro" });
    expect(splitTrack("02. Song")).toEqual({ track: 2, rest: "Song" });
    expect(splitTrack("03_Song")).toEqual({ track: 3, rest: "Song" });
    expect(splitTrack("#7 Song")).toEqual({ track: 7, rest: "Song" });
    expect(splitTrack("(12) Song")).toEqual({ track: 12, rest: "Song" });
    expect(splitTrack("[4] Song")).toEqual({ track: 4, rest: "Song" });
    expect(splitTrack("05")).toEqual({ track: 5, rest: "" });
    expect(splitTrack("01 Intro")).toEqual({ track: 1, rest: "Intro" });
  });
  it("ignores texts that do not start with a track number", () => {
    expect(splitTrack("[Saint Seiya Symphonic Orchestra HD] Pegasus 3rd Movement")).toBeNull();
    expect(splitTrack("1999 - Song")).toBeNull();
    expect(splitTrack("1st Movement")).toBeNull();
    expect(splitTrack("00 Hidden")).toBeNull();
    expect(splitTrack("")).toBeNull();
  });
  it("ignores disc-track numbers and titles that only start with a number", () => {
    expect(splitTrack("1-01 Intro")).toBeNull();
    expect(splitTrack("1.01 Song")).toBeNull();
    expect(splitTrack("3.14 Pi")).toBeNull();
    expect(splitTrack("1/12 Song")).toBeNull();
    expect(splitTrack("99 Luftballons")).toBeNull();
    expect(splitTrack("7 Rings")).toBeNull();
    expect(splitTrack("911")).toBeNull();
    expect(splitTrack("22")).toBeNull();
  });
});

describe("stem", () => {
  it("drops only the extension", () => {
    expect(stem("01 - Intro.mp3")).toBe("01 - Intro");
    expect(stem("Mr. Blue.flac")).toBe("Mr. Blue");
    expect(stem("noext")).toBe("noext");
    expect(stem(".hidden")).toBe(".hidden");
  });
});
