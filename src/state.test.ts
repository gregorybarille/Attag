import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, flush } from "solid-js";
import type { ImportEvent, TaskEvent, Track } from "./types";

// Mocked IPC: the test drives the channel and the command's reply by hand.
let channel: ((e: ImportEvent | TaskEvent) => void) | null = null;
let reply: { resolve: (v: unknown) => void; reject: (e: unknown) => void } | null = null;
const calls: { cmd: string; args?: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    constructor(cb: (e: ImportEvent | TaskEvent) => void) {
      channel = cb;
    }
  },
  invoke: (cmd: string, args?: unknown) => {
    calls.push({ cmd, args });
    if (cmd === "import_paths" || cmd === "save_tags" || cmd === "undo_operation" || cmd === "rename_apply" || cmd === "cover_write") {
      return new Promise((resolve, reject) => (reply = { resolve, reject }));
    }
    if (failCmds.has(cmd)) return Promise.reject({ kind: "Busy", message: "Another task is running." });
    if (cmd === "settings_load") return settingsFile === "throw" ? Promise.reject(new Error("io")) : Promise.resolve(settingsFile);
    if (cmd === "settings_save") settingsFile = (args as { settings: unknown }).settings;
    return Promise.resolve(cmd === "history_list" ? historyList : undefined);
  },
}));
let confirmAnswer = false;
let settingsFile: unknown = null;
const failCmds = new Set<string>();
let historyList: unknown[] = [];
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => null, confirm: async () => confirmAnswer }));
globalThis.requestAnimationFrame = ((f: FrameRequestCallback) => setTimeout(() => f(0), 0)) as unknown as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;

const { createAppState } = await import("./state");

const track = (id: number): Track => ({
  id, path: `/m/${id}.mp3`, file_name: `${id}.mp3`, folder: "/m", format: "Mp3", tag_type: null, other_tags: [],
  track_no: null, track_total: null, disc_no: null, disc_total: null, title: `t${id}`, artists: [], album_artist: null,
  album: null, date: null, genres: [], has_cover: false, cover_hash: null, front_cover: false, duration_ms: 0, bitrate_kbps: null, sample_rate_hz: null,
  size_bytes: 0, modified_ms: 0,
});
const tick = () => new Promise((r) => setTimeout(r, 5)).then(() => flush());
const summary = { imported: 2, failed: 0, cancelled: false };

function setup() {
  let app!: ReturnType<typeof createAppState>;
  createRoot(() => (app = createAppState()));
  return app;
}

beforeEach(() => {
  failCmds.clear();
  settingsFile = null;
  historyList = [];
  channel = null;
  reply = null;
  calls.length = 0;
});

describe("import lifecycle", () => {
  it("a batch that arrives after the command replies still lands and progress ends", async () => {
    const app = setup();
    const done = app.importPaths(["/m"]);
    channel!({ kind: "started", total: 2 });
    channel!({ kind: "batch", tracks: [track(1)], errors: [], done: 1 });
    // Tauri fetches large channel payloads in a second round trip, so the reply can come first.
    reply!.resolve(summary);
    await tick();
    channel!({ kind: "batch", tracks: [track(2)], errors: [], done: 2 });
    channel!({ kind: "finished", summary });
    await done;
    await tick();
    expect(app.tracks().map((t) => t.id)).toEqual([1, 2]);
    expect(app.progress()).toBeNull();
  });

  it("a failed command ends the import and later batches still add their rows", async () => {
    const app = setup();
    const done = app.importPaths(["/m"]);
    channel!({ kind: "started", total: 2 });
    reply!.reject({ kind: "Task", message: "boom" });
    await done;
    await tick();
    expect(app.progress()).toBeNull();
    expect(app.message()).toContain("boom");
    channel!({ kind: "batch", tracks: [track(1)], errors: [], done: 1 });
    await tick();
    expect(app.progress()).toBeNull();
    expect(app.tracks()).toHaveLength(1);
  });

  it("a drop during an import is queued and imported afterwards", async () => {
    const app = setup();
    const first = app.importPaths(["/a"]);
    const firstChannel = channel!;
    const firstReply = reply!;
    void app.importPaths(["/b"]);
    expect(calls.filter((c) => c.cmd === "import_paths")).toHaveLength(1);
    firstChannel({ kind: "started", total: 0 });
    firstChannel({ kind: "finished", summary: { imported: 0, failed: 0, cancelled: false } });
    firstReply.resolve(summary);
    await first;
    await tick();
    const imports = calls.filter((c) => c.cmd === "import_paths");
    expect(imports).toHaveLength(2);
    expect((imports[1].args as { paths: string[] }).paths).toEqual(["/b"]);
  });

  it("cancel also drops imports queued behind the running one", async () => {
    const app = setup();
    const first = app.importPaths(["/a"]);
    const [firstChannel, firstReply] = [channel!, reply!];
    void app.importPaths(["/b"]);
    void app.cancelTask();
    const cancelled = { imported: 0, failed: 0, cancelled: true };
    firstChannel({ kind: "finished", summary: cancelled });
    firstReply.resolve(cancelled);
    await first;
    await tick();
    expect(calls.filter((c) => c.cmd === "import_paths")).toHaveLength(1);
    expect(app.message()).toContain("cancelled");
  });

  it("the import ends even if the finished event never arrives after the reply", async () => {
    vi.useFakeTimers();
    try {
      const app = setup();
      const done = app.importPaths(["/m"]);
      channel!({ kind: "started", total: 1 });
      reply!.resolve({ imported: 1, failed: 0, cancelled: false });
      await vi.advanceTimersByTimeAsync(10_000);
      await done;
      flush();
      expect(app.progress()).toBeNull();
      expect(app.message()).toContain("Imported: 1 files");
    } finally {
      vi.useRealTimers();
    }
  });

  it("starting the app forgets any session Rust still holds (webview reload)", async () => {
    setup();
    await tick();
    expect(calls.map((c) => c.cmd)).toContain("clear_tracks");
  });
});

