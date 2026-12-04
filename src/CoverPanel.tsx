import { For, Show, createMemo, createSignal, createStore, onSettled, useContext } from "solid-js";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { AppContext, errorMessage } from "./state";
import { decide, formatBytes, hasArt, planCovers, undecided, type Decision } from "./lib/cover";
import type { Candidate, CoverGroup, ImageInfo, SearchSummary, TrackId } from "./types";
import { PanelShell, btn } from "./ui";
import { Icon } from "./icons";

/** URL of an image served by Rust's `cover:` scheme. */
export const coverUrl = (path: string) => convertFileSrc(path, "cover");

type Status = { state: "waiting" | "searching" | "found" | "failed"; candidates: Candidate[]; message?: string };

const dims = (i: { width: number; height: number }) => `${i.width} × ${i.height}`;

/** Find cover: searches the selection's albums, then lets the user pick a cover per album and apply. */
export function CoverPanel() {
  const app = useContext(AppContext);
  const [groups, setGroups] = createSignal<CoverGroup[]>([]);
  const [status, setStatus] = createStore<Status[]>([]);
  // The chosen candidate key per group; null skips the group.
  const [chosen, setChosen] = createStore<(string | null)[]>([]);
  const [decisions, setDecisions] = createSignal<(Decision | undefined)[]>([]);
  const [applyAll, setApplyAll] = createSignal(false);
  const [skipped, setSkipped] = createSignal(0);
  const [searching, setSearching] = createSignal(false);
  const [summary, setSummary] = createSignal<SearchSummary | null>(null);
  const [failure, setFailure] = createSignal("");

  async function search() {
    const ids = app.selectedInView();
    setGroups([]);
    setStatus(() => []);
    setChosen(() => []);
    setDecisions([]);
    setSummary(null);
    setFailure("");
    setSearching(true);
    const s = await app.searchCovers(ids, (e) => {
      if (e.kind === "groups") {
        setGroups(e.groups);
        setSkipped(e.skipped.length);
        setStatus(() => e.groups.map(() => ({ state: "waiting", candidates: [] }) as Status));
        setChosen(() => e.groups.map(() => null));
      } else if (e.kind === "searching") {
        setStatus((d) => void (d[e.group].state = "searching"));
      } else if (e.kind === "found") {
        setStatus((d) => void (d[e.group] = { state: "found", candidates: e.candidates }));
        setChosen((d) => void (d[e.group] = e.candidates[0]?.key ?? null));
      } else if (e.kind === "failed") {
        setStatus((d) => void (d[e.group] = { state: "failed", candidates: [], message: e.message }));
      }
    }).catch((e) => {
      const busy = (e as { kind?: string })?.kind === "Busy";
      setFailure(busy ? "The previous search is still stopping. Try again in a moment." : errorMessage(e));
      return null;
    });
    setSummary(s);
    setSearching(false);
  }

  onSettled(() => {
    void search();
    return () => void app.cancelSearch();
  });

  const waiting = createMemo(() => undecided(groups(), chosen, decisions(), app.byId()));
  const items = createMemo(() => planCovers(groups(), chosen, decisions(), app.byId()));
  const files = () => items().reduce((n, i) => n + i.ids.length, 0);
  const done = () => status.filter((s) => s.state === "found" || s.state === "failed").length;

  async function apply() {
    if (searching() || waiting().length || !items().length) return;
    await app.writeCovers(items());
    app.setPanel(null);
  }

  return (
    <PanelShell title="Find cover" onClose={() => app.setPanel(null)} wide>
      <div class="flex items-center gap-2 border-b px-5 py-2 text-xs text-muted-foreground">
        <span class="min-w-0 flex-1" aria-live="polite">
          <Show
            when={summary()}
            fallback={searching() ? `Searching ${done()} / ${groups().length} albums…` : failure() ? "No search ran." : "Starting…"}
          >
            {(s) => (
              <>
                {s().cancelled ? "Search cancelled. " : ""}Found covers for {s().found} of {s().groups} albums
                {s().failed ? `, ${s().failed} failed` : ""}. {s().requests} network {s().requests === 1 ? "request" : "requests"}
                {s().requests === 0 && s().groups > 0 ? " (all from the cache)" : ""}.
              </>
            )}
          </Show>
          <Show when={skipped() > 0}>
            <span class="block">{skipped()} {skipped() === 1 ? "file has" : "files have"} no album tag and {skipped() === 1 ? "was" : "were"} skipped.</span>
          </Show>
        </span>
        <Show
          when={searching()}
          fallback={
            <button class={btn.ghost} disabled={app.selectedInView().length === 0} onClick={() => void search()} data-tip="Search again for the selected files">
              <Icon name="refresh" class="size-3.5" />
              Search again
            </button>
          }
        >
          <button class={btn.ghost} onClick={() => void app.cancelSearch()}>
            Cancel
          </button>
        </Show>
      </div>
      <Show when={failure()}>
        <p role="alert" class="border-b px-5 py-3 text-xs text-destructive">{failure()}</p>
      </Show>
      <Show when={groups().length > 0 || searching() || failure()} fallback={<p class="px-5 py-10 text-center text-muted-foreground">No album to search: the selected files have no album tag.</p>}>
        <ul class="min-h-0 flex-1 overflow-auto">
          <For each={groups()}>
            {(g, i) => (
              <GroupCard
                group={g}
                status={status[i()]}
                chosen={chosen[i()]}
                decision={decisions()[i()]}
                needsDecision={hasArt(g, app.byId())}
                applyAll={applyAll()}
                onChoose={(key) => setChosen((d) => void (d[i()] = key))}
                onDecide={(d) => setDecisions((all) => decide(all, i(), d, applyAll(), groups(), app.byId()))}
                onApplyAll={setApplyAll}
              />
            )}
          </For>
        </ul>
      </Show>
      <div class="flex items-center justify-end gap-2 border-t px-5 py-3">
        <Show when={waiting().length > 0}>
          <span class="mr-auto text-xs text-warning">Choose Replace or Keep for {waiting().length} {waiting().length === 1 ? "album" : "albums"}.</span>
        </Show>
        <button class={btn.primary} disabled={searching() || waiting().length > 0 || files() === 0 || app.isBusy()} onClick={() => void apply()}>
          Apply to {files()} {files() === 1 ? "file" : "files"}
        </button>
      </div>
    </PanelShell>
  );
}

