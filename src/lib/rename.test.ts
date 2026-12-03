import { describe, expect, it } from "vitest";
import { cleanupPattern, escapeRegex, nextSeq, tagResults } from "./rename";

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
