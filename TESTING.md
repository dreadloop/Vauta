# Testing Vauta

Tests prioritize behavior that could lose edits, corrupt metadata, alter audio, or
make the desktop lifecycle unsafe.

## Commands

The standard local quality gate is:

```sh
npm run check
```

It runs:

```sh
npm run format:rust
npm run check:frontend:syntax
npm run test:frontend
npm run test:rust
npm run lint:rust
```

Other commands:

```sh
# JavaScript tests with Node's coverage report
npm run test:frontend:coverage

# Diagnostic large-session measurements (not a pass/fail gate)
npm run benchmark:performance

# Build and drive the real desktop app
npm run test:e2e
```

`npm test` and `npm run test:all` both run the JavaScript and Rust test suites.
The desktop suite is deliberately separate because it builds a test-only binary
and launches the native application.

No test should read or write a personal music library.

## Test layers

### Pure frontend behavior

`test/track-state.test.js` executes `track-state.js` without a DOM or Tauri. It
covers:

- stable track identity and indexes after reorder/removal;
- selection bounds, drag deltas, and virtual row ranges;
- filename extension preservation;
- tag-layout policy, Track # validation, and dynamic Apple Music columns;
- scheme-field insertion and open-track path/baseline synchronization after an
  external rename;
- case-sensitive and case-insensitive literal find and replace across the
  maximum-sized virtualized session;
- scalar, horizontal, and multi-row paste;
- selective revert against imported and latest-save baselines;
- targeted cell invalidation;
- dirty-state derivation through save, partial failure, undo, and redo;
- artwork identity and temporary-path reachability;
- theme resolution with legacy-key fallback and dark-mode computation; and
- formatter display logic (scheme example rendering, status labels, filter predicates, counts).

New deterministic state transitions should generally start here.

### Frontend integration contracts

The remaining files in `test/` use Node's test runner to protect integration
decisions that are difficult to execute outside a webview. They cover artwork IPC
and ownership, clipboard restrictions, close-during-save behavior, cover preview,
stable edit targets, asset packaging, bounded imports and thumbnails, scan errors,
native clipboard/file associations, guarded removal, background saves,
single-instance ordering, startup paint, theme initialization, Automatic Filename
Formatter packaging/menu/lifecycle contracts, the shared visual-system and
responsive-toolbar structure, hidden-window UI scheduling, and test-only WebDriver isolation.

Some are source/configuration assertions. They protect architecture, not complete
user behavior. Prefer an executable state or desktop test when practical; use a
source assertion only when the source structure itself is the contract.

`document-edited.test.js` executes native-indicator IPC scheduling, including
coalesced transitions, deduplication, failures, and platform exclusion. On macOS,
the history/revert, filename-conflict, and missing-source desktop journeys read
the actual `NSWindow.isDocumentEdited` property through an E2E-only command to
verify clean/dirty transitions and failed/partial saves. The visible traffic-light
appearance still needs native visual inspection.

`zoom.test.js` executes platform shortcut routing, monotonic event/IPC
reconciliation, bounded serialized requests, unsupported Settings selections,
failed changes, native error events, partial listener/read failure cleanup, macOS
shortcut fallback after menu failure, and zoom-aware native drop conversion. macOS browser-target
regressions prove native coordinate conversion is bypassed at 80%, 100%, and 150%.
Rust zoom tests cover supported values, limits/reset, bounded preference reads,
atomic roundtrips, failed writes preserving the last file, and snapshot-lock
availability during native application and persistence.
The `[Zoom]` desktop journeys cover Settings, actual AppKit menu equivalents and
bounds, localized and missing default View menus, native-only title divergence,
nonfatal menu installation failure, active-input preservation,
simultaneous native steps, both-window
synchronization, formatter reopening, persistence failure/retry, and app restart
with the same isolated preferences. Layout coverage holds native sizes fixed at
default/minimum sizes for 80%, 100%, and 150%, both themes, and both tag layouts.
Screenshots use a `zoom-qa` directory inside the journey's operating-system temp
fixture and are cleaned up with it. For visual inspection, set
`VAUTA_E2E_SCREENSHOT_DIR` to an explicit directory; those screenshots are retained
and must be removed by the caller.
AppKit key equivalents are synthetic native events; WebDriver's ordinary keys
are DOM events and cannot establish physical menu shortcut delivery. Windows/Linux
shortcut tests also dispatch synthetic DOM keydown events: they verify routing,
editable-input handling, default prevention, and one action per event, but do not
establish that real Ctrl−/=/+/0 reaches WebView2 or WebKitGTK.