function GroupCard(props: {
  group: CoverGroup;
  status: Status | undefined;
  chosen: string | null | undefined;
  decision: Decision | undefined;
  needsDecision: boolean;
  applyAll: boolean;
  onChoose: (key: string | null) => void;
  onDecide: (d: Decision) => void;
  onApplyAll: (on: boolean) => void;
}) {
  const candidate = () => props.status?.candidates.find((c) => c.key === props.chosen);
  return (
    <li class="border-b px-5 py-3">
      <div class="flex items-baseline gap-2">
        <span class="min-w-0 truncate font-medium" data-tip={props.group.album}>{props.group.album}</span>
        <span class="ml-auto shrink-0 text-xs text-muted-foreground">
          {props.group.artist || "Unknown artist"} · {props.group.ids.length} {props.group.ids.length === 1 ? "file" : "files"}
        </span>
      </div>
      <Show when={props.status?.state === "searching"}>
        <p class="mt-2 text-xs text-muted-foreground">Searching…</p>
      </Show>
      <Show when={props.status?.state === "waiting"}>
        <p class="mt-2 text-xs text-muted-foreground">Waiting…</p>
      </Show>
      <Show when={props.status?.state === "failed"}>
        <p role="alert" class="mt-2 text-xs text-destructive">{props.status?.message}</p>
      </Show>
      <Show when={props.status?.state === "found"}>
        <Show when={props.status!.candidates.length > 0} fallback={<p class="mt-2 text-xs text-muted-foreground">No cover found.</p>}>
          <div class="mt-2 flex flex-wrap gap-2" role="radiogroup" aria-label={`Cover for ${props.group.album}`}>
            <For each={props.status!.candidates}>
              {(c) => (
                <button
                  role="radio"
                  aria-checked={props.chosen === c.key ? "true" : "false"}
                  class={["w-24 rounded-md border p-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/60", props.chosen === c.key ? "border-primary bg-primary/10" : "hover:bg-accent"]}
                  data-tip={`${dims(c)} ${c.format}, ${formatBytes(c.bytes)}, from ${c.source}`}
                  onClick={() => props.onChoose(c.key)}
                >
                  <img src={coverUrl(`candthumb/${c.key}`)} alt="" class="aspect-square w-full rounded-sm bg-muted object-cover" draggable={false} />
                  <span class="mt-1 block truncate text-[11px] tabular-nums">{dims(c)}</span>
                  <span class="block truncate text-[11px] text-muted-foreground">{c.source}</span>
                </button>
              )}
            </For>
            <button
              role="radio"
              aria-checked={props.chosen == null ? "true" : "false"}
              class={["flex w-24 flex-col items-center justify-center gap-1 rounded-md border p-1 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary/60", props.chosen == null ? "border-primary bg-primary/10 text-foreground" : "hover:bg-accent"]}
              onClick={() => props.onChoose(null)}
            >
              <Icon name="x" />
              Skip album
            </button>
          </div>
        </Show>
      </Show>
      <Show when={props.needsDecision && candidate()}>
        {(c) => (
          <div class="mt-3 rounded-md border bg-background p-3">
            <p class="text-xs font-medium">Some files already have a cover.</p>
            <div class="mt-2 flex items-center gap-3">
              <Show when={props.group.current}>{(cur) => <Current id={cur()[0]} hash={cur()[1]} />}</Show>
              <Icon name="redo" class="size-4 text-muted-foreground" />
              <figure class="w-24 text-[11px]">
                <img src={coverUrl(`candthumb/${c().key}`)} alt="Chosen cover" class="aspect-square w-full rounded-sm bg-muted object-cover" />
                <figcaption class="mt-1 tabular-nums">New: {dims(c())}</figcaption>
              </figure>
              <div class="ml-auto flex flex-col gap-2">
                <div class="inline-flex self-start rounded-md border p-0.5" role="radiogroup" aria-label="Existing covers">
                  <For each={["replace", "keep"] as const}>
                    {(d) => (
                      <button
                        role="radio"
                        aria-checked={props.decision === d ? "true" : "false"}
                        class={["h-7 rounded px-3 text-xs font-medium", props.decision === d ? "bg-primary text-primary-foreground" : "hover:bg-accent"]}
                        data-tip={d === "replace" ? "Give every file of the album the new cover" : "Keep existing covers; only files without one get the new cover"}
                        onClick={() => props.onDecide(d)}
                      >
                        {d === "replace" ? "Replace" : "Keep"}
                      </button>
                    )}
                  </For>
                </div>
                <label class="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                  <input type="checkbox" class="accent-primary" checked={props.applyAll} onChange={(e) => props.onApplyAll(e.currentTarget.checked)} />
                  Apply this choice to all remaining albums
                </label>
              </div>
            </div>
          </div>
        )}
      </Show>
    </li>
  );
}

