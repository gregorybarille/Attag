import { For, Show, createEffect, createMemo, createSignal, onSettled, useContext } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import { AppContext, errorMessage } from "./state";
import type { CaseTransform, RenameMode, RenamePreview, RenameRow, RenameRule, RenameTarget, TrackId } from "./types";
import type { Field } from "./lib/edits";
import { cleanupPattern, nextSeq, tagResults } from "./lib/rename";
import { diff } from "./lib/diff";
import { visibleRange } from "./lib/virtual";
import { PanelShell, btn } from "./ui";
import { MAX_PRESET_NAME, deletePreset, presetNameError, savePreset, type PresetRule } from "./lib/settings";

const TARGETS: [RenameTarget, string][] = [
  ["file_name", "File name"], ["title", "Title"], ["artists", "Artist"], ["album", "Album"],
  ["album_artist", "Album artist"], ["date", "Date"], ["genres", "Genre"], ["track_no", "Track"], ["disc_no", "Disc"],
];
const MODES: [RenameMode, string][] = [
  ["replace_text", "Replace text"], ["replace_regex", "Replace regex"], ["keep_match", "Keep match"],
  ["remove_match", "Remove match"], ["pattern", "Pattern from tags"],
];
const CASES: [CaseTransform, string][] = [
  ["none", "Keep case"], ["lower", "lowercase"], ["upper", "UPPERCASE"], ["title", "Title Case"], ["sentence", "Sentence case"],
];
const ROW_H = 44;

interface Request {
  rule: RenameRule;
  ids: TrackId[];
}
const DEBOUNCE_MS = 150;

const field =
  "h-8 w-full rounded-md border bg-background px-2.5 outline-none focus:ring-2 disabled:opacity-50";
const fieldOk = "focus:border-primary/70 focus:ring-primary/30";
const fieldBad = "border-destructive focus:ring-destructive/30";
const labelText = "mb-1 block text-xs text-muted-foreground";

