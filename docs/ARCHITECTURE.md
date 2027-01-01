# Architecture

This document describes the implementation in the current repository. The code is
the final authority when this document and behavior disagree.

## System shape

```text
index.html + styles.css       formatter.html + formatter.css
          |
       main.js  <---->  track-state.js  <---->  formatter.js
          |
      Tauri IPC and events
          |
 src-tauri/src/lib.rs
          |
 dialogs | filesystem | MP3/M4A/FLAC metadata | image codecs | clipboard | native lifecycle
```

There is no frontend build step or framework. Tauri packages the files listed in
`src-tauri/tauri.conf.json` directly. `theme-init.js` runs before the stylesheet to
apply the saved theme, then reveals the native window in the task after document
load so the themed compositor frame is ready before startup becomes visible.
The editor body stays out of layout until startup selects its mode. This avoids
retained inherited visibility in older WebKit. Normal grid resize handling updates
its measurements when startup finishes. Recovery separately removes the editor
from layout.
`src-tauri/src/main.rs` only calls the library's `run()` entry point.

The editor and formatter remain separate documents. Both load `tokens.css` first for
the named light/dark color vocabulary, radii, and shadows. Their stylesheets also share
native typography, focus treatment, control geometry, and surface hierarchy. The
editor shell uses intrinsic grid rows for the toolbar, optional Find surface, workspace, and status bar so visible
controls do not depend on duplicated height calculations.

## Source map

