import { createContext, createEffect, createMemo, createSignal, createStore } from "solid-js";
import { Channel, invoke } from "@tauri-apps/api/core";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import type {
  AppError, CoverItem, FieldEdit, FileError, FileResult, ImportEvent, ImportSummary, OperationInfo, RenameRule, SaveItem, SearchEvent, SearchSummary, TaskEvent, TaskSummary, Track, TrackId,
} from "./types";
import { COLUMN_BY_ID, DEFAULT_VISIBLE, type Column, type ColumnId } from "./lib/columns";
import { DEFAULT_SETTINGS, MAX_WIDTH, MIN_WIDTH, parseSettings, type Preset, type Settings, type Theme } from "./lib/settings";
import {
  applyChanges, forgetRows, sameValue, makeChanges, record, redoStep, revertChanges, undoStep,
  type Change, type Field, type History, type Pending, type Value,
} from "./lib/edits";
import { NO_QUICK_FILTERS, filterRows, quickFilter, type QuickFilters } from "./lib/filter";
import { DEFAULT_PHRASES, type RenameView } from "./lib/rename";
import { clickSelect, type Selection } from "./lib/selection";
import { sortRows, type SortState } from "./lib/sort";

export const AUDIO_EXTENSIONS = ["mp3", "flac", "m4a", "m4b", "ogg", "oga", "opus", "wav", "aif", "aiff"];

export function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as AppError).message);
  return String(e);
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Runs a command that streams events and ends with `finished { summary }`.
 * The reply can overtake large channel messages (Tauri fetches payloads over
 * 8 KB in a second round trip), so the task ends on `finished`, which comes
 * after every batch. If a message is lost, `finished` never comes: fall back
 * to the reply after 3 s.
 */
async function streamed<E extends { kind: string }, S>(
  cmd: string,
  args: Record<string, unknown>,
  onEvent: (e: E) => void,
): Promise<S> {
  let finish!: (s: S) => void;
  const finished = new Promise<S>((resolve) => (finish = resolve));
  let reply: S | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // After the reply, 3 s with no message at all ends the task; every message restarts the wait.
  const wait = () => {
    if (reply === undefined) return;
    clearTimeout(timer);
    timer = setTimeout(() => finish(reply as S), 3000);
  };
  const channel = new Channel<E>((e) => {
    if (e.kind === "finished") {
      clearTimeout(timer);
      finish((e as unknown as { summary: S }).summary);
    } else {
      onEvent(e);
      wait();
    }
  });
  reply = await invoke<S>(cmd, { ...args, onEvent: channel });
  wait();
  return finished;
}

/** Values a save sent, per row and field. */
type Sent = Map<TrackId, Partial<Record<Field, Value>>>;

export type Panel = "batch" | "log" | "history" | "settings" | "rename" | "cover";

/** One finished operation in the log panel, with the files that failed. */
export interface LogEntry {
  id: number;
  time: number;
  label: string;
  text: string;
  failures: { path: string; message: string }[];
}
/** The log keeps the newest entries only. */
const LOG_LIMIT = 200;

/** Plain text of a log entry, for "Copy details". */
export function logDetails(e: LogEntry): string {
  const lines = [`${new Date(e.time).toLocaleString()}  ${e.label}`, e.text];
  for (const f of e.failures) lines.push(`${f.path}\n  ${f.message}`);
  return lines.join("\n");
}