async function withRows(n: number) {
  const app = setup();
  const done = app.importPaths(["/m"]);
  const rows = Array.from({ length: n }, (_, i) => track(i + 1));
  channel!({ kind: "batch", tracks: rows, errors: [], done: n });
  channel!({ kind: "finished", summary: { imported: n, failed: 0, cancelled: false } });
  reply!.resolve({ imported: n, failed: 0, cancelled: false });
  await done;
  await tick();
  calls.length = 0;
  return app;
}

describe("editing", () => {
  it("a cell edit is pending until saved, and undo and redo move it", async () => {
    const app = await withRows(2);
    app.edit([1], { title: "New" });
    flush();
    expect(app.pending[1]).toEqual({ title: "New" });
    expect(app.unsaved()).toBe(1);
    app.undo();
    flush();
    expect(app.pending[1]).toBeUndefined();
    app.redo();
    flush();
    expect(app.pending[1]).toEqual({ title: "New" });
  });

  it("a batch edit over several rows and fields is one undo step", async () => {
    const app = await withRows(3);
    app.edit([1, 2, 3], { album: "A", genres: ["G"] });
    flush();
    expect(app.unsaved()).toBe(6);
    app.undo();
    flush();
    expect(app.unsaved()).toBe(0);
  });

  it("editsOf lists the pending edits of the given rows only, as plain objects", async () => {
    const app = await withRows(3);
    app.edit([1], { title: "A" });
    app.edit([3], { genres: ["G"] });
    flush();
    expect(app.editsOf([1, 2])).toEqual([{ id: 1, edits: [{ field: "title", value: "A" }] }]);
    expect(app.editsOf(null)).toHaveLength(2);
  });

  it("editRows sets each row's own fields as one undo step", async () => {
    const app = await withRows(2);
    app.editRows(new Map([[1, { track_no: 1, title: "A" }], [2, { track_no: 2 }]]));
    flush();
    expect(app.pending[1]).toEqual({ track_no: 1, title: "A" });
    expect(app.pending[2]).toEqual({ track_no: 2 });
    app.undo();
    flush();
    expect(app.unsaved()).toBe(0);
  });

  it("a saved row counts one write, a failed one none, and an undo takes the write back", async () => {
    const app = await withRows(2);
    app.edit([1, 2], { title: "T" });
    flush();
    const saving = app.save(false);
    channel!({
      kind: "batch",
      results: [
        { id: 1, track: { ...track(1), title: "T" }, error: null },
        { id: 2, track: null, error: { kind: "Write", message: "read-only" } },
      ],
      done: 2,
    });
    channel!({ kind: "finished", summary: { succeeded: 1, failed: 1, cancelled: false } });
    reply!.resolve({ succeeded: 1, failed: 1, cancelled: false });
    await saving;
    await tick();
    expect(app.writes[1]).toBe(1);
    expect(app.writes[2]).toBeUndefined();
    historyList = [{ id: 3, label: "Save (1 file)", files: 1, time_ms: 0, kind: "save" }];
    await app.refreshHistory();
    const undoing = app.undoOperation(3);
    channel!({ kind: "batch", results: [{ id: 1, track: track(1), error: null }], done: 1 });
    channel!({ kind: "finished", summary: { succeeded: 1, failed: 0, cancelled: false } });
    reply!.resolve({ succeeded: 1, failed: 0, cancelled: false });
    await undoing;
    await tick();
    expect(app.writes[1]).toBeUndefined();
  });

  it("save sends only pending fields, clears saved rows and keeps failed ones marked", async () => {
    const app = await withRows(2);
    app.edit([1, 2], { title: "T" });
    flush();
    const saving = app.save(false);
    const sent = calls.find((c) => c.cmd === "save_tags")!.args as { items: unknown[]; safe: boolean };
    expect(sent.items).toEqual([
      { id: 1, edits: [{ field: "title", value: "T" }] },
      { id: 2, edits: [{ field: "title", value: "T" }] },
    ]);
    expect(sent.safe).toBe(false);
    const ok = { ...track(1), title: "T" };
    channel!({ kind: "started", total: 2 });
    channel!({
      kind: "batch",
      results: [
        { id: 1, track: ok, error: null },
        { id: 2, track: null, error: { kind: "ChangedOnDisk", message: "changed" } },
      ],
      done: 2,
    });
    channel!({ kind: "finished", summary: { succeeded: 1, failed: 1, cancelled: false } });
    reply!.resolve({ succeeded: 1, failed: 1, cancelled: false });
    await saving;
    await tick();
    expect(app.tracks().find((t) => t.id === 1)!.title).toBe("T");
    expect(app.pending[1]).toBeUndefined();
    expect(app.pending[2]).toEqual({ title: "T" });
    expect(app.rowErrors[2].kind).toBe("ChangedOnDisk");
    expect(app.changedOnDisk()).toEqual([2]);
    expect(app.message()).toContain("Saved: 1 file, 1 failed");
    // The saved row's edit is gone from history: undo only reverts row 2.
    app.undo();
    flush();
    expect(app.pending[2]).toBeUndefined();
    expect(app.tracks().find((t) => t.id === 1)!.title).toBe("T");
  });

  it("clearing the list with unsaved edits asks first", async () => {
    const app = await withRows(1);
    app.edit([1], { title: "x" });
    flush();
    confirmAnswer = false;
    await app.clearList();
    await tick();
    expect(app.tracks()).toHaveLength(1);
    expect(calls.map((c) => c.cmd)).not.toContain("clear_tracks");
    confirmAnswer = true;
    await app.clearList();
    await tick();
    expect(app.tracks()).toHaveLength(0);
    expect(app.unsaved()).toBe(0);
  });

  it("Tab moves to the next editable column and wraps to the next row", async () => {
    const app = await withRows(2);
    // Default columns: cover, tags, track, title, artist, album; the editable ones are track..album.
    app.startEdit(1, "album");
    flush();
    expect(app.editNext(1, "album", false)).toBe(1);
    flush();
    expect(app.editing()).toEqual({ id: 2, column: "track" });
    expect(app.editNext(2, "track", true)).toBe(0);
    flush();
    expect(app.editing()).toEqual({ id: 1, column: "album" });
  });
});