/** Asks Rust for a row's cover dimensions, format and size; returns the cleanup that ignores a late answer. */
function loadInfo(id: TrackId, set: (i: ImageInfo | null) => void): () => void {
  let live = true;
  void invoke<ImageInfo | null>("cover_info", { id })
    .then((i) => live && set(i))
    .catch(() => {});
  return () => void (live = false);
}

/** The cover a file already has, with its dimensions. */
function Current(props: { id: TrackId; hash: string }) {
  const [info, setInfo] = createSignal<ImageInfo | null>(null);
  onSettled(() => loadInfo(props.id, setInfo));
  return (
    <figure class="w-24 text-[11px]">
      <img src={coverUrl(`thumb/${props.id}/${props.hash}/192`)} alt="Current cover" class="aspect-square w-full rounded-sm bg-muted object-cover" />
      <figcaption class="mt-1 tabular-nums text-muted-foreground">Now: {info() ? dims(info()!) : "…"}</figcaption>
    </figure>
  );
}

/** Larger view of a row's cover with its dimensions, format and size. */
export function CoverPreview(props: { id: TrackId }) {
  const app = useContext(AppContext);
  const track = () => app.byId().get(props.id);
  const [info, setInfo] = createSignal<ImageInfo | null>(null);
  let close!: HTMLButtonElement;
  onSettled(() => {
    const stop = loadInfo(props.id, setInfo);
    // A modal dialog takes the keyboard, so keys do not reach the table behind it, and gives it back.
    const before = document.activeElement as HTMLElement | null;
    close.focus();
    return () => {
      stop();
      before?.focus();
    };
  });
  return (
    <div class="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-8" onClick={() => app.setCoverPreview(null)}>
      <figure
        role="dialog"
        aria-modal="true"
        aria-label="Cover"
        class="flex max-h-full flex-col overflow-hidden rounded-lg border bg-card shadow-xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // The close button is the only control: Tab stays on it rather than leaving the dialog.
          if (e.key === "Tab") {
            e.preventDefault();
            close.focus();
          }
        }}
      >
        <Show when={track()?.cover_hash}>
          {(h) => <img src={coverUrl(`full/${props.id}/${h()}`)} alt="Cover" class="max-h-[70vh] max-w-[70vw] min-h-48 min-w-48 bg-muted object-contain" />}
        </Show>
        <figcaption class="flex items-center gap-3 border-t px-4 py-2.5 text-xs">
          <span class="min-w-0 flex-1 truncate" data-tip={track()?.path}>{track()?.file_name}</span>
          <span class="tabular-nums text-muted-foreground">
            {info() ? `${dims(info()!)} · ${info()!.format} · ${formatBytes(info()!.bytes)}` : "…"}
          </span>
          <button
            ref={close}
            class="rounded p-1 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
            aria-label="Close"
            data-tip="Close (Esc)"
            onClick={() => app.setCoverPreview(null)}
          >
            <Icon name="x" />
          </button>
        </figcaption>
      </figure>
    </div>
  );
}
