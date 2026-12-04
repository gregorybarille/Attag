// @vitest-environment happy-dom
// Component tests: the whole app rendered into happy-dom, with the Tauri calls mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { render } from "@solidjs/web";
import type { RenameRule, SaveItem, Track } from "./types";

// Mocked IPC -------------------------------------------------------------------

type Channel = { cb: (e: unknown) => void };
let tracks: Track[] = [];
/** Rows whose save fails. */
const failIds = new Set<number>();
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
  // Like Rust: only rows that change or have an issue are sent.
  return { rows: rows.filter((r) => r.new !== r.old), changed, unchanged: rows.length - changed, conflicts: 0, error: null };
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
    if (cmd === "rename_preview") {
      // A test can hold the reply, to change the form while it is on its way.
      if (holdPreview) return new Promise((r) => (releasePreview = () => r(preview(args as never))));
      return preview(args as never);
    }
    if (cmd === "save_tags") {
      if (hangSave) return new Promise(() => {});
      const items = args.items as SaveItem[];
      const results = items.map((it) =>
        failIds.has(it.id)
          ? { id: it.id, track: null, error: { kind: failKind, message: failKind === "Write" ? "Read-only file" : "The file changed on disk." } }
          : { id: it.id, track: tracks.find((t) => t.id === it.id)!, error: null },
      );
      const ch = args.onEvent as Channel;
      ch.cb({ kind: "batch", results, done: results.length });
      const summary = { succeeded: results.filter((r) => !r.error).length, failed: failIds.size, cancelled: false };
      ch.cb({ kind: "finished", summary });
      return summary;
    }
    if (cmd === "rename_apply") {
      const expected = args.expected as Record<number, string>;
      const results = Object.entries(expected).map(([id, name]) => {
        const i = tracks.findIndex((x) => x.id === Number(id));
        // Like Rust's session, later previews see the new name.
        tracks[i] = { ...tracks[i], file_name: name, path: `/m/${name}` };
        return { id: tracks[i].id, track: tracks[i], error: null };
      });
      const ch = args.onEvent as Channel;
      ch.cb({ kind: "batch", results, done: results.length });
      const summary = { succeeded: results.length, failed: 0, cancelled: false };
      ch.cb({ kind: "finished", summary });
      return summary;
    }
    if (cmd === "reload_tracks") return (args.ids as number[]).map((id) => ({ id, track: tracks.find((t) => t.id === id)!, error: null }));
    if (cmd === "cover_search") {
      const ch = args.onEvent as Channel;
      const ids = args.ids as number[];
      ch.cb({ kind: "groups", groups: [{ artist: "Art", album: "Alb", ids, current: null }], skipped: [] });
      ch.cb({ kind: "found", group: 0, candidates: [{ key: "c1", source: "MusicBrainz", width: 1200, height: 1200, format: "JPEG", bytes: 1 }] });
      const summary = { groups: 1, found: 1, failed: 0, cancelled: false, requests: 0 };
      ch.cb({ kind: "finished", summary });
      return summary;
    }
    if (cmd === "cover_write") {
      const items = args.items as { ids: number[] }[];
      const results = items.flatMap((i) => i.ids).map((id) => ({ id, track: { ...tracks.find((t) => t.id === id)!, cover_hash: "ff", front_cover: true }, error: null }));
      const ch = args.onEvent as Channel;
      ch.cb({ kind: "batch", results, done: results.length });
      const summary = { succeeded: results.length, failed: 0, cancelled: false };
      ch.cb({ kind: "finished", summary });
      return summary;
    }
    if (cmd === "history_list") return [];
    return null;
  },
}));
// Each question asked is recorded; the answer is `confirmAnswer`.
const asked: string[] = [];
let confirmAnswer = true;
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: async () => ["/m"],
  confirm: async (m: string) => (asked.push(m), confirmAnswer),
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
// The window's close handler, so a test can send a close request.
let closeHandler: ((e: { preventDefault: () => void }) => Promise<void>) | null = null;
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async (h: typeof closeHandler) => ((closeHandler = h), () => {}) }),
}));
/** Sends a close request; true when the app stopped it. */
async function requestClose() {
  let prevented = false;
  await closeHandler!({ preventDefault: () => (prevented = true) });
  return prevented;
}
let hangSave = false;
let failKind = "Write";
let holdPreview = false;
let releasePreview: (() => void) | null = null;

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
  failIds.clear();
  asked.length = 0;
  confirmAnswer = true;
  hangSave = false;
  failKind = "Write";
  holdPreview = false;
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
  it("opens from the selection bar for one row, and closes when the selection is cleared without reopening later", async () => {
    await load([track(1, "A"), track(2, "B")]);
    expect(q('[role=toolbar][aria-label="Selected rows"]')).toBeNull();
    row(1).click();
    await settle();
    expect(q('[role=toolbar][aria-label="Selected rows"]')?.textContent).toContain("1 selected");
    expect(root.textContent).not.toContain("Edit 1 file");

    button("Edit tags")!.click();
    await settle();
    expect(root.textContent).toContain("Edit 1 file");

    button("Clear selection")!.click();
    await settle();
    expect(root.textContent).not.toContain("Edit 1 file");
    expect(q('[role=toolbar][aria-label="Selected rows"]')).toBeNull();
    // Selecting one row again shows the bar but does not reopen the panel.
    row(2).click();
    await settle();
    expect(root.textContent).not.toContain("Edit 1 file");
  });

  it("stays open while the filter only hides the selected row", async () => {
    await load([track(1, "Alpha"), track(2, "Beta")]);
    row(1).click();
    await settle();
    button("Edit tags")!.click();
    await settle();
    const filter = q<HTMLInputElement>('input[aria-label="Filter rows"]')!;
    type(filter, "Beta");
    await settle(200);
    expect(root.textContent).not.toContain("Edit 1 file");
    type(filter, "");
    await settle(200);
    expect(root.textContent).toContain("Edit 1 file");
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

describe("batch edit shared values", () => {
  it("show what the rows share, unsaved edits included, and follow edits and undo", async () => {
    await load([{ ...track(1, "A"), album: "X" }, { ...track(2, "B"), album: "X" }]);
    row(1).click();
    await settle();
    row(2).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await settle();
    const field = (label: string) => [...root.querySelectorAll("aside label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
    expect(field("Album").value).toBe("X");
    expect(field("Title").placeholder).toBe("(multiple values)");
    await editCell(1, "Album", "Y");
    expect(field("Album").value).toBe("");
    expect(field("Album").placeholder).toBe("(multiple values)");
    await editCell(2, "Album", "Y");
    expect(field("Album").value).toBe("Y");
    button("Undo edit")!.click();
    await settle();
    expect(field("Album").placeholder).toBe("(multiple values)");
  });
});

describe("other tags", () => {
  it("names the extra tag types and explains them", async () => {
    const t = { ...track(1, "A"), other_tags: ["ID3v1"] };
    await load([t]);
    const badge = cell(1, "Other tags").querySelector("span")!;
    expect(badge.textContent).toBe("ID3v1");
    expect(badge.dataset.tip).toContain("Attag edits only its ID3v2 tag");
  });
});

describe("column auto-fit", () => {
  // happy-dom cannot measure text: 7 px per character stands in for the canvas.
  beforeEach(() => {
    HTMLCanvasElement.prototype.getContext = (() => ({ font: "", measureText: (t: string) => ({ width: t.length * 7 }) })) as never;
  });
  const width = (id: string) => root.querySelector<HTMLElement>("[role=grid]")!.parentElement!.style.getPropertyValue(`--w-${id}`);
  const edge = (label: string) => root.querySelector(`[role=columnheader][aria-label="${label}"] [data-tip^="Drag to resize"]`)!;

  it("double-clicking a header edge fits the longest value of all rows, unsaved edits included", async () => {
    await load([track(1, "Short"), track(2, "A title of exactly thirty chars")]);
    edge("Title").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    expect(width("title")).toBe(`${31 * 7 + 18}px`);

    await editCell(1, "Title", "x".repeat(50));
    edge("Title").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    expect(width("title")).toBe(`${50 * 7 + 18}px`);
  });

  it("fits to the header label when the values are shorter, and Alt+Enter on a header does the same", async () => {
    await load([track(1, "A")]);
    const h = root.querySelector<HTMLElement>('[role=columnheader][aria-label="Track number"]')!;
    h.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true }));
    await settle();
    expect(width("track")).toBe(`${"Track number".length * 7 + 30}px`);
  });
});

describe("disabled buttons", () => {
  it("keep their tooltip text and still receive the pointer", async () => {
    await load([track(1, "A")]);
    const save = [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Save")!;
    expect(save.disabled).toBe(true);
    expect(save.dataset.tip).toContain("Save all edits");
    expect(save.className).not.toContain("pointer-events-none");
  });
});

describe("ticks", () => {
  const box = (id: number) => row(id).querySelector<HTMLInputElement>('input[type=checkbox]')!;
  it("Shift-tick adds the range from the last tick and keeps earlier ticks", async () => {
    await load([track(1, "A"), track(2, "B"), track(3, "C"), track(4, "D")]);
    box(1).click();
    await settle();
    box(3).click();
    await settle();
    box(4).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await settle();
    expect([1, 2, 3, 4].map((id) => row(id).getAttribute("aria-selected"))).toEqual(["true", "false", "true", "true"]);
  });

  it("make room under the last row while the selection bar shows", async () => {
    await load([track(1, "A"), track(2, "B")]);
    const body = () => q<HTMLElement>("[role=row][aria-rowindex='2']")!.parentElement!;
    const before = parseInt(body().style.height);
    box(1).click();
    await settle();
    expect(parseInt(body().style.height)).toBeGreaterThan(before + 40);
  });

  const all = () => q<HTMLInputElement>('[role=columnheader] ~ * input, input[aria-label="Select all rows"]')!;

  it("ticking rows selects them, and the header box shows some, selects all and clears", async () => {
    await load([track(1, "A"), track(2, "B"), track(3, "C")]);
    box(1).click();
    await settle();
    box(3).click();
    await settle();
    expect(box(1).checked && box(3).checked && !box(2).checked).toBe(true);
    expect(root.textContent).toContain("Edit 2 files");
    expect(all().indeterminate).toBe(true);

    all().click();
    await settle();
    expect([1, 2, 3].every((id) => box(id).checked)).toBe(true);
    expect(all().checked).toBe(true);
    expect(all().indeterminate).toBe(false);

    all().click();
    await settle();
    expect([1, 2, 3].some((id) => box(id).checked)).toBe(false);
    expect(all().checked).toBe(false);
  });
});

describe("status dots", () => {
  const dot = (id: number) => row(id).querySelector('[role=img]')!.getAttribute("aria-label");

  it("shows as opened, editing, unsaved, saved and save failed", async () => {
    await load([track(1, "A"), track(2, "B"), track(3, "C")]);
    expect(dot(1)).toBe("As opened");

    cell(1, "Title").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    expect(dot(1)).toBe("Editing");
    const input = cell(1, "Title").querySelector("input")!;
    type(input, "A2");
    await settle();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(dot(1)).toBe("Unsaved edits");

    await editCell(2, "Title", "B2");
    failIds.add(2);
    // The Save button shows the unsaved count after its label.
    [...root.querySelectorAll("button")].find((b) => /^Save\d/.test(b.textContent ?? ""))!.click();
    await settle(50);
    expect(dot(1)).toBe("Saved");
    expect(dot(2)).toBe("Save failed");
    expect(dot(3)).toBe("As opened");
  });
});

describe("toolbar", () => {
  it("puts library actions on top, table actions below, and Clear list, Log and History in the More menu", async () => {
    await load([track(1, "A")]);
    const names = (sel: string) => [...root.querySelectorAll(`${sel} button`)].map((b) => b.textContent?.trim() || b.getAttribute("aria-label"));
    expect(names("header")).toEqual(["Open folder", "Open files", "More", "Settings", "Help"]);
    expect(names("header + div")).toEqual(expect.arrayContaining(["Missing…", "Columns", "Power Rename", "Undo edit", "Redo edit"]));
    expect(button("Remove from list")).toBeUndefined();
    expect(button("Unsaved")).toBeUndefined();

    button("More")!.click();
    await settle();
    expect(root.textContent).toContain("Clear listfiles stay on disk");
    button("Logresults, failed files")!.click();
    await settle();
    expect(q("aside h2")?.textContent).toBe("Log");

    button("Help")!.click();
    await settle();
    button("Keyboard shortcuts?")!.click();
    await settle();
    expect(root.textContent).toContain("Show this list");
  });

  it("labels every action with text; only well-known symbols are icon-only", async () => {
    await load([track(1, "A")]);
    row(1).click();
    await settle();
    const iconOnly = [...root.querySelectorAll<HTMLButtonElement>("header button, header + div button, [role=toolbar] button")]
      .filter((b) => !b.textContent?.trim())
      .map((b) => b.getAttribute("aria-label"));
    expect(iconOnly.sort()).toEqual(["Clear selection", "Help", "More", "Redo edit", "Settings", "Undo edit"]);
  });
});

describe("tooltips", () => {
  const tooltip = () => document.querySelector("[role=tooltip]")?.textContent ?? null;
  const hover = (el: Element) => el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
  const leave = (el: Element) => el.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));

  it("show after 300 ms, then at once for the next button, and point the element at the tip", async () => {
    await load([track(1, "A")]);
    const settings = button("Settings")!;
    expect(settings.hasAttribute("title")).toBe(false);
    hover(settings);
    await settle(100);
    expect(tooltip()).toBeNull();
    await settle(250);
    expect(tooltip()).toBe("Settings");
    expect(settings.getAttribute("aria-describedby")).toBe(document.querySelector("[role=tooltip]")!.id);

    leave(settings);
    await settle();
    expect(tooltip()).toBeNull();
    expect(settings.hasAttribute("aria-describedby")).toBe(false);
    hover(button("Help")!);
    await settle();
    expect(tooltip()).toBe("Help");
  });

  it("drop a tip the element no longer has, such as Unsaved edit after a save", async () => {
    await load([track(1, "A")]);
    await editCell(1, "Title", "B");
    expect(cell(1, "Title").dataset.tip).toBe("Unsaved edit");
    hover(cell(1, "Title"));
    await settle(350);
    expect(tooltip()).toBe("Unsaved edit");
    leave(cell(1, "Title"));
    [...root.querySelectorAll<HTMLButtonElement>("header + div button")].find((b) => /^Save\d/.test(b.textContent!.trim()))!.click();
    await settle(50);
    expect(cell(1, "Title").hasAttribute("data-tip")).toBe(false);
    await settle(600);
    hover(cell(1, "Title"));
    await settle(350);
    expect(tooltip()).toBeNull();
  });

  it("show on keyboard focus of the element itself, not of a field inside it", async () => {
    await load([track(1, "A")]);
    const wrap = document.createElement("div");
    wrap.dataset.tip = "Outer";
    const input = document.createElement("input");
    wrap.append(input);
    document.body.append(wrap);
    input.focus();
    await settle();
    expect(tooltip()).toBeNull();
    wrap.remove();
  });

  it("hide on press", async () => {
    await load([track(1, "A")]);
    hover(button("Settings")!);
    await settle(350);
    expect(tooltip()).toBe("Settings");
    button("Settings")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await settle();
    expect(tooltip()).toBeNull();
  });
});

