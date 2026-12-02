---
name: solid2
description: Use before writing, editing or reviewing any Solid component or .tsx file in this repo. Solid 2.0 differs from Solid 1.x, which most examples and training data use.
---

# Writing Solid 2 code

1. Read `node_modules/solid-js/CHEATSHEET.md` once per session, before the
   first edit. It ships with the installed version and is the source of truth.
   If it is missing, read the official Solid 2 migration guide instead.
2. Check the installed version: `npm ls solid-js @solidjs/web`. Both must be
   2.x.
3. Write the code using only APIs the cheatsheet lists.
4. Run `scripts/check-solid2.sh` and fix every hit.
5. Run the type check.

## Patterns that are 1.x and must not appear

Confirm each against the cheatsheet; this list comes from pre-release notes.

| 1.x | 2.x |
|---|---|
| `import ... from "solid-js/web"` | `@solidjs/web` |
| `import ... from "solid-js/store"` | `solid-js` |
| `<Suspense>` | `<Loading>` |
| `<ErrorBoundary>` | `<Errored>` |
| `createResource` | async `createMemo` |
| `mergeProps` / `splitProps` | `merge` / `omit` |
| `onMount` | `onSettled` |
| `setStore("a", "b", value)` path setters | draft setter `setStore(s => { s.a.b = value })` |
| `use:directive` | ref-based directives |
| single-function `createEffect(() => ...)` with side effects | split tracking and apply functions |

## Always true

- Components run once. Never destructure props. Read signals only inside
  JSX, memos or effects.
- `<For>` callback arguments may be accessors. Check the cheatsheet before
  calling `item.x` vs `item().x`.
- Editing one table cell must update only that cell's DOM node.
- Clean up every listener and Tauri `listen()` subscription on disposal.
- This app does little async in the frontend. Don't use the async
  primitives without a reason.
