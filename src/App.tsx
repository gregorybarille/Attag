import { For, Show, createEffect, createMemo, createSignal, flush, onSettled, useContext } from "solid-js";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { confirm } from "@tauri-apps/plugin-dialog";
import { AppContext, createAppState, logDetails, type LogEntry } from "./state";
import { COLUMNS, COLUMN_BY_ID } from "./lib/columns";
import { MISSING_FIELDS, NO_QUICK_FILTERS, type MissingField } from "./lib/filter";
import { MAX_ROW_HEIGHT, MIN_ROW_HEIGHT, type Theme } from "./lib/settings";
import { FIELD_LABELS, checkTotals, current, displayValue, parseValue, sameValue, type Field, type Value } from "./lib/edits";
import { Icon } from "./icons";
import { Table } from "./Table";
import { PanelShell, btn } from "./ui";
import { Tooltips } from "./Tooltip";
import { RenamePanel } from "./RenamePanel";
import { CoverPanel, CoverPreview } from "./CoverPanel";
import { parseMaxDim, parseQuality } from "./lib/cover";

const isMac = navigator.userAgent.includes("Mac");
const mod = isMac ? "⌘" : "Ctrl+";
const alt = isMac ? "⌥" : "Alt+";
const shift = isMac ? "⇧" : "Shift+";