describe("closing the window", () => {
  it("asks about unsaved edits, and Cancel keeps the window", async () => {
    await load([track(1, "A")]);
    expect(await requestClose()).toBe(false);
    expect(asked).toEqual([]);
    await editCell(1, "Title", "B");
    confirmAnswer = false;
    expect(await requestClose()).toBe(true);
    expect(asked[0]).toMatch(/1 unsaved edit/);
  });

  it("leaves the keyboard on the table after Cancel", async () => {
    await load([track(1, "A")]);
    await editCell(1, "Title", "B");
    const grid = q<HTMLElement>("[role=grid]")!;
    grid.focus();
    confirmAnswer = false;
    expect(await requestClose()).toBe(true);
    expect(document.activeElement).toBe(grid);
  });

  it("counts text typed in an open cell editor", async () => {
    await load([track(1, "A")]);
    cell(1, "Title").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const input = cell(1, "Title").querySelector("input")!;
    input.focus();
    type(input, "Typed");
    await settle();
    confirmAnswer = false;
    expect(await requestClose()).toBe(true);
    expect(asked[0]).toMatch(/1 unsaved edit/);
  });

  it("asks while files are being written", async () => {
    await load([track(1, "A")]);
    await editCell(1, "Title", "B");
    hangSave = true;
    [...root.querySelectorAll<HTMLButtonElement>("header + div button")].find((b) => /^Save\d/.test(b.textContent!.trim()))!.click();
    await settle();
    confirmAnswer = false;
    expect(await requestClose()).toBe(true);
    expect(asked[0]).toMatch(/being written/);
  });
});

