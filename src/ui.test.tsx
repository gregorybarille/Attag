// @vitest-environment happy-dom
// Component tests: the whole app rendered into happy-dom, with the Tauri calls mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { render } from "@solidjs/web";
import type { RenameRule, SaveItem, Track } from "./types";

// Mocked IPC -------------------------------------------------------------------

type Channel = { cb: (e: unknown) => void };
let tracks: Track[] = [];
const calls: { cmd: string; args: Record<string, unknown> }[] = [];

/** A stand-in for Rust's rename preview: plain text replace over the values with their edits. */
function preview(args: { rule: RenameRule; ids: number[]; edits: SaveItem[] }) {
  const field = args.rule.target === "file_name" ? "file_name" : args.rule.target;
  const rows = args.ids.map((id) => {
    const t = tracks.find((x) => x.id === id)!;
    const edit = args.edits.find((e) => e.id === id)?.edits.find((e) => e.field === field);
    const old = String(edit ? edit.value : (t as unknown as Record<string, unknown>)[field] ?? "");
    const n = args.rule.find ? old.split(args.rule.find).join(args.rule.replace) : old;
    return { id, old, new: n, conflicts: [], warnings: [] };
  });
  const changed = rows.filter((r) => r.new !== r.old).length;
  return { rows, changed, unchanged: rows.length - changed, conflicts: 0, error: null };
}

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    cb: (e: unknown) => void;
    constructor(cb: (e: unknown) => void) {
      this.cb = cb;
    }
  },
  convertFileSrc: (p: string) => `cover://${p}`,
  invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    if (cmd === "import_paths") {
      const ch = args.onEvent as Channel;
      ch.cb({ kind: "batch", tracks, errors: [], done: tracks.length });
      ch.cb({ kind: "finished", summary: { imported: tracks.length, failed: 0, cancelled: false } });
      return { imported: tracks.length, failed: 0, cancelled: false };
    }
    if (cmd === "rename_preview") return preview(args as never);
    if (cmd === "history_list") return [];
    return null;
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => ["/m"], confirm: async () => true }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }) }));

// happy-dom 21 skips a falsy textContent, so the number 0 leaves no text node (browsers write "0")
// and Solid's next update of that text fails. Convert to a string first, as the DOM spec does.
const textContent = Object.getOwnPropertyDescriptor(Element.prototype, "textContent")!;
Object.defineProperty(Element.prototype, "textContent", {
  ...textContent,
  set(v: unknown) {
    textContent.set!.call(this, v == null ? "" : String(v));
  },
});

const { App } = await import("./App");

// Helpers ----------------------------------------------------------------------

const track = (id: number, title: string, file_name = `${id}.mp3`): Track => ({
  id, path: `/m/${file_name}`, file_name, folder: "/m", format: "Mp3", tag_type: "ID3v2", other_tags: [],
  track_no: null, track_total: null, disc_no: null, disc_total: null, title, artists: [], album_artist: null,
  album: null, date: null, genres: [], has_cover: false, cover_hash: null, front_cover: false, duration_ms: 0,
  bitrate_kbps: null, sample_rate_hz: null, size_bytes: 0, modified_ms: 0,
});

let root: HTMLDivElement;
let dispose: () => void;

/** Lets promises, timers up to `ms` and Solid's queue settle. */
async function settle(ms = 0) {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, i === 0 ? ms : 0));
    flush();
  }
}

const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel);
const button = (label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label);
/** The grid row showing track `id` (rows are in import order in these tests). */
const row = (id: number) => q(`[role=row][aria-rowindex="${id + 1}"]`)!;
/** The cell of a row under the header named `label`. */
function cell(id: number, label: string) {
  const headers = [...root.querySelectorAll("[role=columnheader]")].map((h) => h.getAttribute("aria-label"));
  return row(id).querySelectorAll<HTMLElement>("[role=gridcell]")[headers.indexOf(label)];
}
function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
/** Edits a cell through its editor, as a double-click then Enter would. */
async function editCell(id: number, label: string, value: string) {
  cell(id, label).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await settle();
  const input = cell(id, label).querySelector("input")!;
  type(input, value);
  // Typing and Enter are separate events in a browser; Solid applies the typed text in between.
  await settle();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
}
const findInput = () =>
  [...root.querySelectorAll("label")].find((l) => l.querySelector("span")?.textContent === "Find")!.querySelector("input")!;
const previews = () => calls.filter((c) => c.cmd === "rename_preview");

async function load(list: Track[]) {
  tracks = list;
  button("Open files")!.click();
  await settle();
}

beforeEach(() => {
  calls.length = 0;
  root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <App />, root);
});
afterEach(() => {
  dispose();
  root.remove();
});

