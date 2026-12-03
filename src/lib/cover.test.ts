import { describe, expect, it } from "vitest";
import { decide, formatBytes, parseMaxDim, parseQuality, planCovers, undecided } from "./cover";
import type { CoverGroup, Track } from "../types";

const t = (id: number, front: boolean) => ({ id, front_cover: front }) as Track;
const byId = new Map([t(1, false), t(2, true), t(3, false), t(4, false), t(5, true)].map((x) => [x.id, x]));
const groups: CoverGroup[] = [
  { artist: "A", album: "One", ids: [1, 2], current: [2, "h"] },
  { artist: "B", album: "Two", ids: [3, 4], current: null },
  { artist: "C", album: "Three", ids: [5], current: [5, "h"] },
];

describe("cover choices", () => {
  it("only groups with art wait for Replace or Keep", () => {
    expect(undecided(groups, ["k1", "k2", "k3"], [], byId)).toEqual([0, 2]);
    // A skipped group asks nothing.
    expect(undecided(groups, [null, "k2", "k3"], [], byId)).toEqual([2]);
  });
  it("Keep leaves files with a cover alone; Replace writes all; skipped groups write nothing", () => {
    expect(planCovers(groups, ["k1", "k2", null], ["keep"], byId)).toEqual([
      { ids: [1], source: { kind: "candidate", key: "k1" } },
      { ids: [3, 4], source: { kind: "candidate", key: "k2" } },
    ]);
    expect(planCovers(groups, ["k1", null, "k3"], ["replace", undefined, "keep"], byId)).toEqual([
      { ids: [1, 2], source: { kind: "candidate", key: "k1" } },
    ]);
  });
  it("applies a choice to all remaining groups with art", () => {
    expect(decide([], 0, "keep", true, groups, byId)).toEqual(["keep", undefined, "keep"]);
    expect(decide([undefined, undefined, "replace"], 0, "keep", true, groups, byId)).toEqual(["keep", undefined, "replace"]);
    expect(decide([], 0, "replace", false, groups, byId)).toEqual(["replace", undefined, undefined]);
  });
});

describe("cover settings", () => {
  it("validates size and quality", () => {
    expect(parseMaxDim("1200")).toEqual({ value: 1200 });
    expect(parseMaxDim("50")).toHaveProperty("error");
    expect(parseMaxDim("12.5")).toHaveProperty("error");
    expect(parseQuality(" 85 ")).toEqual({ value: 85 });
    expect(parseQuality("0")).toHaveProperty("error");
    expect(parseQuality("101")).toHaveProperty("error");
  });
  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(250_000)).toBe("244 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});