describe("cell editor", () => {
  it("adds no edit for a row that was cleared while its editor was open", async () => {
    await load([track(1, "A")]);
    cell(1, "Title").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const input = cell(1, "Title").querySelector("input")!;
    type(input, "Typed");
    await settle();
    button("More")!.click();
    await settle();
    [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith("Clear list"))!.click();
    await settle(50);
    // With a file open again, the status bar and Save show the unsaved count.
    await load([track(2, "B")]);
    expect(root.textContent).not.toMatch(/\d+ unsaved/);
    expect(button("Save")!.disabled).toBe(true);
  });

  it("keeps typed text when its row scrolls out of view", async () => {
    await load(Array.from({ length: 200 }, (_, i) => track(i + 1, `T${i + 1}`)));
    cell(1, "Title").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const input = cell(1, "Title").querySelector("input")!;
    input.focus();
    type(input, "Typed");
    await settle();
    const grid = q<HTMLElement>("[role=grid]")!;
    grid.scrollTop = 100 * 26;
    grid.dispatchEvent(new Event("scroll"));
    await settle();
    expect(row(1)).toBeFalsy();
    grid.scrollTop = 0;
    grid.dispatchEvent(new Event("scroll"));
    await settle();
    expect(cell(1, "Title").textContent).toBe("Typed");
    expect(cell(1, "Title").querySelector("input")).toBeNull();
  });
});

