# Repository instructions for coding agents

## Mission

Make changes from the current code and verified behavior, not from assumptions or
stale prose. Vauta edits user-owned MP3, M4A, and FLAC files; protect data integrity, deterministic
state, bounded resource use, and cross-platform behavior.

## Required reading

Read `README.md` for scope. Consult the specific sections for your task rather than
reading all documentation:

| Task | Safety invariants | Architecture | Development and testing |
| --- | --- | --- | --- |
| Save, rename, or recovery | [Files and saves](docs/SAFETY_INVARIANTS.md#files-and-saves), [Save or filename changes](docs/SAFETY_INVARIANTS.md#save-or-filename-changes), [Live recovery and retained history](docs/SAFETY_INVARIANTS.md#live-recovery-and-retained-history) | [Save transaction](docs/ARCHITECTURE.md#save-transaction) | [Frontend tests](TESTING.md#frontend-tests), [Native tests](TESTING.md#native-tests) |
| Filename formatter | [Automatic Filename Formatter](docs/SAFETY_INVARIANTS.md#automatic-filename-formatter), [Save or filename changes](docs/SAFETY_INVARIANTS.md#save-or-filename-changes) | [Automatic Filename Formatter](docs/ARCHITECTURE.md#automatic-filename-formatter) | [Frontend tests](TESTING.md#frontend-tests), [Native tests](TESTING.md#native-tests) |
| Import and open flow | [Imports and responsiveness](docs/SAFETY_INVARIANTS.md#imports-and-responsiveness), [Import changes](docs/SAFETY_INVARIANTS.md#import-changes) | [Import pipeline](docs/ARCHITECTURE.md#import-pipeline) | [Frontend tests](TESTING.md#frontend-tests), [Desktop journeys](TESTING.md#desktop-journeys) |
| Artwork and clipboard | [Artwork](docs/SAFETY_INVARIANTS.md#artwork), [Artwork changes](docs/SAFETY_INVARIANTS.md#artwork-changes) | [Artwork pipeline](docs/ARCHITECTURE.md#artwork-pipeline) | [Where code should go](docs/DEVELOPMENT.md#where-code-should-go), [Frontend tests](TESTING.md#frontend-tests) |
| Grid, selection, editing, Find/Replace | [Track identity and editing](docs/SAFETY_INVARIANTS.md#track-identity-and-editing), [Editing or selection changes](docs/SAFETY_INVARIANTS.md#editing-or-selection-changes) | [Frontend state model](docs/ARCHITECTURE.md#frontend-state-model) | [Where code should go](docs/DEVELOPMENT.md#where-code-should-go), [Frontend tests](TESTING.md#frontend-tests) |
| Theme, layout, CSS, and accessibility | [Track identity and editing](docs/SAFETY_INVARIANTS.md#track-identity-and-editing) | [Frontend state model](docs/ARCHITECTURE.md#frontend-state-model), [Application zoom](docs/ARCHITECTURE.md#application-zoom) | [Where code should go](docs/DEVELOPMENT.md#where-code-should-go), [Frontend tests](TESTING.md#frontend-tests) |
| Native permissions and lifecycle | [Native lifecycle and security](docs/SAFETY_INVARIANTS.md#native-lifecycle-and-security), [Lifecycle or packaging changes](docs/SAFETY_INVARIANTS.md#lifecycle-or-packaging-changes) | [Native command and event contract](docs/ARCHITECTURE.md#native-command-and-event-contract), [Native lifecycle and security](docs/ARCHITECTURE.md#native-lifecycle-and-security) | [Where code should go](docs/DEVELOPMENT.md#where-code-should-go), [Native tests](TESTING.md#native-tests) |
| Packaging and release | [Native lifecycle and security](docs/SAFETY_INVARIANTS.md#native-lifecycle-and-security), [Lifecycle or packaging changes](docs/SAFETY_INVARIANTS.md#lifecycle-or-packaging-changes) | [Native lifecycle and security](docs/ARCHITECTURE.md#native-lifecycle-and-security) | [Configuration and packaging](docs/DEVELOPMENT.md#configuration-and-packaging), [Release verification and remaining boundaries](TESTING.md#release-verification-and-remaining-boundaries) |
| Tests and E2E journeys | [Native lifecycle and security](docs/SAFETY_INVARIANTS.md#native-lifecycle-and-security) | [System shape](docs/ARCHITECTURE.md#system-shape) | [Development loop](docs/DEVELOPMENT.md#development-loop), [Choose the smallest useful regression](TESTING.md#choose-the-smallest-useful-regression), [Desktop journeys](TESTING.md#desktop-journeys) |

When prose disagrees with code, verify with tests and treat code as current truth.
Fix the inaccurate documentation in the same change.

## Working rules

- Inspect callers, callees, tests, and platform branches before modifying a shared
  flow.
- Do not make feature claims that are not present in code or executable tests.
- Follow the [Development guide](docs/DEVELOPMENT.md) placement rules: pure
  deterministic state logic in `track-state.js`, DOM and formatter orchestration
  in `main.js`/`formatter.js`, and filesystem/native trust-boundary work in Rust.
- List every new frontend module or asset in `build.frontendDist`; see [Development loop](docs/DEVELOPMENT.md#development-loop).
- Never enable the `e2e` Cargo feature in normal builds; see [Configuration and packaging](docs/DEVELOPMENT.md#configuration-and-packaging).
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

Never delete, skip, or weaken an assertion just to make a check pass. When a
change alters behavior on purpose, update the affected tests in the same change
and say why.

For audio write tests, use isolated temporary fixtures, assert resulting tags and the
unchanged audio payload, and clean up the fixture. Never use a personal music file.

## Documentation completion

Update documentation alongside code when a behavior, command, dependency, runtime
limit, IPC/event contract, file layout, platform integration, security boundary, or
safety invariant changes. Check all local Markdown links before handoff. For a
user-visible change, add one line under `## Unreleased` in `CHANGELOG.md` in the same
commit. If a change alters anything shown in a README image (`docs/images/`),
recapture that image in the same change following
[docs/images/CAPTURE.md](docs/images/CAPTURE.md), or say in the handoff which image is
now stale.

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
