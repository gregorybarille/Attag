import { For, Show, createMemo, createSignal, onSettled, useContext } from "solid-js";
import { current, displayValue, parseValue } from "./lib/edits";
import { AppContext } from "./state";
import { COLUMNS, type Column } from "./lib/columns";
import { visibleRange } from "./lib/virtual";
import type { Track } from "./types";
import { coverUrl } from "./CoverPanel";

const ROW_H = 26;
const HEADER_H = 30;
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
  // Widths live in CSS variables on the root so resizing never re-renders rows.
  const widths: Record<string, number> = Object.fromEntries(COLUMNS.map((c) => [c.id, c.width]));

  const range = createMemo(() =>
    visibleRange(scrollTop(), viewportH() - HEADER_H, ROW_H, app.view().length, OVERSCAN),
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
    const top = i * ROW_H;
    const visible = scroller.clientHeight - HEADER_H;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + ROW_H > scroller.scrollTop + visible) scroller.scrollTop = top + ROW_H - visible;
  }

  function onKeyDown(e: KeyboardEvent) {
    // Keys typed in the cell editor are its own.
    if (e.target !== scroller) return;
    if (e.key === "F2" || e.key === "Enter") {
      e.preventDefault();
      app.startEdit();
      return;
    }
    const page = Math.max(1, Math.floor((scroller.clientHeight - HEADER_H) / ROW_H) - 1);
    const delta = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page }[e.key];
    if (!delta) return;
    e.preventDefault();
    const i = app.moveCursor(delta, e.shiftKey);
    if (i != null) scrollToIndex(i);
  }

  function startResize(e: PointerEvent, id: string) {
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const start = widths[id];
    const move = (ev: PointerEvent) => {
      widths[id] = Math.max(24, Math.round(start + ev.clientX - startX));
      root.style.setProperty(`--w-${id}`, `${widths[id]}px`);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }

  const HeaderCell = (props: { column: Column }) => (
    <div
      role="columnheader"
      aria-sort={app.sort()?.column.id === props.column.id ? (app.sort()!.dir === "asc" ? "ascending" : "descending") : "none"}
      title={props.column.label}
      class={["relative flex shrink-0 items-center gap-1 px-2 hover:bg-accent hover:text-foreground", { "justify-end": props.column.numeric, "text-foreground": app.sort()?.column.id === props.column.id }]}
      style={{ width: `var(--w-${props.column.id})` }}
      onClick={(e) => {
        if (!(e.target as HTMLElement).dataset.resize) app.sortBy(props.column);
      }}
    >
      <span class="truncate">{props.column.icon ? "" : props.column.label}</span>
      <Show when={app.sort()?.column.id === props.column.id}>
        <span class="text-[9px] text-primary">{app.sort()?.dir === "asc" ? "▲" : "▼"}</span>
      </Show>
      <div
        data-resize="1"
        class="absolute top-1.5 right-0 h-[calc(100%-12px)] w-1.5 cursor-col-resize border-r hover:border-primary hover:border-r-2"
        onPointerDown={(e) => startResize(e, props.column.id)}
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
    const error = () => {
      const p = parsed();
      return "error" in p ? p.error : null;
    };
    onSettled(() => {
      initial = input.value;
      input.focus();
      input.select();
    });
    const commit = () => {
      if (draft() === initial) {
        closed = true;
        return true;
      }
      const p = parsed();
      if ("error" in p) return false;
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
      </div>
    );
  };

  const Thumb = (props: { id: number; hash: string }) => {
    const url = () => coverUrl(`thumb/${props.id}/${props.hash}`);
    return (
      <button
        class="size-5 overflow-hidden rounded-[3px] bg-muted outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
        aria-label="Show cover"
        title="Show cover"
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
      </button>
    );
  };

  const Cell = (props: { column: Column; track: Track }) => {
    const edits = () => app.pending[props.track.id];
    const edited = () => !!props.column.field && !!edits() && props.column.field in edits()!;
    // An edited cell shows its pending value through the column's own formatter.
    const text = () =>
      edited() ? props.column.text({ ...props.track, [props.column.field!]: edits()![props.column.field!] } as Track) : props.column.text(props.track);
    const isEditing = () => {
      const e = app.editing();
      return !!e && e.id === props.track.id && e.column === props.column.id;
    };
    const active = () => app.cursor() === props.track.id && app.activeColumn() === props.column.id;
    return (
    <div
      role="gridcell"
      aria-readonly={props.column.field ? "false" : "true"}
      class={[
        "shrink-0 px-2",
        isEditing() ? "h-full overflow-visible px-0.5 py-0.5" : "truncate",
        {
          "text-right tabular-nums": props.column.numeric && !isEditing(),
          "flex items-center justify-center": props.column.icon,
          "bg-warning/15 text-foreground": edited() && !isEditing(),
          "outline outline-1 -outline-offset-1 outline-primary/70": active() && !isEditing(),
        },
      ]}
      style={{ width: `var(--w-${props.column.id})` }}
      title={edited() ? "Unsaved edit" : undefined}
      onClick={() => app.setActiveColumn(props.column.id)}
      onDblClick={() => props.column.field && app.startEdit(props.track.id, props.column.id)}
    >
      <Show when={!isEditing()} fallback={<Editor column={props.column} track={props.track} />}>
      <Show when={props.column.icon} fallback={text()}>
        <Show when={props.column.id === "cover"}>
          <Show when={props.track.cover_hash}>{(h) => <Thumb id={props.track.id} hash={h()} />}</Show>
        </Show>
        <Show when={props.column.id === "tags" && props.track.other_tags.length > 0}>
          <span
            title={`Tag types: ${[props.track.tag_type ?? "none", ...props.track.other_tags].join(", ")}`}
            aria-label="Several tag types"
            class="rounded-full border px-1.5 text-[10px] leading-4 text-warning"
          >
            +{props.track.other_tags.length}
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
        for (const c of COLUMNS) el.style.setProperty(`--w-${c.id}`, `${c.width}px`);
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
          role="row"
          aria-rowindex={1}
          class="sticky top-0 z-10 flex w-max min-w-full border-b bg-card text-xs text-muted-foreground"
          style={{ height: `${HEADER_H}px` }}
        >
          <For each={app.columns()}>{(c) => <HeaderCell column={c} />}</For>
        </div>
        <div class="relative" style={{ height: `${app.view().length * ROW_H}px` }}>
          <For each={rows()} keyed={false}>
            {(t, i) => (
              <div
                role="row"
                aria-rowindex={range().start + i + 2}
                aria-selected={app.selection().ids.has(t().id) ? "true" : "false"}
                title={app.rowErrors[t().id]?.message}
                class={[
                  "absolute left-0 flex w-max min-w-full items-center border-b border-border/40",
                  // The editing row sits above the rows after it, so the validation message is not covered.
                  { "text-destructive": !!app.rowErrors[t().id], "z-10": app.editing()?.id === t().id },
                  app.selection().ids.has(t().id) ? "bg-primary/20" : app.rowErrors[t().id] ? "bg-destructive/10" : "hover:bg-accent",
                  app.cursor() === t().id
                    ? "shadow-[inset_2px_0_0_var(--color-primary)]"
                    : app.rowErrors[t().id]
                      ? "shadow-[inset_3px_0_0_var(--color-destructive)]"
                      : { "shadow-[inset_3px_0_0_var(--color-warning)]": !!app.pending[t().id] },
                ]}
                style={{ height: `${ROW_H}px`, transform: `translateY(${(range().start + i) * ROW_H}px)` }}
                onClick={(e) => app.click(range().start + i, { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey })}
              >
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
