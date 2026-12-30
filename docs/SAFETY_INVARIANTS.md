# Safety invariants

These are behavioral contracts inferred from the implementation and tests. Treat
them as requirements unless a product decision explicitly changes them. A change
to an invariant must update the implementation, focused tests, end-to-end coverage
when appropriate, and this document together.

## Files and saves

1. Never write metadata changes directly to the only copy of a user's audio file.
2. Never modify an original during per-track preparation.
3. Never overwrite an unexpected destination file.
4. A failure after batch installation begins must either roll back every prepared
   track or retain enough durable recovery state to retry on startup.
   Rollback must durably revoke any visible commit marker before changing installed
   files, then record a durable restoration phase before restoring originals;
   a retry must never delete an already-restored original. Ambiguous legacy states
   retain their journals and files. An unresolved in-session rollback also blocks
   subsequent native mutations until recovery succeeds.
5. A committed replacement must not be reported as failed only because cleanup
   failed.
6. Startup must attempt every pending save and filename-rename recovery. If any
   transaction remains unresolved, Vauta must still reveal a recovery screen but
   must not drain imports or accept native file mutations. Only a successful,
   serialized retry may unlock the editor; no journal is ignored or deleted as an
   override. Save and formatter apply must re-verify recovery readiness after
   acquiring the shared mutation lock, before beginning file mutations.
   Pre-journal staging files are recoverable only through exact durable preparation
   manifests; unknown `.vauta-*` siblings are never deleted heuristically.
   A preparation manifest can be removed only after every recorded artifact has
   been durably deleted or transferred to a durable transaction journal.
7. An absent ID3 tag or FLAC Vorbis Comment block is valid; unreadable or
   malformed ID3/M4A/FLAC metadata is not silently replaced. An ID3v2.3 tag with
   an extended header is refused on read, because the pinned parser misreads its
   size and would return an empty tag that a save writes over the real frames. Metadata rewrites
   for MP3 canonicalize to ID3v2.4 and strip any legacy ID3v1 trailer, preserving
   pure audio payload bytes. The tag may carry zero padding: it fills the existing
   tag region when the new tag fits, and otherwise adds 2 KiB. Padding stays in the
   tag region and never touches the payload. The replaced region is the 10-byte
   header, the declared body (which includes any extended header), a v2.4 footer
   when its `3DI` marker is present, and the zero bytes after it. Vauta computes
   this region itself, because the pinned `id3` crate subtracts the extended
   header from the body and ignores the footer, which would leave old-tag bytes in
   front of the audio. Vauta declares the whole region in the header of the staged
   copy before the crate writes, and never on the original file.
8. Audio payload bytes must survive tag and artwork changes.
9. A partial preparation failure may coexist with a successful transaction for the
   remaining files. Frontend saved baselines must update only for reported
   successes. Native admission failures remain per-track, with original request
   indexes; duplicate canonical sources never reach staging.
10. Filename validation and collision comparison must stay portable across
   case-insensitive and Unicode-normalizing filesystems. Grid editing, paste, and
    Find/Replace must reject empty, whitespace-only, and dot-only filename stems
    before applying edits; native filename validation remains authoritative.
11. Filename swaps within one prepared batch must remain possible.
12. A filename-only save (all supported metadata and artwork unchanged) may stage a
    sibling hard link instead of a rewritten copy. It must preserve the original
    bytes and tag version, apply only to regular files, and still pass through the
    recoverable transaction, including swaps and interrupted-rename recovery.
13. Changing tag layouts, including the Custom layout's columns, must not discard
    hidden values, saved baselines, dirty fields, or history. Hidden dirty fields
    remain part of Save all.
