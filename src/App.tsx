import { For, Show, createSignal, onSettled, useContext } from "solid-js";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { AppContext, createAppState } from "./state";
import { COLUMNS } from "./lib/columns";
import { Icon } from "./icons";
import { Table } from "./Table";

const base =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 font-medium whitespace-nowrap outline-none " +
  "focus-visible:ring-2 focus-visible:ring-primary/60 disabled:pointer-events-none disabled:opacity-40";
const btn = {
  primary: `${base} bg-primary text-primary-foreground hover:bg-primary/90`,
  outline: `${base} border bg-background hover:bg-accent`,
  ghost: `${base} hover:bg-accent`,
};
const isMac = navigator.userAgent.includes("Mac");
const mod = isMac ? "⌘" : "Ctrl+";

export function App() {
  const app = createAppState();
  const [dragging, setDragging] = createSignal(false);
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
      } else if (e.key === "Escape") {
        app.setPanel(null);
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

    return () => {
      disposed = true;
      unlisten?.();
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
            <button class={btn.ghost} disabled={app.selectedInView().length === 0} onClick={() => void app.removeSelected()} title="Remove the selected rows from the list. Files are not deleted.">
              <Icon name="listMinus" />
              Remove from list
            </button>
            <button class={btn.ghost} disabled={app.tracks().length === 0 || app.progress() !== null} onClick={() => void app.clearList()} title="Empty the list. Files are not deleted.">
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
        </div>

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
          <Show when={app.progress()}>
            {(p) => (
              <span class="flex items-center gap-2">
                {p().total || !p().found ? `Importing ${p().done} / ${p().total}` : `Scanning… ${p().found} files found`}
                <span class="h-1 w-32 overflow-hidden rounded-full bg-muted">
                  <span class="block h-full bg-primary" style={{ width: `${p().total ? (100 * p().done) / p().total : 0}%` }} />
                </span>
                <button class="rounded px-1.5 text-foreground hover:bg-accent" onClick={() => void app.cancelImport()}>
                  Cancel
                </button>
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
    <div class="relative" onKeyDown={(e) => e.key === "Escape" && setOpen(false)}>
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
