import { For, Show, createEffect, createMemo, createSignal, useContext } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import { AppContext, errorMessage } from "./state";
import type { CaseTransform, RenameMode, RenamePreview, RenameRule, RenameTarget, TrackId } from "./types";
import { current, type Field, type Value } from "./lib/edits";
import { TARGET_COLUMN, cleanupPattern, nextSeq, renameView, splitTrack, stem, tagResults } from "./lib/rename";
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
  const [target, setTarget] = createSignal<RenameTarget>("title");
  const [mode, setMode] = createSignal<RenameMode>("replace_text");
  const [find, setFind] = createSignal("");
  const [replace, setReplace] = createSignal("");
  const [regex, setRegex] = createSignal(false);
  const [caseSensitive, setCaseSensitive] = createSignal(false);
  const [trim, setTrim] = createSignal(false);
  const [collapse, setCollapse] = createSignal(false);
  const [caseTransform, setCaseTransform] = createSignal<CaseTransform>("none");
  const [dedupe, setDedupe] = createSignal(false);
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
  // The result is shown in the table itself, in the target's column, while the panel is open.
  createEffect(
    () => {
      const l = latestPreview();
      return l && !l.preview.error ? renameView(l.preview.rows, l.request.rule.target) : null;
    },
    (view) => {
      app.setRenameView(view);
      return () => app.setRenameView(null);
    },
  );

  const targetHidden = () => !app.columnIds().includes(TARGET_COLUMN[target()]);
  // The preview is in the table; the panel names the rows that block Apply, so they can be found in a long list.
  const conflictRows = createMemo(() => {
    const out: { old: string; message: string }[] = [];
    const parse = tags()?.errors;
    for (const r of preview()?.rows ?? []) {
      const message = parse?.get(r.id) ?? r.conflicts[0]?.message;
      if (message) out.push({ old: r.old, message });
    }
    return out;
  });
  const conflicts = () => (preview()?.conflicts ?? 0) + (tags()?.errors.size ?? 0);
  const ruleError = (f: "find" | "mode") => (preview()?.error?.field === f ? preview()!.error!.message : "");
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
  const [numbered, setNumbered] = createSignal<string | null>(null);
  /**
   * Fills tags from the number each title or file name starts with, as unsaved edits in one undo step:
   * from the title, only the track number; from the file name, the track number and the rest as the title.
   */
  function fillFrom(source: "title" | "file") {
    if (app.isWriting()) return void setNumbered("Wait until the current save or rename ends.");
    const values = new Map<TrackId, Partial<Record<Field, Value>>>();
    for (const id of ids()) {
      const t = app.byId().get(id);
      if (!t) continue;
      const title = current(t, app.pending, "title");
      const text = source === "file" ? stem(t.file_name) : typeof title === "string" ? title : "";
      const found = splitTrack(text);
      if (!found) continue;
      values.set(id, source === "file" && found.rest ? { track_no: found.track, title: found.rest } : { track_no: found.track });
    }
    app.editRows(values);
    const n = values.size;
    const from = source === "file" ? "file name" : "title";
    setNumbered(
      n
        ? `Set from ${n} ${from}${n === 1 ? "" : "s"}: check the table, then Save (or Undo).`
        : `No ${from} starts with a track number.`,
    );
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


  const usesFind = () => mode() !== "pattern";
  const regexMode = () => mode() === "replace_regex" || mode() === "keep_match" || (mode() === "remove_match" && regex());

  return (
    <PanelShell title="Power Rename" onClose={() => app.setPanel(null)} wide>
      <form class="flex min-h-0 flex-1 flex-col" onSubmit={apply} novalidate>
        <div class="min-h-0 flex-1 space-y-3 overflow-auto border-b px-5 py-4">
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
            <span class={labelText}>Quick actions</span>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class={btn.outline}
                onClick={() => fillFrom("title")}
                title="Set the track number from the number each title starts with, such as [#29 - …] or 01 - …"
              >
                Track number from title
              </button>
              <button
                type="button"
                class={btn.outline}
                onClick={() => fillFrom("file")}
                title="Set the track number from the number each file name starts with, and the title from the rest: 01 - Intro.mp3 gives 1 and Intro"
              >
                Track number and title from file name
              </button>
              <button type="button" class={btn.outline} onClick={cleanup} title="Fill in a rule that removes these phrases in ( ) or [ ]">
                Remove bracketed junk
              </button>
              <button type="button" class="text-xs text-primary hover:underline" onClick={() => setEditPhrases((v) => !v)}>
                {editPhrases() ? "Done" : "Edit phrases"}
              </button>
            </div>
            <Show when={numbered()}>
              <span role="status" class="mt-1 block text-xs text-muted-foreground">{numbered()}</span>
            </Show>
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
        </div>
        <Show when={targetHidden()}>
          <p class="mx-5 mb-2 text-xs">
            Changes show in the table's {TARGETS.find(([t]) => t === target())![1]} column, which is hidden.{" "}
            <button type="button" class="text-primary hover:underline" onClick={() => app.toggleColumn(TARGET_COLUMN[target()])}>
              Show it
            </button>
          </p>
        </Show>
        <Show when={conflictRows().length > 0}>
          <ul class="mx-5 mb-2 max-h-28 space-y-0.5 overflow-auto text-xs" aria-label="Conflicts">
            <For each={conflictRows().slice(0, 50)}>
              {(c) => (
                <li class="truncate" title={`${c.old}: ${c.message}`}>
                  <span class="text-destructive">{c.message}</span> <span class="text-muted-foreground">· {c.old}</span>
                </li>
              )}
            </For>
            <Show when={conflictRows().length > 50}>
              <li class="text-muted-foreground">and {conflictRows().length - 50} more</li>
            </Show>
          </ul>
        </Show>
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