describe("while a save runs", () => {
  it("pending edits and the list cannot change", async () => {
    const app = await withRows(2);
    app.edit([1], { title: "A" });
    flush();
    app.edit([1], { title: "B" });
    flush();
    app.undo(); // pending is A, redo holds B
    app.selectAll();
    flush();
    const saving = app.save(false);
    app.redo();
    app.revertSelected();
    app.edit([2], { title: "C" });
    flush();
    expect(app.pending[1]).toEqual({ title: "A" });
    expect(app.pending[2]).toBeUndefined();
    channel!({ kind: "finished", summary: { succeeded: 0, failed: 0, cancelled: true } });
    reply!.resolve({ succeeded: 0, failed: 0, cancelled: true });
    await saving;
  });
});

describe("while an import runs", () => {
  it("pending edits still work", async () => {
    const app = await withRows(1);
    void app.importPaths(["/more"]);
    app.edit([1], { title: "During import" });
    flush();
    expect(app.pending[1]).toEqual({ title: "During import" });
    app.undo();
    flush();
    expect(app.pending[1]).toBeUndefined();
    channel!({ kind: "finished", summary: { imported: 0, failed: 0, cancelled: false } });
    reply!.resolve({ imported: 0, failed: 0, cancelled: false });
  });
});

describe("rename results", () => {
  const rule = {
    target: "file_name", mode: "replace_text", find: "1", replace: "x", regex: false, case_sensitive: false,
    trim: false, collapse_spaces: false, case: "none", dedupe: false, portable_warnings: true,
  } as const;
  async function rename(app: Awaited<ReturnType<typeof withRows>>, result: object) {
    const done = app.renameFiles(rule, [1, 2], [{ id: 2, edits: [{ field: "title", value: "T" }] }], { 1: "x.mp3" });
    channel!({ kind: "batch", results: [result as never], done: 1 });
    channel!({ kind: "finished", summary: { succeeded: 0, failed: 0, cancelled: false } });
    reply!.resolve({ succeeded: 0, failed: 0, cancelled: false });
    await done;
    await tick();
  }
  it("a later successful rename clears an earlier rename error, and keeps other errors", async () => {
    const app = await withRows(2);
    await rename(app, { id: 1, track: track(1), error: { kind: "Rename", message: "nope" } });
    expect(app.rowErrors[1]?.kind).toBe("Rename");
    expect(calls.find((c) => c.cmd === "rename_apply")?.args).toMatchObject({ edits: [{ id: 2, edits: [{ field: "title", value: "T" }] }], expected: { 1: "x.mp3" } });
    await rename(app, { id: 1, track: { ...track(1), file_name: "x.mp3" }, error: null });
    expect(app.rowErrors[1]).toBeUndefined();
    expect(app.byId().get(1)?.file_name).toBe("x.mp3");
  });
});

