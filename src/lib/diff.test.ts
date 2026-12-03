import { describe, expect, it } from "vitest";
import { diff } from "./diff";

describe("diff", () => {
  it("finds the changed middle", () => {
    expect(diff("Song (Official Video)", "Song")).toEqual({ prefix: "Song", removed: " (Official Video)", added: "", suffix: "" });
    expect(diff("01 a", "01 - a")).toEqual({ prefix: "01 ", removed: "", added: "- ", suffix: "a" });
    expect(diff("same", "same")).toEqual({ prefix: "same", removed: "", added: "", suffix: "" });
  });
  it("never splits a surrogate pair and handles repeats", () => {
    expect(diff("a🎵b", "a🎶b")).toEqual({ prefix: "a", removed: "🎵", added: "🎶", suffix: "b" });
    expect(diff("aaa", "aa")).toEqual({ prefix: "aa", removed: "a", added: "", suffix: "" });
  });
});

describe("diff across Unicode forms", () => {
  it("compares composed text, so a decomposed name does not mark everything changed", () => {
    expect(diff("Café Vidéo officielle", "Café Vidéo off")).toEqual({
      prefix: "Café Vidéo off", removed: "icielle", added: "", suffix: "",
    });
  });
});
