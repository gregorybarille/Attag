import { For, Show, createMemo, createSignal, onSettled, useContext } from "solid-js";
import { AppContext } from "./state";
import { COLUMNS, type Column } from "./lib/columns";
import { visibleRange } from "./lib/virtual";
import type { Track } from "./types";
import { Icon } from "./icons";

const ROW_H = 26;
const HEADER_H = 30;
const OVERSCAN = 8;

export function Table() {
  const app = useContext(AppContext);
  let root!: HTMLDivElement;
  let scroller!: HTMLDivElement;
  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewportH, setViewportH] = createSignal(0);
  // Widths live in CSS variables on the root so resizing never re-renders rows.
  const widths: Record<string, number> = Object.fromEntries(COLUMNS.map((c) => [c.id, c.width]));

  const range = createMemo(() =>
    visibleRange(scrollTop(), viewportH() - HEADER_H, ROW_H, app.view().length, OVERSCAN),
  );
  const rows = createMemo(() => app.view().slice(range().start, range().end));

  onSettled(() => {
    const ro = new ResizeObserver(() => setViewportH(scroller.clientHeight));
    ro.observe(scroller);
    return () => ro.disconnect();
  });

  function scrollToIndex(i: number) {
    const top = i * ROW_H;
    const visible = scroller.clientHeight - HEADER_H;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + ROW_H > scroller.scrollTop + visible) scroller.scrollTop = top + ROW_H - visible;
  }

  function onKeyDown(e: KeyboardEvent) {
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

  const Cell = (props: { column: Column; track: Track }) => (
    <div
      role="gridcell"
      class={["shrink-0 truncate px-2", { "text-right tabular-nums": props.column.numeric, "flex items-center justify-center": props.column.icon }]}
      style={{ width: `var(--w-${props.column.id})` }}
    >
      <Show when={props.column.icon} fallback={props.column.text(props.track)}>
        <Show when={props.column.id === "cover"}>
          <Show when={props.track.has_cover}>
            <span role="img" aria-label="Has cover" title="Has embedded cover" class="text-success">
              <Icon name="image" class="size-3.5" />
            </span>
          </Show>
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
    </div>
  );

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
        onScroll={() => setScrollTop(scroller.scrollTop)}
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
                class={[
                  "absolute left-0 flex w-max min-w-full items-center border-b border-border/40",
                  app.selection().ids.has(t().id) ? "bg-primary/20" : "hover:bg-accent",
                  { "shadow-[inset_2px_0_0_var(--color-primary)]": app.cursor() === t().id },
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
