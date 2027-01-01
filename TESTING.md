# Testing Vauta

Tests protect audio bytes, metadata, pending edits, and recovery after interrupted
file operations. Use synthetic fixtures and assert the resulting files, not just
successful return values.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run check` | Rust formatting, packaged JavaScript syntax and names, frontend tests, Rust tests, and clippy with warnings denied |
| `npm run test:frontend` | Fast JavaScript behavior and integration tests |
| `npm run test:rust` | Native metadata, filesystem, recovery, and platform tests |
| `npm run test:e2e` | Build and drive the test-only desktop application |
| `npm run test:e2e:full` | The desktop suite with every format-bearing journey in every audio format, for releases |
| `npm run test:frontend:coverage` | Diagnostic coverage for modules executed by Node |
| `npm run benchmark:performance` | Diagnostic timing and memory measurements at the 50,000-track limit |
| `npm run benchmark:save` | Diagnostic timing of staging an MP3 save on a synthetic 64 MiB file |

`npm test` and `npm run test:all` run the frontend and Rust suites. The standard
quality gate does not include desktop tests. Run the full desktop suite for
complete workflows, file saves, native lifecycle, file associations, clipboard,
artwork integration, and packaging changes.

During iteration, a case-insensitive filter selects named desktop journeys:

```sh
VAUTA_E2E_FILTER="[FLAC]" npm run test:e2e
```

A filter matching no journeys fails. Always run the unfiltered suite before
handoff. No test should read or write a personal music library.

## Choose the smallest useful regression

| Change | Coverage |
| --- | --- |
| Editing, selection, dirty state, history, or filename display | `test/track-state.test.js` |
| Undo/Redo byte or action budgets, replacement admission, or removal-history mapping | `test/history-budget.test.js` |
| The 200-cover limit, its no-undo confirmation, or original-cover progress | `test/cover-change-undo-limit.test.js` |
| Rejected or offscreen cell edits, or modal focus return | `test/cell-editing.test.js` and `test/focus-management.test.js` |
| Copy, paste, and selective revert | `test/clipboard-copy.test.js`, `test/artwork-paste.test.js`, and `test/revert-actions.test.js` |
| A copied row's cover in paste (change count and text match, one patch, Undo, ownership) | `test/clipboard-copy.test.js` and `test/row-copy-cover-paste.test.js` |
| Toolbar enablement, dirty-state controls, or the cached viewport | `test/toolbar-controls.test.js`, `test/dirty-state-controls.test.js`, and `test/virtual-viewport.test.js` |
| Close during save or rename, and the formatter close route | `test/close-during-save.test.js` and `test/filename-formatter.test.js` |
| UI orchestration or configuration | A focused `test/*.test.js` file |
| Metadata, paths, filesystem operations, or recovery | A Rust test with isolated files |
| A complete user or native workflow | A desktop journey plus a focused lower-layer test |
| Release admission, local-build and release compiler path, compiler path privacy, or artwork metadata | `test/release.test.js` |
| Test artwork dimensions, format consistency, or embedded FLAC fixture preservation | `test/artwork-fixtures.test.js` |
| Session text admission, the search-cache bound, or deferred open path bounds | `test/resource-limits.test.js` and native `resource_` tests |
| Startup recovery screen, recovery actions, OS-open queue draining, or startup readiness | `test/startup-recovery.test.js`, `test/open-flow.test.js`, and `test/recovery-copy.test.js`, which import `startup-open.js` |
| Artwork drop routing, the 50,000-item drop bound, drop blockers, or the drag highlight | `test/artwork-drop.test.js`, which imports `artwork-drop.js` |
| Cover load queue bounds, embedded and preview cover loads, original-cover preservation, or saved-cover restore | `test/cover-load-queue.test.js`, which imports `cover-store.js` |
| Temporary cover ownership, cleanup batching, retry limits, or Undo and Redo while a cover is being deleted | `test/temp-cover-lifecycle.test.js`, which imports `cover-store.js` |
| Menu keyboard navigation, the Tools menu, drop-down menus, or the cell context menu's positioning, focus return, and dismissal | `test/menus.test.js`, which imports `menus.js`; drop-down alignment at each zoom in normal and minimum-size windows is a desktop journey (`e2e/select-menus.e2e.js`) |
| The Settings panel, theme choice and storage, system appearance, or the stored tag layout | `test/settings-panel.test.js`, which imports `settings-panel.js` |
| Escape and backdrop dismissal shared by the dialogs | `test/dialogs.test.js`, which imports `dialogs.js` |
| The Custom layout dialog | `test/custom-layout.test.js`, which imports `custom-layout.js` |
| A tag field's mapping, value rules, multi-values, or totals | Native `tag_fields` tests and the `save_transaction` round-trip tests (`every_tag_field_saves_reads_back_and_clears_in_every_format`), plus `normalizeFieldValue` tests in `test/track-state.test.js` |
| Find bar and menu behavior, result text, match navigation, Replace, the undo budget dialog, or Find keyboard and IME handling | `test/find-replace.test.js`, which imports `find-replace.js`; the Find markup and `main.js` wiring are source checks in `test/find-actions.test.js` |
| Native capability, CSP, or asset-scope changes | `test/capabilities.test.js` |

First reproduce the failure. Then implement the fix, run the focused test, run
`npm run check`, and run desktop tests when the affected workflow requires them.
Update documentation when the behavior or a contract changes. Never remove,
skip, or weaken an assertion to get a passing result.

Wait for explicit states or events instead of arbitrary delays. Keep fixture paths
and mutable state separate between tests. See [Safety invariants](docs/SAFETY_INVARIANTS.md)
for the checks required by each file-operation protocol.

## Frontend tests

`track-state.js` contains deterministic editing and selection rules that run
without a DOM or Tauri. Tests cover stable track identity, sorting, incremental
imports, paste, find/replace, filename validation, selective revert, dirty-state
baselines, bounded history, artwork references, tag layouts, themes, and formatter
state.

Other tests execute isolated orchestration functions or assert source and
configuration contracts. They protect submitted save snapshots, partial and
explicit authoritative retries, stale artwork responses, pending edits, close
admission, focus, drag targets, zoom reconciliation, import handoff, packaged
assets, production/test feature separation, and the native capability contract.
`startup-open.js` tests install the module through `test/helpers/startup-open.js`,
which supplies fake elements, `invoke`, listener registration, and the recovery
flag, so they run the shipped code instead of slices of `main.js`.
`cover-store.js` tests use `test/helpers/cover-store.js`, which builds the real store with a
fake session, `invoke`, and render hooks. Cleanup tests mock only `setTimeout` to step the
100 ms cleanup delay. `cover-change-undo-limit.test.js` runs the real store beneath the
`main.js` cover change slices.
`artwork-drop.js` tests use `test/helpers/artwork-drop.js`, which installs the real module with a
fake document, window, `invoke`, and editor flags, captures its listeners, and bounds every
wait so a regression fails instead of hanging. They cover image versus audio routing, the
blocked states, the drop count bound, zoom and track-list changes during a drop, temporary
file release, and the highlight and cancellation hooks. Only `artworkDropBlocked`, which
reads `main.js` state, runs as a `main.js` slice.
`menus.js` and `settings-panel.js` tests use `test/helpers/fake-dom.js`, a fake document, window, and
elements that record classes, attributes, focus, and listeners. `test/helpers/menus.js` and
`test/helpers/settings-panel.js` install the real modules with it. Animation frames run only when a
test steps them, and `runFrames` fails after ten rounds, so a callback that keeps rescheduling
cannot hang the run. Source checks remain for the `index.html` ARIA attributes, the panel CSS,
and the `main.js` wiring of the installers.
`find-replace.js` tests use `test/helpers/find-replace.js`, which installs the real module on the
`fake-dom.js` elements with the real `track-state.js` scans and plans. Its fake `applyAction` applies
the patch with `applyTrackChange` and refreshes Find the way `main.js` does, and `record`,
`clearHistory`, `render`, and the status callbacks log their calls so tests can check their order.
Nothing in these tests waits; animation frames run only when a test steps them. The
`main.js` wiring of the installer, `applyAction`'s Find refresh, and the cell highlight in
`updateTrackCell` remain source and slice checks.

Code that stays in `main.js` (selection, editing, render, save, close, import progress) runs
as named slices in a `vm` context with fakes:
- `test/helpers/main-slices.js` takes `[start, end]` boundary strings, declares only the
  functions in each range, and keeps state on the context object.
- `grid-keys.js` and `shortcuts.js` run the real grid keydown and global shortcut handlers.
- `close-flow.js` runs the close, queued-close, and rename-finished listeners.
- `import-progress.js` runs the progress listener, `appendTracks`, and the Import details dialog.
- `theme-init.js` runs the startup reveal in `theme-init.js`.
- `formatter-close.js` runs the formatter's close route.

`sourceSection` fails if a boundary string is missing or ambiguous. It does not notice code
that is reordered inside a region.

`test/helpers/css.js` reads a declaration by selector: the last matching rule wins, and
specificity is ignored. Use it instead of matching the text around a rule.

`toolbar-responsive.test.js` and `visual-system.test.js` keep only static contracts
(tokens, contrast, ARIA, state CSS). `e2e/toolbar.e2e.js` and `e2e/find.e2e.js` own the
toolbar and Find geometry. `e2e/cover-preview.e2e.js` owns the cover preview dialog and cover
extraction end to end. `cover-preview.test.js`, which imports `cover-preview.js`, remains for branches that a journey
cannot time or force, such as a stale preview response or a cover that fails to load.
`capabilities.test.js` pins the explicit production permission allowlist (no
`core:default`, menu, tray, or event emission) and the e2e-only capability contents.
The source-section helper rejects
missing or ambiguous function boundaries. `document-edited.test.js`, `zoom.test.js`,
`artwork-drop.test.js`, `e2e-runner.test.js`, and `authoritative-save.test.js` cover
their respective native indicators, zoom, drag targets, runner isolation, and
explicit save retries. Desktop save journeys also inspect `NSWindow.isDocumentEdited`.

A source assertion proves a structural contract. It does not prove the complete
webview behavior. Prefer an executable state or desktop regression when practical.
Prefer importing a module over regex-matching source text. Use source-text assertions
only for static contracts such as HTML attributes, CSP, asset lists, and design tokens.
Node coverage reports only code imported by those tests, principally
`track-state.js`; it is not whole-application coverage.
`formatter-copy.test.js` executes the formatter with an isolated DOM and native-call
stub to check error diagnostics, result statuses, inline pattern errors, Refresh
preview, and problem-file retry admission. `track-state.test.js` and a native test
check the frontend and Rust pattern parsers against the shared
`src-tauri/test-fixtures/filename-schemes.json` cases. `formatter-theme.test.js`
runs the formatter with stubbed theme storage and system appearance to check that
it follows theme changes.
Formatter regressions must protect explicit file membership across pattern edits,
serialized discovery/planning, stale result rejection, and disabled apply while
preview changes are pending. Check removal through both row and context-menu
actions, saved-tag reads, confirmation with Cancel focus and Escape, successful
source-path updates, refresh that keeps every file, and retry that refreshes
without applying. Desktop journeys
should exercise automatic preview and the explicit confirmation before disk changes.
`user-facing-errors.test.js` checks headline truncation, retained numeric diagnostics,
validation guidance, and platform shortcuts. `recovery-copy.test.js` checks retained
recovery action diagnostics, copied details, and busy-state cleanup against
`startup-open.js`.
`static-copy.test.js` checks static status and warning accessibility contracts;
`license-template.test.js` checks retained dependency and embedded icon license text.
`linux-release.test.js` and `windows-release.test.js` check the notices, content checks, and
hosted jobs for those downloads.

The performance and save benchmarks are informational. Machine-dependent timing and
heap measurements must not become correctness thresholds.

## Native tests

Rust tests use unique temporary directories and isolated audio files. MP3 fixtures
are generated in tests. Checked-in AAC, ALAC, and FLAC fixtures are synthetic tones
stored as hexadecimal text, so the suite does not require FFmpeg at runtime.

Metadata tests assert the edited tags, preserved unrelated metadata, and unchanged
audio payload. They cover missing and malformed tags, hidden fields, track totals,
zero track numbers, unchanged artwork, explicit replacement/removal, format-specific
allocation limits, and private file permissions.

MP3 save tests (`saving_an_*mp3*` in `save_transaction.rs`, `mp3_tag_*` in `audio_metadata.rs`) cover a
title edit that reuses a padded tag region with an unchanged file length, a tag that
outgrows its region and gets 2 KiB of headroom, and unpadded files that shrink or grow.

Filesystem and recovery tests cover preparation manifests, no-overwrite
installation, filename swaps, dangling symlinks, external source revisions, partial
admission, failed commit persistence and revocation, repeated rollback, missing or
ambiguous recovery records, startup cleanup, and canonical authorization mappings.
Tests for the journal helpers shared by both protocols are in `journal.rs`, and tests
for the no-overwrite rename, transaction names, and Windows directory flush are in
`fs_durable.rs`. Tests for filename validation, portable path keys, and destination
conflict reasons are in `filename_rules.rs`. Tests of each protocol's rollback and
recovery stay beside that protocol. Parsed-tag cache tests (lookup, eviction, byte
bounds, invalidation, and stale-read races) are in `tag_cache.rs`. Artwork tests
(size and pixel limits, JPEG normalization, temporary-cover ownership, thumbnails and
their cache, clipboard images, and export) are in `artwork.rs`. Import tests for the
queue and its bounds, issue-detail bounds, folder scanning, picker path reporting,
and `track_info` metadata mapping are in `import.rs`. Tests for the session
registry, the mutation coordinator and its deferred exit, and the OS-open path queue
and launch-argument parsing are in `session.rs`. Tests that combine the registry with
import reservations stay in `lib.rs`, with the tests of startup wiring, text clipboard
bounds, and the shared metadata limits. The documented runtime limits are pinned by
`*_match_the_documented_runtime_limit(s)` tests in `import.rs`, `artwork.rs`,
`tag_cache.rs`, and `lib.rs`, not by Node regexes. Tests of the startup recovery state and
routine (fail-closed status, unlock only after a clean retry, a missing live record,
and a corrupt preparation manifest) are in `recovery.rs`. Save protocol tests are in
`save_transaction.rs`: preparation in every format, source revisions, admission,
journals, rollback, committed cleanup, both save recovery routines, and the cases that
run startup recovery or a contained panic against save-journal fixtures. Fixture
builders that more than one module uses are in `test_support.rs`.
Filename-only saves must preserve all file bytes and the original tag version,
including hard-link and copy fallbacks. Formatter tests also cover single-use plans,
portable names, bounded error retention, and linear conflict propagation. Source
discovery must return canonical pending file entries and failed scan rows within
the existing traversal limits, without modifying files.

The no-overwrite rename has a fallback for filesystems without an exclusive rename. To
run the Rust tests against a real one, point `TMPDIR` at a mounted NTFS-3G image. Two
permission checks fail there, because that mount does not keep Unix permissions.

Native clipboard and drag-pasteboard tests require the macOS pasteboard service.
A sandbox or headless session without that service cannot verify them. Report the
environmental failure and rerun with service access; do not skip the tests.
Every test that creates an AppKit pasteboard must hold the crate-level
`pasteboard_test_lock` in `lib.rs`. Concurrent pasteboard use inside one test
process fails intermittently, and a lock per module would not cover tests in
different modules.

Panic containment tests exercise worker helpers. They do not inject every possible
panic into a complete operation. Simulated handoff errors likewise do not reproduce
every physical filesystem failure or network filesystem stall.

Native `id3_` regressions use real zlib-compressed frames, including nested
chapter/contents frames, unsynchronisation, forged lengths, and excessive nesting.
One fixture streams output over the production decoded-data budget without
constructing the expanded data in the test. It asserts that rejection leaves the
source bytes unchanged. Session-limit tests check atomic rejection, save-baseline
reservations, history preservation, complete search results once the search cache is full,
and deferred-path release only after successful import admission. Desktop journeys
reject oversized paste and typed input, retain an earlier edit,
and verify undo/redo and a subsequent save without changing audio bytes.

## Desktop journeys

`npm run test:e2e` enables the `e2e` Cargo feature. It replaces the production
single-instance plugin with the embedded WebDriver plugin, exactly pinned to
1.5.1 because it must use the same Windows crates as Tauri, and
adds bounded fault-injection commands. Normal development and release builds must
never enable this feature or expose that server. The feature also adds
`capabilities-e2e/e2e.json`, which grants the event emission and window reads the
harness scripts call. `src-tauri/build.rs` loads it only when the feature is
enabled, so normal builds keep the narrow production capability alone.

The harness starts the actual native application with synthetic audio, activates
each window, and runs journeys sequentially. Each journey has its own transaction
and zoom-preference directory and nonpersistent webview storage. On Linux the
formatter window uses a per-launch storage directory inside the journey's
directory instead of an incognito webview: Tauri registers the app protocol once
per web context, and a second incognito WebKitGTK window would load nothing. Tests never read
real recovery records or change the normal app's saved preferences. Native zoom
and window geometry persistence are tested by restarting with the same isolated directory; ordinary
frontend storage persistence across launches is not covered by these disposable
webviews.

The suite changes focus and the clipboard. Avoid mouse and keyboard interaction
while it runs. On macOS the runner holds a `caffeinate` display-sleep assertion for
its lifetime, because a sleeping display keeps the window from taking focus and
pauses `requestAnimationFrame`. Each journey verifies its result and waits for app termination
before deleting fixtures. If termination fails, cleanup retains the fixture
rather than deleting files the app may still use. Logs retain the last 65,536
characters, and timeouts add relevant DOM or import diagnostics. Track-count
waits default to 15 seconds. Timings are
informational, not pass/fail thresholds.

Failed journeys also report window focus, the active element, the editor value,
selection, and the last 64 interaction events. Text excerpts are bounded; these
diagnostics observe the isolated fixture without changing focus or retrying edits.
Window activation retries unfulfilled requests within its five-second deadline;
journeys still require confirmed focus before starting.
Activation also makes the webview the native keyboard responder, since synthetic
clicks do not establish that native state. The save/reopen journey checks editor
focus before typing in every audio format.
The harness activates the native window, then waits for the editor or recovery
surface to become visible before interaction. An early file-open event can populate
the grid before the startup visibility transition finishes. An isolated text-input journey checks
that a new cell editor inherits visible state and receives focus without CSS overrides.
It also checks that pending startup and recovery remove the editor from layout,
and that returning to editor mode restores input focus.
On Linux, run the suite under X11 with a window manager, because maximizing and
window decorations come from the window manager. Without a desktop session, a
virtual display works:

```sh
Xvfb :99 -screen 0 1600x1000x24 & DISPLAY=:99 openbox &
DISPLAY=:99 dbus-run-session npm run test:e2e
```

The suite also starts on Wayland, for example in `mutter --nested --wayland` with
`GDK_BACKEND=wayland`. Eight journeys that measure or place the window fail there, because
a Wayland app cannot place its window and tao reports the size with its title bar.

Linux applies the window's minimum size to WebDriver resizes, so the toolbar
journey lifts it through the test-only `set_e2e_minimum_size` command to measure
narrower viewports. Where its labels collapse depends on font metrics, so only
macOS pins the exact tiers at the narrowest width.

The GitHub `Check` workflow can run the full desktop suite through its manual
`desktop_tests` option before tagging a release.
Both hosted workflows run the unfiltered suite through
`scripts/run-hosted-desktop.swift`. It temporarily enlarges the disposable
runner's display so native title bars and window sizes fit the desktop. The
wrapper refuses to change a local or self-hosted runner's display and propagates
the suite's exit status. The wrapper runs `npm run test:e2e:full`; local tests
use `npm run test:e2e` or `npm run test:e2e:full` directly.

The manual `Windows check` workflow builds Vauta on a hosted Windows machine, runs the
frontend, Rust, and desktop tests, then builds the installer, installs it, opens and
closes the app, and uninstalls it. Its `filter` input limits the desktop journeys.

### Audio format coverage

Format-specific native code lives in `src-tauri/src/audio_metadata.rs`: tag reads,
field setters, artwork, and tag writes. Saving, renaming, recovery, conflict
checks, and retries share one path for every format, and the Rust tests cover
format-specific behavior directly. Journeys that reach the format-specific code
run against every format on each `npm run test:e2e`. Each other journey runs in
one assigned format, spread across MP3, M4A, and FLAC so every format still goes
through those flows. `npm run test:e2e:full` (or `node e2e/run.js --full-matrix`)
runs every one of them in every format. Run it before tagging a release.
`e2e/format-matrix.js` holds the format choice, and `test/e2e-format-matrix.test.js`
pins which journeys must keep all three formats.

| Workflow | `test:e2e` | `test:e2e:full` |
| --- | --- | --- |
| Metadata save/reopen and byte-preserving filename rename | All three | All three |
| Artwork replacement, revert, undo, save, and reopen | All three | All three |
| Cover extraction from the context menu and the preview | All three | All three |
| Cover preview: full-quality image, unsaved replacement, close paths | M4A | All three |
| Paste of an image file copied in the file manager | FLAC | All three |
| Undo/redo and toolbar/context-menu revert | MP3 | All three |
| Filename conflict rejection and correction | M4A | All three |
| Filename swaps | M4A | All three |
| A missing source beside a healthy peer | FLAC | All three |
| Dangling destinations beside a healthy peer | MP3 | All three |
| Formatter rename and open-editor path synchronization | FLAC | All three |
| Unsaved close | M4A | All three |
| Save and Quit with unfinished cell input | FLAC | All three |
| Quit from the Dock or another app, with and without unsaved edits (macOS) | MP3 | MP3 |
| Oversized paste and typed input | MP3 | All three |
| External metadata changes | M4A | All three |
| Batch editing, clipboard, and saved tags | FLAC | All three |
| Find/replace and sorting | M4A | All three |
| Row copy with its cover, pasted with text as one undo step, then saved | MP3 | MP3 |
| Tag layouts, the Custom layout, extended fields, and track-total preservation | All three | All three |
| Lyrics editor visibility at the grid's bottom and beside a pinned column, and the Custom layout dialog at 150% zoom | MP3 | MP3 |
| Explicit authoritative retries, including the save dialog layout | MP3 | All three |
| External artwork removal and replacement with explicit retries | All three | All three |
| Uncertain commit recovery restores swap identities | FLAC | All three |

MP3-only journeys cover uncertain ordinary-rename and formatter recovery with a
retained editing session. The M4A matrix uses AAC; a separate ALAC journey checks
import, edit, save, and reopen.

Separate journeys cover mixed-format folders, duplicate/reimport identity,
corrupt-journal startup, deferred opens, recovery UI, invalid-input correction,
responsive controls, drag selection, and zoom. Save-failure and authoritative retry
journeys live in `e2e/save-failures.e2e.js`, recovery journeys in
`e2e/recovery.e2e.js`, and oversized-input protection in
`e2e/resource-limits.e2e.js`. Shared cell-edit, event, and save-dialog helpers live
in `e2e/journey-helpers.js`. Save journeys check both metadata
and audio identity, plus stable Save and Settings geometry across clean, disabled,
unsaved, and saved states. Recovery journeys verify original bytes and retained edits
before another save.

The column pinning journey sets the minimum 960-point window width at 130% zoom and runs the Apple
Music layout in both themes and the Spotify layout in the light theme. It checks that
nothing is pinned by default and that Title scrolls with the grid. It dispatches a
`contextmenu` event on the Title header, chooses **Pin column**, and checks with
`elementFromPoint` that a Title cell and the Title header stay topmost at the left edge
with an opaque background, the stronger divider, and the pin glyph. Pinning must not
move the header's label or sort chevron. ArrowLeft, then
ArrowRight and ArrowLeft through every column, must keep each target fully visible beside
Title. Pinning Filename unpins Title, moves the glyph, and keeps Filename at the right
edge while the grid is scrolled to the start, and the same arrow walk applies. The journey
also opens the menu with the ContextMenu key and Shift+F10 on a header's sort button,
checks that Escape returns focus to it, chooses **Unpin column**, and checks that the
default returns. Right-clicking another header opens nothing.

Zoom checks include both windows, both themes, minimum/default sizes, both tag
layouts, menu fallback, persistence failure, and supported percentage bounds.
At 80, 100, 120, and 150% in both main-window sizes they also run the toolbar fit
checks from `e2e/toolbar.e2e.js`: no clipped control, no partly collapsed label
tier, 16 pixels beside the selection group, a status bar that fits, and one
Find row.
Resize journeys wait for the exact native content dimensions before checking
layout or drop targets. A resize acknowledgement or rendered frame alone does not
prove that the asynchronous native resize has finished.

The cover journeys open the preview from the context menu and from the keyboard,
check that its image is the track's embedded artwork at full size rather than the grid
thumbnail, and check focus on open (the cover card), the Tab order through the close,
Replace, and Save cover art buttons, and focus after each of the close button, Escape, and a
backdrop click. An unsaved replacement previews as the replacement, and Save writes the
same bytes. The native Save dialog cannot be driven by WebDriver, so
`set_e2e_cover_export_path` answers it. A directory makes `extract_cover_art` write
`cover.<extension>` there, the dialog's default name. `null` behaves as a cancelled
dialog. The journeys check that the exported file has the embedded artwork's bytes and
extension, that a cancelled export and an unwritable destination write nothing and report
accordingly, and that the audio file is byte-identical afterward. The WebDriver plugin
sends only synthetic key events, drops the Shift flag of special keys, and has no
`pointerdown`, so the journeys dispatch the Shift+F10 keydown and the backdrop
`pointerdown` themselves and click the focused menu item in place of a native Enter.
Cancellation is checked by absence after a short wait, because the frontend exposes no
completion signal for a cancelled export; the direct command call checks its `null` result.

Artwork-drop checks include row edges, resizing, delayed normalization, Unicode
names, mixed drops, blocked edits, and non-default zoom. The macOS-only 125% case
is a test bypass of the product's ten-point zoom presets.

Screenshots normally live in the temporary fixture and are cleaned up. To retain
screenshots for visual review, set `VAUTA_E2E_SCREENSHOT_DIR` to an explicit local
directory. The caller owns that directory and its cleanup. Keep screenshots and
one-off audit evidence out of Git.
The `[Window chrome]` journey checks actual AppKit control bounds and visibility,
toolbar fit at minimum/default widths and 80/100/150% zoom, and repeated native
fullscreen entry/exit, and that the controls stay aligned when the unsaved-changes
marker toggles. It does not check the hover glyphs, which need a real pointer.
Toolbar and recovery double clicks check native maximization, while the startup
recovery journey checks control
clearance at minimum size and 150% zoom. With a screenshot directory set, adding
`VAUTA_E2E_NATIVE_SCREENSHOTS=1` also captures that journey's complete native
window through macOS `screencapture`; this requires screen-recording access.

## Release verification and remaining boundaries

Desktop tests have been verified on the maintainer's macOS environment, and the
unfiltered suite has passed on Ubuntu 24.04 (WebKitGTK 2.52) under Xvfb with Openbox.
On GNOME's window manager under Wayland, every journey passed except the eight noted above.
The installed `.deb` has opened, edited, saved, and reopened all three formats on Ubuntu
22.04 and 24.04 under the same virtual display. Those Linux runs do not cover a real
desktop session, HiDPI scaling, or installing the `.rpm` on Fedora. Windows is tested only
on GitHub's hosted machines: the full suite on Windows Server 2025, and the release installer
there and on Windows 11 on ARM. Signing out of Windows is not tested. The tests do not certify Intel Macs or older
macOS versions. Synthetic browser
drops verify routing and file results, but actual Finder drags still need a native
check. Synthetic keyboard events do not prove physical key delivery, native
fullscreen behavior, or accessibility with assistive technology.

Before distributing on a supported target, manually verify:

- installation, launch after download, upgrade, and uninstall;
- OS opening of MP3, M4A, and FLAC files, including forwarding to an existing app;
- real file/folder dialogs, Finder artwork drops, and clipboard operations;
- native close/Quit, logout or restart with and without unsaved edits, physical
  shortcuts, fullscreen, and the unsaved-change dot;
- VoiceOver, keyboard focus, and controls at minimum size and maximum zoom; and
- application identity, icons, and file associations.

The macOS release command verifies the ad hoc identity, architecture, version,
licenses, private build paths, identifying PNG metadata, and absence of known
test-only commands. It omits extended attributes from the ZIP. These checks do not
establish notarization, Gatekeeper acceptance, or older-OS compatibility.
The Windows release command unpacks the installer, applies the same path, metadata, and
command checks, and rejects an app that needs the separate Visual C++ runtime. Hosted
machines already have that runtime, so opening the app there does not show the problem.
`test/version-sync.test.js` checks the versions in all three manifests and both
lockfiles. Validate hosted workflow logs and artifacts separately; local passes
do not establish hosted runner behavior.

[Release preparation](docs/RELEASING.md) records dependency advisories and notice
scope. [Project assets](docs/ASSETS.md) records artwork and fixture provenance.

Vauta has been through security and accessibility reviews during development, but only
by the project itself. They led to limits on what a malformed file can make it read,
narrower system permissions for the interface, WCAG AA contrast for small text, and a
track grid and menus that work from the keyboard. No outside reviewer has checked its
security, and the whole app has not been tested with a screen reader.

The architecture records the aggregate memory and parser budgets and their scope; a
passing test suite does not remove those limits.