describe("undoing a rename", () => {
  it("keeps row errors it did not cause", async () => {
    const app = await withRows(1);
    // A failed save marks the row as changed on disk.
    app.edit([1], { title: "x" });
    flush();
    const saving = app.save(false);
    channel!({ kind: "batch", results: [{ id: 1, track: null, error: { kind: "ChangedOnDisk", message: "changed" } }], done: 1 });
    channel!({ kind: "finished", summary: { succeeded: 0, failed: 1, cancelled: false } });
    reply!.resolve({ succeeded: 0, failed: 1, cancelled: false });
    await saving;
    historyList = [{ id: 7, label: "Apply rename (1 file)", files: 1, time_ms: 0, kind: "rename" }];
    await app.refreshHistory();
    const undoing = app.undoOperation(7);
    channel!({ kind: "batch", results: [{ id: 1, track: track(1), error: null }], done: 1 });
    channel!({ kind: "finished", summary: { succeeded: 1, failed: 0, cancelled: false } });
    reply!.resolve({ succeeded: 1, failed: 0, cancelled: false });
    await undoing;
    await tick();
    expect(app.rowErrors[1]?.kind).toBe("ChangedOnDisk");
  });
});

describe("covers", () => {
  it("remove cover asks, sends only files with a front cover, and shows them read back", async () => {
    const app = setup();
    const done = app.importPaths(["/m"]);
    const rows = [track(1), { ...track(2), has_cover: true, cover_hash: "ab", front_cover: true }];
    channel!({ kind: "batch", tracks: rows, errors: [], done: 2 });
    channel!({ kind: "finished", summary: { imported: 2, failed: 0, cancelled: false } });
    reply!.resolve({ imported: 2, failed: 0, cancelled: false });
    await done;
    await tick();
    calls.length = 0;
    app.selectAll();
    flush();
    confirmAnswer = false;
    await app.removeCover();
    expect(calls.some((c) => c.cmd === "cover_write")).toBe(false);
    confirmAnswer = true;
    const removing = app.removeCover();
    await tick();
    expect(calls.find((c) => c.cmd === "cover_write")?.args).toMatchObject({
      items: [{ ids: [2], source: { kind: "remove" } }],
      embed: { max_dim: 1200, quality: 85 },
    });
    channel!({ kind: "batch", results: [{ id: 2, track: track(2), error: null }], done: 1 });
    channel!({ kind: "finished", summary: { succeeded: 1, failed: 0, cancelled: false } });
    reply!.resolve({ succeeded: 1, failed: 0, cancelled: false });
    await removing;
    await tick();
    expect(app.byId().get(2)?.cover_hash).toBeNull();
    expect(app.message()).toMatch(/Covers written: 1 file/);
  });
});

