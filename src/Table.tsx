import { For, Show, createEffect, createMemo, createSignal, onSettled, useContext } from "solid-js";
import { checkTotals, current, displayValue, parseValue } from "./lib/edits";
import { AppContext } from "./state";
import { COLUMNS, type Column, type ColumnId } from "./lib/columns";
import { visibleRange } from "./lib/virtual";
import type { Track } from "./types";
import { coverUrl } from "./CoverPanel";
import { diff } from "./lib/diff";

/** Pointer travel before a press on a header becomes a column drag instead of a sort click. */
const DRAG_START_PX = 4;
/** Height of the floating selection bar and its margin. */
const BAR_ROOM = 60;
const OVERSCAN = 8;

export function Table() {
  const app = useContext(AppContext);
  let root!: HTMLDivElement;
  let scroller!: HTMLDivElement;
  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewportH, setViewportH] = createSignal(0);
  // Thumbnails not seen yet load only once scrolling pauses, so a fast scroll requests nothing.
  const [scrolling, setScrolling] = createSignal(false);
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  const loaded = new Set<string>();
  const rowH = () => app.rowHeight();
  // The header follows the row height, within 28 to 40 px, so a tall row does not make a tall header.
  const headerH = () => Math.min(40, Math.max(28, rowH()));
  const thumbPx = () => rowH() - 6;
  // Widths live in CSS variables on the root so resizing never re-renders rows.
  // The cover column is never narrower than its thumbnail.
  const width = (id: ColumnId) =>
    Math.max(app.widths()[id] ?? COLUMNS.find((c) => c.id === id)!.width, id === "cover" ? thumbPx() + 8 : 0);
  createEffect(
    () => COLUMNS.map((c) => width(c.id)),
    (ws) => {
      COLUMNS.forEach((c, i) => root?.style.setProperty(`--w-${c.id}`, `${ws[i]}px`));
    },
  );
  // Column being dragged to a new place, and where it would land (x of the gap, in header coordinates).
  const [drag, setDrag] = createSignal<{ id: ColumnId; x: number } | null>(null);
  let header!: HTMLDivElement;

  // While Power Rename is open, its target column is scrolled into view, so the preview in its cells can be seen.
  const renameColumn = createMemo(() => app.renameView()?.column);
  createEffect(
    () => renameColumn(),
    (id) => {
      const cell = id && header.querySelector<HTMLElement>(`[data-col="${id}"]`);
      if (!cell) return;
      const left = cell.offsetLeft;
      const right = left + cell.offsetWidth;
      if (left < scroller.scrollLeft) scroller.scrollLeft = left;
      else if (right > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = Math.min(left, right - scroller.clientWidth);
    },
  );

  // Each row starts with its status dot and a tick box; the header's box selects or clears every row in view.
  const lead = "flex w-12 shrink-0 items-center gap-2 pl-2.5";
  let selectAll!: HTMLInputElement;
  const allSelected = createMemo(() => app.view().length > 0 && app.selectedInView().length === app.view().length);
  const someSelected = createMemo(() => app.selectedInView().length > 0 && !allSelected());
  createEffect(
    () => someSelected(),
    (some) => {
      selectAll.indeterminate = some;
    },
  );
  /**
   * After the native toggle, puts the box back in step with the selection: Solid skips the write when its value
   * did not change. In a microtask, queued after Solid's own update, so the values read are the new ones.
   */
  function syncBox(box: HTMLInputElement, state: () => [checked: boolean, indeterminate: boolean]) {
    queueMicrotask(() => {
      [box.checked, box.indeterminate] = state();
    });
  }
  // Room under the last row while the selection bar floats over the bottom of the table.
  const barRoom = () => (app.selectedInView().length > 0 ? BAR_ROOM : 0);
  /** What happened to a row's file: editing, a failed write, unsaved edits, saved this session, or as opened. */
  const status = (id: number): keyof typeof STATUS =>
    app.editing()?.id === id ? "editing" : app.rowErrors[id] ? "failed" : app.pending[id] ? "unsaved" : app.writes[id] ? "saved" : "original";

  const range = createMemo(() =>
    visibleRange(scrollTop(), viewportH() - headerH(), rowH(), app.view().length, OVERSCAN),
  );
  const rows = createMemo(() => app.view().slice(range().start, range().end));

  onSettled(() => {
    const ro = new ResizeObserver(() => setViewportH(scroller.clientHeight));
    ro.observe(scroller);
    return () => {
      ro.disconnect();
      clearTimeout(scrollTimer);
    };
  });

  function scrollToIndex(i: number) {
    const h = rowH();
    const top = i * h;
    const visible = scroller.clientHeight - headerH() - barRoom();
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + h > scroller.scrollTop + visible) scroller.scrollTop = top + h - visible;
  }

  function onKeyDown(e: KeyboardEvent) {
    // Keys typed in the cell editor are its own.
    if (e.target !== scroller) return;
    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      const t = app.byId().get(app.cursor() ?? -1);
      if (t?.cover_hash) app.setCoverPreview(t.id);
      return;
    }
    if (e.key === "F2" || e.key === "Enter") {
      e.preventDefault();
      const i = app.startEdit();
      if (i != null) scrollToIndex(i);
      return;
    }
    if (e.key === " ") {
      // Space adds or removes the cursor row, like Cmd/Ctrl+click.
      e.preventDefault();
      const i = app.view().findIndex((t) => t.id === app.cursor());
      if (i >= 0) app.click(i, { toggle: true, range: false });
      return;
    }
    const page = Math.max(1, Math.floor((scroller.clientHeight - headerH()) / rowH()) - 1);
    const n = app.view().length;
    const delta = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page, Home: -n, End: n }[e.key];
    if (!delta) return;
    e.preventDefault();
    const i = app.moveCursor(delta, e.shiftKey);
    if (i != null) scrollToIndex(i);
  }

  /** A cell's text: an edited cell shows its pending value through the column's own formatter. */
  function cellText(column: Column, track: Track): string {
    const edits = app.pending[track.id];
    return column.field && edits && column.field in edits
      ? column.text({ ...track, [column.field]: edits[column.field] } as Track)
      : column.text(track);
  }

  let canvas: HTMLCanvasElement | undefined;
  /** The widest of `texts` in the font of `el`, in px; each distinct text is measured once. */
  function widest(texts: Iterable<string>, el: Element): number {
    canvas ??= document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return 0;
    const st = getComputedStyle(el);
    ctx.font = `${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
    let max = 0;
    for (const t of new Set(texts)) max = Math.max(max, ctx.measureText(t).width);
    return max;
  }

  /** Fits a column to its longest value among all rows in the view, and its header, like Excel's double-click. */
  function autofit(column: Column) {
    const headerCell = header.querySelector(`[data-col="${column.id}"]`) ?? header;
    // Header: label, 16 px padding and room for the sort arrow.
    const label = column.id === "cover" ? 0 : widest([column.label], headerCell) + 30;
    let content = 0;
    if (column.id === "tags") {
      const badge = scroller.querySelector("[role=gridcell] .rounded-full") ?? scroller;
      content = widest(app.view().map((t) => t.other_tags.join(" ")), badge) + 20;
    } else if (!column.icon) {
      const cell = scroller.querySelector("[role=gridcell]") ?? scroller;
      content = widest(app.view().map((t) => cellText(column, t)), cell) + 18;
    }
    // The cover column never goes below its thumbnail (see width()).
    app.setColumnWidth(column.id, Math.ceil(Math.max(label, content)));
  }

  function startResize(e: PointerEvent, id: ColumnId) {
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const start = width(id);
    let w = start;
    const move = (ev: PointerEvent) => {
      w = Math.max(24, Math.round(start + ev.clientX - startX));
      root.style.setProperty(`--w-${id}`, `${w}px`);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      // Stored once at the end, so a drag re-renders nothing.
      app.setColumnWidth(id, w);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }

  /** Where a column dropped at clientX lands: its index among the other columns, and the gap's x. */
  function dropTarget(id: ColumnId, clientX: number): { index: number; x: number } {
    const cells = [...header.querySelectorAll<HTMLElement>("[data-col]")];
    const origin = header.getBoundingClientRect().left;
    let index = 0;
    let x = 0;
    for (const c of cells) {
      const r = c.getBoundingClientRect();
      if (c.dataset.col !== id && clientX > r.left + r.width / 2) index++;
      if (clientX > r.left + r.width / 2) x = r.right - origin;
    }
    return { index, x };
  }

  /** A press on a header: a click sorts, a drag moves the column (pointer events, no HTML5 drag and drop). */
  function pressHeader(e: PointerEvent, column: Column) {
    if (e.button !== 0) return;
    const cell = e.currentTarget as HTMLElement;
    cell.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    let dragging = false;
    const move = (ev: PointerEvent) => {
      if (!dragging && Math.abs(ev.clientX - startX) < DRAG_START_PX) return;
      dragging = true;
      setDrag({ id: column.id, x: dropTarget(column.id, ev.clientX).x });
    };
    const end = (ev: PointerEvent) => {
      cell.removeEventListener("pointermove", move);
      cell.removeEventListener("pointerup", end);
      cell.removeEventListener("pointercancel", end);
      setDrag(null);
      if (ev.type === "pointercancel") return;
      if (dragging) app.moveColumn(column.id, dropTarget(column.id, ev.clientX).index);
      else app.sortBy(column);
      // A mouse click leaves the arrow keys working on the rows, as before headers took focus.
      scroller.focus({ preventScroll: true });
    };
    cell.addEventListener("pointermove", move);
    cell.addEventListener("pointerup", end);
    cell.addEventListener("pointercancel", end);
  }

  /** Keyboard on a focused header: Enter or Space sorts, Alt+arrows resize, Alt+Shift+arrows move. */
  function headerKey(e: KeyboardEvent, column: Column) {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (e.key === "Enter" && e.altKey) {
      e.preventDefault();
      autofit(column);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      app.sortBy(column);
    } else if (step && e.altKey && e.shiftKey) {
      e.preventDefault();
      app.moveColumn(column.id, app.columnIds().indexOf(column.id) + step);
      // The header is re-created in its new place; keep the focus on it.
      queueMicrotask(() => header.querySelector<HTMLElement>(`[data-col="${column.id}"]`)?.focus());
    } else if (step && e.altKey) {
      e.preventDefault();
      app.setColumnWidth(column.id, width(column.id) + step * 16);
    }
  }

  const HeaderCell = (props: { column: Column }) => (
    <div
      role="columnheader"
      data-col={props.column.id}
      tabindex="0"
      aria-sort={app.sort()?.column.id === props.column.id ? (app.sort()!.dir === "asc" ? "ascending" : "descending") : "none"}
      aria-label={props.column.label}
      data-tip={`${props.column.label}: click to sort, drag to move`}
      class={[
        "relative flex shrink-0 cursor-default items-center gap-1 px-2 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60",
        { "justify-end": props.column.numeric, "text-foreground": app.sort()?.column.id === props.column.id, "opacity-50": drag()?.id === props.column.id },
      ]}
      style={{ width: `var(--w-${props.column.id})` }}
      onPointerDown={(e) => pressHeader(e, props.column)}
      onKeyDown={(e) => headerKey(e, props.column)}
    >
      <span class="truncate">{props.column.id === "cover" ? "" : props.column.label}</span>
      <Show when={app.sort()?.column.id === props.column.id}>
        <span class="text-[9px] text-primary">{app.sort()?.dir === "asc" ? "▲" : "▼"}</span>
      </Show>
      <div
        class="absolute top-1.5 right-0 h-[calc(100%-12px)] w-1.5 cursor-col-resize border-r hover:border-primary hover:border-r-2"
        data-tip="Drag to resize, double-click to fit the content"
        onPointerDown={(e) => startResize(e, props.column.id)}
        onDblClick={(e) => {
          e.stopPropagation();
          autofit(props.column);
        }}
      />
    </div>
  );

  /** Inline editor. Enter commits, Esc cancels, Tab commits and moves on; invalid text cannot be committed. */
  const Editor = (props: { column: Column; track: Track }) => {
    let input!: HTMLInputElement;
    let closed = false;
    // Text the editor opened with: leaving it unchanged edits nothing (no trimming or re-splitting).
    let initial = "";
    const field = () => props.column.field!;
    // Starts from the cell's current value; the row's edits do not change while its editor is open.
    const [draft, setDraft] = createSignal(() => displayValue(current(props.track, app.pending, field())));
    const parsed = createMemo(() => parseValue(field(), draft()));
    // A total MP3, WAV and AIFF cannot store (no number) is refused; clearing a number notes its total goes too.
    const totals = createMemo(() => {
      const p = parsed();
      return "error" in p ? null : checkTotals([props.track], app.pending, { [field()]: p.value });
    });
    const error = () => {
      const p = parsed();
      return "error" in p ? p.error : (totals()?.errors[field()] ?? null);
    };
    const note = () => totals()?.notes[field()];
    onSettled(() => {
      initial = input.value;
      input.focus();
      input.select();
      // A row that scrolls out of view is removed with no blur: commit as a blur would, and close.
      return () => {
        if (closed) return;
        commit();
        const e = app.editing();
        if (e?.id === props.track.id && e.column === props.column.id) app.setEditing(null);
      };
    });
    const commit = () => {
      if (draft() === initial) {
        closed = true;
        return true;
      }
      const p = parsed();
      if ("error" in p || error()) return false;
      closed = true;
      app.edit([props.track.id], { [field()]: p.value });
      return true;
    };
    const close = () => {
      closed = true;
      app.setEditing(null);
      scroller.focus();
    };
    return (
      <div class="relative z-10 h-full min-w-24">
        <input
          ref={input}
          value={draft()}
          aria-label={props.column.label}
          aria-invalid={error() ? "true" : "false"}
          class={["h-full w-full rounded-sm border bg-background px-1.5 outline-none", error() ? "border-destructive" : "border-primary"]}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onClick={(e) => e.stopPropagation()}
          onDblClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            // Shortcuts with Cmd/Ctrl (save, undo) still reach the window handler.
            if (!(e.metaKey || e.ctrlKey)) e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              if (commit()) close();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              close();
            } else if (e.key === "Tab") {
              e.preventDefault();
              if (!commit()) return;
              const row = app.editNext(props.track.id, props.column.id, e.shiftKey);
              if (row == null) scroller.focus();
              else scrollToIndex(row);
            }
          }}
          onBlur={() => {
            // Clicking away keeps valid text and drops invalid text.
            if (closed) return;
            commit();
            app.setEditing(null);
          }}
        />
        <Show when={error()}>
          <div role="alert" class="absolute top-full left-0 z-20 mt-1 w-max max-w-72 rounded-md border border-destructive/60 bg-popover px-2 py-1 text-xs whitespace-normal text-destructive shadow-lg">
            {error()}
          </div>
        </Show>
        <Show when={!error() && note()}>
          <div role="status" class="absolute top-full left-0 z-20 mt-1 w-max max-w-72 rounded-md border bg-popover px-2 py-1 text-xs whitespace-normal text-muted-foreground shadow-lg">
            {note()}
          </div>
        </Show>
      </div>
    );
  };

  const zoom = () => Math.max(1.5, 160 / thumbPx());
  // The smallest served size that is sharp at 2x: 48 px (the default row) or 192 px; 320 px only for the zoom.
  const rowThumbSize = () => (thumbPx() * 2 <= 48 ? "" : thumbPx() * 2 <= 192 ? "/192" : "/320");
  const Thumb = (props: { id: number; hash: string }) => {
    const url = () => coverUrl(`thumb/${props.id}/${props.hash}${rowThumbSize()}`);
    // The 320 px picture is requested only while the pointer is on the thumbnail.
    const [hovered, setHovered] = createSignal(false);
    let hoverTimer: ReturnType<typeof setTimeout> | undefined;
    onSettled(() => () => clearTimeout(hoverTimer));
    return (
      <button
        // Hovering zooms the thumbnail to about 160 px; the row rises above its neighbours so they do not cover it.
        class="relative origin-left overflow-hidden rounded-[3px] bg-muted outline-none transition-transform hover:z-30 hover:scale-(--zoom) hover:shadow-lg hover:delay-150 focus-visible:ring-2 focus-visible:ring-primary/60"
        style={{ width: `${thumbPx()}px`, height: `${thumbPx()}px`, "--zoom": String(zoom()) }}
        onPointerEnter={(e) => {
          // Grow away from the header and the bottom edge, which would clip or cover the zoomed cover.
          const b = e.currentTarget.getBoundingClientRect();
          const s = scroller.getBoundingClientRect();
          const grow = (b.height * zoom() - b.height) / 2;
          e.currentTarget.style.transformOrigin =
            b.top - grow < s.top + headerH() ? "top left" : b.bottom + grow > s.bottom ? "bottom left" : "left";
          // Same delay as the zoom, and not while scrolling, so sweeping the column requests no large pictures.
          clearTimeout(hoverTimer);
          hoverTimer = setTimeout(() => setHovered(!scrolling()), 150);
        }}
        onPointerLeave={() => {
          clearTimeout(hoverTimer);
          setHovered(false);
        }}
        aria-label="Show cover"
        data-tip={`Show cover (${navigator.userAgent.includes("Mac") ? "⇧" : "Shift+"}Enter)`}
        // Kept out of the Tab order: Shift+Enter on the grid opens the cursor row's cover.
        tabindex="-1"
        onClick={(e) => {
          e.stopPropagation();
          app.setCoverPreview(props.id);
        }}
      >
        <img
          src={loaded.has(url()) || !scrolling() ? url() : undefined}
          alt=""
          draggable={false}
          class="size-full object-cover"
          onLoad={(e) => void loaded.add(e.currentTarget.getAttribute("src") ?? "")}
        />
        <Show when={hovered() && rowThumbSize() !== "/320"}>
          {/* Covers the small picture once loaded; until then the small one shows through. */}
          <img src={coverUrl(`thumb/${props.id}/${props.hash}/320`)} alt="" draggable={false} class="absolute inset-0 size-full object-cover" />
        </Show>
      </button>
    );
  };

  const Cell = (props: { column: Column; track: Track }) => {
    const edits = () => app.pending[props.track.id];
    const edited = () => !!props.column.field && !!edits() && props.column.field in edits()!;
    const text = () => cellText(props.column, props.track);
    const isEditing = () => {
      const e = app.editing();
      return !!e && e.id === props.track.id && e.column === props.column.id;
    };
    const active = () => app.cursor() === props.track.id && app.activeColumn() === props.column.id;
    // Power Rename's result for this cell, while the panel is open and the row is in its scope.
    const renamed = createMemo(() => {
      const v = app.renameView();
      const c = v?.column === props.column.id ? v.rows.get(props.track.id) : undefined;
      return c && (c.new !== c.old || c.problem) ? c : undefined;
    });
    return (
    <div
      role="gridcell"
      aria-readonly={props.column.field ? "false" : "true"}
      class={[
        // Icon columns have no padding and do not clip, so the thumbnail fits and can zoom out of its cell.
        props.column.icon ? "shrink-0" : "shrink-0 px-2",
        isEditing() ? "h-full overflow-visible px-0.5 py-0.5" : props.column.icon ? "" : "truncate",
        {
          "text-right tabular-nums": props.column.numeric && !isEditing(),
          "flex items-center justify-center": props.column.icon,
          "bg-warning/15 text-foreground": edited() && !isEditing(),
          "outline outline-1 -outline-offset-1 outline-primary/70": active() && !isEditing(),
          "bg-destructive/15": !!renamed()?.conflict,
          "shadow-[inset_0_-2px_0_var(--color-warning)]": !!renamed()?.problem && !renamed()?.conflict,
        },
      ]}
      style={{ width: `var(--w-${props.column.id})` }}
      data-tip={[renamed()?.problem, edited() && "Unsaved edit"].filter(Boolean).join("\n") || undefined}
      onClick={() => app.setActiveColumn(props.column.id)}
      onDblClick={() => props.column.field && app.startEdit(props.track.id, props.column.id)}
    >
      <Show when={!isEditing()} fallback={<Editor column={props.column} track={props.track} />}>
      <Show when={props.column.icon} fallback={<Show when={renamed()} fallback={text()}>{(c) => <RenameDiff old={c().old} new={c().new} />}</Show>}>
        <Show when={props.column.id === "cover"}>
          <Show when={props.track.cover_hash}>{(h) => <Thumb id={props.track.id} hash={h()} />}</Show>
        </Show>
        <Show when={props.column.id === "tags" && props.track.other_tags.length > 0}>
          <span
            data-tip={`This file also has ${props.track.other_tags.join(", ")}. Attag edits only its ${props.track.tag_type ?? "main"} tag, so players that read the other one may still show the old values.`}
            class="truncate rounded-full border px-1.5 text-[10px] leading-4 text-warning"
          >
            {props.track.other_tags.join(" ")}
          </span>
        </Show>
      </Show>
      </Show>
    </div>
    );
  };

  return (
    <div
      ref={(el) => {
        root = el;
        for (const c of COLUMNS) el.style.setProperty(`--w-${c.id}`, `${width(c.id)}px`);
      }}
      class="flex h-full min-h-0 flex-col select-none"
    >
      <div
        ref={scroller}
        role="grid"
        aria-rowcount={app.view().length + 1}
        tabindex="0"
        class="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60"
        onScroll={() => {
          setScrollTop(scroller.scrollTop);
          setScrolling(true);
          clearTimeout(scrollTimer);
          scrollTimer = setTimeout(() => setScrolling(false), 150);
        }}
        onKeyDown={onKeyDown}
      >
        <div
          ref={header}
          role="row"
          aria-rowindex={1}
          class="sticky top-0 z-30 flex w-max min-w-full border-b bg-card text-xs text-muted-foreground"
          style={{ height: `${headerH()}px` }}
        >
          <div class={lead}>
            <input
              ref={selectAll}
              type="checkbox"
              class="accent-primary"
              aria-label="Select all rows"
              data-tip="Select all rows"
              checked={allSelected()}
              disabled={app.view().length === 0}
              // No focus on click, so the table keeps its keyboard shortcuts (WebKitGTK focuses checkboxes).
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                // Not preventDefault: a cancelled click restores the old box state after Solid has written the new one.
                if (allSelected()) app.selectNone();
                else app.selectAll();
                syncBox(e.currentTarget, () => [allSelected(), someSelected()]);
              }}
            />
          </div>
          <For each={app.columns()}>{(c) => <HeaderCell column={c} />}</For>
          <Show when={drag()}>
            {(d) => <div class="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-primary" style={{ left: `${Math.max(0, d().x - 1)}px` }} />}
          </Show>
        </div>
        <div class="relative" style={{ height: `${app.view().length * rowH() + barRoom()}px` }}>
          {/* Keyed by track id: an open cell editor stays with its row when rows scroll or re-sort. */}
          <For each={rows()} keyed={(t) => t.id}>
            {(t, i) => (
              <div
                role="row"
                aria-rowindex={range().start + i() + 2}
                aria-selected={app.selection().ids.has(t().id) ? "true" : "false"}
                data-tip={app.rowErrors[t().id]?.message}
                class={[
                  "absolute left-0 flex w-max min-w-full items-center border-b border-border/40",
                  // The editing row sits above the rows after it, so the validation message is not covered.
                  { "text-destructive": !!app.rowErrors[t().id], "z-10": app.editing()?.id === t().id },
                  // A row whose thumbnail is hovered paints above the other rows, so the zoomed cover is not covered.
                  "has-[button:hover]:z-20",
                  app.selection().ids.has(t().id) ? "bg-primary/20" : app.rowErrors[t().id] ? "bg-destructive/10" : "hover:bg-accent",
                  { "shadow-[inset_2px_0_0_var(--color-primary)]": app.cursor() === t().id },
                ]}
                style={{ height: `${rowH()}px`, transform: `translateY(${(range().start + i()) * rowH()}px)` }}
                onClick={(e) => app.click(range().start + i(), { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey })}
              >
                <div class={lead}>
                  <span
                    role="img"
                    aria-label={STATUS[status(t().id)].label}
                    data-tip={STATUS[status(t().id)].label}
                    class={["size-2 shrink-0 rounded-full", STATUS[status(t().id)].dot]}
                  />
                  <input
                    type="checkbox"
                    class="accent-primary"
                    aria-label="Select row"
                    tabindex={-1}
                    checked={app.selection().ids.has(t().id)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      // A tick adds or removes the row; Shift adds the range from the last tick.
                      e.stopPropagation();
                      app.click(range().start + i(), { toggle: true, range: e.shiftKey });
                      const id = t().id;
                      syncBox(e.currentTarget, () => [app.selection().ids.has(id), false]);
                    }}
                  />
                </div>
                <For each={app.columns()}>{(c) => <Cell column={c} track={t()} />}</For>
              </div>
            )}
          </For>
        </div>
        <Show when={app.view().length === 0 && app.tracks().length > 0}>
          <p class="sticky left-0 px-5 py-10 text-center text-muted-foreground">No rows match the filter.</p>
        </Show>
      </div>
    </div>
  );
}

const STATUS = {
  original: { label: "As opened", dot: "bg-muted-foreground/30" },
  editing: { label: "Editing", dot: "bg-primary" },
  unsaved: { label: "Unsaved edits", dot: "bg-warning" },
  saved: { label: "Saved", dot: "bg-success" },
  failed: { label: "Save failed", dot: "bg-destructive" },
} as const;

/** The text a rename removes, struck through in red, and the text it adds, in green. */
function RenameDiff(props: { old: string; new: string }) {
  const d = createMemo(() => diff(props.old, props.new));
  return (
    <>
      {d().prefix}
      <Show when={d().removed}>
        <span class="sr-only"> removed: </span>
        <span class="text-destructive line-through">{d().removed}</span>
      </Show>
      <Show when={d().added}>
        <span class="sr-only"> added: </span>
        {/* No tints: on a selected row, coloured text on a tint falls below 4.5:1. */}
        <span class="font-medium text-success">{d().added}</span>
      </Show>
      {d().suffix}
    </>
  );
}
