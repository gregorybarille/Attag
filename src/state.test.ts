import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, flush } from "solid-js";
import type { ImportEvent, Track } from "./types";

// Mocked IPC: the test drives the channel and the command's reply by hand.
let channel: ((e: ImportEvent) => void) | null = null;
let reply: { resolve: (v: unknown) => void; reject: (e: unknown) => void } | null = null;
const calls: { cmd: string; args?: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    constructor(cb: (e: ImportEvent) => void) {
      channel = cb;
    }
  },
  invoke: (cmd: string, args?: unknown) => {
    calls.push({ cmd, args });
    return cmd === "import_paths" ? new Promise((resolve, reject) => (reply = { resolve, reject })) : Promise.resolve();
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => null }));
globalThis.requestAnimationFrame = ((f: FrameRequestCallback) => setTimeout(() => f(0), 0)) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;

const { createAppState } = await import("./state");

const track = (id: number): Track => ({
  id, path: `/m/${id}.mp3`, file_name: `${id}.mp3`, folder: "/m", format: "Mp3", tag_type: null, other_tags: [],
  track_no: null, track_total: null, disc_no: null, disc_total: null, title: `t${id}`, artists: [], album_artist: null,
  album: null, date: null, genres: [], has_cover: false, duration_ms: 0, bitrate_kbps: null, sample_rate_hz: null,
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

  it("re-importing a failing file does not list its error twice", async () => {
    const app = setup();
    for (let i = 0; i < 2; i++) {
      const done = app.importPaths(["/m"]);
      channel!({ kind: "started", total: 1 });
      channel!({ kind: "batch", tracks: [], errors: [{ path: "/m/bad.mp3", reason: "bad" }], done: 1 });
      channel!({ kind: "finished", summary: { imported: 0, failed: 1, cancelled: false } });
      reply!.resolve({ imported: 0, failed: 1, cancelled: false });
      await done;
      await tick();
    }
    expect(app.errors()).toHaveLength(1);
  });

  it("starting the app forgets any session Rust still holds (webview reload)", async () => {
    setup();
    await tick();
    expect(calls.map((c) => c.cmd)).toContain("clear_tracks");
  });
});
