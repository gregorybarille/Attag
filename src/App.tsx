import { For, Show, createEffect, createMemo, createSignal, flush, onSettled, useContext } from "solid-js";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { confirm } from "@tauri-apps/plugin-dialog";
import { AppContext, createAppState } from "./state";
import { COLUMNS } from "./lib/columns";
import { FIELD_LABELS, current, displayValue, parseValue, sameValue, type Field, type Value } from "./lib/edits";
import { Icon } from "./icons";
import { Table } from "./Table";
import { PanelShell, btn } from "./ui";
import { RenamePanel } from "./RenamePanel";
import { CoverPanel, CoverPreview } from "./CoverPanel";
import { parseMaxDim, parseQuality } from "./lib/cover";

const isMac = navigator.userAgent.includes("Mac");
const mod = isMac ? "⌘" : "Ctrl+";

export function App() {
  const app = createAppState();
  const [dragging, setDragging] = createSignal(false);
  const selectionHasEdits = createMemo(() => app.selectedInView().some((id) => app.pending[id]));
  let filterInput!: HTMLInputElement;
  let filterTimer: ReturnType<typeof setTimeout> | undefined;

  onSettled(() => {
    const onKey = (e: KeyboardEvent) => {
      const cmd = isMac ? e.metaKey : e.ctrlKey;
      const key = e.key.toLowerCase();
      const inField = (e.target as HTMLElement).closest?.("input, textarea, select");
      if (cmd && key === "o") {
        e.preventDefault();
        void app.openFiles();
      } else if (cmd && key === "f") {
        e.preventDefault();
        filterInput.focus();
        filterInput.select();
      } else if (cmd && key === "a" && !inField) {
        e.preventDefault();
        app.selectAll();
      } else if (cmd && key === "s") {
        e.preventDefault();
        // Commit an open cell editor first (its blur commits), then let the edit land.
        (document.activeElement as HTMLElement | null)?.blur();
        flush();
        void app.save(false);
      } else if (cmd && key === "z" && !inField) {
        // In a text field, Cmd+Z stays the field's own text undo.
        e.preventDefault();
        if (e.shiftKey) app.redo();
        else app.undo();
      } else if (e.key === "Escape") {
        if (app.coverPreview() != null) app.setCoverPreview(null);
        else app.setPanel(null);
      }
    };
    window.addEventListener("keydown", onKey);

    let unlisten: (() => void) | undefined;
    let disposed = false;
    void getCurrentWebview()
      .onDragDropEvent(({ payload }) => {
        if (payload.type === "enter") setDragging(true);
        else if (payload.type === "leave") setDragging(false);
        else if (payload.type === "drop") {
          setDragging(false);
          void app.importPaths(payload.paths);
        }
      })
      .then((u) => (disposed ? u() : (unlisten = u)));

    // Closing with unsaved edits asks first. Tauri closes the window unless the handler prevents it.
    let unlistenClose: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested(async (e) => {
        if (!app.unsaved()) return;
        const n = app.unsaved();
        const ok = await confirm(`There ${n === 1 ? "is 1 unsaved edit" : `are ${n} unsaved edits`}. Quit anyway? The edits are lost.`, {
          title: "Unsaved edits",
          kind: "warning",
          okLabel: "Quit",
          cancelLabel: "Cancel",
        }).catch(() => false);
        if (!ok) e.preventDefault();
      })
      .then((u) => (disposed ? u() : (unlistenClose = u)));

    return () => {
      disposed = true;
      unlisten?.();
      unlistenClose?.();
      window.removeEventListener("keydown", onKey);
      clearTimeout(filterTimer);
    };
  });

  return (
    <AppContext value={app}>
      <div class="flex h-full flex-col">
        <header class="flex items-center justify-between gap-2 border-b px-5 py-3">
          <h1 class="text-base font-semibold">Library</h1>
          <div class="flex items-center gap-2">
            <button class={btn.ghost} disabled={app.selectedInView().length === 0 || app.isWriting()} onClick={() => void app.removeSelected()} title="Remove the selected rows from the list. Files are not deleted.">
              <Icon name="listMinus" />
              Remove from list
            </button>
            <button class={btn.ghost} disabled={app.tracks().length === 0 || app.isBusy()} onClick={() => void app.clearList()} title="Empty the list. Files are not deleted.">
              <Icon name="listX" />
              Clear list
            </button>
            <button class={btn.outline} onClick={() => void app.openFolder()}>
              <Icon name="folderOpen" />
              Open folder
            </button>
            <button class={btn.primary} onClick={() => void app.openFiles()} title={`Open files (${mod}O)`}>
              <Icon name="filePlus" />
              Open files
            </button>
            <span class="mx-1 h-5 w-px bg-border" />
            <button class={btn.icon} aria-label="Power Rename" title="Power Rename: rename files or change a tag with rules" aria-pressed={app.panel() === "rename" ? "true" : "false"} onClick={() => app.setPanel((p) => (p === "rename" ? null : "rename"))}>
              <Icon name="rename" />
            </button>
            <CoverMenu />
            <button class={btn.icon} aria-label="History" title="History of saved changes" aria-pressed={app.panel() === "history" ? "true" : "false"} onClick={() => app.setPanel((p) => (p === "history" ? null : "history"))}>
              <Icon name="history" />
            </button>
            <button class={btn.icon} aria-label="Settings" title="Settings" aria-pressed={app.panel() === "settings" ? "true" : "false"} onClick={() => app.setPanel((p) => (p === "settings" ? null : "settings"))}>
              <Icon name="settings" />
            </button>
          </div>
        </header>

        <div class="flex items-center gap-2 border-b px-5 py-2.5">
          <label class="relative flex-1">
            <Icon name="search" class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              ref={filterInput}
              type="search"
              placeholder={`Filter visible columns… (${mod}F)`}
              aria-label="Filter rows"
              class="h-8 w-full rounded-md border bg-card pr-3 pl-8 outline-none placeholder:text-muted-foreground focus:border-primary/70 focus:ring-2 focus:ring-primary/30"
              onInput={(e) => {
                const v = e.currentTarget.value;
                clearTimeout(filterTimer);
                filterTimer = setTimeout(() => app.setQuery(v), 150);
              }}
            />
          </label>
          <ColumnMenu />
          <span class="mx-1 h-5 w-px bg-border" />
          <button class={btn.icon} aria-label="Undo edit" title={`Undo edit (${mod}Z)`} disabled={app.history().undo.length === 0 || app.isWriting()} onClick={() => app.undo()}>
            <Icon name="undo" />
          </button>
          <button class={btn.icon} aria-label="Redo edit" title={`Redo edit (${mod}⇧Z)`} disabled={app.history().redo.length === 0 || app.isWriting()} onClick={() => app.redo()}>
            <Icon name="redo" />
          </button>
          <button class={btn.ghost} disabled={!selectionHasEdits() || app.isWriting()} onClick={() => app.revertSelected()} title="Discard the unsaved edits of the selected rows">
            Revert
          </button>
          <button class={btn.outline} disabled={!selectionHasEdits() || app.isBusy()} onClick={() => void app.save(true)} title="Save the edits of the selected rows">
            Save selected
          </button>
          <button class={btn.primary} disabled={app.unsaved() === 0 || app.isBusy()} onClick={() => void app.save(false)} title={`Save all edits (${mod}S)`}>
            <Icon name="save" />
            Save
            <Show when={app.unsaved() > 0}>
              <span class="rounded-full bg-primary-foreground/20 px-1.5 text-[11px] leading-4 tabular-nums">{app.unsaved()}</span>
            </Show>
          </button>
        </div>

        <div class="flex min-h-0 flex-1">
          <main class="relative min-w-0 flex-1">
            <Show when={app.tracks().length > 0 || app.progress()} fallback={<EmptyState />}>
              <Table />
            </Show>
            <Show when={dragging()}>
              <div class="pointer-events-none absolute inset-3 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-primary bg-primary/10 text-primary">
                <Icon name="music" class="size-8" />
                <span class="font-medium">Drop to add to the list</span>
              </div>
            </Show>
          </main>
          <Show when={app.panel() === "errors"}>
            <ErrorPanel />
          </Show>
          <Show when={app.panel() === "history"}>
            <HistoryPanel />
          </Show>
          <Show when={app.panel() === "rename"}>
            <RenamePanel />
          </Show>
          <Show when={app.panel() === "cover"}>
            <CoverPanel />
          </Show>
          <Show when={app.panel() === "settings"}>
            <SettingsPanel />
          </Show>
          <Show when={!app.panel() && app.selectedInView().length >= 2}>
            <BatchPanel />
          </Show>
        </div>

        <Show when={app.coverPreview()}>{(id) => <CoverPreview id={id()} />}</Show>

        <footer class="flex h-8 items-center gap-4 border-t bg-card px-5 text-xs text-muted-foreground">
          <span>
            <span class="text-foreground">{app.tracks().length}</span> files
          </span>
          <Show when={app.view().length !== app.tracks().length}>
            <span>
              <span class="text-foreground">{app.view().length}</span> shown
            </span>
          </Show>
          <span>
            <span class="text-foreground">{app.selectedInView().length}</span> selected
          </span>
          <Show when={app.unsaved() > 0}>
            <span class="text-warning">
              <span class="font-medium">{app.unsaved()}</span> unsaved
            </span>
          </Show>
          <Show when={app.failedRows() > 0}>
            <span class="flex items-center gap-1 text-destructive" title="Rows that failed to save. Hover a row to see why.">
              <Icon name="alert" class="size-3.5" />
              {app.failedRows()} failed
            </span>
          </Show>
          <Show when={app.changedOnDisk().length > 0}>
            <button class="flex items-center gap-1 rounded px-1.5 text-foreground hover:bg-accent" disabled={app.isBusy()} onClick={() => void app.reloadChanged()} title="Read the files that changed on disk again. Their unsaved edits are kept.">
              <Icon name="refresh" class="size-3.5" />
              Reload {app.changedOnDisk().length} changed
            </button>
          </Show>
          <Show when={app.progress()}>
            {(p) => (
              <span class="flex items-center gap-2">
                {p().total || !p().found ? `${p().label} ${p().done} / ${p().total}` : `Scanning… ${p().found} files found`}
                <span class="h-1 w-32 overflow-hidden rounded-full bg-muted">
                  <span class="block h-full bg-primary" style={{ width: `${p().total ? (100 * p().done) / p().total : 0}%` }} />
                </span>
                <Show when={p().label !== "Undoing"}>
                  <button class="rounded px-1.5 text-foreground hover:bg-accent" onClick={() => void app.cancelTask()}>
                    Cancel
                  </button>
                </Show>
              </span>
            )}
          </Show>
          <span class="ml-auto truncate">{app.message()}</span>
          <Show when={app.errors().length > 0}>
            <button class="flex items-center gap-1 rounded px-1.5 text-destructive hover:bg-accent" onClick={() => app.setPanel("errors")}>
              <Icon name="alert" class="size-3.5" />
              {app.errors().length} {app.errors().length === 1 ? "error" : "errors"}
            </button>
          </Show>
        </footer>
      </div>
    </AppContext>
  );
}