Artwork drag regressions execute browser drop-target capture, stable targets after
asynchronous normalization, pending-edit admission, and blocked-edit handling.
`artwork-drop.test.js` executes target movement, retained entry classification,
protected macOS hover, stale hints, cancellation, blocked edits, geometry changes,
lost native exits, DOM child transitions, coalesced scroll refreshes,
and virtualized cell refresh. Hover converts known native coordinates but never
invokes native IPC or joins the pending-edit queue. Regressions also assert that
native drops with unknown zoom cannot hit-test,
install artwork, or import paths. The desktop journey checks top/bottom row edges and
neighboring cells after resizing and at macOS page zooms of 80%, 100%, 125%, and 150%,
then saves only the intended row and asserts unchanged audio payloads.
The journey also compares drop styling with a selected dirty cell, verifies that
selection survives, and captures occupied/empty targets in both themes. Set
`VAUTA_E2E_SCREENSHOT_DIR` to retain those screenshots for visual review. By
default, screenshots live in the temporary fixture directory and its cleanup
removes them. The journey also verifies that an open modal blocks both the
preview and artwork replacement. Negative highlight checks wait for native hints.
Native sizes stay fixed during these zoom cases. Each case asserts actual engine zoom
from native window geometry. GTK and Windows synthetic positions use independently
measured view/physical scales rather than the frontend dataset or conversion helper. The macOS-only 125% case is an
intentional test-only bypass of the product's ten-point presets: browser target
capture must remain correct even with non-preset native zoom.
macOS synthetic tests seed native paths and dispatch DOM drop events; they do not
establish Finder drag-session capture. Real Finder drops must exercise that native
boundary separately. Additional desktop coverage checks Unicode filenames, mixed
image/audio drops, folder imports, and rejected filename mismatches. Rust tests use
isolated pasteboards and verify local URL bounds, canonical Unicode matching,
one-time consumption, rejection, expiry, and bounded snapshot retention. Objective-C
test classes verify that missing or incompatible hover hooks leave the release
reader installed; classification tests include dotfiles and an invalid URL after
a valid image.
Queue overflow coverage verifies that each discarded drop is rejected before a
later same-named file can be served.

Escape regressions execute selection clearing, drag callback cancellation, and
fullscreen-default prevention independently of selection eligibility. The drag
journey checks edit cancellation, Find dismissal, toolbar focus, and cleared
selection styling and accessibility state. WebDriver sends synthetic DOM keyboard
events; native fullscreen behavior requires real macOS Escape keypresses,
including the empty-selection case, and normal fullscreen controls.

### Rust behavior and filesystem safety

Rust unit tests exercise `src-tauri/src/lib.rs`, the adapter in
`src-tauri/src/audio_metadata.rs`, and `src-tauri/src/filename_formatter.rs`,
covering:

- launch path filtering and import queue/session bounds;
- deterministic scan failure retention;
- portable filename and path comparison;
- no-overwrite renames and legal filename swaps;
- artwork format, byte, dimension, resize, cache, and IPC constraints;
- tagless and malformed-tag behavior;
- Album Artist, Genre, and Track # import/write/clear behavior, including totals
  retained on number changes and removed on clear;
- preservation/replacement/removal of pictures and audio payloads;
- imported/saved source revisions rejecting external metadata changes before
  staging, explicit authoritative retries bound to their observed disk revision,
  repeated changes rejected without staging, missing baselines remaining ineligible,
  and private file permissions preserved by all three metadata writers;
- authoritative text and hidden/blank field writes, unchanged audio payloads,
  untouched artwork preservation, and explicit artwork replacement/removal;
- M4A AAC/ALAC metadata, `covr` artwork, track limits, unknown-item/chapter
  preservation, bounded preflight nesting, and byte-identical `mdat` payloads;
- FLAC Vorbis Comments, multi-value replacement, PICTURE artwork, track totals,
  metadata-block preservation, and byte-identical encoded audio frames;
- repeatable rollback after original restoration, legacy ambiguity preservation,
  missing-original rejection, registry swap/cycle updates, and per-track admission;
- the rename-only hard-link fast path, byte-preserving copy/symlink fallbacks,
  tag-version preservation, and behavior through the transaction and
  interrupted-rename recovery;
- per-track preparation and partial failures;
- transaction abort semantics;
- crash recovery before installation, during installation, and after commit;
- exact-path recovery of staging files left before a transaction journal exists;
- native session authorization for save targets and artwork sources;
- import panic containment and native exit deferral during file mutations;
- filename-scheme parsing/sanitization, missing fields and conflicts;
- shared linear conflict propagation and bounded formatter transaction errors; and
- byte-preserving swap-safe rename installation and interrupted-rename recovery.

