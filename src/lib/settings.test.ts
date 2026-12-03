import { describe, expect, it } from "vitest";
import type { Track } from "../types";
import { isMissing, quickFilter, quickFilterCount, NO_QUICK_FILTERS } from "./filter";
import { DEFAULT_SETTINGS, deletePreset, parseSettings, presetNameError, savePreset, type PresetRule, type Settings } from "./settings";

function track(p: Partial<Track>): Track {
  return {
    id: 1, path: "/m/x.mp3", file_name: "x.mp3", folder: "/m", format: "Mp3", tag_type: "ID3v2",
    other_tags: [], track_no: 1, track_total: null, disc_no: null, disc_total: null, title: "T",
    artists: ["A"], album_artist: null, album: "Al", date: null, genres: [], has_cover: true, cover_hash: "ab", front_cover: true,
    duration_ms: 0, bitrate_kbps: null, sample_rate_hz: null, size_bytes: 0, modified_ms: 0, ...p,
  };
}

const rule: PresetRule = {
  target: "file_name", mode: "pattern", find: "%artist% - %title%", replace: "", regex: false,
  case_sensitive: false, trim: true, collapse_spaces: true, case: "title", dedupe: true,
};

describe("settings", () => {
  it("round-trips through JSON", () => {
    const s: Settings = {
      ...DEFAULT_SETTINGS, theme: "dark", rowHeight: 48, columns: ["title", "cover", "fileName"],
      widths: { title: 300, cover: 40 }, sort: { column: "album", dir: "desc" }, lastFolder: "/Music",
      safeMode: true, coverMaxDim: 800, coverQuality: 70, portableWarnings: false, cleanupPhrases: ["Live"],
      presets: [{ name: "Tidy", rule }],
    };
    expect(parseSettings(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });
  it("clamps the row height and maps the old density setting to its height", () => {
    expect(parseSettings({ rowHeight: 500 }).rowHeight).toBe(96);
    expect(parseSettings({ rowHeight: 1 }).rowHeight).toBe(22);
    expect(parseSettings({ density: "comfortable" }).rowHeight).toBe(32);
    expect(parseSettings({ density: "compact" }).rowHeight).toBe(26);
  });
  it("falls back to defaults for a missing or corrupt file", () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings("garbage")).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings([1, 2])).toEqual(DEFAULT_SETTINGS);
  });
  it("replaces each invalid value with its default and keeps the valid ones", () => {
    const s = parseSettings({
      theme: "neon", rowHeight: "tall", columns: ["title", "nope", "title", 7], widths: { title: 1e9, cover: -5, bogus: 10, album: "x" },
      sort: { column: "title", dir: "sideways" }, lastFolder: 5, safeMode: "yes", coverMaxDim: 99999, coverQuality: 85,
      cleanupPhrases: ["Live", "", 3], presets: [{ name: " A ", rule }, { name: "A", rule }, { name: "", rule }, { name: "B" }, "x"],
    });
    expect(s.theme).toBe("system");
    expect(s.rowHeight).toBe(26);
    expect(s.columns).toEqual(["title"]);
    expect(s.widths).toEqual({ title: 2000, cover: 24 });
    expect(s.sort).toBeNull();
    expect(s.lastFolder).toBeNull();
    expect(s.safeMode).toBe(false);
    expect(s.coverMaxDim).toBe(1200);
    expect(s.coverQuality).toBe(85);
    expect(s.cleanupPhrases).toEqual(["Live"]);
    expect(s.presets.map((p) => p.name)).toEqual(["A"]);
  });
  it("ignores names inherited from Object, which are not columns", () => {
    const s = parseSettings({ columns: ["toString", "title"], widths: { constructor: 50, valueOf: 60 }, sort: { column: "constructor", dir: "asc" } });
    expect(s.columns).toEqual(["title"]);
    expect(s.widths).toEqual({});
    expect(s.sort).toBeNull();
  });
  it("an empty column list keeps the default columns", () => {
    expect(parseSettings({ columns: [] }).columns).toEqual(DEFAULT_SETTINGS.columns);
  });
});

describe("presets", () => {
  it("saves, loads, replaces by name and deletes", () => {
    let p = savePreset([], "  Tidy ", rule);
    expect(p).toEqual([{ name: "Tidy", rule }]);
    p = savePreset(p, "Other", { ...rule, mode: "replace_text", find: "a", replace: "b" });
    p = savePreset(p, "Tidy", { ...rule, case: "upper" });
    expect(p.map((x) => x.name)).toEqual(["Tidy", "Other"]);
    expect(p[0].rule.case).toBe("upper");
    // Loading gives an independent copy.
    expect(parseSettings({ presets: p }).presets).toEqual(p);
    expect(deletePreset(p, "Tidy").map((x) => x.name)).toEqual(["Other"]);
    expect(deletePreset(p, "missing")).toEqual(p);
  });
  it("checks names", () => {
    expect(presetNameError("  ")).toBe("Enter a name.");
    expect(presetNameError("x".repeat(61))).toMatch(/60/);
    expect(presetNameError("Tidy")).toBeNull();
  });
});

describe("quick filters", () => {
  it("no filter passes everything", () => {
    expect(quickFilter(track({}), NO_QUICK_FILTERS, false)).toBe(true);
    expect(quickFilterCount(NO_QUICK_FILTERS)).toBe(0);
  });
  it("missing cover", () => {
    const q = { ...NO_QUICK_FILTERS, missing: ["cover" as const] };
    expect(quickFilter(track({ cover_hash: null }), q, false)).toBe(true);
    expect(quickFilter(track({}), q, false)).toBe(false);
    // Cover and a tag: missing either one matches.
    const both = { ...NO_QUICK_FILTERS, missing: ["cover" as const, "title" as const] };
    expect(quickFilter(track({ title: null }), both, false)).toBe(true);
    expect(quickFilter(track({}), both, false)).toBe(false);
  });
  it("missing tags: blank text, empty lists and no number count as missing", () => {
    expect(isMissing(track({ title: "  " }), "title")).toBe(true);
    expect(isMissing(track({ title: null }), "title")).toBe(true);
    expect(isMissing(track({ artists: [] }), "artists")).toBe(true);
    expect(isMissing(track({ artists: [""] }), "artists")).toBe(true);
    expect(isMissing(track({ album: null }), "album")).toBe(true);
    expect(isMissing(track({ track_no: null }), "track_no")).toBe(true);
    expect(isMissing(track({ track_no: 0 }), "track_no")).toBe(false);
    expect(isMissing(track({}), "title")).toBe(false);
  });
  it("several missing fields match a row missing any of them", () => {
    const q = { ...NO_QUICK_FILTERS, missing: ["title" as const, "album" as const] };
    expect(quickFilter(track({ album: null }), q, false)).toBe(true);
    expect(quickFilter(track({ title: null }), q, false)).toBe(true);
    expect(quickFilter(track({ artists: [] }), q, false)).toBe(false);
  });
  it("unsaved edits, and filters combine with AND", () => {
    const q = { missing: ["cover" as const], unsaved: true };
    expect(quickFilter(track({ cover_hash: null }), q, true)).toBe(true);
    expect(quickFilter(track({ cover_hash: null }), q, false)).toBe(false);
    expect(quickFilter(track({}), q, true)).toBe(false);
    expect(quickFilterCount({ missing: ["cover", "title"], unsaved: true })).toBe(2);
  });
});
