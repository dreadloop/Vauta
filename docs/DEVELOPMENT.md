# Development guide

## Prerequisites

Install Node.js/npm, Rust, and the native dependencies from the
[Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your
operating system.

Install JavaScript tooling:

```sh
npm ci
```

The only npm development dependency is the Tauri CLI. Rust dependencies are
declared in `src-tauri/Cargo.toml` and locked in `src-tauri/Cargo.lock`.
Use `npm install` instead when intentionally changing JavaScript dependencies and
the lockfile. Routine Cargo test, build, and lint scripts pass `--locked`; update
the Rust lockfile explicitly when intentionally changing Rust dependencies.
`id3` and the WebDriver plugin are exact pins. Before raising them, review
`id3_limits.rs` preflight/parser framing parity and verify a clean desktop E2E
build for the WebDriver plugin. CI configures Node.js 24 and installs stable Rust. `Cargo.toml` declares the
minimum Rust version, currently 1.92 because rfd 0.18 requires it;
the workflow files record the runner configuration.

## Common commands

| Command | Result |
| --- | --- |
| `npm run dev` | Start the Tauri development app |
| `npm run build` | Build platform distributables; on macOS installs the `actool` standard-input adapter for the Glass icon |
| `npm run icons:generate` | Regenerate platform and frontend icons from the editable music label vector |
| `npm run fixtures:artwork` | Regenerate dedicated artwork PNGs and embedded FLAC fixture pictures |
| `npm run release:macos` | Build and verify an ad hoc signed Apple Silicon app, DMG, ZIP, and checksums |
| `npm test` | Run JavaScript and Rust tests |
| `npm run check` | Check Rust formatting and packaged JavaScript syntax and names, then run JavaScript tests, Rust tests, and strict Rust clippy |
| `npm run check:frontend:syntax` | Parse every packaged JavaScript module with Node without executing it |
| `npm run check:frontend:names` | Use TypeScript to find undefined names and broken imports in every packaged JavaScript module; it does not check types |
| `npm run test:frontend` | Run Node tests |
| `npm run test:frontend:coverage` | Run Node tests with coverage |
| `npm run benchmark:performance` | Run diagnostic 50,000-track frontend measurements |
| `npm run benchmark:save` | Time staging an MP3 save on a synthetic 64 MiB file (builds Rust in release mode) |
| `npm run test:rust` | Run Rust tests |
| `npm run format:rust` | Verify Rust formatting without rewriting files |
| `npm run lint:rust` | Run clippy with warnings denied |
| `npm run test:e2e` | Build the test-only desktop binary and run all journeys; format-independent journeys run in one audio format |
| `npm run test:e2e:full` | Run the desktop suite with every journey in every audio format, before a release; see [Audio format coverage](../TESTING.md#audio-format-coverage) |

The standard quality gate does not include the desktop suite. Run the latter for
changes to complete workflows, native integration, packaging, or file safety.
During iteration, `VAUTA_E2E_FILTER="[FLAC]" npm run test:e2e` runs only journeys
whose displayed name contains the case-insensitive filter. Always run the
unfiltered command before handoff. A filter matching no journeys exits with an error.
The performance and save benchmarks are also separate because elapsed time and heap
deltas are machine-dependent diagnostics; correctness tests must not assert timings.
The save benchmark is an ignored Rust test in `src-tauri/src/save_benchmark.rs`. It
creates fixtures in a temporary directory, runs the real `prepare_save`, checks the
audio payload hash, and deletes the fixtures. Compare runs on the same machine.

## Development loop

1. Read the relevant architecture section and safety invariants.
2. Add or adjust the smallest executable regression test.
3. Make the change at the lowest appropriate layer.
4. Run the focused test while iterating.
5. Run `npm run check`.
6. Run `npm run test:e2e` if the user-visible/native workflow could have changed.
7. Update documentation in the same change when behavior, commands, limits,
   architecture, or invariants changed.

There is no frontend compilation step. A new local frontend module or asset must be
listed in `build.frontendDist` in `src-tauri/tauri.conf.json`. The
`frontend-assets` test checks local static JavaScript imports reachable from
`main.js` and `formatter.js`, and every script and stylesheet that `index.html` or
`formatter.html` links.

## Where code should go

- Put pure, deterministic editing/state logic in `track-state.js` and export it for
  Node tests.
- Keep DOM wiring, Tauri calls, and session orchestration in `main.js`. Cohesive
  UI controllers such as `zoom.js`, `toolbar-fit.js`, `artwork-drop.js`, `startup-open.js`,
  `cover-preview.js`, `menus.js`,
  `settings-panel.js`, `custom-layout.js`, `dialogs.js`, `find-replace.js`, and `shortcuts.js`, and the temporary cover ownership and load queue in
  `cover-store.js`, may
  own their bounded interaction state; `main.js` connects them to the editor and
  native events. Each exports a factory or installer that receives `invoke`, event
  registration, callbacks, and state accessors, and none reads `window.__TAURI__`.
- Keep Automatic Filename Formatter DOM orchestration in `formatter.js`; shared
  deterministic filename/session transitions still belong in `track-state.js`.
  Keep explicit file membership independent of native plans, serialize discovery
  and planning, reject stale results, and gate apply behind confirmation.
- Put filesystem, native dialog, format-specific metadata, image, clipboard, lifecycle, and durable
  recovery behavior in Rust.
- To add a tag field, add it to `TagField::ALL` in `src-tauri/src/tag_fields.rs`,
  map it in `AudioMetadata::field` and `set_field` for every format, and add its
  entry to `tagFieldDefinitions` in `track-state.js` at the same position. The
  registry test fails until the keys, labels, and kinds match. Leave out fields
  that other software computes, such as ReplayGain or MusicBrainz IDs.
- Do not duplicate filename, artwork, or save safety validation only in JavaScript.
  The native boundary must reject unsafe input independently.

The current `main.js` is large. Prefer extracting a
cohesive module when a change creates a stable boundary; do not split code solely
to reduce line counts or move tightly coupled transaction steps apart.

## Configuration and packaging

`src-tauri/tauri.conf.json` defines the packaged frontend, main window, CSP,
temporary-cover asset scope, icons, and bundle behavior. Windows and Linux icon
selection is in `tauri.windows.conf.json` and `tauri.linux.conf.json`, which
Tauri merges automatically for the target platform. The Windows file adds
`src-tauri/windows/installer.nsh`, which offers Vauta under Open with; Tauri's own file
associations would make it the default app for songs. The Linux file also sets the
file associations and application-menu category, and points the deb and rpm bundles at
`src-tauri/linux/vauta.desktop`, a launcher template whose `Exec` line passes opened
files (`%F`), so the file manager's Open With hands Vauta the files. Both files replace the
bundled license notices with the ones for their platform. On Windows, `npm run build` links
the Visual C++ runtime into the app, because Windows does not include it. The macOS release command
adds `tauri.adhoc.conf.json` explicitly for ad hoc signing. macOS native integration also uses
`src-tauri/Info.plist` and conditional Rust code.

Production uses the single-instance plugin. The `e2e` Cargo feature intentionally
uses the WebDriver plugin instead. Never enable `e2e` in a normal build.

Application version currently appears in:

- `package.json`;
- `src-tauri/Cargo.toml`; and
- `src-tauri/tauri.conf.json`.

Update all three and the root package entries in `package-lock.json` and
`src-tauri/Cargo.lock` together for a release. The version regression checks all
five files. See the [release guide](RELEASING.md) for the macOS packaging command,
license notices, and GitHub draft workflow.

## Debugging notes

- Frontend errors are logged to the webview console and usually summarized in the
  status bar.
- Save cleanup failures after commit are written to stderr and retried at startup.
  Post-commit session-registry update failures are also written to stderr; they do
  not turn an already durable save or rename into a reported file-operation failure.
- Temporary staged and backup files use `.vauta-*` names beside their audio file.
- Durable save journals live in the platform-specific Tauri application data
  directory under `save-transactions`.
- Durable automatic-rename journals live alongside them under
  `filename-rename-transactions`.
- Session artwork lives under the operating system temp directory at
  `vauta_covers/<process-and-timestamp>/`.

Do not manually delete transaction artifacts while debugging a recovery issue.
Copy the isolated fixture or test directory first, then inspect the journal and
phase markers against the recovery algorithm.

## Documentation maintenance

Documentation is organized by audience:

- `README.md`: stable project overview and navigation;
- `docs/USER_GUIDE.md`: observable product behavior;
- `docs/ARCHITECTURE.md`: implementation and runtime contracts;
- `docs/SAFETY_INVARIANTS.md`: regression-prevention rules;
- `TESTING.md`: test strategy, commands, and coverage map;
- `CONTRIBUTING.md`: contribution expectations;
- `docs/RELEASING.md`: release preparation, signing, downloads, and draft automation;
- `CHANGELOG.md`: user-visible changes per release;
- `docs/ASSETS.md`: artwork and fixture provenance;
- `SECURITY.md`: security reporting; and
- `AGENTS.md`: repository instructions for coding agents.

Avoid copying volatile details into multiple files. Commands belong here and in the
testing guide; implementation limits and protocols belong in Architecture; safety
rules belong in Safety invariants. Update links or summaries elsewhere only when
needed for discovery.