describe("Power Rename Apply", () => {
  const field = (label: string) =>
    [...root.querySelectorAll("label")].find((l) => l.querySelector("span")?.textContent === label)!.querySelector<HTMLInputElement & HTMLSelectElement>("input, select")!;

  it("applies a tag rule as unsaved edits on the changed rows only", async () => {
    await load([track(1, "Song (Live)"), track(2, "Other")]);
    button("Power Rename")!.click();
    await settle();
    type(findInput(), " (Live)");
    await settle(200);
    button("Apply to 1 files")!.click();
    await settle(50);
    expect(cell(1, "Title").textContent).toBe("Song");
    expect(cell(1, "Title").dataset.tip).toBe("Unsaved edit");
    expect(cell(2, "Title").dataset.tip).toBeUndefined();
    expect(calls.some((c) => c.cmd === "rename_apply")).toBe(false);
  });

  it("writes to the field the rule was for, even if the target changes while Apply waits", async () => {
    await load([{ ...track(1, "A"), album: "X" }]);
    button("Power Rename")!.click();
    await settle();
    const target = field("Change");
    target.value = "album";
    target.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    type(findInput(), "X");
    const replace = field("Replace with");
    type(replace, "Y");
    await settle(200);
    holdPreview = true;
    button("Apply to 1 files")!.click();
    await settle();
    target.value = "album_artist";
    target.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    releasePreview!();
    await settle(50);
    expect(cell(1, "Album").textContent).toBe("Y");
  });

  it("renames files with the names the preview showed", async () => {
    await load([track(1, "A", "01 a.mp3"), track(2, "B", "b.mp3")]);
    button("Power Rename")!.click();
    await settle();
    const target = field("Change");
    target.value = "file_name";
    target.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    type(findInput(), "01 ");
    await settle(200);
    // The File name column is hidden by default; the panel offers to show it.
    button("Show it")!.click();
    await settle();
    button("Rename 1 files")!.click();
    await settle(250);
    const sent = calls.find((c) => c.cmd === "rename_apply")!.args;
    expect(sent.expected).toEqual({ 1: "a.mp3" });
    expect(sent.ids).toEqual([1, 2]);
    expect(cell(1, "File name").textContent).toBe("a.mp3");
  });
});