Filesystem tests create unique temporary directories and isolated audio fixtures.
MP3 fixtures are generated in tests; checked-in M4A and FLAC fixtures are short
synthetic tones stored as hexadecimal text. Assert both the format-specific
metadata result and unchanged audio payload, and remove the directory at completion.

### Desktop end-to-end journeys

`npm run test:e2e` builds with the Cargo `e2e` feature, which replaces the
single-instance plugin with an embedded WebDriver server. Normal development and
production binaries never register that server. The test-only WebDriver plugin is
pinned exactly to 1.3.0 so clean builds cannot resolve the incompatible 1.2.0
macOS source. Update that pin only after a clean macOS E2E build and the complete
suite both pass.

The harness activates each native window through `force_activate_window` after
opening its WebDriver session, retrying until the Tauri IPC bridge is injected,
and waits until it owns focus. Journeys run sequentially, with cleanup completed
before the next app starts. WebKit suspends animation frames for
occluded windows, which would otherwise stall the scheduled renders and
selection-control updates that journeys assert on, so journeys must never assume
a minimum window visibility beyond this activation. The frontend mirrors that
contract by racing scheduled UI updates against a watchdog timeout so
animation-frame starvation in an occluded window can never indefinitely withhold
the state that journeys assert on. When a startup or cover-cell wait times out,
the journey appends a live DOM snapshot to the failure message so environmental
interference is distinguishable from product regressions. Because journeys
spawn real windows and change native focus, run the suite without interacting with
Vauta; an accidental quit surfaces as a connection refusal rather than an assertion error.

The runner creates isolated MP3/M4A/FLAC files in the operating system's temporary
directory and starts the real Tauri binary. Every journey also receives an isolated
transaction-data directory, so tests never inspect or modify a user's real recovery
records. E2E builds give the editor and formatter disposable, nonpersistent browser
storage, so journeys do not share `localStorage` or touch real saved preferences.
The runner checks that each new webview starts with an empty storage marker.
Frontend `localStorage` persistence across app launches is not covered by these
disposable webviews. Native zoom preference persistence is covered by restarting
with the same isolated application-data directory. Journey context exposes live
`app` and `browser` getters; `restart()` also returns the new `{app, browser}` pair,
so journeys can refresh any locally captured handles. `e2e-runner.test.js` executes
restart handle replacement, shutdown, and fixture screenshot cleanup with mocked
processes and WebDriver clients.
Startup coverage removes an exactly recorded pre-journal staging artifact.
A separate recovery journey launches with a corrupt isolated journal,
verifies that the recovery screen opens without importing the launch fixture,
retries while still blocked, removes the test fault, and proves that a successful
retry unlocks the editor and drains the queued fixture exactly once.
Format-bearing journeys use an
explicit matrix so a new workflow cannot quietly exercise only one writer:

An end-to-end-only bounded save delay makes the close-during-save journey
deterministic; that command is not compiled into production builds. Native file
mutations are single-flight, so the process-global one-shot delay can only be
consumed by the admitted save operation.

| Desktop workflow | MP3 | M4A | FLAC |
| --- | --- | --- | --- |
| Metadata edit, save/reopen, and byte-identical filename-only rename | Yes | Yes | Yes |
| Artwork replacement, revert/undo, save, and reopen | Yes | Yes | Yes |
| Undo/redo plus toolbar, keyboard, and context-menu revert | Yes | Yes | Yes |
| Occupied filename rejection and corrected save | Yes | Yes | Yes |
| Automatic Filename Formatter and open-editor path synchronization | Yes | Yes | Yes |
| Unsaved-close cancellation and discard | Yes | Yes | Yes |
| Three-track batch edit, clipboard, save, and reopen | Yes | Yes | Yes |
| Find/replace, sorting, undo/redo, save, and reopen | Yes | Yes | Yes |
| Spotify/Apple Music layout fields and track-total preservation | Yes | Yes | Yes |

Three presentation/input journeys run once because they do not cross a metadata
or filesystem format boundary: responsive toolbar behavior, drag-selection
alignment, and the mixed-folder import report. Additional format-matrix journeys cover Save/Quit with unfinished input, saving
after filename swaps, and missing-source partial success. A format-independent
removal/reimport/Undo/Redo journey protects canonical row uniqueness. Startup
checkpoint journeys verify restored-original preservation with both modern and
legacy records; UI journeys verify invalid-input retention and visible unsaved-quit
confirmation during in-session recovery.
`test/audit-regressions.test.js` executes controlled async-save scheduling and
submitted-baseline transitions, history reconciliation, and linear filename-width
measurement counts.