// Tests ------------------------------------------------------------------------

describe("Power Rename in the table", () => {
  it("opens on Title and shows removed text struck through and added text in the Title cells", async () => {
    await load([track(1, "Song (Live)"), track(2, "Other")]);
    button("Power Rename")!.click();
    await settle();
    type(findInput(), "(Live)");
    const replace = [...root.querySelectorAll("label")].find((l) => l.querySelector("span")?.textContent === "Replace with")!.querySelector("input")!;
    type(replace, "(Studio)");
    await settle(200);

    expect((previews().at(-1)!.args.rule as RenameRule).target).toBe("title");
    const c = cell(1, "Title");
    expect(c.querySelector(".line-through")?.textContent).toBe("Live");
    expect(c.querySelector(".text-success")?.textContent).toBe("Studio");
    expect(c.textContent).toContain("removed:");
    // A row the rule does not change shows its plain value.
    expect(cell(2, "Title").querySelector(".line-through")).toBeNull();
    expect(cell(2, "Title").textContent).toBe("Other");
  });

  it("previews from unsaved edits in scope, and an edit outside the scope requests nothing new", async () => {
    await load([track(1, "Alpha"), track(2, "Beta")]);
    row(1).click();
    await settle();
    button("Power Rename")!.click();
    await settle();
    type(findInput(), "a");
    await settle(200);
    const before = previews().length;
    expect(before).toBeGreaterThan(0);

    await editCell(2, "Title", "Beta edited");
    await settle(200);
    expect(cell(2, "Title").textContent).toBe("Beta edited");
    expect(previews().length).toBe(before);

    await editCell(1, "Title", "Alpha edited");
    await settle(200);
    expect(previews().length).toBe(before + 1);
    expect(previews().at(-1)!.args.edits).toEqual([{ id: 1, edits: [{ field: "title", value: "Alpha edited" }] }]);
    expect(cell(1, "Title").querySelector(".line-through")?.textContent).toBe("a");
  });
});

describe("quick fills", () => {
  it("sets track numbers and titles from file names as unsaved edits, skipping names without one", async () => {
    await load([track(1, "x", "01 - Intro.mp3"), track(2, "y", "[#29 - Album] Song.mp3"), track(3, "z", "7 Rings.mp3")]);
    button("Power Rename")!.click();
    await settle();
    button("Track number and title from file name")!.click();
    await settle();
    expect(cell(1, "Track number").textContent).toBe("1");
    expect(cell(1, "Title").textContent).toBe("Intro");
    expect(cell(2, "Track number").textContent).toBe("29");
    expect(cell(2, "Title").textContent).toBe("[Album] Song");
    expect(cell(3, "Title").textContent).toBe("z");
    expect(root.textContent).toContain("Set from 2 file names");
  });
});

describe("batch edit", () => {
  it("opens from the toolbar for one row, hints how to select more, and can be closed after the selection is cleared", async () => {
    await load([track(1, "A"), track(2, "B")]);
    row(1).click();
    await settle();
    expect(root.textContent).toContain("Shift-click more rows to edit them together");
    expect(root.textContent).not.toContain("Edit 1 file");

    button("Edit selected files")!.click();
    await settle();
    expect(root.textContent).toContain("Edit 1 file");

    // Cmd/Ctrl+click on the only selected row clears the selection.
    row(1).dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true, ctrlKey: true }));
    await settle();
    expect(root.textContent).not.toContain("Edit 1 file");
    const toggle = button("Edit selected files")!;
    expect(toggle.disabled).toBe(false);
    toggle.click();
    await settle();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.disabled).toBe(true);
  });

  it("opens by itself for two rows and applies only the changed field to both", async () => {
    await load([track(1, "A"), track(2, "B")]);
    row(1).click();
    await settle();
    row(2).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await settle();
    expect(root.textContent).toContain("Edit 2 files");
    const album = [...root.querySelectorAll("aside label")].find((l) => l.textContent?.startsWith("Album"))!.querySelector("input")!;
    type(album, "Same");
    await settle();
    button("Apply to 2 files")!.click();
    await settle();
    expect(cell(1, "Album").textContent).toBe("Same");
    expect(cell(2, "Album").textContent).toBe("Same");
    expect(cell(1, "Title").textContent).toBe("A");
  });
});

describe("other tags", () => {
  it("names the extra tag types and explains them", async () => {
    const t = { ...track(1, "A"), other_tags: ["ID3v1"] };
    await load([t]);
    const badge = cell(1, "Other tags").querySelector("span")!;
    expect(badge.textContent).toBe("ID3v1");
    expect(badge.getAttribute("title")).toContain("Attag edits only its ID3v2 tag");
  });
});