describe("cover preview", () => {
  it("takes the keyboard while open and gives it back on close", async () => {
    await load([{ ...track(1, "A"), cover_hash: "ab", front_cover: true }]);
    row(1).click();
    await settle();
    const grid = q<HTMLElement>("[role=grid]")!;
    grid.focus();
    grid.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
    await settle();
    const dialog = q('[role=dialog][aria-label="Cover"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);
    // Enter now acts on the dialog's button, not on the table behind it.
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(cell(1, "Title").querySelector("input")).toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    expect(q('[role=dialog][aria-label="Cover"]')).toBeNull();
    expect(document.activeElement).toBe(grid);
  });
});

describe("keyboard and recovery paths", () => {
  it("Cmd+S saves the text of an open cell editor", async () => {
    await load([track(1, "A")]);
    cell(1, "Title").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const input = cell(1, "Title").querySelector("input")!;
    input.focus();
    type(input, "B");
    await settle();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, ctrlKey: true, bubbles: true }));
    await settle(50);
    const sent = calls.find((c) => c.cmd === "save_tags")!.args.items;
    expect(sent).toEqual([{ id: 1, edits: [{ field: "title", value: "B" }] }]);
  });

  it("reloads files that changed on disk and keeps their edits", async () => {
    await load([{ ...track(1, "A"), album: "Old" }]);
    await editCell(1, "Title", "B");
    failKind = "ChangedOnDisk";
    failIds.add(1);
    button("Save1")!.click();
    await settle(50);
    // Someone else changed the album on disk.
    tracks = [{ ...tracks[0], album: "New" }];
    button("Reload 1 changed")!.click();
    await settle(50);
    expect(cell(1, "Album").textContent).toBe("New");
    expect(cell(1, "Title").textContent).toBe("B");
    expect(button("Reload 1 changed")).toBeUndefined();
  });

  it("finds a cover and applies it to the selected files", async () => {
    await load([track(1, "A"), track(2, "B")]);
    row(1).click();
    await settle();
    row(2).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await settle();
    button("Cover")!.click();
    await settle();
    [...root.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].find((b) => b.textContent?.includes("Find cover"))!.click();
    await settle(50);
    button("Apply to 2 files")!.click();
    await settle(50);
    const sent = calls.find((c) => c.cmd === "cover_write")!.args.items;
    expect(sent).toEqual([{ ids: [1, 2], source: { kind: "candidate", key: "c1" } }]);
    expect(cell(1, "Cover").querySelector("img")).toBeTruthy();
  });
});