describe("settings", () => {
  it("are saved after a change and restored by the next launch", async () => {
    const first = setup();
    await first.settingsLoaded;
    first.setTheme("dark");
    first.setRowHeight(48);
    first.moveColumn("title", 0);
    first.toggleColumn("genre");
    first.setColumnWidth("title", 333);
    flush();
    first.sortBy(first.columns()[0]);
    first.setSafeMode(true);
    first.setPresets([{ name: "Tidy", rule: { target: "file_name", mode: "pattern", find: "%title%", replace: "", regex: false, case_sensitive: false, trim: true, collapse_spaces: false, case: "none", dedupe: false } }]);
    flush();
    await new Promise((r) => setTimeout(r, 350));
    expect(calls.some((c) => c.cmd === "settings_save")).toBe(true);

    const next = setup();
    await next.settingsLoaded;
    flush();
    expect(next.theme()).toBe("dark");
    expect(next.rowHeight()).toBe(48);
    expect(next.columnIds()).toEqual(first.columnIds());
    expect(next.columnIds()[0]).toBe("title");
    expect(next.columnIds()).toContain("genre");
    expect(next.widths().title).toBe(333);
    expect(next.sort()).toMatchObject({ column: { id: "title" }, dir: "asc" });
    expect(next.safeMode()).toBe(true);
    expect(next.presets().map((p) => p.name)).toEqual(["Tidy"]);
  });
  it("a setting changed and changed back within the debounce saves the final value", async () => {
    settingsFile = { rowHeight: 26 };
    const app = setup();
    await app.settingsLoaded;
    flush();
    app.setRowHeight(40);
    flush();
    await new Promise((r) => setTimeout(r, 50));
    app.setRowHeight(26);
    flush();
    await new Promise((r) => setTimeout(r, 400));
    expect((settingsFile as { rowHeight: number }).rowHeight).toBe(26);
  });
  it("loading saves nothing, and an unreadable file is never overwritten by defaults", async () => {
    settingsFile = { theme: "dark" };
    const a = setup();
    await a.settingsLoaded;
    flush();
    await new Promise((r) => setTimeout(r, 350));
    expect(calls.some((c) => c.cmd === "settings_save")).toBe(false);
    settingsFile = "throw";
    const b = setup();
    await b.settingsLoaded;
    flush();
    await new Promise((r) => setTimeout(r, 350));
    expect(calls.some((c) => c.cmd === "settings_save")).toBe(false);
  });
  it("a corrupt file gives defaults silently; an unreadable one gives defaults and a status line, no dialog", async () => {
    settingsFile = "{ not json";
    const a = setup();
    await a.settingsLoaded;
    flush();
    await new Promise((r) => setTimeout(r, 350));
    expect(a.theme()).toBe("system");
    expect(a.message()).toBe("");
    settingsFile = "throw";
    const b = setup();
    await b.settingsLoaded;
    flush();
    expect(b.columnIds()).toEqual(["cover", "tags", "track", "title", "artist", "album"]);
    // No dialog: a line in the status bar says changes are not saved.
    expect(b.message()).toMatch(/not saved this session/);
  });
});

describe("log", () => {
  it("records each task with its failed files", async () => {
    const app = setup();
    const done = app.importPaths(["/m"]);
    channel!({ kind: "batch", tracks: [track(1)], errors: [{ path: "/m/bad.mp3", reason: "Not an audio file" }], done: 2 });
    reply!.resolve({ imported: 1, failed: 1, cancelled: false });
    channel!({ kind: "finished", summary: { imported: 1, failed: 1, cancelled: false } } as never);
    await done;
    expect(app.log()).toHaveLength(1);
    expect(app.log()[0]).toMatchObject({ label: "Importing", failures: [{ path: "/m/bad.mp3", message: "Not an audio file" }] });
  });
});