function EmptyState() {
  const app = useContext(AppContext);
  return (
    <div class="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
      <div class="flex size-14 items-center justify-center rounded-xl bg-muted text-muted-foreground">
        <Icon name="music" class="size-7" />
      </div>
      <div>
        <p class="text-base font-semibold">Drop files or folders here</p>
        <p class="mt-1 text-muted-foreground">MP3, FLAC, M4A, OGG, Opus, WAV and AIFF. Folders are scanned recursively.</p>
      </div>
      <div class="flex gap-2">
        <button class={btn.outline} onClick={() => void app.openFolder()}>
          <Icon name="folderOpen" />
          Open folder
        </button>
        <button class={btn.primary} onClick={() => void app.openFiles()}>
          <Icon name="filePlus" />
          Open files
        </button>
      </div>
    </div>
  );
}

function ColumnMenu() {
  const app = useContext(AppContext);
  const [open, setOpen] = createSignal(false);
  return (
    <div
      class="relative"
      onKeyDown={(e) => {
        // Escape closes the open menu only, not the side panel too.
        if (e.key === "Escape" && open()) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button class={btn.outline} aria-expanded={open() ? "true" : "false"} aria-haspopup="true" onClick={() => setOpen((o) => !o)}>
        <Icon name="columns" />
        Columns
      </button>
      <Show when={open()}>
        <div class="fixed inset-0 z-20" onClick={() => setOpen(false)} />
        <div class="absolute right-0 z-30 mt-1 w-52 rounded-md border bg-popover p-1 shadow-lg">
          <For each={COLUMNS}>
            {(c) => (
              <label class="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-accent">
                <input type="checkbox" class="accent-primary" checked={app.columnIds().includes(c.id)} onChange={() => app.toggleColumn(c.id)} />
                {c.label}
              </label>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

/** Cover actions on the selected rows. */
function CoverMenu() {
  const app = useContext(AppContext);
  const [open, setOpen] = createSignal(false);
  const none = () => app.selectedInView().length === 0;
  const item = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-40";
  const run = (f: () => void) => {
    setOpen(false);
    f();
  };
  return (
    <div
      class="relative"
      onKeyDown={(e) => {
        // Escape closes the open menu only, not the side panel too.
        if (e.key === "Escape" && open()) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        class={btn.icon}
        aria-label="Cover"
        title="Cover art for the selected files"
        aria-haspopup="true"
        aria-expanded={open() ? "true" : "false"}
        aria-pressed={app.panel() === "cover" ? "true" : "false"}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="image" />
      </button>
      <Show when={open()}>
        <div class="fixed inset-0 z-20" onClick={() => setOpen(false)} />
        <div class="absolute right-0 z-30 mt-1 w-56 rounded-md border bg-popover p-1 shadow-lg" role="menu">
          <button role="menuitem" class={item} disabled={none()} onClick={() => run(() => app.setPanel("cover"))}>
            <Icon name="search" />
            Find cover…
          </button>
          <button role="menuitem" class={item} disabled={none() || app.isBusy()} onClick={() => run(() => void app.setCoverFromFile())}>
            <Icon name="filePlus" />
            Set cover from file…
          </button>
          <button role="menuitem" class={item} disabled={none() || app.isBusy()} onClick={() => run(() => void app.removeCover())}>
            <Icon name="x" />
            Remove cover…
          </button>
          <Show when={none()}>
            <p class="px-2 py-1 text-xs text-muted-foreground">Select files first.</p>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function ErrorPanel() {
  const app = useContext(AppContext);
  return (
    <aside class="flex w-96 min-h-0 flex-col border-l bg-card">
      <div class="flex items-center justify-between border-b px-5 py-3">
        <h2 class="text-base font-semibold">Import errors</h2>
        <button class="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground" aria-label="Close panel" title="Close (Esc)" onClick={() => app.setPanel(null)}>
          <Icon name="x" />
        </button>
      </div>
      <p class="border-b px-5 py-2 text-xs text-muted-foreground">
        {app.errors().length} {app.errors().length === 1 ? "file was" : "files were"} not added. They stay untouched on disk.
      </p>
      <ul class="min-h-0 flex-1 overflow-auto">
        <For each={app.errors()}>
          {(e) => (
            <li class="border-b px-5 py-2">
              <div class="text-xs break-all">{e.path}</div>
              <div class="mt-0.5 text-xs text-destructive">{e.reason}</div>
            </li>
          )}
        </For>
      </ul>
    </aside>
  );
}

const BATCH_FIELDS: Field[] = ["title", "artists", "album", "album_artist", "date", "genres", "track_no", "track_total", "disc_no", "disc_total"];

/** Edits every selected row at once. Only fields the user changes are applied, as one undo step. */
function BatchPanel() {
  const app = useContext(AppContext);
  const rows = createMemo(() => app.selectedInView().flatMap((id) => app.byId().get(id) ?? []));
  const [drafts, setDrafts] = createSignal<Partial<Record<Field, string>>>({});
  // A new selection starts from its own values. The key ignores view updates with the same rows.
  const key = createMemo(() => app.selectedInView().join(","));
  createEffect(
    () => key(),
    () => void setDrafts({}),
  );
  /** The shared value of a field, or null when the rows differ. */
  const shared = (f: Field): string | null => {
    const rs = rows();
    if (!rs.length) return "";
    const first: Value = current(rs[0], app.pending, f);
    return rs.every((t) => sameValue(current(t, app.pending, f), first)) ? displayValue(first) : null;
  };
  const errors = createMemo(() => {
    const out: Partial<Record<Field, string>> = {};
    for (const [f, text] of Object.entries(drafts())) {
      const p = parseValue(f as Field, text!);
      if ("error" in p) out[f as Field] = p.error;
    }
    return out;
  });
  const changed = () => Object.keys(drafts()).length;
  const canApply = () => changed() > 0 && Object.keys(errors()).length === 0 && !app.isWriting();
  const apply = (e?: Event) => {
    e?.preventDefault();
    if (!canApply()) return;
    const values: Partial<Record<Field, Value>> = {};
    for (const [f, text] of Object.entries(drafts())) {
      const p = parseValue(f as Field, text!);
      if (!("error" in p)) values[f as Field] = p.value;
    }
    app.edit(app.selectedInView(), values);
    setDrafts({});
  };
  return (
    <PanelShell title={`Edit ${rows().length} files`}>
      <form class="flex min-h-0 flex-1 flex-col" onSubmit={apply} novalidate>
        <div class="min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4">
          <p class="text-xs text-muted-foreground">Only the fields you change are applied, to every selected file. Lists are separated by “;”.</p>
          <For each={BATCH_FIELDS}>
            {(f) => (
              <label class="block">
                <span class="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                  {FIELD_LABELS[f]}
                  <Show when={f in drafts()}>
                    <span class="size-1.5 rounded-full bg-warning" title="Changed" />
                  </Show>
                </span>
                <input
                  value={drafts()[f] ?? shared(f) ?? ""}
                  placeholder={shared(f) === null ? "(multiple values)" : ""}
                  inputmode={f.endsWith("_no") || f.endsWith("_total") ? "numeric" : undefined}
                  aria-invalid={errors()[f] ? "true" : "false"}
                  disabled={app.isWriting()}
                  class={[
                    "h-8 w-full rounded-md border bg-background px-2.5 outline-none placeholder:text-muted-foreground placeholder:italic focus:ring-2",
                    errors()[f] ? "border-destructive focus:ring-destructive/30" : "focus:border-primary/70 focus:ring-primary/30",
                  ]}
                  onInput={(e) => {
                    const v = e.currentTarget.value;
                    setDrafts((d) => ({ ...d, [f]: v }));
                  }}
                />
                <Show when={errors()[f]}>
                  <span role="alert" class="mt-1 block text-xs text-destructive">{errors()[f]}</span>
                </Show>
              </label>
            )}
          </For>
        </div>
        <div class="flex items-center justify-end gap-2 border-t px-5 py-3">
          <button type="button" class={btn.ghost} disabled={changed() === 0} onClick={() => setDrafts({})}>
            Reset
          </button>
          <button type="submit" class={btn.primary} disabled={!canApply()}>
            Apply to {rows().length} files
          </button>
        </div>
      </form>
    </PanelShell>
  );
}

function HistoryPanel() {
  const app = useContext(AppContext);
  onSettled(() => void app.refreshHistory());
  return (
    <PanelShell title="History" onClose={() => app.setPanel(null)}>
      <p class="border-b px-5 py-2 text-xs text-muted-foreground">
        Saves and renames in this session, newest first. Only the newest can be undone. Files changed since are skipped.
      </p>
      <Show when={app.operations().length > 0} fallback={<p class="px-5 py-10 text-center text-muted-foreground">Nothing saved yet.</p>}>
        <ul class="min-h-0 flex-1 overflow-auto">
          <For each={app.operations()}>
            {(op, i) => (
              <li class="flex items-center gap-3 border-b px-5 py-2.5">
                <div class="min-w-0 flex-1">
                  <div class="truncate">{op.label}</div>
                  <div class="text-xs text-muted-foreground">{new Date(op.time_ms).toLocaleTimeString()}</div>
                </div>
                <Show when={i() === 0}>
                  <button class={btn.outline} disabled={app.isBusy()} onClick={() => void app.undoOperation(op.id)}>
                    <Icon name="undo" />
                    Undo
                  </button>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </PanelShell>
  );
}

function SettingsPanel() {
  const app = useContext(AppContext);
  return (
    <PanelShell title="Settings" onClose={() => app.setPanel(null)}>
      <div class="px-5 py-4">
        <label class="flex cursor-pointer items-start gap-3">
          <input type="checkbox" class="mt-0.5 accent-primary" checked={app.safeMode()} onChange={(e) => app.setSafeMode(e.currentTarget.checked)} />
          <span>
            <span class="block font-medium">Safe mode</span>
            <span class="mt-0.5 block text-xs text-muted-foreground">
              Write each file to a temporary copy in the same folder, then replace the original. Slower; protects a file if the
              app stops mid-write. Resets when the app restarts.
            </span>
          </span>
        </label>
        <CoverSettings />
        <label class="mt-4 flex cursor-pointer items-start gap-3">
          <input type="checkbox" class="mt-0.5 accent-primary" checked={app.portableWarnings()} onChange={(e) => app.setPortableWarnings(e.currentTarget.checked)} />
          <span>
            <span class="block font-medium">Warn about names USB drives reject</span>
            <span class="mt-0.5 block text-xs text-muted-foreground">
              Power Rename flags names with \ : * ? " &lt; &gt; | or a trailing dot or space, which exFAT, FAT and Windows shares
              refuse. The warning never blocks a rename.
            </span>
          </span>
        </label>
      </div>
    </PanelShell>
  );
}

/** Cover embedding settings. A value applies once it is valid. */
function CoverSettings() {
  const app = useContext(AppContext);
  const [size, setSize] = createSignal(() => String(app.coverMaxDim()));
  const [quality, setQuality] = createSignal(() => String(app.coverQuality()));
  const sizeError = createMemo(() => {
    const p = parseMaxDim(size());
    return "error" in p ? p.error : null;
  });
  const qualityError = createMemo(() => {
    const p = parseQuality(quality());
    return "error" in p ? p.error : null;
  });
  const field = (bad: boolean) => [
    "mt-1 h-8 w-28 rounded-md border bg-background px-2.5 tabular-nums outline-none focus:ring-2",
    bad ? "border-destructive focus:ring-destructive/30" : "focus:border-primary/70 focus:ring-primary/30",
  ];
  return (
    <section class="mt-5 border-t pt-4">
      <h3 class="font-medium">Cover search</h3>
      <p class="mt-0.5 text-xs text-muted-foreground">Covers come from MusicBrainz and the Cover Art Archive. The network is used only when you search.</p>
      <h3 class="mt-4 font-medium">Embedded covers</h3>
      <div class="mt-2 flex items-start gap-4">
        <label class="block flex-1 text-xs text-muted-foreground">
          Largest side (px)
          <input
            inputmode="numeric"
            value={size()}
            aria-invalid={sizeError() ? "true" : "false"}
            class={field(!!sizeError())}
            onInput={(e) => {
              const v = e.currentTarget.value;
              setSize(v);
              const p = parseMaxDim(v);
              if (!("error" in p)) app.setCoverMaxDim(p.value);
            }}
          />
          <Show when={sizeError()}>
            <span role="alert" class="mt-1 block text-destructive">{sizeError()} {app.coverMaxDim()} is used until then.</span>
          </Show>
        </label>
        <label class="block flex-1 text-xs text-muted-foreground">
          JPEG quality
          <input
            inputmode="numeric"
            value={quality()}
            aria-invalid={qualityError() ? "true" : "false"}
            class={field(!!qualityError())}
            onInput={(e) => {
              const v = e.currentTarget.value;
              setQuality(v);
              const p = parseQuality(v);
              if (!("error" in p)) app.setCoverQuality(p.value);
            }}
          />
          <Show when={qualityError()}>
            <span role="alert" class="mt-1 block text-destructive">{qualityError()} {app.coverQuality()} is used until then.</span>
          </Show>
        </label>
      </div>
      <p class="mt-2 text-xs text-muted-foreground">A JPEG or PNG within the size is embedded as is; anything else is resized and saved as JPEG.</p>
    </section>
  );
}