export function App() {
  const app = createAppState();
  const [dragging, setDragging] = createSignal(false);
  const [shortcuts, setShortcuts] = createSignal(false);
  const logFailures = createMemo(() => app.log().reduce((n, e) => n + e.failures.length, 0));
  createEffect(
    () => app.theme(),
    (t) => {
      const el = document.documentElement;
      if (t === "system") delete el.dataset.theme;
      else el.dataset.theme = t;
    },
  );
  const selectionHasEdits = createMemo(() => app.selectedInView().some((id) => app.pending[id]));
  // The batch panel belongs to the selection: clearing it closes the panel, so a later click does not reopen it.
  // A filter that only hides the selected rows keeps it (it hides, and comes back with them).
  const batchOrphaned = createMemo(() => app.panel() === "batch" && app.selection().ids.size === 0);
  createEffect(
    () => batchOrphaned(),
    (orphaned) => {
      if (orphaned) app.setPanel(null);
    },
  );
  let filterInput: HTMLInputElement | undefined;
  // With an empty list the only actions are the ones in the middle of the window.
  const hasRows = () => app.tracks().length > 0 || !!app.progress();
  let filterTimer: ReturnType<typeof setTimeout> | undefined;

  onSettled(() => {
    const onKey = (e: KeyboardEvent) => {
      const cmd = isMac ? e.metaKey : e.ctrlKey;
      const key = e.key.toLowerCase();
      const inField = (e.target as HTMLElement).closest?.("input, textarea, select");
      // The shortcut overlay is modal: only Esc and its own toggle act while it is open.
      if (shortcuts() && e.key !== "Escape" && e.key !== "?" && !(cmd && e.key === "/")) {
        if (cmd) e.preventDefault();
        return;
      }
      if (cmd && key === "o") {
        e.preventDefault();
        void app.openFiles();
      } else if (cmd && key === "f") {
        e.preventDefault();
        filterInput?.focus();
        filterInput?.select();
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
      } else if ((e.key === "?" && !inField && !cmd) || (cmd && e.key === "/")) {
        e.preventDefault();
        setShortcuts((v) => !v);
      } else if (e.key === "Escape") {
        if (shortcuts()) setShortcuts(false);
        else if (app.coverPreview() != null) app.setCoverPreview(null);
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

    // Closing (the close button or Quit, which closes the window) asks first while files are being written
    // or edits are unsaved. Tauri closes the window unless the handler prevents it.
    let unlistenClose: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested(async (e) => {
        // Text in an open cell editor counts: its blur commits it. Other focus stays, for after Cancel.
        const el = document.activeElement;
        if (el instanceof HTMLInputElement && el.type !== "checkbox" && el.closest("[role=grid]")) el.blur();
        flush();
        const n = app.unsaved();
        const question = app.isWriting()
          ? "Files are being written. Quitting now can leave a file half-written. Quit anyway?"
          : n
            ? `There ${n === 1 ? "is 1 unsaved edit" : `are ${n} unsaved edits`}. Quit anyway? The edits are lost.`
            : null;
        if (!question) return;
        const ok = await confirm(question, {
          title: app.isWriting() ? "Writing files" : "Unsaved edits",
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
      <Tooltips />
      <div class="flex h-full flex-col">
        <header class="flex items-center justify-between gap-2 border-b px-5 py-3">
          <h1 class="text-base font-semibold">Library</h1>
          <div class="flex items-center gap-2">
            <Show when={hasRows()}>
              <button class={btn.outline} onClick={() => void app.openFolder()} data-tip="Add the audio files of a folder and its subfolders">
                <Icon name="folderOpen" />
                Open folder
              </button>
              <button class={btn.outline} onClick={() => void app.openFiles()} data-tip={`Add audio files (${mod}O)`}>
                <Icon name="filePlus" />
                Open files
              </button>
              <span class="mx-1 h-5 w-px bg-border" />
            </Show>
            <MoreMenu />
            <button class={btn.icon} aria-label="Settings" data-tip="Settings" aria-pressed={app.panel() === "settings" ? "true" : "false"} onClick={() => app.setPanel((p) => (p === "settings" ? null : "settings"))}>
              <Icon name="settings" />
            </button>
            <HelpMenu onShortcuts={() => setShortcuts(true)} />
          </div>
        </header>

        <Show when={hasRows()}>
        <div class="flex items-center gap-2 border-b px-5 py-2.5">
          <label class="relative w-64 shrink-0">
            <Icon name="search" class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              ref={filterInput}
              type="search"
              value={app.query()}
              placeholder={`Filter tracks… (${mod}F)`}
              aria-label="Filter rows"
              class="h-8 w-full rounded-md border bg-card pr-3 pl-8 outline-none placeholder:text-muted-foreground focus:border-primary/70 focus:ring-2 focus:ring-primary/30"
              onInput={(e) => {
                const v = e.currentTarget.value;
                clearTimeout(filterTimer);
                filterTimer = setTimeout(() => app.setQuery(v), 150);
              }}
            />
          </label>
          <QuickFilterBar />
          <ColumnMenu />
          <button
            class={btn.action}
            data-tip="Rename files or change a tag with rules, previewed in the table. Works on the selected rows, or on all rows when none is selected."
            aria-pressed={app.panel() === "rename" ? "true" : "false"}
            onClick={() => app.setPanel((p) => (p === "rename" ? null : "rename"))}
          >
            <Icon name="rename" />
            Power Rename
          </button>
          <span class="flex-1" />
          <button class={btn.icon} aria-label="Undo edit" data-tip={`Undo edit (${mod}Z)`} disabled={app.history().undo.length === 0 || app.isWriting()} onClick={() => app.undo()}>
            <Icon name="undo" />
          </button>
          <button class={btn.icon} aria-label="Redo edit" data-tip={`Redo edit (${mod}${shift}Z)`} disabled={app.history().redo.length === 0 || app.isWriting()} onClick={() => app.redo()}>
            <Icon name="redo" />
          </button>
          <button class={btn.primary} disabled={app.unsaved() === 0 || app.isBusy()} onClick={() => void app.save(false)} data-tip={`Save all edits (${mod}S)`}>
            <Icon name="save" />
            Save
            <Show when={app.unsaved() > 0}>
              <span class="rounded-full bg-primary-foreground/20 px-1.5 text-[11px] leading-4 tabular-nums">{app.unsaved()}</span>
            </Show>
          </button>
        </div>
        </Show>

        <div class="flex min-h-0 flex-1">
          <main class="relative min-w-0 flex-1">
            <Show when={app.tracks().length > 0 || app.progress()} fallback={<EmptyState />}>
              <Table />
              <SelectionBar hasEdits={selectionHasEdits()} />
            </Show>
            <Show when={dragging()}>
              <div class="pointer-events-none absolute inset-3 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-primary bg-primary/10 text-primary">
                <Icon name="music" class="size-8" />
                <span class="font-medium">Drop to add to the list</span>
              </div>
            </Show>
          </main>
          <Show when={app.panel() === "log"}>
            <LogPanel />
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
          {/* Opens by itself for two or more rows; the toolbar button opens it for one row or in place of another panel. */}
          <Show when={app.panel() === "batch" ? app.selectedInView().length >= 1 : !app.panel() && app.selectedInView().length >= 2}>
            <BatchPanel />
          </Show>
        </div>

        {/* Keyed: a new row gets a new preview, so its size and format are read again. */}
        <Show when={app.coverPreview()} keyed>
          {(id) => <CoverPreview id={id} />}
        </Show>
        <Show when={shortcuts()}>
          <ShortcutsOverlay onClose={() => setShortcuts(false)} />
        </Show>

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
            <span class="flex items-center gap-1 text-destructive" data-tip="Rows that failed to save. Hover a row to see why.">
              <Icon name="alert" class="size-3.5" />
              {app.failedRows()} failed
            </span>
          </Show>
          <Show when={app.changedOnDisk().length > 0}>
            <button class="flex items-center gap-1 rounded px-1.5 text-foreground hover:bg-accent" disabled={app.isBusy()} onClick={() => void app.reloadChanged()} data-tip="Read the files that changed on disk again. Their unsaved edits are kept.">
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
          <Show when={logFailures() > 0}>
            <button class="flex items-center gap-1 rounded px-1.5 text-destructive hover:bg-accent" data-tip="Files that failed, listed in the log" onClick={() => app.setPanel("log")}>
              <Icon name="alert" class="size-3.5" />
              {logFailures()} {logFailures() === 1 ? "error" : "errors"}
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

/** A dropdown that closes on Escape (without closing the side panel) and on a click outside. */
/** A button with a floating panel. `place` positions the panel (default: below, right-aligned); `menu` gives it the menu role. */
function Dropdown(props: {
  label: string;
  button: (open: boolean, toggle: () => void) => unknown;
  width: string;
  place?: string;
  menu?: boolean;
  children: (close: () => void) => unknown;
}) {
  const [open, setOpen] = createSignal(false);
  return (
    <div
      class="relative"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open()) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      {props.button(open(), () => setOpen((o) => !o)) as never}
      <Show when={open()}>
        <div class="fixed inset-0 z-20" onClick={() => setOpen(false)} />
        <div
          class={["absolute z-30 rounded-md border bg-popover p-1 shadow-lg", props.place ?? "right-0 mt-1", props.width]}
          role={props.menu ? "menu" : "group"}
          aria-label={props.label}
        >
          {props.children(() => setOpen(false)) as never}
        </div>
      </Show>
    </div>
  );
}

function ColumnMenu() {
  const app = useContext(AppContext);
  const hidden = () => COLUMNS.filter((c) => !app.columnIds().includes(c.id));
  const mini = "rounded p-0.5 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-30";
  return (
    <Dropdown
      label="Columns"
      width="w-64"
      button={(open, toggle) => (
        <button class={btn.outline} aria-expanded={open ? "true" : "false"} aria-haspopup="true" onClick={toggle}>
          <Icon name="columns" />
          Columns
        </button>
      )}
    >
      {() => (
        <>
          <p class="px-2 pt-1 pb-1.5 text-[11px] text-muted-foreground">Shown, in order. Drag headers or use the arrows to move them.</p>
          <For each={app.columnIds()}>
            {(id, i) => (
              <div class="flex items-center gap-1 rounded px-2 py-1 hover:bg-accent">
                <label class="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                  <input type="checkbox" class="accent-primary" checked disabled={app.columnIds().length === 1} onChange={() => app.toggleColumn(id)} />
                  <span class="truncate">{COLUMN_BY_ID[id].label}</span>
                </label>
                <button class={mini} aria-label={`Move ${COLUMN_BY_ID[id].label} left`} disabled={i() === 0} onClick={() => app.moveColumn(id, i() - 1)}>
                  <Icon name="chevronUp" class="size-3.5" />
                </button>
                <button class={mini} aria-label={`Move ${COLUMN_BY_ID[id].label} right`} disabled={i() === app.columnIds().length - 1} onClick={() => app.moveColumn(id, i() + 1)}>
                  <Icon name="chevronDown" class="size-3.5" />
                </button>
              </div>
            )}
          </For>
          <Show when={hidden().length > 0}>
            <div class="my-1 border-t" />
            <For each={hidden()}>
              {(c) => (
                <label class="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-accent">
                  <input type="checkbox" class="accent-primary" checked={false} onChange={() => app.toggleColumn(c.id)} />
                  <span class="text-muted-foreground">{c.label}</span>
                </label>
              )}
            </For>
          </Show>
          <div class="my-1 border-t" />
          <button class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent" onClick={() => app.resetColumns()}>
            <Icon name="refresh" />
            Reset columns
          </button>
        </>
      )}
    </Dropdown>
  );
}

/** Quick filters: combine with each other and with the text filter. */
function QuickFilterBar() {
  const app = useContext(AppContext);
  const toggle = "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 whitespace-nowrap outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-primary/60 aria-pressed:border-primary/60 aria-pressed:bg-primary/15 aria-pressed:text-primary";
  const missing = () => app.quick().missing;
  const setMissing = (f: MissingField, on: boolean) =>
    app.setQuick((q) => ({ ...q, missing: on ? [...q.missing, f] : q.missing.filter((x) => x !== f) }));
  return (
    <div class="flex items-center gap-1.5" role="group" aria-label="Quick filters">
      <Dropdown
        label="Missing"
        width="w-48"
        button={(open, t) => (
          <button class={toggle} aria-pressed={missing().length ? "true" : "false"} aria-expanded={open ? "true" : "false"} aria-haspopup="true" data-tip="Show only files missing the cover or a tag" onClick={t}>
            {missing().length ? `Missing: ${missing().length === 1 ? MISSING_FIELDS.find((m) => m.field === missing()[0])!.label : missing().length}` : "Missing…"}
            <Icon name="chevronDown" class="size-3.5" />
          </button>
        )}
      >
        {() => (
          <>
            <p class="px-2 pt-1 pb-1.5 text-[11px] text-muted-foreground">Files missing any of:</p>
            <For each={MISSING_FIELDS}>
              {(m) => (
                <label class="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-accent">
                  <input type="checkbox" class="accent-primary" checked={missing().includes(m.field)} onChange={(e) => setMissing(m.field, e.currentTarget.checked)} />
                  {m.label}
                </label>
              )}
            </For>
          </>
        )}
      </Dropdown>
      <Show when={missing().length > 0}>
        <button class={btn.icon} aria-label="Clear quick filters" data-tip="Clear quick filters" onClick={() => app.setQuick(NO_QUICK_FILTERS)}>
          <Icon name="x" />
        </button>
      </Show>
    </div>
  );
}

const menuItem = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent disabled:opacity-40 disabled:hover:bg-transparent";

/** Actions on the ticked rows, floating over the bottom of the table while any row is selected (no layout shift). */
function SelectionBar(props: { hasEdits: boolean }) {
  const app = useContext(AppContext);
  const n = () => app.selectedInView().length;
  return (
    <Show when={n() > 0}>
      <div
        role="toolbar"
        aria-label="Selected rows"
        // Centred without a transform: a transform would trap the Cover menu's fixed click-outside layer inside the bar.
        // Below dropdown menus (z-30), above hovered rows (z-20).
        class="absolute inset-x-0 bottom-3 z-25 mx-auto flex w-fit items-center gap-1.5 rounded-lg border bg-popover p-1.5 pl-3 shadow-lg"
      >
        <span class="mr-1 text-sm font-medium whitespace-nowrap tabular-nums">{n()} selected</span>
        <button
          class={btn.action}
          data-tip="Edit the tags of the selected files together"
          aria-pressed={app.panel() === "batch" ? "true" : "false"}
          onClick={() => app.setPanel((p) => (p === "batch" ? null : "batch"))}
        >
          <Icon name="edit" />
          Edit tags
        </button>
        <CoverMenu />
        <button class={btn.ghost} disabled={!props.hasEdits || app.isWriting()} onClick={() => app.revertSelected()} data-tip="Discard the unsaved edits of the selected rows">
          <Icon name="undo" />
          Revert
        </button>
        <button class={btn.outline} disabled={!props.hasEdits || app.isBusy()} onClick={() => void app.save(true)} data-tip="Save the edits of the selected rows">
          <Icon name="save" />
          Save selected
        </button>
        <span class="mx-0.5 h-5 w-px bg-border" />
        <button class={btn.icon} aria-label="Clear selection" data-tip="Clear selection" onClick={() => app.selectNone()}>
          <Icon name="x" />
        </button>
      </div>
    </Show>
  );
}

/** Less frequent panels, out of the toolbar. */
function MoreMenu() {
  const app = useContext(AppContext);
  const open = (p: "log" | "history", close: () => void) => {
    close();
    app.setPanel(p);
  };
  return (
    <Dropdown
      label="More"
      width="w-56"
      button={(isOpen, toggle) => (
        <button
          class={btn.icon}
          aria-label="More"
          data-tip="Clear list, log and history"
          aria-haspopup="true"
          aria-expanded={isOpen ? "true" : "false"}
          aria-pressed={app.panel() === "log" || app.panel() === "history" ? "true" : "false"}
          onClick={toggle}
        >
          <Icon name="ellipsis" />
        </button>
      )}
    >
      {(close) => (
        <>
          <button
            class={menuItem}
            disabled={app.tracks().length === 0 || app.isBusy()}
            onClick={() => {
              close();
              void app.clearList();
            }}
          >
            <Icon name="listX" />
            Clear list
            <span class="ml-auto text-xs text-muted-foreground">files stay on disk</span>
          </button>
          <span class="my-1 block h-px bg-border" />
          <button class={menuItem} onClick={() => open("log", close)}>
            <Icon name="log" />
            Log
            <span class="ml-auto text-xs text-muted-foreground">results, failed files</span>
          </button>
          <button class={menuItem} onClick={() => open("history", close)}>
            <Icon name="history" />
            History
            <span class="ml-auto text-xs text-muted-foreground">saved changes, undo</span>
          </button>
        </>
      )}
    </Dropdown>
  );
}

function HelpMenu(props: { onShortcuts: () => void }) {
  return (
    <Dropdown
      label="Help"
      width="w-56"
      button={(isOpen, toggle) => (
        <button class={btn.icon} aria-label="Help" data-tip="Help" aria-haspopup="true" aria-expanded={isOpen ? "true" : "false"} onClick={toggle}>
          <Icon name="help" />
        </button>
      )}
    >
      {(close) => (
        <button
          class={menuItem}
          onClick={() => {
            close();
            props.onShortcuts();
          }}
        >
          <Icon name="keyboard" />
          Keyboard shortcuts
          <span class="ml-auto text-xs text-muted-foreground">?</span>
        </button>
      )}
    </Dropdown>
  );
}

/** Cover actions on the selected rows, in the selection bar at the bottom: the menu opens upward. */
function CoverMenu() {
  const app = useContext(AppContext);
  const none = () => app.selectedInView().length === 0;
  const item = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-40";
  return (
    <Dropdown
      label="Cover"
      width="w-56"
      place="bottom-full left-0 mb-1"
      menu
      button={(open, toggle) => (
        <button
          class={btn.action}
          data-tip="Find, set or remove the cover of the selected files"
          aria-haspopup="true"
          aria-expanded={open ? "true" : "false"}
          aria-pressed={app.panel() === "cover" ? "true" : "false"}
          onClick={toggle}
        >
          <Icon name="image" />
          Cover
          <Icon name="chevronDown" class="size-3.5" />
        </button>
      )}
    >
      {(close) => (
        <>
          <button role="menuitem" class={item} disabled={none()} onClick={() => (close(), app.setPanel("cover"))}>
            <Icon name="search" />
            Find cover…
          </button>
          <button role="menuitem" class={item} disabled={none() || app.isBusy()} onClick={() => (close(), void app.setCoverFromFile())}>
            <Icon name="filePlus" />
            Set cover from file…
          </button>
          <button role="menuitem" class={item} disabled={none() || app.isBusy()} onClick={() => (close(), void app.removeCover())}>
            <Icon name="x" />
            Remove cover…
          </button>
          <Show when={none()}>
            <p class="px-2 py-1 text-xs text-muted-foreground">Select files first.</p>
          </Show>
        </>
      )}
    </Dropdown>
  );
}

/** Copies text; falls back to a hidden text area where the clipboard API is refused. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

/** Every finished operation of this session, newest first, with the files that failed. */
function LogPanel() {
  const app = useContext(AppContext);
  return (
    <PanelShell title="Log" onClose={() => app.setPanel(null)} wide>
      <div class="flex items-center gap-2 border-b px-5 py-2 text-xs text-muted-foreground">
        <span class="flex-1">Results of this session's operations, newest first.</span>
        <button class={btn.ghost} disabled={app.log().length === 0} onClick={() => app.clearLog()}>
          Clear
        </button>
      </div>
      <Show when={app.log().length > 0} fallback={<p class="px-5 py-10 text-center text-muted-foreground">Nothing has run yet.</p>}>
        <ul class="min-h-0 flex-1 overflow-auto">
          <For each={app.log()}>{(e) => <LogItem entry={e} />}</For>
        </ul>
      </Show>
    </PanelShell>
  );
}

const SHOWN_FAILURES = 100;

function LogItem(props: { entry: LogEntry }) {
  const [copied, setCopied] = createSignal(false);
  const [all, setAll] = createSignal(false);
  const failures = () => (all() ? props.entry.failures : props.entry.failures.slice(0, SHOWN_FAILURES));
  return (
    <li class="border-b px-5 py-2.5">
      <div class="flex items-start gap-2">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <span class="font-medium">{props.entry.label}</span>
            <span class="text-xs text-muted-foreground">{new Date(props.entry.time).toLocaleTimeString()}</span>
          </div>
          <div class={["mt-0.5 text-xs", props.entry.failures.length ? "text-destructive" : "text-muted-foreground"]}>{props.entry.text}</div>
        </div>
        <button
          class={btn.ghost}
          data-tip="Copy the result and every failure as text"
          onClick={() =>
            void copyText(logDetails(props.entry)).then((ok) => {
              setCopied(ok);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          <Icon name={copied() ? "check" : "copy"} />
          {copied() ? "Copied" : "Copy details"}
        </button>
      </div>
      <Show when={props.entry.failures.length > 0}>
        <ul class="mt-2 space-y-1.5 rounded-md border bg-background px-3 py-2">
          <For each={failures()}>
            {(f) => (
              <li>
                <div class="text-xs break-all">{f.path}</div>
                <div class="text-xs text-destructive">{f.message}</div>
              </li>
            )}
          </For>
          <Show when={!all() && props.entry.failures.length > SHOWN_FAILURES}>
            <li>
              <button class="text-xs text-primary hover:underline" onClick={() => setAll(true)}>
                Show all {props.entry.failures.length}
              </button>
            </li>
          </Show>
        </ul>
      </Show>
    </li>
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
  /** Each field's shared value, or null when the rows differ: one pass over the rows for all fields. */
  const sharedValues = createMemo(() => {
    const rs = rows();
    const out = {} as Record<Field, string | null>;
    for (const f of BATCH_FIELDS) {
      if (!rs.length) {
        out[f] = "";
        continue;
      }
      const first: Value = current(rs[0], app.pending, f);
      out[f] = rs.every((t) => sameValue(current(t, app.pending, f), first)) ? displayValue(first) : null;
    }
    return out;
  });
  const shared = (f: Field) => sharedValues()[f];
  // Each changed field parsed, then checked together against the rows' totals (MP3, WAV and AIFF).
  const checked = createMemo(() => {
    const parse: Partial<Record<Field, string>> = {};
    const values: Partial<Record<Field, Value>> = {};
    for (const [f, text] of Object.entries(drafts())) {
      const p = parseValue(f as Field, text!);
      if ("error" in p) parse[f as Field] = p.error;
      else values[f as Field] = p.value;
    }
    const totals = checkTotals(rows(), app.pending, values);
    return { values, errors: { ...totals.errors, ...parse }, notes: totals.notes };
  });
  const errors = () => checked().errors;
  const changed = () => Object.keys(drafts()).length;
  const canApply = () => changed() > 0 && Object.keys(errors()).length === 0 && !app.isWriting();
  const apply = (e?: Event) => {
    e?.preventDefault();
    if (!canApply()) return;
    app.edit(app.selectedInView(), checked().values);
    setDrafts({});
  };
  return (
    <PanelShell
      title={`Edit ${rows().length} ${rows().length === 1 ? "file" : "files"}`}
      onClose={app.panel() === "batch" ? () => app.setPanel(null) : undefined}
    >
      <form class="flex min-h-0 flex-1 flex-col" onSubmit={apply} novalidate>
        <div class="min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4">
          <p class="text-xs text-muted-foreground">Only the fields you change are applied, to every selected file. Lists are separated by “;”.</p>
          <For each={BATCH_FIELDS}>
            {(f) => (
              <label class="block">
                <span class="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                  {FIELD_LABELS[f]}
                  <Show when={f in drafts()}>
                    <span class="size-1.5 rounded-full bg-warning" data-tip="Changed" />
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
                <Show when={!errors()[f] && checked().notes[f]}>
                  <span role="status" class="mt-1 block text-xs text-muted-foreground">{checked().notes[f]}</span>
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
            Apply to {rows().length} {rows().length === 1 ? "file" : "files"}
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
      <div class="min-h-0 flex-1 overflow-auto px-5 py-4">
        <section class="mb-5 flex gap-4 border-b pb-4">
          <label class="block flex-1 text-xs text-muted-foreground">
            Theme
            <select class="mt-1 h-8 w-full rounded-md border bg-background px-2 text-foreground outline-none focus:ring-2 focus:ring-primary/30" value={app.theme()} onChange={(e) => app.setTheme(e.currentTarget.value as Theme)}>
              <option value="system">Follow the system</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          <label class="block flex-1 text-xs text-muted-foreground">
            Row height: {app.rowHeight()} px
            <input
              type="range"
              class="mt-1 h-8 w-full accent-primary"
              min={MIN_ROW_HEIGHT}
              max={MAX_ROW_HEIGHT}
              value={app.rowHeight()}
              onInput={(e) => app.setRowHeight(e.currentTarget.valueAsNumber)}
            />
          </label>
        </section>
        <label class="flex cursor-pointer items-start gap-3">
          <input type="checkbox" class="mt-0.5 accent-primary" checked={app.safeMode()} onChange={(e) => app.setSafeMode(e.currentTarget.checked)} />
          <span>
            <span class="block font-medium">Safe mode</span>
            <span class="mt-0.5 block text-xs text-muted-foreground">
              Write each file to a temporary copy in the same folder, then replace the original. Slower; protects a file if the
              app stops mid-write.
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

const SHORTCUTS: [string, string][] = [
  [`${mod}O`, "Open files"],
  [`${mod}S`, "Save all edits (commits an open cell editor first)"],
  [`${mod}Z`, "Undo edit"],
  [`${mod}${shift}Z`, "Redo edit"],
  [`${mod}F`, "Focus the filter"],
  [`${mod}A`, "Select all rows in view"],
  ["↑ ↓  PgUp PgDn  Home End", `Move the row cursor (${shift.replace("+", "")} extends the selection)`],
  ["Space", "Add or remove the cursor row from the selection"],
  ["F2 or Enter", "Edit the active cell"],
  [`Tab / ${shift}Tab`, "In a cell editor: commit and move to the next / previous cell"],
  [`${shift}Enter`, "Show the cursor row's cover"],
  ["Enter or Space on a header", "Sort by that column"],
  [`${alt}← ${alt}→ on a header`, "Make the column narrower / wider"],
  [`${alt}Enter on a header`, "Fit the column to its content (or double-click its edge)"],
  [`${alt}${shift}← ${alt}${shift}→ on a header`, "Move the column"],
  ["Esc", "Cancel the edit, close a menu, the preview or the side panel"],
  [`? or ${mod}/`, "Show this list"],
];

function ShortcutsOverlay(props: { onClose: () => void }) {
  let close!: HTMLButtonElement;
  onSettled(() => {
    const before = document.activeElement as HTMLElement | null;
    close.focus();
    return () => before?.focus();
  });
  return (
    <div class="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-8" onClick={() => props.onClose()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        class="flex max-h-full w-[36rem] flex-col overflow-hidden rounded-lg border bg-card shadow-xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // The close button is the only control: Tab stays on it rather than leaving the dialog.
          if (e.key === "Tab") {
            e.preventDefault();
            close.focus();
          }
        }}
      >
        <div class="flex items-center justify-between border-b px-5 py-3">
          <h2 id="shortcuts-title" class="text-base font-semibold">Keyboard shortcuts</h2>
          <button ref={close} class="rounded p-1 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60" aria-label="Close" data-tip="Close (Esc)" onClick={() => props.onClose()}>
            <Icon name="x" />
          </button>
        </div>
        <dl class="min-h-0 overflow-auto px-5 py-3 text-xs">
          <For each={SHORTCUTS}>
            {([keys, what]) => (
              <div class="flex gap-4 border-b border-border/50 py-1.5 last:border-0">
                <dt class="w-52 shrink-0 font-medium text-foreground">{keys}</dt>
                <dd class="text-muted-foreground">{what}</dd>
              </div>
            )}
          </For>
        </dl>
        <p class="border-t px-5 py-2.5 text-xs text-muted-foreground">Tab moves through every button and field; menus open with Enter and close with Esc.</p>
      </div>
    </div>
  );
}
