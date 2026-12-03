# Attag

Personal desktop app for batch-editing audio tags and file names.
Tauri 2 (Rust) + Solid 2 + TypeScript + Vite + Tailwind. Targets: macOS
(Apple Silicon) and Linux x86_64 (latest release of each major distribution).

## Read first

- `spec/SPEC.md` holds the rules that apply to every iteration.
- `spec/iteration-N-*.md` is the current work. Do only the iteration asked.
- `spec/BACKLOG.md` lists features that are out of scope. Never build them.
- `ARCHITECTURE.md` describes the code as it is. Update it when that changes.

## Commands

<!-- Fill in once iteration 1 has set them up. -->
- Dev: `npm run tauri dev`
- Rust tests: `cargo test --manifest-path src-tauri/Cargo.toml`
- Lint: `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings`
- Types: `npm run typecheck`
- Frontend tests: `npm test`
- Solid 1.x pattern check: `scripts/check-solid2.sh`

Run the `verify` skill before saying any task is done.

## Hard rules

- **Solid 2, not 1.x.** Load the `solid2` skill before writing or reviewing
  any `.tsx` file. Your training data is mostly Solid 1.x and will be wrong.
- **Lossless tag writes.** Never write through lofty's generic `Tag` alone.
  Use the concrete tag type or `SplitTag`/`MergeTag` (SPEC 5.5).
- **Check the installed version's docs.** lofty is 0.x and Tauri 2 plugins
  change. Read `docs.rs` or `node_modules` for the pinned version rather than
  coding from memory.
- **All file and network access goes through Rust commands.** The frontend
  gets no filesystem plugin.
- **Never touch real music.** Tests copy fixtures from `tests/fixtures/` to a
  temp dir. Never modify the fixtures. No live network calls in tests.
- **No new dependency without asking**, except those named in the spec.
- **Do not change a SPEC decision on your own.** Ask, then record the
  decision in `ARCHITECTURE.md`.

## Conventions

- Rust: `thiserror` error enum serialized to the frontend with a stable
  `kind`. No `unwrap()` outside tests. Blocking I/O goes in
  `spawn_blocking` or rayon, never on async runtime threads.
- Paths: always `std::path`, never string concatenation.
- Commits: one per iteration at minimum, plain imperative subject line.
- Commits use the owner's git identity only. Never take credit: no
  `Co-Authored-By`, "Generated with" or other AI attribution lines in commit
  messages or PR descriptions.
- UI: flat, polished design. The visual reference is the owner's `ssix` repo
  (`../ssix`, github.com/gregorybarille/ssix).

## End of iteration

Stop and report: what was built, how to test it by hand, the measured
acceptance numbers, deviations from the spec, and open questions.