/** Power Rename (iteration 3): rules over file names or one tag field, previewed live by Rust. */
export function RenamePanel() {
  const app = useContext(AppContext);
  const [target, setTarget] = createSignal<RenameTarget>("file_name");
  const [mode, setMode] = createSignal<RenameMode>("replace_text");
  const [find, setFind] = createSignal("");
  const [replace, setReplace] = createSignal("");
  const [regex, setRegex] = createSignal(false);
  const [caseSensitive, setCaseSensitive] = createSignal(false);
  const [trim, setTrim] = createSignal(false);
  const [collapse, setCollapse] = createSignal(false);
  const [caseTransform, setCaseTransform] = createSignal<CaseTransform>("none");
  const [dedupe, setDedupe] = createSignal(false);
  const [changedOnly, setChangedOnly] = createSignal(false);
  const [editPhrases, setEditPhrases] = createSignal(false);
  // The newest preview, with the request it answers.
  const [latestPreview, setLatestPreview] = createSignal<{ request: Request; preview: RenamePreview } | null>(null);
  const preview = () => latestPreview()?.preview ?? null;
  const [failure, setFailure] = createSignal("");
  // Bumped after an Apply, so a refused one (nothing changed) still gets a fresh preview.
  const [refresh, setRefresh] = createSignal(0);

  // The selection, or every row in the view when nothing is selected.
  const ids = createMemo<TrackId[]>(() => {
    const s = app.selectedInView();
    return s.length ? s : app.view().map((t) => t.id);
  });
  const files = () => target() === "file_name";
  const tagField = () => (files() ? null : (target() as Field));
  const rule = createMemo<RenameRule>(() => ({
    target: target(), mode: mode(), find: find(), replace: replace(), regex: regex(),
    case_sensitive: caseSensitive(), trim: trim(), collapse_spaces: collapse(), case: caseTransform(),
    dedupe: dedupe(), portable_warnings: app.portableWarnings(),
  }));

  const request = createMemo<Request>(() => {
    refresh();
    return { rule: rule(), ids: ids() };
  });
  // From a rule change until its preview arrives, the preview is stale and Apply waits.
  const stale = createMemo(() => latestPreview()?.request !== request());

  let latest = 0;
  /** Asks Rust for a preview; resolves to null if a newer request superseded it. */
  async function fetchPreview(r: RenameRule, list: TrackId[]): Promise<RenamePreview | null> {
    const seq = nextSeq();
    latest = seq;
    const p = await invoke<RenamePreview | null>("rename_preview", { rule: r, ids: list, seq });
    return seq === latest ? p : null;
  }
  createEffect(
    () => request(),
    (req) => {
      const timer = setTimeout(() => {
        fetchPreview(req.rule, req.ids).then(
          (p) => {
            if (!p) return;
            setLatestPreview({ request: req, preview: p });
            setFailure("");
          },
          (e) => setFailure(errorMessage(e)),
        );
      }, DEBOUNCE_MS);
      return () => clearTimeout(timer);
    },
  );

  const tags = createMemo(() => {
    const p = preview();
    const f = tagField();
    return p && f ? tagResults(p.rows, f) : null;
  });
  const conflicts = () => (preview()?.conflicts ?? 0) + (tags()?.errors.size ?? 0);
  const ruleError = (f: "find" | "mode") => (preview()?.error?.field === f ? preview()!.error!.message : "");
  const rows = createMemo(() => {
    const p = preview();
    if (!p) return [];
    return changedOnly() ? p.rows.filter((r) => r.new !== r.old || r.conflicts.length) : p.rows;
  });
  const hasDuplicates = createMemo(() => !!preview()?.rows.some((r) => r.conflicts.some((c) => c.kind === "Duplicate")));
  // Rules read the values on disk; say so when rows in scope have unsaved edits they would not see.
  const unsavedInScope = createMemo(() => {
    const f = tagField();
    const usesTags = f !== null || mode() === "pattern";
    if (!usesTags) return 0;
    // Only rows with edits are read, so this does not track every row in scope.
    const scope = new Set(ids());
    let n = 0;
    for (const key of Object.keys(app.pending)) {
      const id = Number(key);
      if (scope.has(id) && (!f || f in app.pending[id])) n++;
    }
    return n;
  });
  const canApply = () => {
    const p = preview();
    return !!p && !stale() && !p.error && conflicts() === 0 && p.changed > 0 && !app.isBusy();
  };

  function loadRule(r: PresetRule) {
    setTarget(r.target);
    setMode(r.target !== "file_name" && r.mode === "pattern" ? "replace_text" : r.mode);
    setFind(r.find);
    setReplace(r.replace);
    setRegex(r.regex);
    setCaseSensitive(r.case_sensitive);
    setTrim(r.trim);
    setCollapse(r.collapse_spaces);
    setCaseTransform(r.case);
    setDedupe(r.dedupe);
  }

  function chooseTarget(t: RenameTarget) {
    setTarget(t);
    if (t !== "file_name" && mode() === "pattern") setMode("replace_text");
  }
  function cleanup() {
    setMode("remove_match");
    setRegex(true);
    setCaseSensitive(false);
    setFind(cleanupPattern(app.cleanupPhrases()));
    setTrim(true);
    setCollapse(true);
  }
  async function apply(e?: Event) {
    e?.preventDefault();
    if (!canApply()) return;
    const r = rule();
    const list = ids();
    if (files()) {
      const n = preview()!.changed;
      const ok = await confirm(`Rename ${n} ${n === 1 ? "file" : "files"} on disk? You can undo this from History.`, {
        title: "Apply rename",
        kind: "warning",
        okLabel: "Rename",
        cancelLabel: "Cancel",
      }).catch(() => false);
      if (!ok) return;
      const expected: Record<TrackId, string> = {};
      for (const row of preview()!.rows) if (row.new !== row.old) expected[row.id] = row.new;
      await app.renameFiles(r, list, expected);
      setRefresh((n) => n + 1);
      return;
    }
    // Recomputed in Rust from the rule and the ids, never from the preview on screen.
    const p = await fetchPreview(r, list).catch((err) => void setFailure(errorMessage(err)));
    const f = tagField();
    if (!p || p.error || !f) return;
    const res = tagResults(p.rows, f);
    if (res.errors.size) return;
    app.editEach(f, res.values);
    app.setPanel(null);
  }

  let scroller!: HTMLDivElement;
  const [scrollTop, setScrollTop] = createSignal(0);
  const [height, setHeight] = createSignal(0);
  onSettled(() => {
    const ro = new ResizeObserver(() => setHeight(scroller.clientHeight));
    ro.observe(scroller);
    return () => ro.disconnect();
  });
  const range = createMemo(() => visibleRange(scrollTop(), height(), ROW_H, rows().length, 6));
  const visible = createMemo(() => rows().slice(range().start, range().end));

  const usesFind = () => mode() !== "pattern";
  const regexMode = () => mode() === "replace_regex" || mode() === "keep_match" || (mode() === "remove_match" && regex());

  return (
    <PanelShell title="Power Rename" onClose={() => app.setPanel(null)} wide>
      <form class="flex min-h-0 flex-1 flex-col" onSubmit={apply} novalidate>
        <div class="max-h-[55%] shrink-0 space-y-3 overflow-auto border-b px-5 py-4">
          <Presets
            current={() => {
              const { portable_warnings: _, ...r } = rule();
              return r;
            }}
            onLoad={loadRule}
          />
          <p class="text-xs text-muted-foreground">
            {app.selectedInView().length ? `${ids().length} selected files.` : `All ${ids().length} files in the view (nothing selected).`}
          </p>
          <div class="grid grid-cols-2 gap-3">
            <label class="block">
              <span class={labelText}>Change</span>
              <select class={[field, fieldOk]} value={target()} onChange={(e) => chooseTarget(e.currentTarget.value as RenameTarget)}>
                <For each={TARGETS}>{([id, label]) => <option value={id}>{label}</option>}</For>
              </select>
            </label>
            <label class="block">
              <span class={labelText}>Rule</span>
              <select
                class={[field, ruleError("mode") ? fieldBad : fieldOk]}
                value={mode()}
                onChange={(e) => setMode(e.currentTarget.value as RenameMode)}
              >
                <For each={MODES}>
                  {([id, label]) => (
                    <option value={id} disabled={id === "pattern" && !files()}>
                      {label}
                    </option>
                  )}
                </For>
              </select>
              <Show when={ruleError("mode")}>
                <span role="alert" class="mt-1 block text-xs text-destructive">{ruleError("mode")}</span>
              </Show>
            </label>
          </div>
          <Show when={files()}>
            <p class="text-xs text-muted-foreground">Rules apply to the name without its extension. The extension never changes.</p>
          </Show>

          <label class="block">
            <span class={labelText}>{usesFind() ? (regexMode() ? "Find (regex)" : "Find") : "Pattern"}</span>
            <input
              class={[field, "font-mono text-xs", ruleError("find") ? fieldBad : fieldOk]}
              value={find()}
              placeholder={usesFind() ? "" : "{track:02} - {title}"}
              aria-invalid={ruleError("find") ? "true" : "false"}
              spellcheck={false}
              onInput={(e) => setFind(e.currentTarget.value)}
            />
            <Show when={ruleError("find")}>
              <span role="alert" class="mt-1 block text-xs text-destructive">{ruleError("find")}</span>
            </Show>
            <Show when={mode() === "pattern"}>
              <span class="mt-1 block text-xs text-muted-foreground">
                Tokens: {"{track} {disc} {title} {artist} {albumartist} {album} {year} {genre}"}; {"{track:02}"} pads with zeros. A file
                missing a tag is a conflict. / and : in tags become _.
              </span>
            </Show>
            <Show when={regexMode()}>
              <span class="mt-1 block text-xs text-muted-foreground">
                Regex: . any character, \d digit, \s space, (…) group, ^ start, $ end.
                <Show when={mode() === "replace_regex"}> In the replacement, $1 or ${"{name}"} insert a group.</Show>
              </span>
            </Show>
          </label>

          <Show when={mode() === "replace_text" || mode() === "replace_regex"}>
            <label class="block">
              <span class={labelText}>Replace with</span>
              <input class={[field, fieldOk, "font-mono text-xs"]} value={replace()} spellcheck={false} onInput={(e) => setReplace(e.currentTarget.value)} />
            </label>
          </Show>

          <div class="flex flex-wrap gap-x-4 gap-y-2 text-sm">
            <Show when={mode() === "remove_match"}>
              <Check label="Regex" checked={regex()} onChange={setRegex} />
            </Show>
            <Show when={usesFind()}>
              <Check label="Case sensitive" checked={caseSensitive()} onChange={setCaseSensitive} />
            </Show>
            <Check label="Trim" checked={trim()} onChange={setTrim} />
            <Check label="Collapse spaces" checked={collapse()} onChange={setCollapse} />
            <Show when={files()}>
              <Check label="Number duplicates: (2), (3)…" checked={dedupe()} onChange={setDedupe} />
            </Show>
          </div>
          <label class="block">
            <span class={labelText}>Then change case</span>
            <select class={[field, fieldOk]} value={caseTransform()} onChange={(e) => setCaseTransform(e.currentTarget.value as CaseTransform)}>
              <For each={CASES}>{([id, label]) => <option value={id}>{label}</option>}</For>
            </select>
          </label>

          <div>
            <span class={labelText}>Quick cleanup</span>
            <div class="flex items-center gap-2">
              <button type="button" class={btn.outline} onClick={cleanup} title="Fill in a rule that removes these phrases in ( ) or [ ]">
                Remove bracketed junk
              </button>
              <button type="button" class="text-xs text-primary hover:underline" onClick={() => setEditPhrases((v) => !v)}>
                {editPhrases() ? "Done" : "Edit phrases"}
              </button>
            </div>
            <Show when={editPhrases()}>
              <textarea
                class={[field, fieldOk, "mt-2 h-28 py-1.5 text-xs"]}
                aria-label="Phrases removed by the cleanup, one per line"
                value={app.cleanupPhrases().join("\n")}
                onInput={(e) => app.setCleanupPhrases(e.currentTarget.value.split("\n"))}
              />
              <span class="mt-1 block text-xs text-muted-foreground">One phrase per line. Matched in ( ) or [ ], any case.</span>
            </Show>
          </div>
        </div>

        <div class="flex items-center justify-between gap-3 px-5 py-2 text-xs">
          <span aria-live="polite" class={{ "opacity-60": stale() }}>
            <Show when={preview() && !preview()!.error} fallback={<span class="text-muted-foreground">{failure() || "No preview yet."}</span>}>
              <span class="font-medium">{preview()!.changed} will change</span>
              <span class="text-muted-foreground"> · {preview()!.unchanged} unchanged · </span>
              <span class={conflicts() ? "font-medium text-destructive" : "text-muted-foreground"}>
                {conflicts()} {conflicts() === 1 ? "conflict" : "conflicts"}
              </span>
            </Show>
          </span>
          <Check label="Changed only" checked={changedOnly()} onChange={setChangedOnly} />
        </div>
        <Show when={unsavedInScope() > 0}>
          <p class="mx-5 mb-2 rounded-md bg-warning/15 px-2.5 py-1.5 text-xs">
            {unsavedInScope()} {unsavedInScope() === 1 ? "file has" : "files have"} unsaved edits the rule does not see: it uses the
            values on disk{files() ? "" : " and replaces those edits"}.
          </p>
        </Show>
        <Show when={hasDuplicates() && !dedupe()}>
          <p class="mx-5 mb-2 text-xs">
            Some files would get the same name.{" "}
            <button type="button" class="text-primary hover:underline" onClick={() => setDedupe(true)}>
              Number them: (2), (3)…
            </button>
          </p>
        </Show>

        <div ref={scroller} class="relative min-h-0 flex-1 overflow-auto border-t" onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
          <div class="relative" style={{ height: `${rows().length * ROW_H}px` }}>
            <For each={visible()} keyed={false}>
              {(row, i) => (
                <PreviewRow row={row()} top={(range().start + i) * ROW_H} parseError={tags()?.errors.get(row().id)} />
              )}
            </For>
          </div>
        </div>

        <div class="flex items-center justify-end gap-2 border-t px-5 py-3">
          <button type="submit" class={btn.primary} disabled={!canApply()}>
            {files() ? `Rename ${preview()?.changed ?? 0} files` : `Apply to ${preview()?.changed ?? 0} files`}
          </button>
        </div>
      </form>
    </PanelShell>
  );
}

