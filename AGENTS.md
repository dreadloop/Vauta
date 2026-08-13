# Repository instructions for coding agents

## Mission

Make changes from the current code and verified behavior, not from assumptions or
stale prose. Vauta edits user-owned MP3, M4A, and FLAC files; protect data integrity, deterministic
state, bounded resource use, and cross-platform behavior.

## Required reading

Before editing, read the documents relevant to the task:

- `README.md` for scope;
- `docs/ARCHITECTURE.md` for source ownership and runtime flows;
- `docs/SAFETY_INVARIANTS.md` for non-negotiable contracts;
- `docs/DEVELOPMENT.md` for commands and placement; and
- `TESTING.md` for regression strategy.

When prose disagrees with code, verify with tests and treat code as current truth.
Fix the inaccurate documentation in the same change.

## Working rules

- Inspect callers, callees, tests, and platform branches before modifying a shared
  flow.
- Do not make feature claims that are not present in code or executable tests.
- Put testable state logic in `track-state.js`; keep DOM/Tauri orchestration in
  `main.js`; keep filesystem/native trust-boundary work in Rust.
- Never weaken native validation because equivalent frontend validation exists.
- Preserve stable track IDs across sorting and incremental imports.
- Recompute dirty state from current values and the latest successful save baseline.
- Treat save preparation, installation, rollback, commit, cleanup, and startup
  recovery as one protocol.
- Treat temporary artwork references across tracks, history, and active operations
  as an ownership protocol.
- Keep queues, caches, concurrency, retained errors, input bytes, and decoded pixels
  explicitly bounded.
- Preserve unrelated user changes in the worktree.

## Verification

Every implementation change needs the smallest relevant executable test. Run:

```sh
npm run check
```

Also run `npm run test:e2e` when changing a complete user workflow, save/install
behavior, native lifecycle, file association/open behavior, clipboard/artwork
integration, or packaging. If a check cannot run, report exactly what was and was
not verified.

For audio write tests, use isolated temporary fixtures, assert resulting tags and the
unchanged audio payload, and clean up the fixture. Never use a personal music file.

## Documentation completion

Update documentation alongside code when a behavior, command, dependency, runtime
limit, IPC/event contract, file layout, platform integration, security boundary, or
safety invariant changes. Check all local Markdown links before handoff.