A separate mixed MP3/M4A/FLAC journey
proves partial preparation failure isolation followed by a successful three-format
commit. A narrow ALAC journey edits, saves, and reopens the independently encoded
ALAC fixture while verifying its `mdat`; the full M4A matrix uses AAC. The complete
suite runs the format matrix and the additional journeys described above.

The batch-editing journey copies through the toolbar and pastes through the cell
context menu using the native system clipboard. A separate artwork journey copies
one track's cover through the toolbar, pastes it onto another with the keyboard,
and verifies the normalized image after save and reopen. It also verifies that
context clearing follows a multi-cell selection and that context removal reports
the number of selected tracks before confirmation.
Artwork-drop waits distinguish a newly installed temporary cover from asynchronous
preview-state changes on the prior embedded cover, so lazy thumbnail completion
cannot satisfy the drop condition early.
macOS artwork uses the real DOM drop event target; native session snapshots supply
paths without converting coordinates. GTK uses view points and Windows uses
physical pixels. Frontend regressions check platform scaling and ensure images
outside artwork cannot enter audio import. macOS desktop tests exercise DOM drops
at multiple native page zooms and sizes.
BMP coverage verifies native normalization, save, and reopen.
External-change journeys run across MP3/M4A/FLAC, proving stale rows remain unsaved, healthy peers
commit, and reopening establishes a usable new baseline. Unix dangling-destination
journeys prove preflight preserves the link and lets healthy peers commit.
The macOS Finder-paste matrix places file URLs alongside a competing TIFF icon,
verifies the actual file's preview/save/reopen, and rejects multiple, missing, or
non-image file copies without losing existing artwork. A native test uses an
isolated named pasteboard to check Unicode URL decoding, local-only admission, and
bounds; it needs the macOS pasteboard service (a sandbox/headless session without
that service cannot run this test).
The undo/redo journey uses the toolbar controls and verifies their saved result.

Each save journey verifies tags and the audio payload. Processes and fixture
directories are cleaned up whether the journey passes or fails. If process
termination fails, the runner reports the cleanup error and preserves the fixture
directory rather than deleting files a possibly live app still uses.
Track-count timeouts retain the existing 15-second assertion while reporting the
actual count, status text, apparent import activity, and any available import-issue
summary so startup handoff failures can be distinguished from slow or failed imports.
Structural coverage also keeps startup listener installation ahead of the pending-path
drain and prevents import-state flushing from depending on a visible animation frame.

`VAUTA_E2E_FILTER="[FLAC]" npm run test:e2e` can select named journeys during
iteration; final verification always uses the unfiltered suite. An unmatched filter
fails, and successful runs print their completed journey count. Port allocation and
app-data setup run inside the fixture cleanup boundary.

App logs retain their last 65,536 characters. Spawn errors fail promptly, and
cleanup awaits graceful or forced process termination before deleting fixtures.
Journey and cleanup failures are both retained if cleanup also fails. Each success
prints its duration through verification, including startup; the final summary
reports total journey-run time, excluding the preceding Cargo build. Timings are
diagnostic, not pass/fail thresholds.

Audit regressions also exercise commit revocation before repeated recovery,
preparation cleanup and journal-owned staging cleanup after a simulated handoff
error, source fingerprint changes, metadata-reader panic containment with preserved
sequence indexes, oversized FLAC rejection without touching original
tags/audio, native/recovery byte limits, formatter failure-entry limits, Save/Revert
exclusion, formatter review/apply exclusion, sorted-import focus, bounded history,
and queued in-session recovery opens.

Keep this suite focused on complete, high-value workflows. Detailed edge cases
belong in the faster layers.

## Choosing a regression test

| Change | Minimum useful coverage |
| --- | --- |
| Pure edit/selection/dirty behavior | `track-state.test.js` |
| DOM/Tauri wiring or configuration contract | Focused `test/*.test.js` |
| Format-specific metadata, filesystem, filename, artwork limits, transaction/recovery | Rust test |
| Complete user/native workflow | End-to-end journey plus focused lower-layer test |
| Bug fix | Smallest test that fails for the original reason |

See [Safety invariants](docs/SAFETY_INVARIANTS.md) for flow-specific checklists.

## Regression workflow

1. Add the smallest test that reproduces the issue.
2. Confirm it fails for the expected reason.
3. Implement the change.
4. Run the focused test.
5. Run `npm run check`.
6. Run `npm run test:e2e` when the affected behavior crosses the native UI/filesystem
   boundary.

Wait for explicit states or events; do not add arbitrary delays when a deterministic
signal is available. Never share fixture paths or mutable state between tests.