function Check(props: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label class="flex cursor-pointer items-center gap-1.5 text-sm">
      <input type="checkbox" class="accent-primary" checked={props.checked} onChange={(e) => props.onChange(e.currentTarget.checked)} />
      {props.label}
    </label>
  );
}

/** Old value over new value, with the changed middle highlighted; unchanged rows dimmed. */
function PreviewRow(props: { row: RenameRow; top: number; parseError?: string }) {
  const d = createMemo(() => diff(props.row.old, props.row.new));
  const changed = () => props.row.new !== props.row.old;
  const conflict = () => props.parseError ?? props.row.conflicts[0]?.message;
  const warning = () => props.row.warnings[0]?.message;
  const all = () => [props.parseError, ...props.row.conflicts.map((c) => c.message), ...props.row.warnings.map((w) => w.message)].filter(Boolean).join("\n");
  return (
    <div
      class={[
        "absolute left-0 w-full border-b border-border/40 px-5 py-1 text-xs",
        { "opacity-45": !changed() && !conflict() },
        conflict() ? "bg-destructive/10 shadow-[inset_3px_0_0_var(--color-destructive)]" : warning() ? "shadow-[inset_3px_0_0_var(--color-warning)]" : "",
      ]}
      style={{ height: `${ROW_H}px`, transform: `translateY(${props.top}px)` }}
      title={all() || undefined}
    >
      <div class="truncate text-muted-foreground">
        {d().prefix}
        <span class="rounded-sm bg-destructive/15 text-destructive line-through">{d().removed}</span>
        {d().suffix}
      </div>
      <div class="flex items-baseline gap-1.5">
        <span class="min-w-0 truncate">
          <Show when={changed()} fallback={props.row.old}>
            {d().prefix}
            <span class="rounded-sm bg-success/20 font-medium">{d().added}</span>
            {d().suffix}
          </Show>
        </span>
        <Show when={conflict() || warning()}>
          <span class={["shrink-0 truncate", conflict() ? "text-destructive" : "text-warning"]}>{conflict() ?? warning()}</span>
        </Show>
      </div>
    </div>
  );
}

