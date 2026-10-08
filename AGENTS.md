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
- Follow the [Development guide](docs/DEVELOPMENT.md) placement rules: pure
  deterministic state logic in `track-state.js`, DOM and formatter orchestration
  in `main.js`/`formatter.js`, and filesystem/native trust-boundary work in Rust.
- A new frontend module or asset must be listed in `build.frontendDist` in
  `src-tauri/tauri.conf.json`. The `frontend-assets` test checks local static
  JavaScript imports reachable from `main.js` and `formatter.js`; verify other
  assets manually. There is no frontend compilation step to catch omissions.
- Never enable the `e2e` Cargo feature in a normal build; it swaps the
  single-instance plugin for the test-only WebDriver plugin.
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

Every implementation change needs the smallest relevant executable test. Run the
focused test while iterating:

```sh
node --test test/<file>.test.js
cargo test --locked --manifest-path src-tauri/Cargo.toml <name-filter>
```

Run the full gate before handoff:

```sh
npm run check
```

Also run `npm run test:e2e` when changing a complete user workflow, save/install
behavior, native lifecycle, file association/open behavior, clipboard/artwork
integration, or packaging. While iterating,
`VAUTA_E2E_FILTER="[FLAC]" npm run test:e2e` runs only matching journeys; a
filter matching no journeys exits with an error, and the unfiltered command must
run before handoff. If a check cannot run, report exactly what was and was not
verified.

Fix or strengthen a failing test; never delete, skip, or weaken an assertion to
make a check pass.

For audio write tests, use isolated temporary fixtures, assert resulting tags and the
unchanged audio payload, and clean up the fixture. Never use a personal music file.

## Documentation completion

Update documentation alongside code when a behavior, command, dependency, runtime
limit, IPC/event contract, file layout, platform integration, security boundary, or
safety invariant changes. Check all local Markdown links before handoff.

One-off audit and cross-agent review reports are local handoff artifacts. They
are git-ignored and must never be committed or added to the documentation index.
Lasting rules belong in this guide, the architecture docs, and tests.

## Publication boundaries

Publish only the intended branch, release tags, and verified release assets.
Never mirror local refs or upload a ZIP of the development directory. Keep history
recovery bundles and one-off audit evidence in ignored local storage.

## Commit messages

- Use a concise imperative subject describing the concrete change, short enough
  to fit one line in `git log --oneline`. Follow the repository's existing
  plain-language style.
- Add a body for nontrivial behavior changes, race conditions, persistence
  changes, performance work, or changes spanning several concerns. Explain the
  problem, resulting behavior, and important rationale or constraints.
- A subject alone is sufficient when it fully explains a simple change. Scale
  detail to the reasoning required, not the number of files.
- Summarize meaningful secondary changes without listing every file or
  restating the diff. Use short paragraphs or bullets as appropriate.
- Call out changes to save transactions, recovery, filename behavior, artwork
  ownership, import bounds, native permissions, CSP, or platform packaging
  explicitly.