## Coverage boundaries

`npm run test:frontend:coverage` reports only modules imported by Node tests. That
principally means `track-state.js`; it does not imply equivalent execution of
`main.js`, browser behavior, Rust, or native integration.

Coverage is diagnostic, not a target. Assert high-risk outcomes even when they add
few covered lines. Executing a line without checking its effect is not protection.

`npm run benchmark:performance` exercises bulk removal, Select All, Find membership,
and sorted incremental merging at the 50,000-track session limit. Its timings and
heap deltas are intentionally informational because they vary by machine. Preserve
deterministic state tests for these paths instead of adding timing thresholds to
`npm run check`.

## Manual release checks

Automated coverage does not fully prove installers, native file dialogs, OS
clipboard behavior, or file associations on every platform. Before a public
release, check on each supported target:

- install, launch, upgrade, and uninstall behavior;
- opening an MP3, M4A, and FLAC through the operating system and forwarding to an existing
  instance;
- file/folder and artwork dialogs;
- text and image clipboard behavior;
- drag-and-drop;
- native close/Quit with dirty and saving states;
- physical Ctrl−/=/+/0 delivery on Windows/Linux (Cmd equivalents on macOS) in
  both windows, including focused editable inputs; verify one ten-point step,
  bounds, reset, and preservation of the active edit; and
- the produced application's identity, icons, and file association.

Follow-up regressions exercise actual asynchronous formatter review/apply handlers,
Replace confirmation admission, cached history accounting through rename and replay,
and native import rejection followed by deferred-open retry. Rust tests cover live
rollback decisions, repeated recovery, missing live journals, and entry limits
during deserialization. Desktop journeys inject a visible commit marker followed
by commit-persistence and revocation errors, retry through the recovery UI, then
save retained edits again. These cover ordinary renames, MP3/M4A/FLAC swaps, and
formatter recovery, checking original bytes and audio identity. The panic helper
test does not inject a panic through the complete import pipeline; the handoff
cleanup test does not cause an actual filesystem flush failure.

Desktop E2E has only been verified on macOS and is not cross-platform release
certification.
Windows/Linux execution, production installer builds, file associations on those
platforms, accessibility review, Rust dependency advisories, and a full license audit
have not been performed. Do not present macOS E2E passes or source-level platform
fixes as evidence that those checks passed.

Audit boundary regressions additionally execute zero-track-number byte-preserving
renames in all three formats, FIFO and non-Unicode admission rejection, durable
write failure deletion flushing, bounded escaped JSON serialization, panic
containment with retained preparation authority, direct FLAC staging, and a
50,000-entry conflict chain with counted filesystem probes. Frontend regressions
execute empty-filename rejection, stable sort anchors, non-navigating Find
refresh, overlapping-dialog focus return, and invalid-edit viewport correction.
Desktop coverage opens Quit before runtime recovery and scrolls an invalid edit
in a 100-track grid before correcting it. The invalid-input journey also rejects
a layout switch without discarding its input. Network filesystem stalls remain outside
these tests; panic containment is tested at the worker helper boundary.

Follow-up regressions verify that a dangling destination symlink survives the
native no-overwrite rename primitive and is rejected during formatter preflight;
cleanup rejects oversized requests before deletion and drains bounded frontend
batches; folder walks expose file, directory, and dangling symlinks without
following them; picker conversion reports non-Unicode selections; and missing
parsed FLAC comments preserve a raw comment block. The mixed-folder desktop
journey reports both regular and dangling symlink skips on Unix.

### Authoritative save retries

`test/authoritative-save.test.js` exercises stable-ID retry selection, retained
unselected failures without submission indices, lowercase retry tokens, installed
artwork baselines, stale full-cover responses, and visible modal focus targets.
`test/audit-regressions.test.js` executes the actual save orchestration with pending
edits, partial retries, invalidated retry contexts, aborted retries, close admission,
and removal feedback. A shared source-section helper rejects missing or ambiguous
function boundaries in these isolated orchestration tests. The `[Authoritative]`
desktop journeys cover per-file and bulk choices, a second external write, healthy
peers and unrelated failures, external artwork removal and replacement preview
reloads in all formats, keyboard navigation with zero, one, and multiple eligible
failures, Save and close, dismissal followed by Continue editing, and Save and
remove feedback. An uncertain-commit journey verifies rollback to the external version
and rejection against the unchanged editor baseline after recovery. The ordinary
external-change rejection/reopen journey remains separate.
The MP3 retry journey captures the dialog with long messages at the minimum window
size and 150% zoom in both themes under `/tmp/vauta-authoritative-save-ui` on macOS.
