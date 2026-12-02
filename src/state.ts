import { createContext, createMemo, createSignal } from "solid-js";
import { Channel, invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { AppError, ImportError, ImportEvent, ImportSummary, Track, TrackId } from "./types";
import { COLUMN_BY_ID, DEFAULT_VISIBLE, type Column, type ColumnId } from "./lib/columns";
import { filterRows } from "./lib/filter";
import { clickSelect, type Selection } from "./lib/selection";
import { sortRows, type SortState } from "./lib/sort";

export const AUDIO_EXTENSIONS = ["mp3", "flac", "m4a", "m4b", "ogg", "oga", "opus", "wav", "aif", "aiff"];

export function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as AppError).message);
  return String(e);
}

export function createAppState() {
  const [tracks, setTracks] = createSignal<Track[]>([]);
  const [errors, setErrors] = createSignal<ImportError[]>([]);
  // `found` counts files seen while folders are still being walked.
  const [progress, setProgress] = createSignal<{ done: number; total: number; found?: number } | null>(null);
  const [message, setMessage] = createSignal("");
  const [query, setQuery] = createSignal("");
  const [sort, setSort] = createSignal<SortState | null>(null);
  const [columnIds, setColumnIds] = createSignal<ColumnId[]>(DEFAULT_VISIBLE);
  const [selection, setSelection] = createSignal<Selection>({ ids: new Set(), anchor: null });
  const [cursor, setCursor] = createSignal<TrackId | null>(null);
  const [panel, setPanel] = createSignal<"errors" | null>(null);

  const columns = createMemo<Column[]>(() => columnIds().map((id) => COLUMN_BY_ID[id]));
  const view = createMemo(() => sortRows(filterRows(tracks(), query(), columns()), sort()));
  // Actions apply to what the user can see: selected rows hidden by the filter are left alone.
  const selectedInView = createMemo(() => {
    const ids = selection().ids;
    return ids.size ? view().filter((t) => ids.has(t.id)).map((t) => t.id) : [];
  });

  // Batches can arrive faster than frames; append at most once per frame.
  let pendingTracks: Track[] = [];
  let pendingErrors: ImportError[] = [];
  let frame = 0;
  function flushPending() {
    frame = 0;
    const tracksIn = pendingTracks;
    const errorsIn = pendingErrors;
    pendingTracks = [];
    pendingErrors = [];
    if (tracksIn.length) setTracks((t) => t.concat(tracksIn));
    if (errorsIn.length || (tracksIn.length && errors().length)) {
      // A file listed again replaces its old entry; a file that now imports drops it.
      const gone = new Set([...errorsIn.map((e) => e.path), ...tracksIn.map((t) => t.path)]);
      setErrors((old) => old.filter((e) => !gone.has(e.path)).concat(errorsIn));
    }
  }

  // The frontend starts empty, so Rust must too (a webview reload keeps the Rust session).
  void invoke("clear_tracks");

  let importing = false;
  let queued: string[] = [];
  async function importPaths(paths: string[]) {
    if (!paths.length) return;
    if (importing) {
      queued.push(...paths);
      setMessage("Queued: these files are added when the current import ends.");
      return;
    }
    importing = true;
    setMessage("");
    setProgress({ done: 0, total: 0 });
    const started = performance.now();
    // Late channel messages still add rows, but progress belongs to this import only while it runs.
    let active = true;
    let finish!: (s: ImportSummary) => void;
    const finished = new Promise<ImportSummary>((resolve) => (finish = resolve));
    const channel = new Channel<ImportEvent>((e) => {
      if (e.kind === "finished") return finish(e.summary);
      if (e.kind === "scanning") {
        if (active) setProgress({ done: 0, total: 0, found: e.found });
        return;
      }
      if (e.kind === "started") {
        if (active) setProgress({ done: 0, total: e.total });
        return;
      }
      pendingTracks.push(...e.tracks);
      pendingErrors.push(...e.errors);
      if (active) setProgress((p) => ({ done: e.done, total: p?.total ?? e.done }));
      if (!frame) frame = requestAnimationFrame(flushPending);
    });
    try {
      await invoke<ImportSummary>("import_paths", { paths, onEvent: channel });
      // The reply can overtake large batches; channel order is kept, and `finished` is sent last.
      const s = await finished;
      const failed = s.failed ? `, ${s.failed} failed` : "";
      const secs = ((performance.now() - started) / 1000).toFixed(2);
      setMessage(`${s.cancelled ? "Import cancelled" : "Imported"}: ${s.imported} files${failed} in ${secs} s.`);
    } catch (e) {
      setMessage(errorMessage(e));
    } finally {
      active = false;
      cancelAnimationFrame(frame);
      flushPending();
      setProgress(null);
      importing = false;
    }
    const next = queued;
    queued = [];
    if (next.length) void importPaths(next);
  }

  return {
    tracks, errors, progress, message, query, setQuery, sort, columns, columnIds, view,
    selection, selectedInView, cursor, panel, setPanel,

    importPaths,
    async openFiles() {
      const picked = await open({ multiple: true, filters: [{ name: "Audio", extensions: AUDIO_EXTENSIONS }] }).catch(
        (e) => void setMessage(`Could not open the dialog: ${errorMessage(e)}`),
      );
      if (picked) await importPaths(picked);
    },
    async openFolder() {
      const picked = await open({ multiple: true, directory: true }).catch(
        (e) => void setMessage(`Could not open the dialog: ${errorMessage(e)}`),
      );
      if (picked) await importPaths(picked);
    },
    cancelImport: () => invoke("cancel_import"),

    toggleColumn(id: ColumnId) {
      setColumnIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
    },
    sortBy(column: Column) {
      setSort((s) => ({ column, dir: s?.column.id === column.id && s.dir === "asc" ? "desc" : "asc" }));
    },

    click(index: number, mods: { toggle: boolean; range: boolean }) {
      const v = view();
      if (!v[index]) return;
      setSelection(clickSelect(selection(), v, index, mods));
      setCursor(v[index].id);
    },
    selectAll() {
      setSelection({ ids: new Set(view().map((t) => t.id)), anchor: selection().anchor });
    },
    /** Moves the row cursor; returns the new index so the table can scroll to it. */
    moveCursor(delta: number, range: boolean): number | null {
      const v = view();
      if (!v.length) return null;
      const cur = v.findIndex((t) => t.id === cursor());
      const index = Math.max(0, Math.min(v.length - 1, cur < 0 ? 0 : cur + delta));
      setSelection(clickSelect(selection(), v, index, { toggle: false, range }));
      setCursor(v[index].id);
      return index;
    },

    async removeSelected() {
      const ids = new Set(selectedInView());
      if (!ids.size) return;
      await invoke("remove_tracks", { ids: [...ids] });
      setTracks((t) => t.filter((x) => !ids.has(x.id)));
      setSelection({ ids: new Set(), anchor: null });
    },
    async clearList() {
      await invoke("clear_tracks");
      setTracks([]);
      setErrors([]);
      setSelection({ ids: new Set(), anchor: null });
      setCursor(null);
      setMessage("");
    },
  };
}

export type AppState = ReturnType<typeof createAppState>;
export const AppContext = createContext<AppState>();