| Path | Responsibility |
| --- | --- |
| `index.html` | Accessible application shell, grid, menus, and dialogs |
| `tokens.css` | Light and dark design tokens shared by both windows; loads after `theme-init.js` and before each window stylesheet |
| `styles.css` | Main-window visual system, window-only tokens, and virtualized grid layout |
| `formatter.html` / `formatter.css` | Accessible Automatic Filename Formatter window and its independent responsive layout |
| `zoom.js` | Shared native zoom event reconciliation, bounded shortcut/Settings requests, and window refresh hooks |
| `window-chrome.js` | macOS toolbar inset, zoom compensation, and coalesced native fullscreen queries |
| `toolbar-fit.js` | Measured toolbar label collapse; see [Native lifecycle and security](#native-lifecycle-and-security) |
| `artwork-drop.js` | Bounded transient artwork destination preview, hover classification, scheduling, and cancellation, plus the drop wiring: native and macOS browser drop listeners, the 50,000-item drop bound, routing of image drops to artwork and other drops to import, and the drag-state hooks |
| `startup-open.js` | Startup recovery screen and its Retry recovery, Show recovery files, Copy details, and Quit actions, plus the bounded queue of paths opened by the operating system, drained only once recovery is clear |
| `cover-store.js` | Ownership of temporary cover files (which operations hold a path, delayed bounded cleanup, retry limits) and the bounded cover load queue with the embedded-cover load, preview load, original-cover preservation, and saved-cover restore built on it |
| `cover-preview.js` | The cover preview dialog: loading and showing one track's full-size cover, its caption, stepping, Replace and paste, Save cover art, and its own keys. It returns the hooks `main.js` needs to route drops, Undo, and rendering to an open preview |
| `menus.js` | `installMenuKeyboard` (Arrow, Home, End, Escape, and optional Tab handling shared by the Find, Tools, cell context, and column header menus) and `enabledMenuItems`, plus the Tools menu (open, close, focus return, outside-click close, and the Automatic Filename Formatter item), the cell context menu (positioning, focus return, outside-click, blur, and focus-out close, and routing a clicked item to `main.js`), the column header menu with its single Pin column or Unpin column item, and the drop-down menus (`installSelectMenu`) |
| `settings-panel.js` | The Settings panel (open, close, placement under the Settings button, focus return, Escape, and outside-click close), the theme radio group with its `vauta-theme` storage and system appearance listener, the tag layout control's change wiring, the Row size radio group, and the storage helpers for the `vauta-tag-layout`, `vauta-row-size`, and `vauta-pinned-column` settings |
| `custom-layout.js` | The Custom layout dialog: one checkbox per optional field, grouped by `customLayoutGroups`; each change applies the layout at once through `main.js` |
| `dialogs.js` | `installDialogDismissal`: Escape, and by default a backdrop press, dismiss the topmost dialog through the choice that changes nothing. The cover preview handles its own keys, because Space and the arrows act there too |
| `shortcuts.js` | The table of keyboard shortcut labels per platform and the shortcuts sheet's rendering. `main.js` takes its menu key hints (Find, the cell menu) from the same table, so the sheet and the menus cannot disagree; the keys themselves are still handled where each feature lives |
| `find-replace.js` | The Find bar, the Find menu, and Replace: the Find state (query, field, case, matches, current match and anchor), the folded search index, result text and control states, match navigation, Replace and next, Replace all, the oversized-replacement dialog, and their keyboard handling including the IME guards. Pure scans and plans stay in `track-state.js` |
| `src-tauri/src/zoom.rs` | Application zoom state, bounded native validation, atomic preference writes, and macOS View menu integration |
| `src-tauri/src/window_geometry.rs` | The editor window's remembered size, position, and maximized state: bounded reads, placement onto connected displays, delayed atomic writes, and the end-to-end frame commands |
| `src-tauri/src/window_chrome_macos.rs` | Native traffic-light alignment against the zoomed toolbar; leaves fullscreen controls to AppKit |
| `theme-init.js` | Pre-paint theme initialization and post-paint native window reveal (synchronous plain script before `styles.css`; mirrors canonical resolution in `track-state.js` without importing) |
| `main.js` | UI orchestration, Tauri integration, track session, rendering, selection, history, clipboard, imports, saves, and close flow; it connects `zoom.js`, `window-chrome.js`, `toolbar-fit.js`, `artwork-drop.js`, `startup-open.js`, `cover-store.js`, `cover-preview.js`, `menus.js`, `settings-panel.js`, `dialogs.js`, `find-replace.js`, and `shortcuts.js` to the editor; it also keeps the code that applies a tag layout and the cell highlight classes applied while rows render |
| `formatter.js` | Formatter file membership, filename pattern insertion, virtualized preview/results, and serialized discovery/planning/apply orchestration |
| `track-state.js` | Pure/testable editing, filename, selection, virtualization, dirty-state, artwork-reference, theme-resolution (including legacy-key fallback), and formatter display logic |
| `src-tauri/src/lib.rs` | `run()` and plugin, menu, and state wiring, the module declarations, the window, text clipboard, and clipboard change-count commands, the end-to-end window and commit-failure commands, helpers that several modules share (`validate_request_strings`, `validate_track_text`, `contain_mutation_panic`, `bounded_recovery_message`, `transaction_data_dir`), and tests of startup wiring and import reservations |
| `src-tauri/src/tag_fields.rs` | The editable tag field registry (`TagField`, IPC keys, labels, kinds), `TagValues` and its flat serde form, and the shared value rules (`canonical_value`, `requested_number`, `is_valid_date`, `split_values`); a test holds `tagFieldDefinitions` in `track-state.js` to the same list |
| `src-tauri/src/save_transaction.rs` | The save protocol: request and result types, `admit_save_tracks`, `SaveSourceFingerprint`, the preparation manifest, `prepare_save_at`, `save_tracks_blocking`, the journal record types, rollback, committed cleanup, the save half of startup recovery (`recover_save_transactions_with_decisions` and `recover_save_preparations`), the `save_tracks` command (registered in `lib.rs` as `save_transaction::save_tracks`), and the end-to-end save delay. Imports and the parsed-tag cache read `SaveSourceFingerprint` from it, and its tests cover preparation in every format, source revisions, journals, rollback, cleanup, and recovery |
| `src-tauri/src/journal.rs` | Journal mechanics shared by the save and rename transactions: durable record files, phase markers, the recovery scan, and their ordering rules |
| `src-tauri/src/fs_durable.rs` | Durable filesystem primitives used by saves, renames, and the audio writers: unique `.vauta-*` transaction names, directory sync, no-overwrite rename and its fallback, file manager attributes, and idempotent file removal. It also reads and atomically replaces the small preference files for zoom and window geometry |
| `src-tauri/src/filename_rules.rs` | Filename rules shared by saves and the formatter: portable path identity keys, filename problem reasons, extension preservation, destination inspection, and the destination conflict queue |
| `src-tauri/src/artwork.rs` | Artwork limits and decoding, JPEG normalization, the per-session temporary cover folder and its cleanup, grid thumbnails and their cache, clipboard images, cover export, and the artwork-only IPC commands (registered in `lib.rs` as `artwork::<name>`). Saves call its file reader and session-folder check; the save protocol itself is in `save_transaction.rs` |
| `src-tauri/src/import.rs` | The FIFO import queue and its coordinator, folder and file scanning, the parallel tag-read workers (`track_info`), progress events, and the file and folder pickers (registered in `lib.rs` as `import::<name>`). Imports reach `is_ignored_discovered_entry` and `MAX_IMPORTED_TRACKS` in `lib.rs`, `SaveSourceFingerprint` in `save_transaction.rs`, and the session file registry in `session.rs`; `FileMutationCoordinator::enqueue_import` stays in `session.rs` so it can hold the mutation lifecycle lock while it enqueues |
| `src-tauri/src/session.rs` | The session file registry (`SessionFileRegistry`, `validate_audio_source`, and the post-commit path replacement), the file-mutation coordinator (`FileMutationCoordinator`, `FileMutationGuard`, and the deferred exit request), exit approval (`ExitApproval` and `quit_application`), and the OS-open path queue (`OpenPathState`, `launch_open_paths`, `forward_open_paths`, and `take_pending_open_paths`); commands are registered in `lib.rs` as `session::<name>`. Saves, the formatter, imports, and artwork commands call the registry and coordinator. `StartupRecoveryState::ensure_ready` lives in `recovery.rs`, and `run()` keeps the single-instance and open-file hooks that call `forward_open_paths` |
| `src-tauri/src/recovery.rs` | `StartupRecoveryState` (recovery folder, status, `ensure_ready`, and the live-session rollback decisions held by `RuntimeRollbackGuard`), `recover_startup_transactions`, which attempts the save, save-preparation, and filename-rename recoveries and records a bounded status, `block_on_unresolved_transactions`, and the recovery commands (registered in `lib.rs` as `recovery::<name>`). The save protocol's own recovery (`recover_save_transactions_with_decisions`, `recover_save_preparations`, rollback, and committed cleanup) is in `save_transaction.rs`; `bounded_recovery_message` and `transaction_data_dir` stay in `lib.rs`; the filename rename recovery stays in `filename_formatter.rs`; `run()` runs startup recovery first |
| `src-tauri/src/tag_cache.rs` | Parsed-tag cache for preview and extraction reads: fingerprint-validated entries, LRU eviction, retained-byte budget, and the save-time invalidation guard. The byte limit and accounting are in `retained_bytes.rs` |
| `src-tauri/src/retained_bytes.rs` | How much memory parsed metadata holds, and `MAX_PARSED_TAG_CACHE_BYTES`, the one limit that the metadata readers, `id3_limits.rs`, and the parsed-tag cache share |
| `src-tauri/src/audio_metadata.rs` | Format detection plus separate ID3, iTunes-style M4A, and Vorbis Comment/FLAC adapters |
| `src-tauri/src/id3_limits.rs` | Bounded ID3 snapshot reads and cumulative decoded-frame validation, including nested chapters; also restores same-type pictures and timed lyrics the ID3 parser drops |
| `src-tauri/src/file_drop_macos.rs` | Main-window native drag-session path capture and browser-drop admission |
| `src-tauri/src/quit_macos.rs` | Quits that macOS delivers itself (Dock, Apple Events, logout, restart, shutdown): the added `applicationShouldTerminate:` and its one reply per request |
| `src-tauri/src/quit_windows.rs` / `src-tauri/src/quit_linux.rs` | Holding the end of a Windows or Linux session while edits are unsaved |
| `src-tauri/src/clipboard_artwork_macos.rs` | Bounded macOS clipboard file references before bitmap fallback, and the pasteboard change count |
| `src-tauri/src/clipboard_linux.rs` | Clipboard text through GTK, the copy ID that stands in for a change count, and copied files on Linux |
| `src-tauri/src/clipboard_windows.rs` | The clipboard sequence number and copied files on Windows |
| `src-tauri/src/browser_keys_windows.rs` | Turning off WebView2's own shortcuts, such as F5 and Ctrl+P |
| `src-tauri/src/test_support.rs` | Test-only fixture builders that more than one module's tests share: a disposable directory, MP3 payloads with and without tags, and a JPEG encoder |
| `src-tauri/src/filename_formatter.rs` | Bounded source discovery, filename pattern parsing, metadata reads, filename planning, recoverable rename transaction (rollback and cleanup; journal mechanics are in `journal.rs`), and recovery tests |
| `src-tauri/tauri.conf.json` | Window, packaged frontend assets, CSP, asset scope, icons, and bundle settings |
| `src-tauri/tauri.{windows,linux}.conf.json` | Windows/Linux icon selection, package details, and license notices, and the Linux file associations |
| `src-tauri/windows/installer.nsh` | The Windows installer's Open with entries for MP3, M4A, and FLAC files |
| `src-tauri/tauri.adhoc.conf.json` | Explicit ad hoc signing for the macOS release command |
| `scripts/release-macos.mjs` | Apple Silicon production packaging, bundle checks, ZIP, and checksums |
| `scripts/release-linux.mjs` | x86-64 `.deb` and `.rpm` packaging, package checks, and checksums |
| `scripts/release-windows.mjs` / `scripts/test-windows-installer.ps1` | x86-64 Windows installer packaging, content checks, and checksum, and the install, open, and uninstall test |
| `scripts/publication-privacy.mjs` | Release byte checks for private build paths and identifying PNG metadata |
| `src-tauri/icons/signal-label.svg` / `scripts/generate-icons.mjs` | Editable app mark and regeneration of desktop/frontend icon files through the existing Tauri CLI |
| `about.toml` / `scripts/licenses.hbs` | Dependency license selection and notice generation for each platform's download |
| `.github/workflows/` | Standard quality checks, a manual Windows build and test, gated draft macOS releases, and Linux packages and a Windows installer for published releases |
| `.github/dependabot.yml` | Monthly dependency and Actions update proposals |
| `src-tauri/capabilities/default.json` | Explicit narrow frontend permissions for both webviews |
| `src-tauri/capabilities-e2e/e2e.json` | Test-only webview permissions, loaded only for `e2e` builds |
| `test/` | Fast JavaScript behavior and structural regression tests |
| `e2e/` | Isolated real-desktop journeys and audio fixture tooling |
| `e2e/artwork-source/` / `scripts/generate-test-artwork.mjs` | Dedicated test artwork and regeneration of PNGs and embedded FLAC pictures without changing audio |

## Frontend state model

`main.js` owns one in-memory session. A track receives a stable numeric `id` and
`originalIndex` when imported. Selection and active edits refer to the stable ID,
not the current row, because sorting and incremental import can reorder rows.
`tracksById` and `rowsByTrackId` are rebuilt when structure changes.

Cell selection is stored as one preset-sized field mask per selected stable track ID,
with a cached selected-cell count. This keeps Select All proportional to the track
count instead of allocating one identity string per cell while preserving selection
across sorting and incremental imports. Removal history uses linear ID filtering and
ordered restoration rather than nested membership scans or repeated array splices.
Imports and history restoration compare canonical file identities. Undo skips a
removed snapshot when that source is already open, preserves the live row and its
edits, and reports the skipped count; redo removes only actually restored rows.
Committed filename mappings also update snapshots retained in removal history.
Undo and redo together are capped at 50 actions and a conservative 64 MiB
estimate of owned strings, objects, and Set/Map entries. Replace admission uses
the same estimator. Measurements are cached per action; removal snapshot renames
and restoration-ID changes invalidate that action. Recording, replaying, and
renaming history enforce both limits. Recording discards redo; eviction removes
oldest undo steps first, then farthest redo steps without leaving gaps. An
individually oversized action is not retained. Artwork from every evicted action goes through the normal reachability
cleanup. Sorting and sorted imports remap keyboard focus and the selection anchor by track ID
and invalidate cached row rectangles.

`#grid-wrap` is the grid's only tab stop; cells use `tabindex="-1"`. With nothing
selected, the first Arrow key or Enter selects the first visible cell, and Home,
End, and the Page keys keep the webview's own scrolling. `cellForMoveKey`
maps Arrow, Home, and End, with or without Cmd/Ctrl, and plain Page Up and Page
Down to the target cell; Shift extends the range there. These moves and Tab scroll the grid vertically with
`revealRow` and sideways with `pinnedRevealScrollLeft` in `track-state.js`, which
wraps `horizontalRevealScrollLeft`. Starting an edit reveals the cell's column the
same way. Mouse clicks that only select do not scroll sideways. Tab at the last cell and Shift+Tab at the first
cell leave the grid. The ContextMenu key and Shift+F10 open the cell context menu
at the active cell. The Find menu (in `find-replace.js`), Tools menu, and cell context menu share
`installMenuKeyboard` from `menus.js`, which handles Arrow, Home, End, and Escape.
The column header menu in `menus.js` (`installColumnContextMenu`) shares it too.

The main editor reserves Escape for editing cancellation, surface dismissal,
toolbar focus release, and selection clearing. A document handler runs only after
existing handlers have had the opportunity to consume the event. It clears
selection, and when a toolbar button has focus the same press blurs that button.
A separate window handler prevents the default fullscreen-exit behavior even when
selection clearing is ineligible. Explicit user selection clearing cancels scheduled drag work before
resetting selection state and controls.

The supported editable fields are `coverPath`, the 26 tag fields of
`TagField::ALL` (see [Tag fields](#tag-fields)), and `filename`, in the grid order of
`tagFieldDefinitions`. The global Spotify preset exposes the original five-field
order and Apple Music exposes eight. Custom always shows Art, Title, and Filename,
plus the fields stored under `vauta-custom-layout`, in `tagFieldDefinitions` order;
`fieldsForTagLayout` builds every layout. Until the dialog first changes a
column that key is absent, and Custom shows the Apple Music fields. Settings shows
the dialog's Edit… row only while Custom is active. The active order is also the selection/clipboard coordinate system, and
cell selection and Find keep one bit per column, so the field list is limited to
31 columns. A layout switch rebuilds that view while complete values, saved
baselines, dirty fields, and history remain attached to stable tracks.
Each track keeps:

- current values;
- an opaque `sourceRevision` fingerprint token from the verified import or latest
  successful save, retained across history replay and byte-preserving formatter renames;
- `savedValues`, the baseline that currently exists on disk;
- `dirtyFields` and derived `dirty`;
- `coverKey`, the identity used for dirty comparison;
- `coverChanged`, which tells Rust whether picture frames may be rewritten; and
- lazy preview state.

Undo and redo store patches or removed-track snapshots. Dirty state is always
recomputed against the latest `savedValues`; history does not preserve stale dirty
flags. This is essential after a partial save.

Selective revert groups the selected changed fields into at most one patch per
stable track ID and restores them from `savedValues`. It is recorded as one
undoable action. Saved cover art is re-extracted from the track on disk with the
bounded priority artwork queue, while its saved identity remains the dirty-state
comparison key; this avoids depending on an expired temporary path.

The table is virtualized at one uniform row height beneath a 28-pixel sticky
header: 32 pixels with 24-pixel covers for Compact, or 44 pixels with 36-pixel
covers for Comfortable. `rowSizes` in `track-state.js` holds the pairs that
virtual scrolling uses, and `styles.css` draws the same values as `--row-height`
and `--cover-size` under `html[data-row-size]`. The setting is stored under
`vauta-row-size` and applied before the first render; changing it keeps the top
visible row at the top and remounts the visible range. Only the visible range
plus overscan is mounted. The row-number column
widens with the track count so the largest row number is never cut off. A
selected range draws one outline with thin seams between its cells; `main.js`
marks each mounted cell's selected neighbours with classes from a
`MutationObserver` on the table body, because matching the cell above in CSS
needs `:has()`, which took about 200 milliseconds per re-render with a whole
library selected. Cell invalidation allows
small edits to patch mounted rows without rebuilding the table. Pending renders,
selection-toolbar refreshes, and drag-selection painting are coalesced onto
`requestAnimationFrame`, raced against a 100-millisecond watchdog timeout (a
zero-delay timeout while the page is hidden). WebKit can suspend animation
frames indefinitely for an occluded or backgrounded window, so the watchdog
guarantees coalesced updates always commit regardless of window visibility.
The viewport
height is cached from the grid's `ResizeObserver` and shared by the scroll path,
so a scroll event does not re-read layout metrics for every range calculation.
The same observer feeds a deterministic column layout: Artwork remains 45 pixels
(a 36-pixel slot with 4-pixel padding on each side and a 1-pixel column divider; the
cover inside it is 24 pixels in Compact rows and 36 in Comfortable rows),
the saved Row number and visible metadata widths remain explicit, and Filename
receives all residual viewport width down to a 110-pixel minimum. The table then
grows beyond the viewport instead of redistributing another column, producing
horizontal scrolling. Legacy saved Artwork and Filename widths are ignored because
those columns are derived rather than user-controlled. The maximum measured
filename width is cached across resize events and sorting. Appended tracks extend
the cached maximum by measuring only their own names. Removing tracks or changing
a filename invalidates the maximum so it can shrink on the next measurement.
Nothing is sticky sideways by default. The owner can pin Title or Filename, one at
a time, from the column header menu (right-click, or the Menu key or Shift+F10 on the
header's sort button). `main.js` keeps the choice in `pinnedColumn` and stores it
under `vauta-pinned-column` (`title`, `filename`, or absent; any other value is
ignored), shared by both tag layouts. The layout pass calls `pinPlacement` in
`track-state.js`, which returns the pinned column's side, natural offset, and width,
or null when the column is not in the layout or is wider than the grid minus 110
pixels. In that case the pin pauses: the setting and the header's pin glyph stay.
An active pin sets `pin-title` or `pin-filename` on the table. Title sticks with
`left: 0` once the row number and Art scroll away, and Filename, the last column,
sticks with `right: 0`, on both its header and cells. Column order and DOM order
do not change, so selection, TSV, keyboard, and Find order and saved widths are
unaffected. The `pin-covering` class (`pinCoversColumns`) strengthens the divider
on the pinned column's inner edge only while it covers other columns. Pinned cells
paint opaque backgrounds in every state, sit above scrolled cells, and sit below the
sticky header row, with the pinned header above the other headers. A pinned header
shows a pin glyph and a visually hidden ", pinned" in its sort button's name. The
glyph is positioned at the button's trailing edge, outside the label and chevron row,
so pinning never moves the label or the sort chevron.
`pinnedRevealScrollLeft` keeps the target column beside the pinned column when
arrow keys, Tab, Find, the context menu, or an edit scroll sideways. A stuck sticky
header reports its stuck `offsetLeft`, so the reveal uses the pinned column's natural
offset from the layout.
The session-wide unsaved-track count is derived from current values and cached
against a version counter that is bumped on every mutation, save success, and
import, so per-frame renders do not rescan the full session.
On macOS, the same count drives the main window's native document-edited dot.
Frontend updates are deduplicated and serialized, retaining only the latest
desired boolean during an in-flight command. Native `NSWindow` access runs on
the main thread; only the editor window may invoke this command. Other platforms
do not send updates. An IPC failure is logged and retried on the next control
refresh without changing editing or save state.

`find-replace.js` holds the Find state and runs the scans described here; the pure
matching and replacement planning stay in `track-state.js`. Find operates on the complete
in-memory track session rather than mounted DOM
rows. A literal query checks the active layout's searchable metadata and displayed filename stem
in grid order, with optional case-sensitive and single-field scopes. Matches
retain stable track IDs and field names, so sorting, incremental imports, edits,
undo/redo, and removals can reconcile the current result without replacing the
user's cell selection. Only mounted matching cells are decorated; navigation
resolves the current stable ID through `rowsByTrackId` before scrolling the
virtualized grid.
Mounted-cell membership is indexed as one searchable-field bitmask per matching
track; the ordered match array remains the navigation and replacement source.

Empty mode replaces the query scan with one pass over the active layout's
searchable fields, excluding Filename. A field matches when its value is missing
or trims to empty. The query text and case setting are kept but not used, the
query input and Match case are disabled, and the field menu disables Filename
because a track always has a displayed stem. Changing the field scope rescans;
the same match masks, navigation, and reveal path apply.

Find rescans only while its surface is open. Closed-state mutations set a dirty
flag and the full scan runs once when Find is opened again, so editing, sorting,
and incremental imports never pay for an invisible result. Folded search text is
cached per track and field in a search index that is invalidated on every
searchable field change, so repeated scans skip the NFKC + case-fold pass;
case-sensitive queries bypass the cache. The index is capped at 32 MiB
(`maxSearchIndexBytes`); see [Runtime limits](#runtime-limits).

Mutation-driven refreshes do not navigate automatically. If an edit makes the
current cell stop matching, its stable track ID and field remain as a detached
navigation anchor while no remaining match is marked current. The next or previous
command resumes after or before that anchor and only then scrolls to another
result. Query changes and explicit navigation center the current row within the
available grid height when the list is tall enough; normal editing continues to
use the minimum scroll needed to reveal a cell. Next and previous navigation,
including Replace and next, also scrolls sideways with `pinnedRevealScrollLeft` so the current match's column is
fully visible; typing a query and mutation-driven refreshes never scroll sideways.

Find and replace plans complete stable-ID patches in `track-state.js` before
mutating the session. It uses the same Unicode normalization as Find, replaces
every non-overlapping occurrence within each matched field, inserts replacement
text exactly as typed, and preserves filename extensions. Replace and next is one
patch followed by explicit navigation; Replace all is one patch and does not move
the viewport. Neither operation changes the user's cell selection, resorts the
grid, or saves files.

Empty mode uses `fillEmptyAction`, which plans the same stable-ID patch shape.
It rechecks every target against the current session before including it, skips
Filename, normalizes each value by its field's kind, and rejects a fill that would
leave a field empty, such as `0` in Track #. Fill and next is one patch followed
by navigation; Fill all is one patch without moving the viewport. Both share the
selection, dirty-state, undo, and confirmation rules above.

Hiding Replace or closing the Find surface clears the replacement input so stale
replacement text is never carried into a later operation.

Prepared replacement patches up to 32 MiB are retained as one undo action. A larger
patch is not applied until the user explicitly accepts a non-undoable operation;
that path clears both history stacks before applying the patch. This history
barrier prevents a later undo from acting on an older edit while leaving the
replacement in place.

`startup-open.js` owns the startup recovery screen and the queue of
operating-system open paths. `main.js` still owns the `startupRecoveryBlocked` flag
because many editor actions refuse to run while it is set. It gives the module a
reader and a writer for that flag, the filename-rename flag, `addPaths`, the status
functions, and a callback that settles an open cover art prompt and clears the close-prompt
state when recovery blocks the editor. The module registers the `open-paths`,
`open-paths-rejected`, and `recovery-required` listeners and awaits the
`track-load-progress` registration from `main.js` before it takes native launch
paths. `main.js` calls its `drainDeferredOpenPaths` after each import progress
flush and after a filename rename finishes.

`cover-store.js` owns the temporary cover files. `main.js` owns the session and
rendering and passes the module `invoke`, `status`, `invalidateCells`,
`scheduleVirtualRender`, and `getSession()`. `getSession()` returns the object with the
current `tracks`, `tracksById`, `undo`, and `redo`; the module reads it at each use
because `main.js` replaces the history arrays. The cover change confirmation
(`prepareCoverChange`), the 200-cover cap, `installCoverImage`, and the full preview
dialog stay in `main.js` because they drive modals, selection, and history. They call
the store's `registerActiveTempCoverPath`, `retainActiveTempCoverPath`,
`releaseActiveTempCoverPath`, `queueTempCoverCleanup`, and `preserveOriginalCovers`.

`menus.js` and `settings-panel.js` own the toolbar menus and the Settings panel. Each
exports an installer that receives `document`, `window`, the elements it controls, and
callbacks, and returns `open` and `close` (the cell context menu returns `show` and
`close`). `main.js` keeps the element references that other code reads, such as the
`hidden` checks in the Escape handler, and wires the menus together: the Tools menu
receives `closeFindMenu`, and the Settings panel receives `closeFindMenu`,
`closeToolsMenu`, and `applyTagLayout`. `showModal` calls the panel's `close`.
`applyTagLayout` stays in `main.js` because it rewrites the grid columns, selection,
sort, and Find state (through `find.dropUnsearchableField` and `find.rebuildFieldOptions`); the panel only forwards the chosen layout with `persist: true`.
Opening the cell context menu also stays in `main.js`. It commits an active edit, selects
the cell, and refreshes the item labels before calling `show`. The menu runs a clicked
item through `runAction` after it closes and returns focus to the grid, and `main.js`
dispatches the action. The Find menu lives with the Find bar in `find-replace.js` and uses
`installMenuKeyboard` from `menus.js`.

`installSelectMenu` draws the menu of each `<select>` in the page. A system menu cannot be
aligned with its field, and styling the real one with `appearance: base-select` needs
Safari 27 or Chromium 135, while Vauta supports macOS 11 and Linux's WebKitGTK. The
`<select>` stays the field: it keeps the value, options, and disabled state, and sends
`input` and `change`, so code that reads or sets it needs no special handling. The menu
reads the options each time it opens. `selectMenuPlacement` in `track-state.js` puts it
below the field, or above when only that side fits, and it scrolls when neither does.
While it is open, a window capture listener takes Escape before Settings and Find, and a
backdrop inside the field takes an outside press, so either closes only the menu. Focus
leaving the menu, window blur, a resize or zoom change, and scrolling Settings close it
too. VoiceOver's press action still opens the system menu, because WebKit handles it
without sending the page an event.

`find-replace.js` exports `installFindReplace`, which owns the Find state object and the
folded search index and returns `state`, `open`, `closeMenu`, `updateControls`,
`refreshResults`, `refreshHighlights`, `currentMatchId`, `markCellText`,
`rebuildFieldOptions`, `dropUnsearchableField`, and `invalidateSearchText`. `main.js` reads
`find.state` (`open`, `matchMasks`, `findHighlightsDirty`) while it renders cells and applies
the `find-match` and `find-current` classes in `updateTrackCell`, but never writes it.
`markCellText` wraps the matched text of a mounted cell in `<mark class="find-text">`, using
`findTextSpans` from `track-state.js`, the same ranges that Replace changes. It remembers
what each cell shows and rebuilds a cell only when its value, the query, or Match case
changes, so scrolling and repeated highlight passes do not touch unchanged cells.
`updateTrackCell` passes `rewritten` after it replaces a cell's text, because that drops
the marks. Cell `textContent` stays the displayed value either way. The module receives
`state`, the element references, and callbacks: `isBusy` (a save or revert is running, which
disables Replace), `searchableFields`, `forEachRenderedCell` (visits mounted cells for the
highlight pass), `targetForTrackId`, `centerRow`, `revealField`, `render`, `applyAction`,
`record`, `clearHistory`, `updateControls`, `status`, `statusError`, `showModal`,
`hideModal`, and `closeToolsMenu`. Selection, editing, and saving are not injected, so Find
cannot change them. `main.js` installs the module before the Tools menu, which keeps the
Find menu's document `pointerdown` listener ahead of the Tools menu's, and passes
`find.closeMenu` to the Tools menu and the Settings panel.

## Native command and event contract

JavaScript invokes these Rust commands:

| Command | Purpose |
| --- | --- |
| `load_tracks_incrementally` | Enqueue file/folder paths for scanning and tag reads |
| `load_track_cover_preview` | Lazily create/reuse a 128-pixel grid thumbnail |
| `load_track_cover` | Lazily extract original embedded artwork for full-quality operations |
| `select_music_paths` | On macOS, show one native picker that accepts supported audio files and folders |
| `select_directories` / `select_audio_files` | Show native open dialogs; async, so the picker never holds the main thread |
| `select_cover_art` | Pick, validate, normalize, and persist temporary artwork |
| `extract_cover_art` | Save the current full-quality artwork bytes through a native Save dialog |
| `save_temp_image_from_path` | Validate a dropped image path and normalize it |
| `read_macos_drop_paths` | Consume the actual native drag snapshot and verify its browser filenames |
| `copy_cover_art_to_clipboard` | Decode artwork and use Tauri's native clipboard |
| `write_text_to_clipboard` / `read_text_from_clipboard` | Provide explicit toolbar and context-menu text clipboard operations |
| `clipboard_change_count` | Return a number that changes with the clipboard's contents, or `null` when it cannot be read, so a paste can tell whether the clipboard still holds what Vauta last wrote |
| `paste_cover_art_from_clipboard` | Read a copied image file or native bitmap, validate it, and persist temporary artwork |
| `remove_temp_cover_images` | Delete only files owned by this process's cover directory |
| `take_pending_open_paths` | Atomically mark the frontend ready and drain OS-opened paths |
| `startup_recovery_status` | Return the bounded recovery state before the window is revealed |
| `retry_startup_recovery` | Serialize and retry both transaction recovery protocols |
| `show_startup_recovery_files` | Reveal Vauta's recovery directory in the platform file manager |
| `reveal_window` | Reveal the current Vauta window after its themed frame is ready |
| `get_zoom` / `set_zoom` / `step_zoom` | Read/select/step application-wide zoom; only main and formatter callers, 80–150% in ten-point steps |
| `set_document_edited` | Set the editor's native unsaved-change indicator: the close button's dot on macOS, a dot in the title elsewhere. Off macOS it also starts or stops holding the session open |
| `set_window_theme` | Give the Windows and Linux title bars the chosen theme, or the system's for `auto` |
| `save_tracks` | Run the blocking transactional save worker |
| `open_filename_formatter` | Focus or create the single Automatic Filename Formatter window |
| `close_filename_formatter` | Destroy that window after confirming no filename rename transaction is active |
| `collect_filename_sources` | Discover canonical audio files and failed scan rows with bounded traversal, returning pending entries and `limitReached` |
| `plan_filename_renames` | Read metadata for the explicit discovered file list, validate a filename pattern, and retain an opaque bounded rename plan |
| `apply_filename_rename_plan` | Revalidate and apply the retained plan through a recoverable rename transaction |
| `request_editor_paths` / `provide_editor_paths` | Hand the formatter a current snapshot of paths open in the editing grid |
| `quit_application` | Authorize one native exit after frontend confirmation |
| `decline_quit` | Tell macOS that the editor is staying open for now; a no-op when macOS is not waiting and on other platforms |

The `e2e` feature additionally exposes bounded test-only commands, including
`get_e2e_document_edited` for checking macOS `NSWindow.isDocumentEdited` or the title's dot. The
release helper rejects every command listed in its tested `e2eCommands` list.

Rust emits:

- `track-load-progress`: ordered track batches plus scan/load counters, completion,
  limit status, and categorized, bounded import issues;
- `track-save-progress`: `{jobId, phase, completed, total}`. In the `preparing` phase
  `completed` counts staging attempts, failures included, and nothing on disk has
  changed yet; in `installing` it counts replaced originals of the tracks that
  were prepared. Events are at least 100 ms apart while preparing;
- `artwork-drag-hint`: `{sessionId, phase, hasImageFile}` on the main window;
  phases are `enter`, `leave`, and `drop`, and the session ID rejects stale hints;
- `filename-rename-plan-progress`: completed/total tag reads for the active preview;
- `formatter-paths-request` / `editor-paths-response`: request-correlated transfer
  of files currently open in the grid;
- `filename-rename-started` / `filename-rename-finished`: serialize main-window
  file actions and update open tracks from committed old/new path mappings;
- `zoom-changed`: `{percent, revision, warning, nativeShortcuts}`; percentage and
  monotonically increasing revision are numbers, warning is a string or null, and
  nativeShortcuts is a boolean indicating macOS menu ownership of zoom keys;
- `zoom-error`: a string describing a failed native menu zoom action;
- `open-paths`: paths received by the already-running single instance;
- `open-paths-rejected`: the number of OS-open paths rejected by native queue limits;
- `settings-requested`: on macOS, the app menu's Settings… item (Cmd+,) toggles the
  editor's Settings panel; Rust focuses the main window first, so the shortcut also
  works from the formatter window;
- `exit-requested`: a native quit that must pass through the unsaved-change flow; and
- `recovery-required`: a retained uncommitted transaction blocks further native
  mutations and shows recovery while retaining the current editing session.

Payload structs use Serde `camelCase`. Job IDs prevent late events from one
operation affecting another.
Shared `errorDetails` and `errorPresentation` helpers in `track-state.js` bound
diagnostics to 16,384 characters and separate concise guidance from retained detail.
Long user-facing headlines end with an ellipsis at a word boundary. Numeric limit
details follow the first line of a diagnostic and remain available in Details.
The editor exposes status diagnostics through Show details and per-file diagnostics
through Details expanders. Formatter explanations and error statuses expose their
diagnostics through a keyboard-accessible details dialog; copied problem reports
keep the native reasons.
Import progress is coalesced into a microtask rather than an animation frame, so a
hidden or backgrounded native window still commits completed startup imports to
frontend state.

## Import pipeline

Import requests share one FIFO queue. The queue holds at most 32 waiting requests,
and the coordinator reserves at most 50,000 unique supported audio paths for the process.
Within a request:

1. A producer recursively walks folders and accepts `.mp3`, `.m4a`, and `.flac`
   case-insensitively. Recursive scans prune dot-prefixed entries, the files
   `Thumbs.db`, `ehthumbs.db`, and `desktop.ini`, and the directories `__MACOSX`
   and `@eaDir`, with ASCII case-insensitive name matching. An explicitly supplied
   path is still honored. Other regular files are counted as unsupported rather
   than silently discarded.
2. Duplicate candidates in that request are skipped and reported.
3. Between 1 and 8 tag-reading workers are used, based on available parallelism.
   Each worker receives the canonical path that registration resolved, so it
   does not resolve the path again.
4. Bounded channels and a bounded reorder window prevent unbounded work from
   accumulating.
5. Results are restored to deterministic scan order.
6. Rust emits at most every 100 ms or after a 512-track batch; JavaScript coalesces
   events again in a microtask.

An absent ID3 tag or FLAC Vorbis Comment block becomes empty editable metadata (an ID3v1-only MP3 is read and normalized into ID3v2 fields). FLAC metadata is read once: each block is bounded and validated, then parsed from those same bytes before the next block is read. Each parsed block also counts its in-memory size against the 128 MiB metadata limit, so a file of many empty blocks is refused. Any other ID3,
M4A, or FLAC metadata read error is
attached to the row, blocks saving it, and appears as a loaded-with-warning import
issue. Directory traversal continues after access errors. The final frontend
summary counts only rows actually appended, so an audio file already open in Vauta is a
reported duplicate rather than another loaded track. Exact issue totals are kept
for unsupported, duplicate, access, and tag-read categories, while the combined
report retains at most 100 path-and-reason details. Detailed native scan
issues are sent only with the finished event so normal progress events stay light.
Unsupported paths are counted per encounter and are not retained for deduplication.
Supported candidate identities are capped at 50,000, including unreadable candidates.
Worker result/progress messages use a bounded channel (eight slots per worker).
Each metadata-reader panic becomes an error row at its original scan index, so it
cannot leave an ordering gap that stalls the producer.
Stopping at the session safety limit remains a separate condition because paths
not visited after the stop cannot be classified.

Every accepted audio path must resolve to a regular file and have a lossless
Unicode representation, then is canonicalized into a native session registry.
If the import queue then rejects the path, Rust revokes only a registration that
this admission added, by its canonical path, so an already open track keeps its
save authority and the revocation does not depend on the file still existing.
Explicit FIFOs/devices and non-Unicode paths are rejected before metadata reads.
Recursive folder walks do not follow symlink entries; they count each as
unsupported and retain a bounded explanation. Explicitly chosen symlinks to
regular files are accepted. File/folder pickers reject a selection containing
non-Unicode paths with a count and explanation; no part of that selection is
added, and valid selections keep the existing path-array response. Blocking network filesystem calls still
depend on OS/filesystem completion; workers have no cancellable I/O deadline.
Save commands must match that registry independently of frontend state; committed
editor and formatter renames move an existing authorization to the new canonical
path. A panic in one import request is caught at the queue boundary, reported as a
terminal bounded issue, and cannot leave the FIFO queue marked permanently active.

## Artwork pipeline

Embedded artwork is not extracted during import. A supported front
cover, or else the first supported picture, is identified as existing artwork; a thumbnail is requested only when its row is
visible. Identical image bytes share a SHA-256-addressed thumbnail. In-flight work
is coalesced and the completed cache is capped at 512 least-recently-used entries.

Preview and full-quality extraction commands authorize their source against the
native imported-file registry before parsing. Full-quality temporary outputs
remain owned by the existing frontend reachability protocol. Cleanup sends at
most 512 paths per request and recomputes reachability before each batch; native
count and text validation happens before any deletion.

Parsed format-specific metadata is cached for preview and full-quality extraction by path plus a
length, modification-time, volume, and file-number fingerprint (device and inode on Unix), so scrolling and repeated operations do not
re-read and re-parse the full metadata (including all embedded-art bytes) on every request.
The parsed-tag cache (`tag_cache.rs`) is bounded in both entries and retained bytes. Its retained
weight includes every owned frame string, byte buffer, collection, nested frame,
and cache key; an entry that cannot be measured conservatively or exceeds the
complete cache budget is read through without being cached. The cache never stores
errors or unfingerprintable paths and is invalidated for every original and target
path a save can rewrite on every exit path of the save transaction. Invalidation
advances a cache generation, and a miss rechecks both that generation and the file
fingerprint after parsing before insertion, so an in-flight older read cannot
repopulate the cache after a save. A later preview or extraction therefore cannot
read data older than the latest save. The file number keeps a rename that swaps two
same-size, same-mtime files, inside or outside Vauta, from serving the other
file's artwork.

`cover-store.js` allows four concurrent cover loads and 128 pending requests. Visible
preview work is disposable; full extraction, copy, edit, and preview operations
receive priority. A preview that arrives at the limit is cancelled. A priority load
at the limit cancels the newest queued preview, and is refused only when every
queued load is a priority load.

A temporary cover path has four kinds of owner: a live track, an undo or redo
action, a clipboard copy or full preview or save in progress (the active-path
counts), and a cleanup request that is deleting it. A row copied with its cover is
one such clipboard copy; see below. The store deletes a path only
when it owns it and no other owner references it, and `main.js` refuses Undo or Redo
for an action whose cover is being deleted. A failed deletion is retried on later
cleanup runs up to three times and for at most 256 paths, then abandoned with one
notice per session.

Keyboard clipboard events and explicit toolbar/context-menu actions share the same
frontend copy/paste commands. Explicit actions use the native clipboard plugin on
a blocking worker. On Linux, text goes through GTK instead, because the plugin always
uses X11 and so reaches a Wayland desktop's clipboard only through its X11 copy. Text copy measures encoded UTF-8 bytes while serializing and
aborts without writing partial text above 4 MiB. Paste snapshots the selected track
objects before reading the clipboard so sorting or incremental imports cannot
redirect an asynchronous edit. Parsed input and the resulting update plan are both
limited to 250,000 cells. One trailing line terminator is removed before that
count so spreadsheet and text-editor copies do not add an empty row. Input
delimiters are counted before allocating the parsed matrix; update limits apply
before update objects or history are constructed.
Copying one row that includes its Art cell and other cells keeps the TSV text as
before and also extracts the source cover once. `copyRowWithCover` in `main.js`
retains that temporary file (`retainActiveTempCoverPath`), writes the text through
`write_text_to_clipboard` (also for the keyboard copy event, whose browser clipboard data cannot report a count), and reads `clipboard_change_count` right after. The count,
the text, the path, and the Art column's offset in the text form `clipboardRowCopy`,
the only clipboard snapshot. Copy fails and writes nothing if the cover cannot be
extracted. `replaceClipboardRowCopy` releases the previous snapshot's reference
through the active-path protocol, so the file survives source removal and history
eviction until the next Vauta copy replaces it, a paste finds a different change
count, or a lone cover copy replaces the clipboard. macOS and Windows count clipboard
changes themselves. Linux does not, so `clipboard_linux.rs` adds a private format with
the process ID and a copy number to each text it writes and reads that number back; any
other copy reads as 0. When the count is `null`, no snapshot is kept and paste is text
only. Paste keeps the snapshot's cover
only when `rowCopyMatchesClipboard` finds the same change count and the same text,
and `rowCopyCoverTracks` limits it to selected destination Art cells that the pasted
Art column fills. `pasteTextWithRowCover` validates the text first, then runs
`prepareCoverChange` (the 200-cover limit, confirmation, and progress) and applies text
and cover in one `updateTracks` patch. A paste onto only Art cells takes the same
path when the snapshot matches, so the text fills rightward from the Art column, and
otherwise reads the clipboard image.
Artwork revert similarly snapshots stable targets before re-extracting saved
images and applies nothing if a required saved image cannot be loaded.

Encoded artwork files and embedded images are capped at 32 MiB. Dimension inspection
and decoded native clipboard images are capped at 40 megapixels, with decoder and
clipboard RGBA allocation capped at 160 MB. Clipboard artwork is read and normalized
entirely by the native backend instead of round-tripping through a webview-generated
image representation. On macOS, the main window disables Tauri's native drag
interception so WebKit delivers real DOM drag/drop events. The drop event's target
cell supplies the stable track ID synchronously, before path lookup or artwork
normalization; neither native coordinates nor `:hover` determine the destination.
A main-window-only wrapper of WryWebView's drag-destination method captures local file URLs from
`NSDraggingInfo.draggingPasteboard()` in `performDragOperation:`, then forwards
the saved Wry/WebKit implementation. The webview class/layout and other windows
remain unchanged; the normal browser event is preserved.
The shared named drag pasteboard is not used in production. Snapshots retain only
Rust paths, expire after 30 seconds, and are bounded to 32 pending drops and 64 MiB
aggregate path text. Each drop admits at most 50,000 items and 32,768 UTF-16 units
per URL. Overflow discards retained paths but preserves a rejection count for each
discarded drop, so delayed browser requests cannot consume later snapshots.
`read_macos_drop_paths` consumes snapshots once in drop/IPC order,
including blocked/full-queue drops, and verifies filename multiplicity using NFC
canonical Unicode comparison without changing the actual filesystem paths.
Rejected native operations remove their snapshot. Remote/non-file URLs are rejected.
An image outside an artwork cell never enters audio import; mixed drops outside
artwork import only the other paths. GTK positions are view points and require page-zoom conversion; Windows
WebView2 positions are physical pixels and require display-scale conversion
before DOM hit testing (WebView2 DPR already includes page zoom).
Hover marks one artwork cell with a green ring, glow, and tint while preserving
selection and `aria-selected`. Windows/GTK retain image classification from native
entry paths because subsequent hover events contain only positions. macOS uses
DOM client coordinates and a native `artwork-drag-hint` event, targeted only to
the main window, because browser file lists are protected during hover.
The native entry/exit wrappers verify their selector ABIs, preserve WebKit's
implementations, and classify the actual drag pasteboard's local file URLs using
the existing count, URL, and aggregate text bounds. Classification visits one URL
at a time without retaining paths, reading image contents, or creating a drop
snapshot. Every item must pass validation, even after finding an image. Non-file
and remote references do not qualify. The release reader installs independently;
a missing or incompatible optional hover hook disables only the preview. If the
native install fails at startup, Vauta logs the error, still launches and
recovers interrupted saves, and drops onto the window fail; opening, recovery,
and saving are unaffected.
The hint payload is `{sessionId, phase, hasImageFile}`. Session IDs increase on
entry; phases are `enter`, `leave`, and `drop`. Stale hints cannot revive completed
sessions. Replacing a live session discards its old pointer, including non-image
sessions. A new native session clears cancellation suppression. DOM child leave
transitions clear only the pointer; native leave/drop ends classification.
The preview retains one pointer, one target, and at most one scheduled
UI callback. Hover never joins the pending-edit queue or performs native IPC.
Scroll refreshes share the scheduled hover callback; render refreshes immediately
hit-test the current mounted cells; geometry/zoom changes
discard the pointer until fresh hover. Cancellation, blur, hidden documents,
blocked edits, and completion remove the decoration. The preview is advisory:
actual drops always capture the release target independently.
Drops join the pending-edit gate before awaiting native results, so Save and Quit
wait for accepted edits. Native coordinate conversion on other platforms rejects
a track-structure or zoom-revision change. Native coordinate drops also reject an
unknown percentage or revision before hit testing, including while zoom controls
are initializing or after initialization failed. Normalization retains the
destination's stable track ID.
`artwork-drop.js` owns the drop wiring through `installArtworkDrop`. `main.js` creates the
preview and keeps `artworkDropBlocked`, which reads the five editor flags (startup recovery,
saving, Save waiting, reverting, and filename rename); `{ ignoreSaveWaiting: true }` is for a
drop the pending-edit queue already admitted. It passes the installer the preview,
`getSession()`, a track-structure version reader, `runPendingEdit`, `addPaths`, the status
functions, the cover store's register and release functions, `preserveOriginalCovers`,
`updateTracks`, `render`, and `previewDropTrackId`. While the cover preview is the topmost dialog,
`previewDropTrackId` returns the previewed track's stable ID, and every drop resolves to that
track instead of the cell under the pointer; a drop with no image there reports a status and
imports nothing. A dropped image reaches the track through `updateTracks` in
`applyDroppedPaths`, which holds the temporary file active until the update succeeds or fails.

The cover preview in `cover-preview.js` follows its track by stable ID, because edits replace track
objects. `render()` calls `syncOpenCoverPreview`, so a replaced, pasted, dropped, undone, or
reverted cover reloads in the open preview, the caption follows edits, and removing the track
closes it. Stepping selects the new row without moving focus out of the dialog; a request
counter discards a slower load for a track the preview has left. Replace and paste in the
preview call `installCoverImage` with only the previewed track, and the preview retains its
displayed temporary cover until it shows another or closes. Ctrl/Cmd+Z and Shift+Ctrl/Cmd+Z
are the only global shortcuts it allows, and only while no other dialog is above it.
The cover change confirmation and `installCoverImage` serve the picker, paste, and clear paths
and stay in `main.js`. The installer registers its document, window, and grid listeners together,
when `main.js` calls it during startup.
Synthetic desktop tests dispatch macOS browser drops with isolated native path
snapshots at 80%, 100%, 125%, and 150% page zoom and after resizing. They validate DOM
routing and save behavior; actual Finder drags independently exercise native
session capture. Additional journeys cover Unicode image names, mixed audio/image
drops, directories, and filename mismatches without changing fixture audio bytes.
On macOS, clipboard file URLs take precedence over TIFF data because Finder's TIFF
can represent the file icon. Exactly one local file is read through the same bounded
validation/normalization pipeline as dropped artwork; invalid file copies fail
without falling back to an icon. Linux (`text/uri-list` and the file managers' own
formats, through GTK) and Windows (`CF_HDROP`) follow the same rule. Bitmap-only clipboard data uses the native image
pipeline. User-supplied BMP, JPEG, PNG, or WebP can be decoded; safe compliant
JPEG is preserved, otherwise the image is re-encoded at quality 88 and
resized to fit within 3000×3000. GIF decoding is not compiled in; a safe embedded
GIF may be exposed unchanged to the webview.

Clear, image Paste, and the cover picker preserve each original cover so Undo can
restore it. The picker snapshots the selected cover tracks by stable ID before its
dialog opens, then re-resolves them and skips tracks removed in the meantime. Up to
200 originals (`maxUndoableCoverChanges` in `track-state.js`) are extracted, with
progress in the status bar. A larger change asks for confirmation before any
extraction and, once confirmed, applies without an undo entry and clears both
history stacks, like an over-budget Replace all. `planOriginalCoverPreservation`
decides this; `prepareCoverChange` in `main.js` runs the confirmation or the
extraction for Clear, Paste, and the picker. See
[Safety invariants](SAFETY_INVARIANTS.md#artwork) for the full contract.

Temporary full-quality images live under the current session's child of
`$TEMP/vauta_covers`. Ownership is tracked across live tracks, undo/redo history,
and active async operations. Only unreferenced, current-session paths can be
deleted. History replay is held while one of its artwork paths is being deleted.
Cleanup retains at most 256 failures and tries each path at most three times.
At startup, prior-session directories at least 24 hours old are treated as stale;
newer directories are preserved so another active process or parallel test run
keeps ownership of its artwork.

The cover-art dialogs and the Windows and Linux Open file and folder pickers start
from `file_dialog` in `lib.rs` inside an async command. Tauri runs synchronous
commands on the main thread, and on Linux rfd waits for the desktop portal there, so
a synchronous picker froze the window until it closed. On Linux and Windows the dialog
is also attached to the window that opened it, so it stays above that window. On macOS, `file_dialog` sets no parent and rfd opens its dialogs as
sheets on the main window. The macOS Open command does not use `file_dialog`:
`select_music_paths` runs one `NSOpenPanel` modally, so a single panel can choose
files and folders together.

Cover-art selection, drop normalization, and export run as Tauri async commands.
Their native dialogs are awaited through rfd's async API so no async-runtime
thread is pinned while a dialog is open, and validation, decoding, normalization,
and export run on blocking workers. Artwork file I/O therefore never blocks the
UI thread or the async workers. Artwork export validates the source first, then
writes the selected destination directly; it does not use the recoverable audio-save
transaction. An I/O failure can leave an incomplete exported image.

## Save transaction

Save, Quit, and tag-layout changes first commit the active cell input; text that a
field's kind rejects, such as a letter in Track #, and empty filename stems remain in
the input for correction. Scrolling an invalid active
edit out of the mounted range returns the viewport to that row. Save and Revert
controls are disabled while Save waits for pending edits. At most 32 deliberate asynchronous edits (clipboard,
artwork picking/drop, and clearing artwork) may be pending. Save waits for admitted
edits before taking its snapshot and rejects new async edits while waiting; Quit
is deferred until these operations settle. Revert cannot start while Save is waiting. Clipboard snapshots include the active
field order as well as stable tracks, so a layout change cannot redirect a paste.

Only dirty tracks are sent to Rust, as immutable submitted snapshots. Successful
acknowledgements establish baselines from those snapshots and recompute current
dirty fields; later values cannot be mistaken for saved data. Submitted temporary
artwork stays retained through completion. Saving has two failure domains.
Native admission checks each source and changed artwork independently, rejects
duplicate canonical source submissions, and retains original input indexes for
failures. A missing or unauthorized source does not prevent eligible peers from
saving. Before reading metadata or creating a staging file, preparation compares
the submitted `sourceRevision` with the current source fingerprint. A missing or
invalid token rejects that row without an overwrite action. A stale token rejects
the row with `SaveFailure.kind = "sourceChanged"` and `observedSourceRevision`;
other failures use `kind = "other"`. The dialog offers per-file and bulk explicit
retries. Each retry submits `overwriteSourceRevision` for only its chosen tracks;
preparation compares that token with disk instead of the imported revision. The
original verified baseline is still required. A second mismatch returns a fresh
observed revision and requires another explicit click. The token is an expected
fingerprint, not a file lock or a persistent overwrite setting. Import verifies
the fingerprint before and after parsing; committed replacements return their new
token and `hasArtwork` with each `SaveSuccess`, which updates the live track
alongside its baseline. Untouched artwork in authoritative retries follows the
current file, so acknowledgement resets the saved artwork identity and stale lazy
preview references without losing later edits. In-flight full-cover and preview
loads capture the source revision and path. Save acknowledgement synchronously
invalidates the prior requests before rendering can start requests for the installed
revision. Older response and completion callbacks cannot replace the new artwork
state or delete a replacement request from its promise map.
Failure records retain stable track IDs, source identities, baseline revisions,
and observed revisions, with at most one record per submitted track. Submission
indices are discarded, and the dialog uses the live filename when the track remains
in the list. Retries keep the dialog visible while waiting for pending edits, disable
its actions during that wait, recheck the revision authorized by the click, and take
fresh immutable snapshots. An aborted or ineligible retry reports why it did not
start. Modal focus includes only visible, enabled controls. Selected
successes leave the failure list; unselected failures remain. Dismissal clears the
retry context. Save and close queues a close only after save admission, and dismissing
its failures re-prompts if dirty tracks remain. Save and remove reports the number
removed and retains failed tracks for retries. A clean ordinary save clears stale
retry and removal context. Existing 50,000-track and 64 MiB request-text limits
include retry tokens. Tokens contain exactly 64 lowercase hexadecimal characters.
Fingerprint failures during reading, staging, or installation remain ordinary
failures and ask the user to retry the operation. They cannot authorize an overwrite
against a revision that has not passed the initial per-file admission check.
Tokens hash the native fingerprint representation so JavaScript never rounds an inode
or timestamp. After admission and before any worker can create a staging file, Rust durably records every allocated sibling `.staged` path in one
preparation manifest. Normal error paths remove the recorded artifacts and
manifest; startup performs the same exact-path cleanup after a crash.

### Per-track preparation

For every submitted track with metadata changes, Rust:

1. validates a portable filename and unchanged extension;
2. reads the existing ID3, M4A, or FLAC metadata (an absent MP3 tag or FLAC Vorbis Comment block is allowed; malformed data is not);
3. applies each tag field whose requested value differs from the file (`apply_tag_values`), reads every field back to confirm it matches the frontend's next saved baseline, and—only when changed—applies artwork;
4. copies the original to a unique sibling `.staged` file;
5. writes ID3v2.4 for MP3 and removes any legacy ID3v1 trailer, only the iTunes metadata-item list for M4A, or native Vorbis Comments and PICTURE blocks for FLAC; and
6. flushes the staged file.

The `id3` crate writes no padding by default, and when a rewritten tag changes size
it moves every byte after the tag. Rust therefore sizes the new MP3 tag before
writing it (`write_mp3_tag` in `audio_metadata.rs`). The leading ID3v2 region is
the 10-byte header, the declared body (which includes an extended header and
padding), the footer of a v2.4 tag that has one, and any zero bytes after it. Rust
computes this itself because the pinned `id3` crate subtracts the extended header
from the body and ignores the footer, so it would leave the end of the old tag or
the footer before the audio. Before writing, Rust rewrites the header of the
staged copy (never the original) to clear the extended header and footer flags and
to declare the footer as part of the body, so the crate replaces exactly that
region. A new tag that fits that region gets zero padding that fills it exactly,
so the file length and the audio offsets stay the same and only the tag bytes
change. Any other tag gets 2 KiB of zero padding, so later small edits fit. Padding
kept from an existing region is capped at 1 MiB, which also bounds the zero bytes
scanned and buffered. A file with a tag declared past the end of the file, or no
leading tag, takes the 2 KiB path. `npm run
benchmark:save` measures this on a 64 MiB fixture. Fitting the region avoids
the extra pass that moves the audio after the tag; the copy into `.staged` still
happens.

When no metadata changes (all supported fields match the file on disk and
artwork is untouched), the `.staged` file is instead a hard link to the original
in the same directory: no bytes are copied or rewritten, so a filename-only rename
is near-instant and preserves the existing metadata bytes and embedded artwork. The
recoverable transaction below then installs it exactly like a rewritten staged
file. The hard-link optimization applies to regular files; filesystems without hard
links (for example FAT or exFAT) fall back to a byte-identical copy without
rewriting metadata. Import admission resolves each source with `canonicalize`, so
an opened symlink is edited and displayed as its target. A Filename edit renames
that target and leaves the symlink dangling.

### Tag fields

`tag_fields.rs` lists the editable fields once. `AudioMetadata::field` returns the
grid value and `set_field` writes one; each maps a field to its format:

| Field | ID3v2.4 | M4A | FLAC Vorbis Comment (also read) |
| --- | --- | --- | --- |
| Title | `TIT2` | `©nam` | `TITLE` |
| Artist | `TPE1` | `©ART` | `ARTIST` |
| Album Artist | `TPE2` | `aART` | `ALBUMARTIST` (`ALBUM ARTIST`) |
| Album | `TALB` | `©alb` | `ALBUM` |
| Genre | `TCON` | `©gen`, or a `gnre` code read as its name | `GENRE` |
| Year | `TDRC` (reads `TYER` with a valid `TDAT` and `TIME`) | `©day` | `DATE` (`YEAR`) |
| Track # / Track Total | `TRCK` | `trkn` | `TRACKNUMBER`, `TRACKTOTAL` (`TOTALTRACKS`) |
| Disc # / Disc Total | `TPOS` | `disk` | `DISCNUMBER`, `DISCTOTAL` (`TOTALDISCS`) |
| Composer | `TCOM` | `©wrt` | `COMPOSER` |
| Conductor | `TPE3` | `----:com.apple.iTunes:CONDUCTOR` | `CONDUCTOR` |
| Lyricist | `TEXT` | `----:com.apple.iTunes:LYRICIST` | `LYRICIST` |
| Grouping | The frame the file already uses: `GRP1` (iTunes, Apple Music, Mp3tag; `TIT1` is then Work and stays untouched) or `TIT1` (ID3 standard, MusicBrainz Picard, foobar2000). A file with neither gets `GRP1`. | `©grp` | `GROUPING` |
| Comment | `COMM` with an empty description, in any language | `©cmt` | `COMMENT` |
| Lyrics | `USLT` in any language (`SYLT` is left untouched) | `©lyr` | `LYRICS` (`UNSYNCEDLYRICS`) |
| Compilation | `TCMP` = `1` | `cpil` | `COMPILATION` = `1` |
| BPM | `TBPM` | `tmpo` | `BPM` |
| Original Year | `TDOR` (reads `TORY`) | `----:com.apple.iTunes:ORIGINALDATE` | `ORIGINALDATE` (`ORIGINALYEAR`) |
| Label | `TPUB` | `----:com.apple.iTunes:LABEL` | `LABEL` (`ORGANIZATION`) |
| Copyright | `TCOP` | `cprt` | `COPYRIGHT` |
| ISRC | `TSRC` | `----:com.apple.iTunes:ISRC` | `ISRC` |
| Title, Artist, Album, Album Artist Sort | `TSOT`, `TSOP`, `TSOA`, `TSO2` | `sonm`, `soar`, `soal`, `soaa` | `TITLESORT`, `ARTISTSORT`, `ALBUMSORT`, `ALBUMARTISTSORT` |

A FLAC field reads only the first of its keys that holds a nonempty value,
because taggers often store one value under both spellings, such as `DATE` and
`YEAR`. The other spelling stays untouched until the field is edited, and a save
then writes only the first key.

Each field has a kind with one rule set, implemented by `canonical_value` natively
and `normalizeFieldValue` in `track-state.js`:

- **Text** is saved exactly as typed, as one value, in every field including
  Artist and Genre. Spotify and Apple Music display only the first of several
  stored values, so Vauta never writes several. Several values a file already
  stores (NUL-separated ID3v2.4 values, several M4A `data` atoms, or repeated
  Vorbis Comments) display joined with `; ` and stay untouched until the field is
  edited. Comment and Lyrics set `multiline` in `tagFieldDefinitions` to their
  most visible lines (8 and 15): each edits in a `textarea` sized to its lines
  where Shift+Enter inserts a line break, and cells render each line
  break as `↵` (`cellText` in `main.js`). Other fields keep the single-line input
  and refuse to open a value with line breaks, which the input would flatten.
- **Number** is blank or 1 to 4,294,967,295 (65,535 for M4A `trkn`, `disk`, and
  `tmpo`); `0` clears it. Reads parse the stored number and show `0` as blank. A
  stored total is shown even when its number is blank or `0`. A text BPM (`TBPM`
  or `BPM`) that is not a whole number, such as `120.5`, is shown as stored.
- **Date** is `YYYY`, `YYYY-MM`, or `YYYY-MM-DD` with a real month and day.
- **Flag** is `Yes` or blank.

A save writes only fields whose requested value differs from the file, so a value
read from the file is always accepted back unchanged, even when it breaks its
kind's rule (for example an iTunes `©day` timestamp), and fields hidden by the
current layout remain preserved. ID3 Year and Original Year saves also remove the
ID3v2.3 `TYER`, `TDAT`, `TIME`, `TRDA`, and `TORY` frames, which the pinned crate
keeps unchanged in an ID3v2.4 rewrite. Any MP3 tag write also moves a recording
date that has no `TDRC` from `TYER`, `TDAT`, and `TIME` into `TDRC`, and `TORY`
into a missing `TDOR` (`move_legacy_mp3_dates`), so players that read only
ID3v2.4 frames find the year. The shown value stays the same, and the read-back
check confirms it. A rename-only save copies the file unchanged and moves nothing. Comment shows every language's undescribed
ID3 comment joined, and a save replaces them all with one `COMM` frame in the first
one's language, keeping described comments such as iTunes normalization data.

A total needs its number. A number change keeps an existing total (FLAC keeps it in
the form the file uses, `number/total` or a separate key), and clearing a number
removes its total on every format. `set_field` refuses a total without a number,
and the read-back check refuses a save that clears a number but keeps its total,
because the file would then disagree with the grid. The frontend clears the total
in the same edit when a number is cleared (`normalizeTrackValues`). Zero track
numbers are normalized to blank on reads for all three formats; untouched zero tags
therefore remain byte-preserved during filename-only saves.

The M4A adapter reads iTunes-style metadata items and `covr` artwork through
`mp4ameta`. Before that dependency parses retained item payloads, a seek-only
container preflight validates top-level and metadata atom bounds, rejects an
individual `covr` payload above 32 MiB, and rejects more than 128 MiB of cumulative
item-list data. It does not read or count `mdat` audio payloads. Metadata saves
write only that item list, leaving chapter atoms, unknown container data, and
AAC/ALAC `mdat` payloads untouched. A `covr` image is recognized by its bytes, so one
stored without an image format is still shown. Untouched artwork is retained. A new
cover must be a JPEG, PNG, or BMP image; it replaces the shown `covr` image and goes
ahead of the others. Clearing the cover removes them all.

The FLAC adapter uses `metaflac` for native metadata blocks and edits Vorbis
Comments and PICTURE blocks only. A field's values are displayed joined; editing
that field replaces all of its values, while unrelated comments, vendor text, seek tables, cue sheets,
application/unknown blocks, padding, and untouched pictures remain preserved.
The validation pass bounds a declared Vorbis Comment count by the bytes that can
actually encode that many entries and caps the entry-vector overhead plus encoded
block size at 128 MiB before reserving that vector.
Production FLAC saves stream-copy the encoded frames directly from the original
into the exact `.staged` path already recorded in the preparation manifest; they
do not create an additional unrecorded rewrite file,
so every frame byte is retained without buffering the audio payload. The staged
file starts with private Unix permissions and inherits the source's file permissions
before installation, matching MP3/M4A copy-based staging. Staging also copies what file
managers keep beside the contents, such as tags and ratings: the `user.*` extended
attributes on Linux, and every extended attribute for FLAC on macOS, where the system's
file copy already keeps them for MP3 and M4A. A front-cover
picture is preferred for display. A new cover replaces the shown picture and any
other front cover, and clearing the cover removes every picture; see
[Artwork](SAFETY_INVARIANTS.md#artwork) rule 2.

Staging is disk-bound and independent per track, so preparation runs on bounded
worker threads (`clamp(1, 8)`, like import), writing each track's result into its
own indexed slot. Results are flattened in track order afterward, so failures and
the conflict-resolution pass below keep deterministic ordering.

A failure here excludes only that track. Target filenames are then checked using
Unicode NFKC normalization plus full case folding. Duplicate targets and occupied
non-source paths are excluded; legal filename swaps remain eligible. Save and formatter use
the same dependency queue: each destination is inspected once without following
symlinks, and rejecting one source propagates only to changes that need it to vacate its path.
`filename_rules.rs` holds that queue and the filename validation both paths call.

### Atomic prepared batch

The remaining prepared tracks form one recoverable transaction. `journal.rs` holds
the journal file, phase marker, and recovery-scan code that this transaction shares
with the filename rename transaction, and `fs_durable.rs` holds the directory sync,
no-overwrite rename, and transaction-name primitives under both. The save-specific
record, rollback, committed cleanup, and preparation manifest are in `save_transaction.rs`.

1. A durable JSON transaction journal is written.
2. Excluded staging files are deleted and their directories flushed; accepted
   staging paths transfer to the durable journal. Only then is the preparation
   manifest removed. Early exits clean exact recorded paths and retain the manifest
   if any cleanup fails.
3. Every original is renamed to a unique sibling `.backup`. Source size and
   modification time, volume, and file number are checked after metadata reads,
   after staging, immediately before the move, and against the resulting backup.
   Detected external changes abort the transaction. The imported/saved revision also
   detects changes made while the file sat in the editor. These checks do not lock out
   other applications or detect every same-size/timestamp-preserving write.
4. Directories are flushed, then an `installing` marker is persisted.
5. Every staged file is moved to its target with a no-overwrite primitive. Some
   filesystems have none: NTFS and NFS on Linux, and exFAT and FAT32 on macOS. There
   `fs_durable.rs` creates an empty file at the target, which fails if anything is
   there, and renames over that. A crash between the two leaves an empty file, so
   rollback first deletes an empty target whose source still exists.
6. Directories are flushed, then a `commit` marker is persisted.
7. Backups, staging files, journal, and markers are removed.

Any failure before commit rolls back the entire prepared batch. A failed commit
flush can leave a visible marker: both save and formatter rollback first remove
that marker and flush its directory before touching installed files. If revocation
cannot be made durable, rollback stops with recovery authority intact. The live
process retains a rollback decision for every transaction that has not returned
a durable commit. In-session retry honors that decision even if a commit marker
remains, restoring the files that the retained editor paths, baselines, and native
authorization identify. A missing live journal blocks retry rather than guessing
its outcome. Successful rollback removes the decision; durable commit clears it
before cleanup. Fresh startup has no retained editor session and inspects
remaining journals: committed transactions finish cleanup; uncommitted
transactions restore originals. Rollback first removes installed replacements and
flushes their directories, then durably records a `restoring` marker before moving
any backups back. A retry in that phase never repeats replacement deletion. Before
that phase, an installing save with a missing backup is ambiguous and remains
blocked without deleting any targets. Missing originals and backups remain errors.
Only after journal recovery is clean does startup
remove exact staging paths recorded by leftover preparation manifests; it never
sweeps unknown `.vauta-*` names. A cleanup error after commit is logged and retried
at startup, but does not falsely report the already-durable save as failed. Startup
attempts both save and automatic-rename recovery and records a bounded status. If
either protocol remains unresolved, the main window still opens into a dedicated
recovery screen while imports and all native mutation entry points remain locked.
Retry runs under the shared file-mutation lock. A successful retry unlocks the
editor and drains queued launch/file-association paths exactly once; corrupt or
unresolved journals are never ignored or removed automatically. OS-open events
received by an already-active editor during recovery are retained in a bounded,
deduplicated queue and drained after recovery in batches of at most 512 paths.
Paths leave this queue only after native admission succeeds (including acceptance
into the native waiting queue). Rejection retains the batch for retry on import
progress, a subsequent open request, formatter completion, or recovery completion;
only one drain runs at a time. Save and rename recheck recovery readiness after acquiring the mutation lock.
Worker panics are caught inside that lock, recovery is checked before unlocking,
and a started formatter apply emits a terminal event even on panic. Recovery retry
can acquire a previously poisoned unit mutex to resolve authoritative journals.
Any transaction journal or preparation
manifest retained after an in-session operation blocks native mutations before
the operation releases its lock and emits `recovery-required`. The live session
is retained behind the recovery screen and becomes usable again after clean recovery.

## Automatic Filename Formatter

Tools opens or focuses the formatter's separate, single-instance webview window.
Its virtualized Preview filenames list does not enter `main.js`'s track session.
The compact file toolbar sits above a full-width Filename pattern field and a
complete sample filename. A `{Artist} - {Title}` pattern is used by default; the
native parser also supports `{Album}`, `{AlbumArtist}`, `{Genre}`, `{TrackNumber}`,
`{DiscNumber}`, `{Year}`, and doubled literal braces (`PATTERN_FIELDS` in
`filename_formatter.rs`). Track numbers use at least two digits (1 becomes 01;
123 stays 123); absent or zero track and disc numbers count as missing. `{Year}`
keeps the leading four-digit year of a date; other fields use the grid's value. All fields are available in every editor layout, and Album
Artist never falls back to Artist.
Each tag used in the pattern must have a saved value on disk, including for files
open in the editor; unsaved grid values are not used.

`collect_filename_sources(paths)` uses the existing bounded traversal to return
pending canonical file entries, failed scan rows, and `limitReached`. The frontend
owns an explicit discovered file list independently of the opaque native plan.
Removing a row through its button or context menu removes membership without
changing the disk file. Pattern edits replan that list rather than rescanning
folders, so removed files stay removed. Adding or dropping files triggers preview
automatically; pattern edits debounce planning. Refresh preview replans the whole
list and rescans only rows whose discovery failed.

`filenameSchemeError` in `track-state.js` mirrors native `parse_scheme` so a bad
pattern is reported at the pattern field. While the pattern is invalid, the
frontend skips native planning and marks files No preview rather than Problem. A new
error appears after the typing pause; a visible error updates or clears on each
edit. Native parsing stays authoritative, and
`src-tauri/test-fixtures/filename-schemes.json` holds both parsers to the same
verdicts.

Discovery and planning share one serialized frontend operation queue. Additions
and pattern edits can queue while a preview is updating. Each membership or pattern
change invalidates the current plan; a revision check rejects stale asynchronous
plan results. Apply is exclusive and cannot start while preview state is stale.
The preview columns are Status, Current filename, and New filename. Problem
reasons appear separately below filenames, with full diagnostics retained in
Details.

Filename patterns and retained inputs are bounded, and 1–8 native workers read
metadata off the UI thread. Native plan admission revokes the previous plan and advances a generation under
one short-held store lock. Only that generation can publish its result. Closing
the formatter invalidates stored and in-flight plans, so an old window cannot
overwrite a reopened window's newer preview.
The native preview is authoritative: it strips the
same forbidden filename characters, validates empty and reserved names, and
resolves case/Unicode-normalized conflicts before storing an opaque in-process
plan. Rename opens a confirmation before applying that plan. Cancel has initial
focus, and Cancel or Escape returns to the preview. Only explicit confirmation
starts disk changes. Results remain visible; committed paths update the
formatter's own source list. Retry problem files appears only after a rename
with problems. It narrows the list to those files, refreshes their preview, and
never automatically applies a plan.

Preview and apply conflict checks inspect each destination at most once using
non-following metadata (dangling symlinks and unreadable entries count as
occupied) and
propagate blocked sources through a dependency queue. Legal cycles stay eligible.

Apply consumes that plan once, acquires the same process-wide file-mutation lock
as `save_tracks`, and rechecks file length, modification time, and all destinations.
Preflight failures are excluded. The remaining rename set is atomic and
recoverable. The journal file, phase markers, directory sync, and recovery scan come
from `journal.rs`, shared with the save transaction. The rename record, rollback, and
committed cleanup stay in `filename_formatter.rs`:

1. A durable journal is written under `filename-rename-transactions` in app data.
2. Every source is moved without overwrite to a unique sibling `.rename` path.
3. Directories are flushed and the `installing` marker is persisted.
4. Every temporary file is moved without overwrite to its target.
5. Directories are flushed and the `commit` marker is persisted.
6. Journal and markers are removed.

This two-phase move supports swaps and case-only renames without rewriting or
copying audio bytes. Any pre-commit failure rolls every prepared rename back;
startup completes committed cleanup or restores uncommitted originals. New rename
journals carry a `rollback-v2` marker identifying the repeatable rollback protocol.
Rollback gathers installed targets back into temporary files, flushes directories,
and records `restoring` before restoring originals. Legacy ambiguous original/target
combinations remain blocked. Phase markers are removed only after journal deletion
is durable.

Imported tracks carry a canonical path in addition to their display/save path.
After commit, native authorization updates apply the complete mapping batch
against the pre-update registry, removing old paths together before adding their
new paths. This preserves swaps and cycles without granting authority to unrelated
formatter sources. `main.js` applies native old/new canonical mappings. Clean filenames
adopt the new disk name; an unsaved filename edit is preserved and recomputed as
dirty against the new saved baseline. New main-window import actions and saves
are blocked while the formatter is applying changes. Native apply claims the
mutation lifecycle only when the import queue is idle, and otherwise fails with
"Finish importing before renaming files." without consuming the plan. Native exit authorization
also defers an edge-case close request that arrives before the frontend receives
the rename-started event.

## Application zoom

`zoom.rs` owns a shared integer percentage (80–150 in steps of ten, default 100),
a monotonically increasing revision, and an optional persistence warning. Non-regular preference files are rejected;
on Unix the read also uses nonblocking open so a FIFO cannot stall startup.
`get_zoom`, `set_zoom`, and `step_zoom` accept only the main and formatter windows.
Step direction must be -1 or 1; unsupported percentages are rejected natively.
Changes execute on the native main thread, preserving step ordering without holding
state on a worker while waiting for native work. The snapshot mutex is released
before WebView calls and preference I/O; readers see the previous complete revision
until the change finishes and publishes its new snapshot. Both open WebViews receive the
same page zoom; a newly built formatter applies current state on that thread too.
Initial zoom is applied while windows are hidden, before frontend reveal or its
watchdog. Tauri's unrestricted built-in zoom shortcuts remain disabled.

The preference is a JSON integer in `zoom-preference.json` in application data.
Reads retain at most 1025 bytes and accept at most 1024; missing, unreadable, invalid,
or unsupported values default to 100. Writes use a flushed sibling temporary file
and atomic replacement, then flushes the parent folder. Write errors retain
session zoom and return a warning; they never enter the audio transaction/recovery
protocol. E2E builds use their
isolated application-data directory for this file too.

### Window geometry

`window_geometry.rs` remembers the editor window's normal frame and whether it was
maximized in `window-geometry.json` in application data, as
`{x, y, width, height, maximized}`. Positions are the window's outer top-left corner in
desktop coordinates (points on macOS, physical pixels elsewhere). Sizes are logical
content (inner) sizes, like `tauri.conf.json`. Fullscreen, visibility, and the
formatter window are not remembered; the formatter still centers on open.

Setup applies the saved frame after zoom and before the frontend reveals the
hidden window. It measures the frame's chrome (outer size minus inner size: the
title bar, and Windows' invisible resize borders) and keeps the whole outer frame on
the monitor work area it overlaps most, moved and shrunk just enough to fit. The
960×480 minimum applies to the inner size, like `minWidth` and `minHeight`. It sets
the position before the size, so a logical size uses the target monitor's scale.
On Linux, sizes come from GTK, because on Wayland tao counts the title bar and shadow
that GTK draws as content, and a restored window would grow on every launch.
With no overlapping display, the window keeps its size within its current display
and is centered there. A missing, oversized (over 1024 bytes), non-regular, invalid,
or out-of-range file keeps the size from `tauri.conf.json` at the platform's
default position.

The remembered frame starts as the saved frame, not the fitted one, and changes
only on real move, resize, and maximize events. A session without changes keeps
the file as it was, such as a frame on a display that is unplugged for now. The
events caused by the startup placement arrive after setup and are ignored until the
window first differs from that placement. On macOS, a frame fitted to fill the
work area reads as maximized, and that does not count as a change either. With no valid file, the remembered frame
starts as the window's opening frame, so maximizing right away still keeps a
normal frame to return to, but nothing is written until something changes.

On Linux under X11, the window manager adds its frame and chooses a position only
when the hidden window is first shown. Setup therefore reads the chrome as zero. A
frame fitted to fill the work area is then too large by the window manager's frame,
and the window manager shrinks it; a startup echo may be up to 64 logical pixels
narrower and shorter than the applied frame, at the same position. Without a saved
file, the frame read before the window is shown is not where it appears, so the
first frame observed becomes the opening frame without being written.

Move and resize events update the remembered frame on the main thread, except
while the window is fullscreen or minimized. While maximized, the last normal
frame is kept so unmaximizing after a restart returns to it. A writer thread
saves the frame once events pause for 500 ms, through the same synced
temporary-file replacement as zoom, and `RunEvent::Exit` writes any change still
pending on the main thread, waiting for a write in progress. Unchanged frames are
not rewritten. Read, restore, and write failures are logged and never block
startup or enter the audio transaction protocol.

`zoom-changed` broadcasts `{percent, revision, warning, nativeShortcuts}` after an
applied change;
`zoom-error` reports native menu failures. `zoom.js` installs listeners before
reading state and ignores old revisions. It serializes frontend requests with one
active request and at most 32 pending actions per window. Initialization failures
unregister any installed listeners, disable Settings zoom, and clear published
zoom geometry so native coordinate drops cannot use a stale scale. macOS menu
accelerators
own Cmd−/=/0; shifted '+' has a frontend fallback if AppKit passes it through.
macOS setup identifies native Full Screen candidates by their action selector,
links them to Tauri submenus by their current titles, and retains the chosen handle
for later updates. If a candidate's native title differs from Tauri's title, it is
ignored; when none can be linked, setup adds View with Full Screen and zoom actions.
Menu installation errors are logged and leave `nativeShortcuts` false rather than
aborting startup or recovery. Setup runs startup recovery before any cosmetic step.
A failure restoring saved zoom, aligning the macOS window controls, installing the
macOS native file-drop handler, or adding the macOS Settings… menu item is logged
and startup continues. Replacing the macOS Quit menu and installing the handler for
quits that macOS delivers itself remain fatal because those quits would otherwise
skip the unsaved-changes prompt. With `nativeShortcuts` false, macOS handles
Cmd−/=/+/0 in the shared frontend handler; Settings and native zoom commands remain
usable. The frontend reports that the native zoom menu is unavailable.
Windows/Linux use frontend Ctrl−/=/+/0 without adding native menus.
Zoom events refresh virtualized geometry and cancel transient selection/column
drags without committing active edits. The Settings dropdown follows native state
and rejects unsupported selections before invoking IPC; native validation remains
authoritative.

## Native lifecycle and security

Production builds register a single-instance plugin first. Later launches forward
supported audio/folder arguments to the active window. The first launch reads its
arguments with `args_os`; a non-Unicode argument, or one whose canonical path is
non-Unicode, counts into the same rejected report as the native queue limits. Frontend readiness and the
pending path queue share one mutex-protected transition: paths accepted before the
transition are returned once by `take_pending_open_paths`, while paths accepted
after it are emitted through `open-paths`. `startup-open.js` is the frontend half of
this protocol. It does not make that transition
until the `open-paths`, `open-paths-rejected`, and `track-load-progress` listeners are installed, so a
fast startup import cannot finish before its result listener exists. The footer
shows "Ready." after recovery clears and pending file opening is initialized,
unless an import or another action has already supplied a status. Listener
registration is retried once, and persistent integration failures are reported in
the status bar. The native window starts hidden. Before revealing it, the pre-paint initializer obtains the native recovery
status and selects the editor or recovery presentation, avoiding an unstyled,
wrong-state, or system-theme flash. Frontend reveal is retried after a short delay;
a native two-second watchdog reveals any window that remains hidden. End-to-end builds use an isolated transaction
directory supplied through `VAUTA_E2E_APP_DATA_DIR`; production always uses the
platform application-data directory. On
macOS, this uses the window reveal's built-in key-window transition rather than
following it with a second focus transition that could visibly adjust placement.

File and transaction contents are flushed on every platform. Parent directories
are also flushed: macOS and Linux use the standard file API, while Windows opens a
directory handle with `FILE_FLAG_BACKUP_SEMANTICS` and calls `FlushFileBuffers`.
Failure to open or flush any directory is reported as a transaction error.
It opens at 1240×720 logical pixels and can shrink to 960×480. Zoom above 100%
gives narrower CSS viewports, down to 640 CSS pixels at 960 points and 150%. On macOS, the main
window uses an overlay title bar with its visible title hidden. Standard native
traffic lights sit at the left of the fixed 48-CSS-pixel toolbar. The main-window
configuration override lives in the macOS branch of `run()`; Windows and Linux
retain their native title bars, which take the theme chosen in Settings: `theme-init.js`
sets it before the window appears, and `settings-panel.js` after each change. Their title
gets a dot while edits are unsaved. AppKit button sizes and spacing stay unchanged.
Native startup, resize, zoom application, and unsaved-marker changes center the
controls vertically against the zoomed toolbar. AppKit resets the controls when
`setDocumentEdited` changes, so alignment first runs any pending title bar
layout. No `trafficLightPosition` is configured because Tao would reapply its fixed inset during drawing. The frontend reserves 72 native points
before its normal toolbar padding, converted to CSS pixels through current zoom.
Resize events trigger one coalesced `isFullscreen()` query at a time, discarding
obsolete results. Fullscreen removes the reservation so Open returns to the left
edge; AppKit owns fullscreen control placement. Recovery mode has a separate
48-CSS-pixel drag region above its scrollable content while the command toolbar is hidden.
Both drag regions use Tauri's built-in deep drag handling, which excludes
interactive controls and owns double-click maximization without a second DOM
handler.
In the toolbar, Open aligns left,
selection actions permanently occupy the flexible center, while history, Find,
Tools, save, and settings actions align right. The status bar's right side shows
the selected-cell count ("N cells selected", only while cells are selected), the
track count, and then the unsaved-tracks badge, which takes the corner below
Save all. It still describes the selection group through
`aria-describedby`. The toolbar holds only fixed-width buttons, so nothing in it
changes width while you edit.
The Save button uses the same font weight when enabled and disabled so its text
does not resize the toolbar when its state changes. Find's chevron menu opens
either Find or Find and replace without displacing the selection controls.

`toolbar-fit.js` chooses toolbar labels by measurement, not viewport breakpoints,
because zoom, the window-control inset, fullscreen, and label text all change the
room the buttons need. A `ResizeObserver` on the toolbar sets `data-compact` to
the first entry of a fixed list that fits with 16 CSS pixels on each side of the
selection group: all labels, then selection actions as icons, then Remove, Find,
and Tools too, then Open and Save all too, with tighter padding. Controls never
move or disappear, and a collapsed label stays in the accessibility tree as the
button's name. The density depends only on the toolbar's size, so selecting
cells never changes labels. Below 760 CSS pixels the Find bar puts its count in a
slot after the field, shows Replace as an icon, and narrows the field with the
viewport so every Find control stays on one centered row. The
fixed settings action opens a non-modal appearance panel; the Auto/Light/Dark
theme selector uses the pre-paint `vauta-theme` storage contract, falls back to
the legacy boolean `vauta-dark-mode` key when `vauta-theme` is absent or
unrecognized (cleaning the legacy key on the next explicit choice), and tracks
the operating system's appearance live while Auto is selected. The Automatic
Filename Formatter window follows the stored theme and appearance changes while
it is open. The canonical resolution (`resolveTheme` / `isDarkTheme`) lives in
`track-state.js`; `theme-init.js` keeps a minimal synchronous copy to guarantee
the theme class is applied before `styles.css` paints. Theme colors, radii,
shadows, the spacing steps, the five type sizes, control heights, icon sizes, the
focus ring, and motion durations are defined in `tokens.css`, which both windows
load after `theme-init.js`. The palette is Graphite: surfaces, text, and lines are
pure grays in both themes, so cover art and the state colors carry the color.
Window stylesheets use those tokens instead of new
pixel values, and `test/visual-system.test.js` checks that the control and dialog
rules the two windows share stay identical. `theme-init.js` also adds the
`window-inactive` class on the window's `blur` event and removes it on `focus`;
a window starts without it. Under that class `tokens.css` turns the selection
fill, the selection outline (`--selection-edge`), and the focus ring gray, and
both stylesheets draw the default button like a plain button. Find, unsaved, and
error colors do not change. While the grid is scrolled down, `main.js` sets
`scrolled-down` on it, and the header casts a short gradient (`--header-shadow`)
onto the rows beneath; the class changes only when the list leaves or returns
to its top.
The Vauta toolbar's Tools dropdown invokes the native command that creates or
focuses one 940×680 Automatic Filename Formatter window. The secondary window
uses the same CSP and narrowly extended window-label capability.

The macOS combined Open panel deliberately leaves native file-type filtering
unset so AppKit keeps directories selectable alongside files. Every returned path
still passes through the existing bounded importer, which accepts MP3, M4A, and FLAC files and scans
folders while classifying unsupported files.

All close routes, including macOS Quit, are intercepted until the frontend
authorizes an exit. macOS delivers some quits itself: Quit in the Dock menu, a quit
Apple Event such as the one Homebrew sends, and logout, restart, or shutdown. Tao's
application delegate does not implement `applicationShouldTerminate:`, so
`quit_macos.rs` adds it. The method always emits `exit-requested`. AppKit drops, without
asking the delegate, any quit that arrives while it waits for an answer. When the editor
window is marked as edited or a file operation runs, the method therefore refuses the quit
at once and brings the editor forward, so a later quit asks again. Otherwise it tells
AppKit to wait (`NSTerminateLater`), because input that is still being typed may need the
prompt. An approved exit answers yes. The frontend calls `decline_quit` as soon as it needs
the prompt or has to finish an operation, which answers no and brings the editor forward.
AppKit therefore never waits on the prompt itself. A declined logout, restart, or shutdown
is cancelled, and the user starts it again after resolving the edits; with nothing unsaved
it continues. If the frontend does not answer within 5 seconds, the quit is declined,
because an unresponsive editor may hold unsaved edits.

Windows asks each window with `WM_QUERYENDSESSION` before it signs out, restarts, or
shuts down, and tao answers yes. `quit_windows.rs` answers no while the editor has
unsaved edits or a file operation runs, gives Windows the reason to show
(`ShutdownBlockReasonCreate`), and emits `exit-requested` so the prompt is ready.
A Linux session ends without asking windows at all, so `quit_linux.rs` registers a
logout inhibitor as soon as the first edit is unsaved and removes it once none is. It
calls the GNOME session manager directly, because GNOME lists only apps it can match to
a `.desktop` file and GTK has no application ID to send. Otherwise it uses
GTK's own request, which reaches Xfce's session manager, or the desktop portal in a
sandbox.

The Content Security Policy permits only packaged content,
Tauri IPC, local asset images, and data images. Asset-protocol access is scoped to
temporary Vauta cover files. The frontend capability lists its core permissions
explicitly: event listen and unlisten, the fullscreen query, and toolbar-region
dragging and double-click maximizing. It never grants `core:default`, the menu or tray API, or event emission,
so a webview script cannot replace the app menu (dropping the Quit replacement that
runs the unsaved-change prompt) or forge internal events such as
`filename-rename-finished` or `exit-requested`. Tauri's drag-region script calls
`internal_toggle_maximize` on double-click, so that permission stays granted. App
commands registered on the Rust side are governed by the command handler, not the
capability ACL, so this narrow list does not affect `invoke` of Vauta's own
commands.

The test-only commands `set_e2e_save_delay` (up to 2,000 ms) and
`set_e2e_commit_failure` inject bounded save delay and commit/revocation failures
for deterministic desktop regressions.
On macOS, `set_e2e_drop_paths` seeds a bounded native snapshot through the test-only
named drag pasteboard for synthetic browser drops, and `set_e2e_artwork_zoom` sets bounded
50–200% native page zoom. `set_e2e_artwork_drag_hint` classifies isolated pasteboard
file URLs and emits production hover hints without creating drop snapshots.
`dispatch_e2e_menu_key` exercises the actual AppKit menu accelerator path and
`get_e2e_zoom_menu` reads its enabled actions, and
`set_e2e_zoom_window_size` sets bounded logical sizes for fixed-window zoom tests.
The E2E-only `VAUTA_E2E_ZOOM_MENU_CASE` startup faults (`localized`, `missing`,
`divergent`, or `unavailable`) exercise submenu discovery, creation, native-only
title divergence, and nonfatal installation failure. Normal builds never inspect
this variable.
`set_e2e_file_clipboard` installs one or two file URLs
alongside a competing TIFF icon for artwork-paste regressions.
`set_e2e_cover_export_path` answers the native Save dialog of `extract_cover_art`, which
WebDriver cannot drive. A directory makes the export write `cover.<extension>` there, and
`null` simulates a cancelled dialog. Until it is called, the real dialog opens. These
commands are absent from normal builds.

The `e2e` Cargo feature replaces the single-instance plugin with an embedded
WebDriver server. It also registers `force_activate_window`, which activates the
native window (makeKeyAndOrderFront plus activateIgnoringOtherApps). macOS may
deny the launch-time activation of a programmatically spawned binary, leaving
`:focus-within` styling dormant; journeys call `force_activate_window` before
asserting focus-dependent presentation. The harness also activates every window
through that command after opening its WebDriver session and waits until it owns
focus before starting each sequential journey. An acknowledged activation request
that does not acquire focus is retried within the existing five-second deadline.
`e2e/app-process.js` awaits graceful or forced child exit before fixture deletion.
E2E editor and formatter webviews use
nonpersistent browser storage so test preferences cannot change real preferences;
normal builds retain their persistent storage. Neither the activation command nor
the E2E feature is included in a normal development or production build.
The desktop suite emits events from the webview to drive import, close, and
recovery journeys. `src-tauri/build.rs` loads `capabilities-e2e/e2e.json` only when `CARGO_FEATURE_E2E` is set, so the event-emit and window-read
permissions the harness scripts call never reach a normal development or production
build. The production capability stays active in both builds.

## Runtime limits

| Limit | Value |
| --- | ---: |
| Unique imported tracks per process | 50,000 |
| Waiting import requests | 32 |
| Paths per import request | 50,000 |
| Native queued OS-open paths / path text | 50,000 / 4 MiB UTF-8; each path at most 32,768 bytes |
| Frontend deferred OS-open paths / path text | 50,000 / 4 MiB estimated UTF-16; each path at most 32,768 code units |
| Text in one import/save/formatter-discovery/plan request | 64 MiB after IPC deserialization |
| Recovery record bytes / entries | 64 MiB during serialization and reading / 50,000 |
| Recovery records per workflow | 50,000 |
| Retained recovery errors per workflow | 8, each at most 16 KiB |
| Shared save/formatter transaction error | One 16 KiB detail plus short per-track references |
| Tag-read workers | 1–8 |
| Rust import result batch | 512 tracks |
| Retained scan failure details | 100 |
| Concurrent frontend artwork loads | 4 |
| Pending frontend artwork loads | 128 |
| Temporary artwork cleanup paths per request | 512, plus the 64 MiB text budget |
| Thumbnail cache entries | 512 |
| Parsed-tag cache entries | 512 |
| Parsed-tag cache retained bytes | 128 MiB |
| Thumbnail size | 128 px |
| Encoded artwork bytes | 32 MiB |
| Retained M4A item-list data | 128 MiB cumulative |
| M4A preflight container nesting | 64 levels |
| Encoded ID3 metadata / cumulative FLAC metadata | 128 MiB |
| Decoded ID3 frame data plus frame overhead | 128 MiB per tag, shared across frames and nested chapter/contents frames |
| ID3 frames / chapter nesting | 65,536 frames / 16 levels |
| Measured metadata retained after parsing | 128 MiB per file; unmeasurable payloads rejected |
| Measured metadata retained before writing | 128 MiB; unmeasurable payloads rejected |
| One FLAC output block | 16,777,215 bytes (24-bit format limit) |
| Artwork pixels | 40,000,000 |
| Artwork decode allocation | 160 MB |
| Normalized artwork maximum axis | 3000 px |
| Clipboard text | 4 MiB |
| Parsed clipboard cells or planned paste updates | 250,000 |
| Find query length | 256 UTF-16 code units |
| Replacement text length | 256 UTF-16 code units |
| Retained find matches | 200,000 in Spotify, 350,000 in Apple Music, or up to 1,350,000 in a Custom layout showing every field (visible searchable fields × 50,000 tracks) |
| Quoted clipboard cell scanning | 4 characters scanned per clipboard character, after which quotes read as plain text |
| Editable tag field length | 65,536 UTF-16 code units; 262,144 for Comment and Lyrics. Validated on native metadata reads and before save staging, and an import error names the field |
| Live session text reservations | 128 MiB for current/saved tag values and source paths |
| Folded find search index | 32 MiB estimated strings and entry overhead; uncached fields still searched |
| Planned replacement result text | 128 MiB before atomic session admission |
| Combined undo/redo history | 50 actions and 64 MiB estimated data |
| Undoable replacement patch | 32 MiB estimated retained patch data |
| Undoable cover changes in one Clear or Paste (including a row Paste with a cover) | 200 original covers, each up to 32 MiB on disk |
| Filename pattern | 256 UTF-16 code units |
| Filename formatter entries, including failures | 50,000 |
| Filename formatter tag-read workers | 1–8 |

The image CSP allows `asset:` and Tauri's default Windows asset origin,
`http://asset.localhost`, while the asset scope remains limited to temporary Vauta
covers. Staging flushes open writable handles on Windows; Unix retains read-only
handle support for filename-only saves.

These are specific input and retention bounds, not a total process-memory guarantee.
IPC values already exist when command-level request validation runs. Decoder
scratch space, object overhead, active-operation snapshots, and concurrent readers
add memory beyond retained-data budgets.

ID3 reads snapshot only the bounded tag bytes, validate actual decompressed output
with a shared budget, and parse that same immutable snapshot with the exactly pinned
`id3` 1.17.2 parser. The preflight handles ID3v2.2/2.3/2.4, whole-tag and per-frame
unsynchronisation, compressed frames, ID3v2.4 extended headers, and nested
CHAP/CTOC frames. It refuses ID3v2.3 extended headers: ID3v2.3 sizes them without
the 4-byte size field, but the pinned parser reads them the ID3v2.4 way, skips too
few bytes, and returns a tag with no frames. It counts nested decoded data and 256 bytes per frame conservatively;
declared decompressed sizes never authorize an allocation. ID3v1 fallback reads
only its fixed-size trailer. All format adapters reject measured retained
metadata beyond 128 MiB after parsing as well as their format-specific preflights.
Malformed tag/frame sizes, truncated snapshots or trailing frame headers, and
non-synchsafe sizes fail closed. Vauta does not expose partial tags from these
inputs even when the dependency can recover them. This prevents save preparation
from silently discarding unread metadata.

The session text budget reserves two UTF-16 copies at each field's largest
admitted length, including hidden fields. It also reserves source parent paths
with room for a native 255-character sibling rename. Reservations stay until a
track is removed, so a save acknowledgment of an earlier submitted value cannot
increase the reserved amount. Imports reject over-budget rows with an access
issue. Patches, paste, replacement, and undo/redo pass atomic admission before
mutating tracks or history. Rejected history replay keeps its action available.
Artwork references follow their separate bounded ownership/cache protocols.

The folded search cache stops adding entries when its byte budget is full and
keeps the ones it holds; invalidating an entry frees room for another. Find
scans tracks in the same order each time, so evicting the oldest entry would drop
the one the next scan needs first: with every Custom column shown, that made
each repeat scan of 50,000 tracks slower than the first (about 1 s against 0.13 s
now, in `npm run benchmark:performance`). Search still visits every admitted
track and computes uncached fields as needed.
Replacement checks its projected field length before constructing expanded text
and bounds accumulated result text before planning more changes.

Native OS-open admission counts pending paths and bytes across startup events.
Rejected counts remain pending until the frontend listeners are ready, then emit
through `open-paths-rejected`. The frontend applies its own aggregate deferred-path
budget during recovery and after startup. Successful native import admission
releases that frontend batch's bytes; rejected handoffs retain them for retry.
Queue-limit rejections appear once per batch in a session-level status message.
They are not attributed to an unrelated import job. Native path limits count
UTF-8 bytes; frontend limits count UTF-16 storage. Each layer must admit a path.
After readiness, native admission bounds each emitted batch rather than retaining
a cumulative queue; the frontend bounds all paths still waiting for import.

Recovery limits bound distinct stages: record reads retain at most 64 MiB of
encoded JSON (plus one byte to detect excess); collection stops at 50,000 journal
paths before sorting; deserialization materializes at most 50,000 typed entries.
An individual entry can still allocate within the record byte limit. Inner
rollback, cleanup, and directory-flush loops retain at most eight truncated error
messages, as do outer recovery loops. These are processing and retained-data
limits, not a total heap bound or a bound on every temporary error string.

The Find match bound is derived from one match per searchable field per admitted
track, rather than truncating results. Spotify exposes four searchable fields,
Apple Music seven, and Custom up to 27. Failed durable record writes remove their partial file
and flush that deletion; a failed cleanup remains an explicit error.
