---
name: verify
description: Use before reporting any task or iteration as done. Runs every check the spec requires and reports results honestly.
---

# Verify before reporting done

Run each step. Do not skip one because an earlier step passed.

1. `cargo fmt --check --manifest-path src-tauri/Cargo.toml`
2. `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings`
3. `cargo test --manifest-path src-tauri/Cargo.toml`
4. `npm run typecheck`
5. `npm test`
6. `scripts/check-solid2.sh`
7. `git status`: confirm nothing under `tests/fixtures/` changed.

Then, for an iteration:

8. Go through every item under "Acceptance checks" in the current iteration
   file. For each, say passed, failed, or not tested and why. Give measured
   numbers, with the machine and OS.
9. Check that `ARCHITECTURE.md` matches what was built.

## Reporting rules

- Never say "done" or "all tests pass" without having run the commands in
  this session.
- If a step fails, fix it or report it. Do not weaken, skip or delete a test
  to make it pass.
- State which OS you tested on and which one you could not (macOS or Linux).