14. A tag field is rewritten only when its requested value differs from the file,
    so a value read from the file is always accepted back unchanged. The one
    exception keeps the shown value: an MP3 tag write moves ID3v2.3 date frames
    that have no ID3v2.4 frame to it. Each field kind's validation (number, date,
    flag) is repeated natively.
    Changing a track or disc number preserves an existing total, clearing it removes
    both number and total on every supported format, and a total without its number
    is refused. After applying the changes, a save reads every field back from the
    prepared metadata, before writing the staged file, and refuses the file unless
    each equals the value the frontend will record as saved.
    A number of `0` read from a source file or requested on save is treated as a
    blank field (the format's unset sentinel) rather than rejected.
15. M4A saves rewrite only iTunes-style metadata items. Chapters, unknown
    container data, and every AAC/ALAC `mdat` payload byte remain unchanged.
16. M4A accepts track numbers only through 65,535. Untouched `covr` images remain
    intact; an explicit artwork change follows [Artwork](#artwork) rule 2.
17. FLAC saves change only supported Vorbis Comments and, when requested, PICTURE
    blocks. Encoded frames, STREAMINFO, vendor text, unrelated comments, seek
    tables, cue sheets, application/unknown blocks, and padding remain intact.
18. Every format displays all of a text field's stored values, joined with `; `, so
    no value is hidden from the user. A FLAC field stored under two spellings of
    its key reads the first spelling that holds a value. Number fields and
    Compilation show their first stored value. Untouched multi-value fields keep
    their values and form. Editing a text field saves one value exactly as typed;
    number, date, and flag fields save their normalized value. A line break
    survives editing: only a multi-line field opens a value that contains one.
    Track and disc totals survive number changes and are removed when their number
    is cleared.
19. FLAC output must fit each 24-bit metadata-block length before any rewrite.
    An ordinary save must reject a missing, invalid, or stale source revision from
    import/the latest successful save before staging. An explicit authoritative
    retry may supply the disk revision reported by a pre-staging stale-source
    failure. It must retain a valid original baseline and reject any mismatch with
    that expected disk revision; it never disables subsequent fingerprint checks.
    Revision tokens must contain exactly 64 lowercase hexadecimal characters in
    both native validation and frontend retry selection. Later fingerprint failures
    must not grant overwrite authorization during staging or transaction rollback.
    Import must verify a stable fingerprint across its metadata read, and successful
    saves must acknowledge the installed revision.
    Preparation must revalidate source fingerprints across reading, staging, and
    the original-to-backup move; changes beyond the accepted revision must not be
    overwritten.
20. M4A item-list bounds, container depth, and artwork size are validated without reading media
    payloads before retained metadata is allocated. FLAC Vorbis Comment counts
    must be possible within the validated block bytes before reserving entries.
21. Metadata staging must preserve source file permissions. FLAC stream-copy
    staging must not make a private file broadly readable when installed.
22. ID3 parsing must use the same bounded byte snapshot that passed decoded-data
    validation. Compressed frames and nested chapter/contents frames share one
    budget; declared expanded sizes are untrusted. Limit nesting and frame counts
    before invoking the dependency. Reject oversized decoded retention on every
    audio-format read. Native import output and save staging enforce the editable
    field-length limit independently of the frontend. FLAC follows the same rule:
    one pass over the file validates each metadata block, and the tag is built from
    those validated bytes without reopening the file.

Before changing save code, read `prepare_save`, `save_tracks_blocking`, and all
journal and recovery helpers in `save_transaction.rs`, plus `journal.rs` and
`fs_durable.rs`, which the filename rename transaction also uses, and their Rust
tests as one unit. Filename
validation and destination conflict rules are in `filename_rules.rs`, which the
Automatic Filename Formatter also calls.

## Automatic Filename Formatter

1. Previewing a filename pattern never changes a file and retains at most 50,000 entries.
2. Tags used in the filename pattern need values saved on disk, including for
   open editor tracks. They are checked per file; one failure does not hide or invalidate
   unrelated eligible files.
3. Native filename pattern parsing, sanitization, length/reserved-name validation, and
   portable conflict comparison are authoritative. A name that differs from the
   proposed one only by Unicode normalization is Unchanged; a case-only difference
   is still a rename.
4. A reviewed plan is opaque, bounded, single-use, and revalidates each source and
   destination after acquiring the shared file-mutation lock.
5. Filename formatting never rewrites ID3/M4A/FLAC metadata or audio bytes.
6. All prepared sources move to unique sibling temporary paths before any target
   is installed, preserving swaps and case-only renames.
7. Any failure after temporary moves begin rolls the prepared set back or retains
   a durable journal for startup recovery. Unexpected destinations are never
   overwritten.
8. Open editor tracks adopt committed path mappings. A clean filename follows the
   disk rename; an unsaved filename edit remains dirty against the new disk name.
9. New main-window import actions and saves are blocked during an active rename.
   Natively, apply refuses to start while an import is running or queued, and an
   import request is refused while a rename holds the lifecycle, so late-arriving
   rows cannot point at paths a rename has moved. File
   fingerprints and destinations are revalidated after the shared mutation
   lock is acquired. Application exit is deferred natively, and the formatter
   window itself cannot close during apply.
10. Batch transaction failures retain one UTF-8-safe detail of at most 16 KiB;
    peer failures reference it instead of duplicating it across the batch.
11. Frontend file membership is explicit and independent of an opaque native plan.
    Pattern changes must not rescan folders or reintroduce removed files. Removing
    a preview row never deletes the source file.
12. Discovery and planning are serialized. Membership or pattern changes invalidate
    the plan immediately, stale asynchronous results cannot replace newer state,
    and apply remains exclusive. A queued edit must not leave an old plan eligible.
13. Rename requires explicit confirmation of the current preview. Cancel has initial
    focus, and Cancel or Escape changes no files. Refreshing the preview or
    retrying problem files must never apply automatically.
14. Successful renames update the formatter's source paths as well as open editor
    paths, so later pattern edits use the committed files.

## Track identity and editing

1. Track IDs are stable for the session; visible row numbers are not identities.
2. Sorting, removal, and incremental import must rebuild ID/row indexes.
3. An async edit or artwork operation must resolve its original stable target, not
   whichever track later occupies that row.
4. Dirty state is derived from the current value versus the latest successful disk
   baseline.
5. Undo/redo must not replay stale `dirty`, `dirtyFields`, or `coverChanged` flags.
6. Saving, undoing, and partially failing a save must leave each track's dirty state
   independent and correct. Save and Quit resolve active inputs and await admitted
   async edits. Baselines come from submitted values, never mutable completion-time
   state; artwork in submitted snapshots remains retained until completion.
7. Selective revert must use stable track IDs and the latest successful save
   baseline. Restoring saved artwork must not depend on a temporary path still
   existing.
8. Removing a row never deletes its source file and warns before discarding dirty
   changes. Undo never restores a second live row for an already-open canonical
   source or overwrites that live row's edits. Redo removes only restored rows.
9. Find results use stable track IDs and fields, including empty-field matches,
   search the in-memory session rather than mounted rows, never replace the user's
   editing selection, and never jump to a different result merely because an edit
   removed the current match.
10. Find and replace must prepare a complete stable-ID patch before mutation,
    preserve selection, move the viewport only for explicit navigation, insert
    replacement or fill text exactly as typed (number, date, and flag fields take
    its normalized value), and never partially apply Replace
    all or Fill all. An empty-field fill must recheck every target against the
    current session before planning it.
11. An undoable replacement or fill is one patch. A replacement or fill beyond the
    explicit undo budget requires confirmation and must clear both history stacks
    before it is applied without undo.

Pure state transitions belong in `track-state.js`, where they can be executed
without Tauri or a DOM.

## Artwork

1. Untouched artwork preserves all original picture frames and bytes.
2. Vauta shows and edits one cover per track: the first supported front cover, or
   else the first supported picture. A new cover replaces that picture and any other
   front cover, and keeps every other picture. M4A images have no type, so the new
   cover goes first and the rest keep their order. Clearing the cover removes every
   picture, because any left behind would be shown as the cover.
   A file may hold several pictures of one type, or several timed lyrics (`SYLT`) of
   one language and content type. The pinned ID3 parser keeps only the last, so
   `id3_limits.rs` must put back the ones it drops.
3. Import must not extract full-size artwork eagerly.
4. Format-appropriate byte, dimension, pixel, and decoder-allocation limits must
   apply on every ingress and egress path, not only the file picker. Encoded files
   use the encoded-byte limit; native clipboard images use the decoded-pixel and
   allocation limits.
5. Pasted artwork is read and normalized by the native clipboard pipeline; do not
   round-trip it through frontend binary IPC or introduce Base64 expansion.
   The exception is the cover of a row Vauta itself copied with its Art cell. That
   cover comes from a session temporary file, not from the system clipboard image,
   and only while the clipboard's change count and text still
   equal what Vauta recorded right after writing that copy. Any other case pastes
   text only (or, for an Art-only selection, the clipboard image). Linux has no
   change count, so Vauta's text carries a private format that names the copy;
   another app's copy must read as a different count.
   A copied file is authoritative over the image/icon data that comes with it:
   read exactly one validated local image file or fail without pasting its icon.
   On macOS, actual drops use the browser drop event's cell and validated paths
   captured from that exact native drag session before WebKit releases it.
   Never substitute a shared drag pasteboard, delayed mouse position, or `:hover`.
   Consume blocked drops too; retained snapshots must be one-use and bounded.
   Images outside artwork cells must not fall through to audio import.
   Coordinate fallback on other platforms follows the pinned backend's units;
   the Tauri position type alone does not establish their units or origin. The
   release target must be fixed before asynchronous artwork normalization;
   sorting or importing must not redirect a pending drop to a different track.
   Hover decoration is advisory and must never determine the release target,
   change selection, or admit an artwork edit. Retain at most one preview target
   and one scheduled hover callback; discard stale session hints and callbacks.
6. Temporary artwork cannot be removed while referenced by a live track, undo/redo
   action, preview, clipboard copy, save, or other active async operation. A
   clipboard copy includes the row snapshot of a copy that carried its cover. It
   holds one active reference from the copy until the next Vauta copy replaces it
   or a paste finds the clipboard has changed, and releases it through the same
   active-path protocol as every other owner.
7. Cleanup may delete only paths inside the current process's cover directory.
   Each request is limited to 512 paths and the native aggregate text budget;
   reject oversized requests before deletion. Frontend cleanup batches requests
   and rechecks reachability before each batch.
   Startup cleanup must also preserve recent sibling run directories that may
   belong to another active process.
8. Thumbnail cache keys derive from content, duplicate work is coalesced, and cache
   growth is bounded.
9. The parsed-tag cache (`tag_cache.rs`) keys by path plus a length, modification-time, volume, and
   file-number fingerprint, so a rename that swaps same-size,
   same-mtime files cannot serve another file's artwork. It serves only preview and full-quality extraction reads, is bounded in entries and
   comprehensive retained-frame bytes, never caches read errors, oversized entries,
   unmeasurable frame variants, or unfingerprintable paths, and is
   invalidated for every path a save can rewrite. An in-flight miss must verify its
   pre-read generation and post-read fingerprint before insertion so subsequent
   reads cannot be served data older than the latest successful save for that path.
10. Generated clipboard text is byte-bounded before it is joined or written.
    Clipboard cell counts are checked before allocating the parsed matrix; writable
    paste targets are bounded before update objects or history are constructed.
    Rejection applies nothing. One trailing line terminator in external clipboard
    text is treated as absent so a copied cell or row does not add an empty row.
11. Keyboard, toolbar, and context-menu clipboard reads snapshot stable track
    targets before awaiting native data.
12. Undoing a cover change needs each original extracted to a temporary file of up
    to 32 MiB, so one Clear, image Paste, row Paste with a cover, or cover picker action preserves at most
    `maxUndoableCoverChanges` (200) originals. Only tracks whose embedded artwork
    is not yet extracted count. A larger change requires confirmation before any
    extraction. After confirmation the whole action, including text cells in the
    same selection, is applied without an undo entry, both history stacks are
    cleared as for an over-budget Replace all, and covers that no track or action
    references are queued for cleanup. Cancel changes nothing and releases a
    pasted or picked file that was not installed. The limit applies per action; the
    history action limit bounds how many such actions undo retains. At or below the limit, the status bar
    reports "Preparing original cover art (n of N)…", throttled to one update per
    100 ms. Single-track drop and a single-cell cover picker action extract at most
    one original. A picker action over several selected cover cells snapshots their
    track IDs before the dialog opens and follows the same per-action limit.
    A row Paste with a cover validates the text before it extracts any original or
    asks for confirmation, then applies text and cover in one patch. One Undo
    restores both, and Cancel or a rejected value pastes neither. Unselected
    destination Art cells keep their covers.

## Imports and responsiveness

1. Import requests run FIFO and do not overlap.
2. File scanning and tag reads remain off the UI thread and bounded in concurrency,
   queues, retained failures, and session size.
3. Parallel reads must emit tracks in deterministic scan order.
4. One inaccessible path does not abort the accessible remainder of a folder.
   Discovered symlinks are not followed and are counted as unsupported with a
   bounded explanatory issue. Explicit symlinks to regular files remain supported.
   Session-registry admission requires a regular file and lossless Unicode in
   both the supplied and canonical paths. Non-Unicode picker selections must
   produce an error rather than being silently dropped or lossily retargeted.
   Non-Unicode launch arguments to the first instance must not crash startup;
   each is counted into the rejected report. A second launch is parsed by the
   single-instance plugin, which Vauta does not control.
5. Import reporting retains exact unsupported, duplicate, access, and tag-read
   totals while the combined path-and-reason details remain bounded. It must not
   invent reasons for paths left unvisited after the session safety limit.
6. Incremental arrivals must not clear selection or invalidate an active edit.
7. The grid mounts only a windowed subset of large collections.
8. Stale off-screen preview work is disposable; deliberate full-quality operations
   are not.
9. Find query and match retention stay explicitly bounded and must not defeat grid
   virtualization by mounting the complete session. At 50,000 admitted tracks,
   one match per searchable field yields at most 200,000 Spotify matches,
   350,000 Apple Music matches, or 1,350,000 matches in a Custom layout showing
   every field; results are not silently truncated. Empty-field
   matches add at most one match per searchable field per track and use the same
   bound.
10. Replacement input and retained undo data stay explicitly bounded. An
    over-budget plan must not mutate state before the user confirms the
    non-undoable operation.
11. A panic in one import request must produce a terminal issue, release queue
    running state, and permit later requests to execute.
12. Live session text, folded search strings, and deferred open paths have separate
    aggregate byte budgets. Import rejection must not register a frontend row.
    Edit/replacement/replay rejection must not apply part of a patch or discard
    history. A full search cache must not truncate search results. Text
    reservations must cover current values and earlier submitted save baselines.

## Native lifecycle and security

1. The single-instance plugin remains the first production plugin because rejected
   secondary launches must not run startup cleanup.
2. Frontend readiness and queued OS-opened paths change under one lock: paths before
   readiness are drained once, and admitted paths after readiness are emitted without loss or duplication.
   Count, path-length, and aggregate text limits apply before retaining native
   pending paths. Report rejected counts after readiness. The frontend installs
   path, path-rejection, and import-progress listeners before declaring readiness.
3. Every unapproved exit route passes through the frontend's unsaved-change flow,
   including quits that macOS delivers itself: the Dock menu, quit Apple Events,
   logout, restart, and shutdown. When the frontend does not answer, the app stays open.
   Windows and Linux end a session without that flow, so Vauta must hold the session
   open while the editor has unsaved changes, and on Windows also during a file operation.
4. Frontend and native close requests during a save or filename rename wait until
   the result is known; claiming an operation and requesting exit are one serialized
   lifecycle transition.
5. The normal app must never expose the end-to-end WebDriver server.
6. New frontend assets must be added to Tauri's packaged asset list.
7. New native capabilities, CSP sources, asset scopes, or IPC commands should be as
   narrow as the feature allows and documented in `docs/ARCHITECTURE.md`. The
   production capability lists every permission explicitly, never grants
   `core:default`, and never grants the menu, tray, or event-emit APIs.
   Permissions the desktop suite needs only to emit test events live in a separate
   capability loaded only for `e2e` builds.
8. Native saves accept only canonical audio paths registered by the current import
   session and current-session artwork paths. Successful editor or formatter
   renames move, but never create, file authorization. Mapping batches evaluate
   membership against the original registry and update swaps/cycles atomically.

9. Page zoom is natively bounded and shared across the two authorized windows.
   Zoom preferences are independent of file transactions: invalid preferences or
   failed preference writes must never block recovery or authorize mutations.
   Zoom must preserve active input and editing state; native drop coordinates must
   convert page zoom exactly once before DOM hit testing. When canonical zoom
   state is unknown, native coordinate drops must reject without choosing a row.
   macOS browser drop targets remain in CSS coordinates and bypass that conversion.
   Zoom menu failures must not prevent startup, file opening, or recovery.
   Startup runs recovery before any cosmetic setup. Restoring saved zoom,
   restoring the saved window size and position, aligning the macOS window controls, and installing the macOS native
   file-drop handler log failures and continue. Replacing the macOS Quit menu
   and installing the handler for quits that macOS delivers itself stay fatal,
   because without them those quits skip the unsaved-changes prompt.

## Change checklists

### Save or filename changes

- Add a Rust test using an isolated temporary directory.
- Assert the format-specific metadata result and unchanged audio payload.
- A format writer that replaces a prepared staging file must persist both the
  rewritten file contents and the replacement operation before that staging file
  can enter the save transaction.
- Cover collision, rollback, or recovery behavior affected by the change.
- For rename-only saves, assert the staged replacement shares the original inode
  (or falls back to a copy on filesystems without hard links) and preserves the
  existing tag version byte for byte.
- For M4A metadata saves, assert unchanged `mdat` payloads, chapters, and unrelated
  metadata using isolated AAC and ALAC fixtures.
- For FLAC metadata saves, assert unchanged encoded frames and preserved unrelated
  Vorbis values, pictures, and non-comment metadata blocks.
- Run `npm run test:rust`, `npm run lint:rust`, and the relevant desktop journey.

### Editing or selection changes

- Put the state rule in `track-state.js` when practical.
- Test reorder, partial-save, or undo/redo interaction where relevant.
- Check keyboard, mouse, clipboard, and sorted-grid behavior.

### Artwork changes

- Trace picker, drop, paste, embedded preview, full extraction, copy, undo/redo,
  save, and cleanup paths.
- Test upper bounds and temporary-file ownership.
- Confirm untouched artwork and audio payload preservation.

### Import changes

- Check queue and memory bounds explicitly.
- Preserve deterministic order and error continuation.
- Test selection stability during incremental arrival.

### Lifecycle or packaging changes

- Check production and `e2e` feature paths separately.
- Check close behavior, secondary launches, startup cleanup, and packaged asset
  inclusion.
- Check macOS, Windows, and Linux conditionals/configuration affected by the change.

## Live recovery and retained history

- A transaction reported failed to a retained editing session must recover by
  rollback, even when an uncertain commit marker remains. Do not unlock that
  session against committed paths or contents it has never accepted. Fresh
  startup may complete committed cleanup because no editing session is retained.
- Deferred open paths are removed only after native import admission succeeds.
  A rejected handoff retains paths for a later single-flight drain.
- Replace admission and history retention use the same byte accounting. The
  combined undo/redo budget is rechecked after replay and snapshot renames; cached
  measurements must be invalidated when an action changes.