describe("totals in MP3, WAV and AIFF", () => {
  const batchField = (label: string) =>
    [...root.querySelectorAll("label")].find((l) => l.querySelector("span")?.textContent?.trim() === label)!.querySelector("input")!;

  it("refuses a total with no number in the batch panel, until the number is set too", async () => {
    await load([track(1, "A")]);
    row(1).click();
    await settle();
    button("Edit tags")!.click();
    await settle();
    type(batchField("Track total"), "12");
    await settle();
    expect(batchField("Track total").closest("label")!.textContent).toMatch(/Set the track number first/);
    expect(button("Apply to 1 file")!.disabled).toBe(true);
    type(batchField("Track"), "3");
    await settle();
    expect(root.querySelector('[role=alert]')).toBeNull();
    expect(button("Apply to 1 file")!.disabled).toBe(false);
  });

  it("clears the total with the number, says so while editing, and saves both", async () => {
    await load([{ ...track(1, "A"), track_no: 3, track_total: 12 }]);
    cell(1, "Track number").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const input = cell(1, "Track number").querySelector("input")!;
    type(input, "");
    await settle();
    expect(cell(1, "Track number").querySelector("[role=status]")?.textContent).toMatch(/total is cleared too/);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    button("Save2")!.click();
    await settle(50);
    const sent = calls.find((c) => c.cmd === "save_tags")!.args.items as SaveItem[];
    expect(sent[0].edits).toEqual(expect.arrayContaining([{ field: "track_no", value: null }, { field: "track_total", value: null }]));
  });
});