/** Saved rules: load one into the form, save the form under a name, delete one. Kept between launches. */
function Presets(props: { current: () => PresetRule; onLoad: (r: PresetRule) => void }) {
  const app = useContext(AppContext);
  const [chosen, setChosen] = createSignal("");
  const [naming, setNaming] = createSignal(false);
  const [name, setName] = createSignal("");
  const [touched, setTouched] = createSignal(false);
  const error = () => (touched() ? presetNameError(name()) : null);
  const replaces = () => app.presets().some((p) => p.name === name().trim());
  const save = () => {
    setTouched(true);
    if (presetNameError(name())) return;
    app.setPresets((ps) => savePreset(ps, name(), props.current()));
    setChosen(name().trim());
    setNaming(false);
  };
  return (
    <div class="rounded-md border bg-background/50 px-3 py-2.5">
      <div class="flex items-end gap-2">
        <label class="block min-w-0 flex-1">
          <span class={labelText}>Preset</span>
          <select
            class={[field, fieldOk]}
            value={chosen()}
            onChange={(e) => {
              const p = app.presets().find((x) => x.name === e.currentTarget.value);
              setChosen(e.currentTarget.value);
              if (p) props.onLoad(p.rule);
            }}
          >
            <option value="">{app.presets().length ? "Load a preset…" : "No presets saved"}</option>
            <For each={app.presets()}>{(p) => <option value={p.name}>{p.name}</option>}</For>
          </select>
        </label>
        <button
          type="button"
          class={btn.outline}
          onClick={() => {
            setName(chosen());
            setTouched(false);
            setNaming((v) => !v);
          }}
        >
          Save as…
        </button>
        <button
          type="button"
          class={btn.ghost}
          disabled={!chosen()}
          title="Delete the chosen preset"
          onClick={async () => {
            const n = chosen();
            const ok = await confirm(`Delete the preset “${n}”?`, { title: "Delete preset", kind: "warning", okLabel: "Delete", cancelLabel: "Cancel" }).catch(() => false);
            if (!ok) return;
            app.setPresets((ps) => deletePreset(ps, n));
            setChosen("");
          }}
        >
          Delete
        </button>
      </div>
      <Show when={naming()}>
        <div class="mt-2 flex items-start gap-2">
          <label class="block min-w-0 flex-1">
            <span class="sr-only">Preset name</span>
            <input
              class={[field, error() ? fieldBad : fieldOk]}
              placeholder="Name for this rule"
              maxlength={MAX_PRESET_NAME + 20}
              value={name()}
              aria-invalid={error() ? "true" : "false"}
              ref={(el) => queueMicrotask(() => el.focus())}
              onInput={(e) => setName(e.currentTarget.value)}
              onBlur={() => setTouched(true)}
              onKeyDown={(e) => {
                // Enter saves the preset; it must not submit the rename form around it.
                if (e.key === "Enter") {
                  e.preventDefault();
                  save();
                } else if (e.key === "Escape") {
                  e.stopPropagation();
                  setNaming(false);
                }
              }}
            />
            <Show when={error()}>
              <span role="alert" class="mt-1 block text-xs text-destructive">{error()}</span>
            </Show>
            <Show when={!error() && replaces()}>
              <span class="mt-1 block text-xs text-muted-foreground">Replaces the saved preset with this name.</span>
            </Show>
          </label>
          <button type="button" class={btn.primary} onClick={save}>
            Save
          </button>
        </div>
      </Show>
    </div>
  );
}