describe("final review", () => {
  it("a save result that arrives late clears only what was saved, not a newer edit", async () => {
    const app = await withRows(2);
    app.edit([1, 2], { title: "Saved title" });
    await tick();
    const saving = app.save(false);
    const ch = channel!;
    ch({ kind: "batch", results: [{ id: 1, track: { ...track(1), title: "Saved title" }, error: null }], done: 1 });
    reply!.resolve({ succeeded: 2, failed: 0, cancelled: false });
    // The webview falls behind on channel messages; the reply's fallback ends the task.
    await new Promise((r) => setTimeout(r, 3100));
    await saving;
    await tick();
    app.edit([2], { album: "Typed after the save ended" });
    await tick();
    ch({ kind: "batch", results: [{ id: 2, track: { ...track(2), title: "Saved title" }, error: null }], done: 2 });
    ch({ kind: "finished", summary: { succeeded: 2, failed: 0, cancelled: false } } as never);
    await tick();
    expect(app.pending[2]).toEqual({ album: "Typed after the save ended" });
    expect(app.unsaved()).toBe(1);
    expect(app.history().undo.flat().some((c) => c.id === 2 && c.field === "album")).toBe(true);
    // Undoing past the partly saved row keeps the count true (it once went to -1).
    app.undo();
    await tick();
    app.undo();
    await tick();
    expect(app.unsaved()).toBe(Object.values(app.pending).reduce((n, r) => n + Object.keys(r).length, 0));
    expect(app.unsaved()).toBeGreaterThanOrEqual(0);
  }, 10000);

  it("a failing clear says so and keeps the rows", async () => {
    const app = await withRows(3);
    failCmds.add("clear_tracks");
    await app.clearList();
    await tick();
    expect(app.tracks()).toHaveLength(3);
    expect(app.message()).toMatch(/Another task is running/);
  });

  it("Enter on a cursor row the filter hides opens no editor", async () => {
    const app = await withRows(3);
    app.click(0, { toggle: false, range: false });
    await tick();
    app.setQuery("no-such-row");
    await tick();
    app.startEdit();
    await tick();
    expect(app.editing()).toBeNull();
  });

  it("clearing the list clears the cursor", async () => {
    const app = await withRows(3);
    app.click(1, { toggle: false, range: false });
    await tick();
    await app.clearList();
    await tick();
    expect(app.cursor()).toBeNull();
    app.startEdit();
    await tick();
    expect(app.editing()).toBeNull();
  });

  it("the unsaved count follows edits, undo, redo, saves and removals", async () => {
    const app = await withRows(3);
    app.edit([1, 2], { title: "x", album: "y" });
    await tick();
    expect(app.unsaved()).toBe(4);
    app.undo();
    await tick();
    expect(app.unsaved()).toBe(0);
    app.redo();
    await tick();
    expect(app.unsaved()).toBe(4);
    app.edit([2], { title: null });
    await tick();
    expect(app.unsaved()).toBe(4);
    app.revertSelected();
    app.click(0, { toggle: false, range: false });
    await tick();
    app.revertSelected();
    await tick();
    expect(app.unsaved()).toBe(2);
  });
});

describe("view cost", () => {
  it("a filter keystroke does not re-sort the list", async () => {
    const app = await withRows(50);
    const title = app.columns().find((c) => c.id === "title")!;
    app.sortBy(title);
    await tick();
    const key = vi.spyOn(title, "sortKey");
    app.setQuery("t1");
    await tick();
    expect(app.view().map((t) => t.id)).toEqual([1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    expect(key).not.toHaveBeenCalled();
    key.mockRestore();
  });
});

describe("save cost", () => {
  it("a long save with a sort active re-sorts the list a few times a second, not once per batch", async () => {
    const n = 64 * 20;
    const app = await withRows(n);
    const title = app.columns().find((c) => c.id === "title")!;
    app.sortBy(title);
    await tick();
    app.edit(Array.from({ length: n }, (_, i) => i + 1), { title: "T" });
    flush();
    const saving = app.save(false);
    const key = vi.spyOn(title, "sortKey");
    channel!({ kind: "started", total: n });
    // One batch of 64 per frame, as a fast save sends them.
    for (let b = 0; b < 20; b++) {
      const results = Array.from({ length: 64 }, (_, i) => ({ id: b * 64 + i + 1, track: { ...track(b * 64 + i + 1), title: "T" }, error: null }));
      channel!({ kind: "batch", results, done: (b + 1) * 64 });
      await tick();
    }
    const sorts = key.mock.calls.length / n;
    channel!({ kind: "finished", summary: { succeeded: n, failed: 0, cancelled: false } });
    reply!.resolve({ succeeded: n, failed: 0, cancelled: false });
    await saving;
    await tick();
    key.mockRestore();
    expect(app.unsaved()).toBe(0);
    expect(app.view().every((t) => t.title === "T")).toBe(true);
    expect(sorts).toBeLessThanOrEqual(3);
  });
});