export function createAppState() {
  const [tracks, setTracks] = createSignal<Track[]>([]);
  // `found` counts files seen while folders are still being walked.
  const [progress, setProgress] = createSignal<{ label: string; done: number; total: number; found?: number } | null>(null);
  const [message, setMessage] = createSignal("");
  const [query, setQuery] = createSignal("");
  const [sort, setSort] = createSignal<SortState | null>(null);
  const [columnIds, setColumnIds] = createSignal<ColumnId[]>(DEFAULT_VISIBLE);
  const [selection, setSelection] = createSignal<Selection>({ ids: new Set(), anchor: null });
  const [cursor, setCursor] = createSignal<TrackId | null>(null);
  const [activeColumn, setActiveColumn] = createSignal<ColumnId | null>(null);
  const [panel, setPanel] = createSignal<Panel | null>(null);
  const [renameView, setRenameView] = createSignal<RenameView | null>(null);

  // Pending edits live in a store keyed by row, so one cell edit updates one cell.
  const [pending, setPending] = createStore<Pending>({});
  const [history, setHistory] = createSignal<History>({ undo: [], redo: [] });
  const [rowErrors, setRowErrors] = createStore<Record<TrackId, FileError>>({});
  // Successful writes per row this session (save, rename, cover; an undo takes one back): the green "saved" dot.
  const [writes, setWrites] = createStore<Record<TrackId, number>>({});
  const [editing, setEditing] = createSignal<{ id: TrackId; column: ColumnId } | null>(null);
  const [safeMode, setSafeMode] = createSignal(false);
  const [operations, setOperations] = createSignal<OperationInfo[]>([]);
  const [portableWarnings, setPortableWarnings] = createSignal(true);
  const [cleanupPhrases, setCleanupPhrases] = createSignal<string[]>(DEFAULT_PHRASES);
  const [coverMaxDim, setCoverMaxDim] = createSignal(1200);
  const [coverQuality, setCoverQuality] = createSignal(85);
  // The row whose cover the preview shows.
  const [coverPreview, setCoverPreview] = createSignal<TrackId | null>(null);
  const [theme, setTheme] = createSignal<Theme>(DEFAULT_SETTINGS.theme);
  const [rowHeight, setRowHeight] = createSignal(DEFAULT_SETTINGS.rowHeight);
  const [widths, setWidths] = createSignal<Partial<Record<ColumnId, number>>>({});
  const [lastFolder, setLastFolder] = createSignal<string | null>(null);
  const [presets, setPresets] = createSignal<Preset[]>([]);
  const [quick, setQuick] = createSignal<QuickFilters>(NO_QUICK_FILTERS);
  const [log, setLog] = createSignal<LogEntry[]>([]);
  let logId = 0;

  const columns = createMemo<Column[]>(() => columnIds().map((id) => COLUMN_BY_ID[id]));
  // Sort and filter use the values on disk, so editing a cell never moves rows.
  // Sorted once per change of rows or sort; filtering keeps that order (the sort is stable), so a keystroke does
  // not re-sort (43 ms by title at 50,000 rows). The cost: a sort or a save batch sorts every row, even while a
  // narrow filter shows few of them.
  const sorted = createMemo(() => sortRows(tracks(), sort()));
  const view = createMemo(() => {
    const q = quick();
    const rows = filterRows(sorted(), query(), columns());
    return q.missing.length > 0 ? rows.filter((t) => quickFilter(t, q)) : rows;
  });
  // Actions apply to what the user can see: selected rows hidden by the filter are left alone.
  const selectedInView = createMemo(
    () => {
      const ids = selection().ids;
      return ids.size ? view().filter((t) => ids.has(t.id)).map((t) => t.id) : [];
    },
    // A new view with the same selected rows (a sort, a save batch) changes nothing downstream.
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  );
  const byId = createMemo(() => new Map(tracks().map((t) => [t.id, t])));
  // Kept as a running count: recounting every pending row on each edit costs ~20 ms at 10,000 edited rows.
  const [unsaved, setUnsaved] = createSignal(0);
  /** Applies one side of `changes` to pending and keeps the count exact (steps may be stale after a partial save). */
  const applyCounted = (changes: readonly Change[], side: "before" | "after") => {
    let n = 0;
    setPending((d) => {
      n = applyChanges(d, changes, side);
    });
    setUnsaved((u) => u + n);
  };
  const changedOnDisk = createMemo(() =>
    Object.entries(rowErrors).filter(([, e]) => e.kind === "ChangedOnDisk").map(([id]) => Number(id)),
  );
  const failedRows = createMemo(() => Object.keys(rowErrors).length);

  // Batches can arrive faster than frames; apply them at most once per frame.
  let pendingTracks: Track[] = [];
  let pendingResults: { results: FileResult[]; sent: Sent | null; keepErrors: boolean; wrote: number }[] = [];
  let frame = 0;
  let lastFlush = 0;
  /**
   * `force` applies everything now; otherwise, with a sort active, rows and results (which change rows) are applied
   * at most every 300 ms: each apply re-sorts the list, 43 ms by title at 50,000 rows.
   */
  function flushPending(force = true) {
    frame = 0;
    if (!force && (pendingTracks.length || pendingResults.length) && sort() && performance.now() - lastFlush < 300) {
      frame = requestAnimationFrame(() => flushPending(false));
      return;
    }
    lastFlush = performance.now();
    const tracksIn = pendingTracks;
    pendingTracks = [];
    if (tracksIn.length) setTracks((t) => t.concat(tracksIn));
    const res = pendingResults;
    pendingResults = [];
    // Consecutive batches of one task share their settings: one apply per run (a frame can hold two tasks' batches).
    for (let i = 0; i < res.length; ) {
      let j = i + 1;
      while (j < res.length && res[j].sent === res[i].sent && res[j].keepErrors === res[i].keepErrors && res[j].wrote === res[i].wrote) j++;
      applyResults(res.slice(i, j).flatMap((r) => r.results), res[i].sent, res[i].keepErrors, res[i].wrote);
      i = j;
    }
  }
  /** Results of a save, undo, rename or cover write; applied once per frame. `sent` holds the values a save sent. */
  /** `wrote` is what each successful file adds to its write count: 1 for a write, -1 for an undo. */
  function queueResults(results: FileResult[], sent: Sent | null, wrote: number, keepErrors = false) {
    pendingResults.push({ results, sent, keepErrors, wrote });
    if (!frame) frame = requestAnimationFrame(() => flushPending(false));
  }

  // The frontend starts empty, so Rust must too (a webview reload keeps the Rust session).
  invoke("clear_tracks").catch((e) => setMessage(errorMessage(e)));

  // Settings ----------------------------------------------------------------

  function applySettings(st: Settings) {
    setTheme(st.theme);
    setRowHeight(st.rowHeight);
    setColumnIds(st.columns);
    setWidths(st.widths);
    setSort(st.sort ? { column: COLUMN_BY_ID[st.sort.column], dir: st.sort.dir } : null);
    setLastFolder(st.lastFolder);
    setSafeMode(st.safeMode);
    setCoverMaxDim(st.coverMaxDim);
    setCoverQuality(st.coverQuality);
    setPortableWarnings(st.portableWarnings);
    setCleanupPhrases(st.cleanupPhrases);
    setPresets(st.presets);
  }
  const currentSettings = (): Settings => {
    const so = sort();
    return {
      theme: theme(), rowHeight: rowHeight(), columns: columnIds(), widths: widths(),
      sort: so ? { column: so.column.id, dir: so.dir } : null, lastFolder: lastFolder(), safeMode: safeMode(),
      coverMaxDim: coverMaxDim(), coverQuality: coverQuality(), portableWarnings: portableWarnings(),
      cleanupPhrases: cleanupPhrases(), presets: presets(),
    };
  };
  // Nothing is saved before the saved settings are applied, so defaults never overwrite them.
  // If the file could not be read at all, nothing is saved this session: it may hold the real settings.
  const [settingsReady, setSettingsReady] = createSignal(false);
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  // The settings as on disk; a change back to them cancels a pending save.
  let lastSaved = "";
  const settingsLoaded = invoke<unknown>("settings_load").then(
    (raw) => {
      const st = parseSettings(raw);
      applySettings(st);
      lastSaved = JSON.stringify(st);
      setSettingsReady(true);
    },
    (e) => {
      applySettings(parseSettings(null));
      setMessage(`Using default settings; changes are not saved this session. ${errorMessage(e)}`);
    },
  );
  createEffect(
    () => (settingsReady() ? JSON.stringify(currentSettings()) : ""),
    (json) => {
      clearTimeout(saveTimer);
      if (!json || json === lastSaved) return;
      saveTimer = setTimeout(() => {
        lastSaved = json;
        invoke("settings_save", { settings: JSON.parse(json) }).catch((e) => setMessage(errorMessage(e)));
      }, 300);
    },
  );

  function addLog(label: string, text: string, failures: LogEntry["failures"]) {
    setLog((l) => [{ id: ++logId, time: Date.now(), label, text, failures }, ...l].slice(0, LOG_LIMIT));
  }

  // One long task at a time (Rust enforces it too). Drops during a task are queued.
  let busy = false;
  // Save or undo running: they replace rows and clear pending edits as results arrive,
  // so editing waits. An import only adds rows, so editing goes on during it.
  let writing = false;
  let queued: string[] = [];
  async function runTask<E extends ImportEvent | TaskEvent, S>(
    label: string,
    cmd: string,
    args: Record<string, unknown>,
    onBatch: (e: Extract<E, { kind: "batch" }>) => void,
    describe: (s: S, secs: string) => string,
  ): Promise<S | null> {
    busy = true;
    setMessage("");
    setProgress({ label, done: 0, total: 0 });
    const started = performance.now();
    // Late channel messages still apply, but progress belongs to this task only while it runs.
    let active = true;
    let summary: S | null = null;
    const failures: LogEntry["failures"] = [];
    try {
      summary = await streamed<E, S>(cmd, args, (e) => {
        if (e.kind === "scanning") {
          if (active) setProgress({ label, done: 0, total: 0, found: e.found });
        } else if (e.kind === "started") {
          if (active) setProgress({ label, done: 0, total: e.total });
        } else if (e.kind === "batch") {
          if (active) setProgress((p) => ({ label, done: e.done, total: p?.total ?? e.done }));
          if ("errors" in e) for (const f of e.errors) failures.push({ path: f.path, message: f.reason });
          if ("results" in e) {
            for (const r of e.results) {
              if (r.error) failures.push({ path: r.track?.path ?? byId().get(r.id)?.path ?? `row ${r.id}`, message: r.error.message });
            }
          }
          onBatch(e as Extract<E, { kind: "batch" }>);
        }
      });
      const text = describe(summary, ((performance.now() - started) / 1000).toFixed(2));
      setMessage(text);
      addLog(label, text, failures);
    } catch (e) {
      setMessage(errorMessage(e));
      addLog(label, `Failed: ${errorMessage(e)}`, failures);
    } finally {
      active = false;
      cancelAnimationFrame(frame);
      flushPending();
      setProgress(null);
      busy = false;
      writing = false;
    }
    const next = queued;
    queued = [];
    if (next.length) void importPaths(next);
    return summary;
  }

  async function importPaths(paths: string[]) {
    if (!paths.length) return;
    if (busy) {
      queued.push(...paths);
      setMessage("Queued: these files are added when the current task ends.");
      return;
    }
    await runTask<ImportEvent, ImportSummary>(
      "Importing",
      "import_paths",
      { paths },
      (e) => {
        pendingTracks.push(...e.tracks);
        if (!frame) frame = requestAnimationFrame(() => flushPending(false));
      },
      (s, secs) => {
        const failed = s.failed ? `, ${s.failed} failed` : "";
        return `${s.cancelled ? "Import cancelled" : "Imported"}: ${s.imported} files${failed} in ${secs} s.`;
      },
    );
  }

  /**
   * Replaces rows that were written, re-read or renamed, and records per-row errors.
   * A rename re-reads nothing: it clears only an earlier rename error of its rows.
   * After a save (`sent`), a saved row drops only the pending values that were sent:
   * an edit made since (a result can arrive late) stays pending.
   */
  function applyResults(results: FileResult[], sent: Sent | null, keepErrors = false, wrote = 0) {
    const updated = new Map<TrackId, Track>();
    for (const r of results) if (r.id && r.track) updated.set(r.id, r.track);
    if (updated.size) setTracks((ts) => ts.map((t) => updated.get(t.id) ?? t));
    if (wrote) {
      setWrites((d) => {
        for (const r of results) {
          if (!r.id || r.error) continue;
          const n = (d[r.id] ?? 0) + wrote;
          if (n > 0) d[r.id] = n;
          else delete d[r.id];
        }
      });
    }
    setRowErrors((d) => {
      for (const r of results) {
        if (!r.id) continue;
        if (r.error) d[r.id] = r.error;
        else if (!keepErrors || d[r.id]?.kind === "Rename") delete d[r.id];
      }
    });
    if (!sent) return;
    const drop = new Map<TrackId, Field[]>();
    const cleared = new Set<TrackId>();
    for (const r of results) {
      const values = r.id && r.track && !r.error ? sent.get(r.id) : undefined;
      const row = values && pending[r.id];
      if (!row) continue;
      const fields = (Object.keys(values) as Field[]).filter((f) => f in row && sameValue(row[f] as Value, values[f]));
      if (!fields.length) continue;
      drop.set(r.id, fields);
      if (fields.length === Object.keys(row).length) cleared.add(r.id);
    }
    if (!drop.size) return;
    let n = 0;
    for (const f of drop.values()) n += f.length;
    setUnsaved((u) => u - n);
    setPending((d) => {
      for (const [id, fields] of drop) {
        for (const f of fields) delete d[id][f];
        if (cleared.has(id)) delete d[id];
      }
    });
    // Those values are on disk now: older pending steps of rows left with no edits no longer apply.
    if (cleared.size) setHistory((h) => forgetRows(h, cleared));
  }

  async function refreshHistory() {
    setOperations(await invoke<OperationInfo[]>("history_list").catch(() => operations()));
  }

  function step(changes: Change[]) {
    if (!changes.length) return;
    applyCounted(changes, "after");
    setHistory((h) => record(h, changes));
  }

  /** Rows whose pending edits would be lost; asks before going on. */
  async function confirmDiscard(ids: Iterable<TrackId>, action: string): Promise<boolean> {
    let n = 0;
    for (const id of ids) if (pending[id]) n++;
    if (!n) return true;
    return confirm(`${plural(n, "row has", "rows have")} unsaved edits. ${action} anyway? The edits are lost.`, {
      title: "Unsaved edits",
      kind: "warning",
      okLabel: action,
      cancelLabel: "Cancel",
    }).catch(() => false);
  }

  /** Sets or removes front covers as one operation, undoable from History. */
  async function writeCovers(items: CoverItem[]) {
    if (busy || !items.length) return;
    setEditing(null);
    writing = true;
    await runTask<TaskEvent, TaskSummary>(
      "Writing covers",
      "cover_write",
      { items, embed: { max_dim: coverMaxDim(), quality: coverQuality() }, safe: safeMode() },
      (e) => queueResults(e.results, null, 1),
      (s, secs) => {
        const failed = s.failed ? `, ${s.failed} failed (see the marked rows)` : "";
        return `${s.cancelled ? "Cancelled" : "Covers written"}: ${plural(s.succeeded, "file", "files")}${failed} in ${secs} s.`;
      },
    );
    await refreshHistory();
  }

  function forget(ids: Set<TrackId>) {
    let n = 0;
    for (const id of ids) if (pending[id]) n += Object.keys(pending[id]).length;
    setUnsaved((u) => u - n);
    setPending((d) => {
      for (const id of ids) delete d[id];
    });
    setRowErrors((d) => {
      for (const id of ids) delete d[id];
    });
    setWrites((d) => {
      for (const id of ids) delete d[id];
    });
    setHistory((h) => forgetRows(h, ids));
  }

  /** The pending edits of `ids` (every row with edits when null), as plain objects for a command. */
  function editsOf(ids: readonly TrackId[] | null): SaveItem[] {
    const only = ids ? new Set(ids) : null;
    const items: SaveItem[] = [];
    // Only rows with edits are read, so a caller tracking this does not track every row.
    for (const key of Object.keys(pending)) {
      const id = Number(key);
      if (only && !only.has(id)) continue;
      const edits = Object.entries(pending[id]).map(([field, value]) => ({ field, value }) as FieldEdit);
      items.push({ id, edits });
    }
    // Plain copies: the values are store proxies.
    return JSON.parse(JSON.stringify(items));
  }

  /** Sets each row's own values, any number of fields per row, as one undo step. */
  function editRows(values: ReadonlyMap<TrackId, Partial<Record<Field, Value>>>) {
    if (writing) return;
    const all = byId();
    step([...values].flatMap(([id, fields]) => {
      const t = all.get(id);
      return t ? Object.entries(fields).flatMap(([f, v]) => makeChanges([t], pending, f as Field, v as Value)) : [];
    }));
  }

  return {
    tracks, progress, message, query, setQuery, sort, columns, columnIds, view, byId,
    selection, selectedInView, cursor, activeColumn, setActiveColumn, panel, setPanel, renameView, setRenameView,
    pending, history, rowErrors, writes, editing, setEditing, safeMode, setSafeMode, operations, unsaved, changedOnDisk,
    failedRows, portableWarnings, setPortableWarnings, cleanupPhrases, setCleanupPhrases,
    coverMaxDim, setCoverMaxDim, coverQuality, setCoverQuality, coverPreview, setCoverPreview,
    isBusy: () => progress() !== null,
    isWriting: () => {
      const p = progress();
      return !!p && p.label !== "Importing";
    },

    importPaths,
    async openFiles() {
      await settingsLoaded;
      const picked = await open({ multiple: true, defaultPath: lastFolder() ?? undefined, filters: [{ name: "Audio", extensions: AUDIO_EXTENSIONS }] }).catch(
        (e) => void setMessage(`Could not open the dialog: ${errorMessage(e)}`),
      );
      if (picked?.length) {
        setLastFolder(parentOf(picked[0]));
        await importPaths(picked);
      }
    },
    async openFolder() {
      await settingsLoaded;
      const picked = await open({ multiple: true, directory: true, defaultPath: lastFolder() ?? undefined }).catch(
        (e) => void setMessage(`Could not open the dialog: ${errorMessage(e)}`),
      );
      if (picked?.length) {
        setLastFolder(parentOf(picked[0]));
        await importPaths(picked);
      }
    },
    cancelTask() {
      queued = [];
      return invoke("cancel_task");
    },

    toggleColumn(id: ColumnId) {
      // The last visible column stays: an empty table could not be brought back from its header.
      setColumnIds((ids) => (ids.includes(id) ? (ids.length > 1 ? ids.filter((x) => x !== id) : ids) : [...ids, id]));
    },
    /** Moves a visible column to position `to` (in the visible order). */
    moveColumn(id: ColumnId, to: number) {
      setColumnIds((ids) => {
        const from = ids.indexOf(id);
        const at = Math.max(0, Math.min(ids.length - 1, to));
        if (from < 0 || from === at) return ids;
        const next = ids.filter((x) => x !== id);
        next.splice(at, 0, id);
        return next;
      });
    },
    widths,
    setColumnWidth(id: ColumnId, w: number) {
      setWidths((ws) => ({ ...ws, [id]: Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(w))) }));
    },
    resetColumns() {
      setColumnIds(DEFAULT_VISIBLE);
      setWidths({});
    },
    theme, setTheme, rowHeight, setRowHeight, presets, setPresets, quick, setQuick, log, settingsLoaded,
    clearLog() {
      setLog([]);
    },
    sortBy(column: Column) {
      setSort((s) => ({ column, dir: s?.column.id === column.id && s.dir === "asc" ? "desc" : "asc" }));
    },

    click(index: number, mods: { toggle: boolean; range: boolean }, column?: ColumnId) {
      const v = view();
      if (!v[index]) return;
      setSelection(clickSelect(selection(), v, index, mods));
      setCursor(v[index].id);
      if (column) setActiveColumn(column);
    },
    selectAll() {
      setSelection({ ids: new Set(view().map((t) => t.id)), anchor: selection().anchor });
    },
    selectNone() {
      setSelection({ ids: new Set(), anchor: null });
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

    // Editing ---------------------------------------------------------------

    /** Opens the cell editor; `column` defaults to the active or first editable column. */
    /** Returns the row's index in the view (so the table can scroll to it), or null when nothing opened. */
    startEdit(id: TrackId | null = cursor(), column: ColumnId | null = activeColumn()): number | null {
      // A row the filter hides (or that was removed) is never edited out of sight.
      const index = id == null ? -1 : view().findIndex((t) => t.id === id);
      if (id == null || writing || index < 0) return null;
      const editable = columns().filter((c) => c.field);
      const col = editable.find((c) => c.id === column) ?? editable[0];
      if (!col) return null;
      setActiveColumn(col.id);
      setEditing({ id, column: col.id });
      return index;
    },
    /** Commits the editor and opens the next (or previous) editable cell, wrapping across rows. Returns its row index. */
    editNext(id: TrackId, column: ColumnId, back: boolean): number | null {
      const cols = columns().filter((c) => c.field).map((c) => c.id);
      const v = view();
      let row = v.findIndex((t) => t.id === id);
      let ci = cols.indexOf(column) + (back ? -1 : 1);
      if (ci >= cols.length) [ci, row] = [0, row + 1];
      else if (ci < 0) [ci, row] = [cols.length - 1, row - 1];
      if (row < 0 || row >= v.length) {
        setEditing(null);
        return null;
      }
      if (v[row].id !== id) {
        setSelection(clickSelect(selection(), v, row, { toggle: false, range: false }));
        setCursor(v[row].id);
      }
      setActiveColumn(cols[ci]);
      setEditing({ id: v[row].id, column: cols[ci] });
      return row;
    },
    /** Sets fields on rows as one undo step. */
    edit(ids: readonly TrackId[], values: Partial<Record<Field, Value>>) {
      if (writing) return;
      const rows = ids.map((id) => byId().get(id)).filter((t): t is Track => !!t);
      step(Object.entries(values).flatMap(([f, v]) => makeChanges(rows, pending, f as Field, v as Value)));
    },
    /** Sets a value per row as one undo step (Power Rename on a tag field). */
    editEach(field: Field, values: ReadonlyMap<TrackId, Value>) {
      editRows(new Map([...values].map(([id, v]) => [id, { [field]: v }])));
    },
    editRows,
    editsOf,
    undo() {
      if (writing) return;
      const { history: h, step: s } = undoStep(history());
      if (!s) return;
      setHistory(h);
      applyCounted(s, "before");
    },
    redo() {
      if (writing) return;
      const { history: h, step: s } = redoStep(history());
      if (!s) return;
      setHistory(h);
      applyCounted(s, "after");
    },
    revertSelected() {
      if (writing) return;
      step(revertChanges(selectedInView(), pending));
    },

    // Applied operations ----------------------------------------------------

    async save(onlySelected: boolean) {
      if (busy) return;
      const plain = editsOf(onlySelected ? selectedInView() : null);
      const sent: Sent = new Map(plain.map((it) => [it.id, Object.fromEntries(it.edits.map((e) => [e.field, e.value]))]));
      if (!plain.length) return;
      setEditing(null);
      writing = true;
      await runTask<TaskEvent, TaskSummary>(
        "Saving",
        "save_tags",
        { items: plain, safe: safeMode() },
        (e) => queueResults(e.results, sent, 1),
        (s, secs) => {
          const failed = s.failed ? `, ${s.failed} failed (see the marked rows)` : "";
          return `${s.cancelled ? "Save cancelled" : "Saved"}: ${plural(s.succeeded, "file", "files")}${failed} in ${secs} s.`;
        },
      );
      await refreshHistory();
    },
    async undoOperation(id: number) {
      if (busy) return;
      const rename = operations().find((o) => o.id === id)?.kind === "rename";
      setEditing(null);
      writing = true;
      await runTask<TaskEvent, TaskSummary>(
        "Undoing",
        "undo_operation",
        { id, safe: safeMode() },
        // Undoing a rename re-reads no tags, so it keeps the rows' other errors.
        (e) => queueResults(e.results, null, -1, rename),
        (s, secs) => {
          const failed = s.failed ? `, ${s.failed} skipped (changed since, see the marked rows)` : "";
          return `Undone: ${plural(s.succeeded, "file", "files")} restored${failed} in ${secs} s.`;
        },
      );
      await refreshHistory();
    },
    /**
     * Apply rename: Rust recomputes the rule for `ids` and renames the files on disk.
     * `expected` holds the new names the preview showed; Rust refuses if its own differ.
     */
    async renameFiles(rule: RenameRule, ids: TrackId[], edits: SaveItem[], expected: Record<TrackId, string>) {
      if (busy) return;
      setEditing(null);
      writing = true;
      await runTask<TaskEvent, TaskSummary>(
        "Renaming",
        "rename_apply",
        { rule, ids, edits, expected },
        (e) => queueResults(e.results, null, 1, true),
        (s, secs) => {
          const failed = s.failed ? `, ${s.failed} failed (see the marked rows)` : "";
          return `Renamed: ${plural(s.succeeded, "file", "files")}${failed} in ${secs} s.`;
        },
      );
      await refreshHistory();
    },
    refreshHistory,

    // Covers ----------------------------------------------------------------

    /** Searches covers for the rows' albums on MusicBrainz and the Cover Art Archive. */
    /** Rejects with the command's error (for example `Busy` while a cancelled search is still stopping). */
    searchCovers(ids: TrackId[], onEvent: (e: SearchEvent) => void): Promise<SearchSummary> {
      return streamed<SearchEvent, SearchSummary>("cover_search", { ids, maxDim: coverMaxDim() }, onEvent);
    },
    cancelSearch() {
      return invoke("cover_search_cancel").catch(() => {});
    },
    writeCovers,
    async setCoverFromFile() {
      const ids = selectedInView();
      if (busy || !ids.length) return;
      const path = await open({ multiple: false, defaultPath: lastFolder() ?? undefined, filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg"] }] }).catch(
        (e) => void setMessage(`Could not open the dialog: ${errorMessage(e)}`),
      );
      if (typeof path === "string") await writeCovers([{ ids, source: { kind: "file", path } }]);
    },
    async removeCover() {
      const all = byId();
      const ids = selectedInView().filter((id) => all.get(id)?.front_cover);
      if (busy) return;
      if (!ids.length) {
        setMessage("None of the selected files has a front cover.");
        return;
      }
      const ok = await confirm(`Remove the front cover from ${plural(ids.length, "file", "files")}? Other pictures stay. You can undo it from History.`, {
        title: "Remove cover",
        kind: "warning",
        okLabel: "Remove",
        cancelLabel: "Cancel",
      }).catch(() => false);
      if (ok) await writeCovers([{ ids, source: { kind: "remove" } }]);
    },

    /** Re-reads rows that were skipped as changed on disk; their pending edits stay. */
    async reloadChanged() {
      const ids = changedOnDisk();
      if (busy || !ids.length) return;
      try {
        applyResults(await invoke<FileResult[]>("reload_tracks", { ids }), null);
        setMessage(`Reloaded ${plural(ids.length, "file", "files")}. Their edits are still pending.`);
      } catch (e) {
        setMessage(errorMessage(e));
      }
    },

    // List ------------------------------------------------------------------

    async clearList() {
      if (busy || !(await confirmDiscard(Object.keys(pending).map(Number), "Clear"))) return;
      try {
        await invoke("clear_tracks");
      } catch (e) {
        setMessage(errorMessage(e));
        return;
      }
      forget(new Set(tracks().map((t) => t.id)));
      setTracks([]);
      setSelection({ ids: new Set(), anchor: null });
      setCursor(null);
      setEditing(null);
      setMessage("");
    },
  };
}

/** The folder holding a picked path, for the next dialog. Paths are POSIX (macOS and Linux only). */
export function parentOf(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i > 0 ? trimmed.slice(0, i) : "/";
}

export type AppState = ReturnType<typeof createAppState>;
export const AppContext = createContext<AppState>();
