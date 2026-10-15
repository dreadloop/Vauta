import { createFormatterHarness } from "./helpers/formatter.js";
import { createArtworkDropPreview } from "../artwork-drop.js";
import { artworkDropScale } from "../track-state.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

function track(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}

test("save acknowledgement uses submitted values and keeps later edits dirty", () => {
  const live = track({ coverKey: state.embeddedArtworkKey, hasArtwork: true });
  Object.assign(live, state.trackPatch(live, { title: "Submitted" }));
  const submitted = structuredClone(live);
  Object.assign(live, state.trackPatch(live, { artist: "Later", filename: "Later.mp3" }));
  state.acknowledgeTrackSave(live, submitted, "/music/A.mp3");
  assert.equal(live.savedValues.artist, "Artist");
  assert.equal(live.artist, "Later");
  assert.equal(live.originalFilename, "A.mp3");
  assert.deepEqual(live.dirtyFields, { artist: true, filename: true });
  assert.equal(live.coverKey, state.embeddedArtworkKey);
  assert.equal(live.coverChanged, false);
});

test("save acknowledgement refreshes the disk revision without losing later edits", () => {
  const live = track({ sourceRevision: "imported" });
  Object.assign(live, state.trackPatch(live, { title: "Submitted" }));
  const submitted = structuredClone(live);
  Object.assign(live, state.trackPatch(live, { title: "Later" }));
  state.acknowledgeTrackSave(live, submitted, "/music/B.mp3", "committed");
  assert.equal(live.sourceRevision, "committed");
  assert.equal(live.savedValues.title, "Submitted");
  assert.equal(live.title, "Later");
  assert.equal(live.dirty, true);
});

test("layout switching retains invalid active input and restores the selected layout", () => {
  let changed = false;
  const context = { ...state, tagLayout: "appleMusic", selectionAnchor: null, activeCell: null,
    state: { editing: { trackId: 1, key: "trackNumber" }, selected: state.createCellSelection(state.fieldsForTagLayout("appleMusic")) },
    finishActiveEdit: () => false, tagLayoutControl: { value: "spotify" },
    stopEditing() { assert.fail("Layout switch discarded invalid input"); },
    rebuildGridColumns() { changed = true; } };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function applyTagLayout(", "tagLayoutControl.addEventListener"), context);
  context.applyTagLayout("spotify", { persist: true });
  assert.equal(context.tagLayoutControl.value, "appleMusic");
  assert.equal(context.tagLayout, "appleMusic");
  assert.equal(context.state.editing.key, "trackNumber");
  assert.equal(changed, false);
});

test("save acknowledgement preserves later artwork and marks it unsaved", () => {
  const live = track({ coverPath: "/tmp/first.jpg", coverKey: "/tmp/first.jpg" });
  const submitted = structuredClone(live);
  Object.assign(live, state.trackPatch(live, { coverPath: "/tmp/second.jpg" }));
  state.acknowledgeTrackSave(live, submitted, live.path);
  assert.equal(live.savedValues.coverPath, "/tmp/first.jpg");
  assert.equal(live.coverPath, "/tmp/second.jpg");
  assert.equal(live.coverChanged, true);
});

test("removal restoration preserves a reopened row and its edits across aliases", () => {
  const removed = [{ index: 0, track: track() }];
  const reopened = track({ id: 2, path: "/alias/A.mp3", title: "Keep this" });
  const eligible = state.restorableRemovalEntries([reopened], removed);
  assert.deepEqual(eligible, []);
  const restored = state.restoreTracksForAction([reopened], removed);
  assert.deepEqual(restored, [reopened]);
  assert.equal(restored[0], reopened);
  assert.deepEqual(state.removeTracksForAction(restored, eligible), [reopened]);
});

test("formatter mappings update removal history without discarding pending filename edits", () => {
  const clean = track();
  const dirty = track({ id: 2 });
  Object.assign(dirty, state.trackPatch(dirty, { filename: "Pending.mp3" }));
  const undo = [{ type: "remove", removed: [{ index: 0, track: clean }] }];
  const redo = [{ type: "remove", removed: [{ index: 0, track: dirty }] }];
  state.renameRemovalHistory(undo, redo, [{ oldPath: "/music/A.mp3", newPath: "/music/B.mp3", filename: "B.mp3" }]);
  assert.equal(clean.path, "/music/B.mp3");
  assert.equal(clean.filename, "B.mp3");
  assert.equal(clean.dirty, false);
  assert.equal(dirty.path, "/music/B.mp3");
  assert.equal(dirty.filename, "Pending.mp3");
  assert.equal(dirty.savedValues.filename, "B.mp3");
  assert.equal(dirty.dirty, true);
});

test("append-only width measurement is linear and invalidation can shrink the maximum", () => {
  let calls = 0;
  const cache = state.createFilenameContentWidthCache(value => { calls++; return value.length; });
  const tracks = [];
  assert.equal(cache.widthOf(tracks), 0);
  for (let i = 0; i < 50_000; i += 512) {
    const incoming = Array.from({ length: Math.min(512, 50_000 - i) }, (_, j) => ({ filename: `Track ${i + j}.mp3` }));
    tracks.push(...incoming);
    cache.append(incoming);
    cache.widthOf(tracks);
  }
  assert.equal(calls, 50_000);
  cache.append([{ filename: "A much longer filename.mp3" }]);
  assert.equal(cache.widthOf(tracks), 46);
  cache.invalidate();
  assert.equal(cache.widthOf([{ filename: "A.mp3" }]), 25);
});

// Execute the actual orchestration with controlled native completion. The UI
// journeys independently cover event wiring and the real metadata writers.
const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
function functionSource(start, end) { return sourceSection(source, start, end); }

test("rejected typed edits retain the input, grid value, and validation status", () => {
  const live = track();
  const input = { value: "x".repeat(65_537), attributes: {}, setAttribute(key, value) { this.attributes[key] = value; }, focus() {} };
  const editing = { trackId: live.id, key: "title" };
  let message = "";
  const context = { ...state, state: { tracks: [live], editing }, savingChanges: false,
    editingTarget: () => ({ row: 0, key: "title" }), selectedCells: () => [],
    targetForTrackId: () => ({ row: 0 }), body: { querySelector: () => input },
    updateTracks() { message = "Safety limit rejected this edit"; return null; },
    scheduleUiCallback: callback => callback(), status: value => { message = value; },
    stopEditing() { assert.fail("Rejected input was discarded"); }, render() { assert.fail("Rejected input was replaced"); } };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function commitEdit(", "function nextCellInRowOrder("), context);
  assert.equal(context.commitEdit(input.value), false);
  assert.equal(context.state.editing, editing);
  assert.equal(live.title, "Original");
  assert.equal(input.value.length, 65_537);
  assert.equal(input.attributes["aria-invalid"], "true");
  assert.equal(context.finishActiveEdit(), false);
  assert.equal(message, "Safety limit rejected this edit");
});
function saveHarness() {
  const live = track();
  let submitted;
  const context = {
    ...state, structuredClone, state: { tracks: [live], tracksById: new Map([[live.id, live]]) }, startupRecoveryBlocked: false,
    saveFailureRecords: [], saveRemovalIds: new Set(), saveErrorModal: {},
    originalCoverLoadPromises: new Map(), coverPreviewLoadPromises: new Map(),
    queueTempCoverCleanup() {}, cancelQueuedCoverPreviewForTrack() {}, removeTracks() {}, showSaveErrors() {},
    savingChanges: false, revertingSelection: false, filenameRenameInProgress: false,
    activeSaveJob: null, saveProgressFrame: null, selectionControlsCacheValid: true, closeRequestedAfterSave: false,
    crypto: { randomUUID: () => "test-job" }, console,
    updateControls() {}, showModal() {}, hideModal() {}, status() {}, render() {},
    finishActiveEdit: () => true, retainActiveTempCoverPath: () => false,
    releaseActiveTempCoverPath() {}, invalidateCells() {}, dirtyCounter: { bump() {} },
    progressModal: {}, progressText: {}, progressBar: { style: {} },
    flushSaveProgress() {}, continueQueuedClose() {},
    enforceHistoryBudget() {},
    invoke: async (_command, args) => {
      submitted = structuredClone(args.tracks);
      return { successful: [{ index: 0, path: live.path }], failed: [] };
    },
  };
  context.state.undo = []; context.state.redo = [];
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("const pendingEditOperations =", "function clearCells(") + "\n" + functionSource("async function saveAll(", "\nsaveButton.onclick") + ";this.startEdit=runPendingEdit;this.save=saveAll", context);
  return { context, live, submitted: () => submitted };
}

test("Save waits for admitted edits, includes their values, and rejects new async edits while waiting", async () => {
  const harness = saveHarness();
  let complete;
  const edit = harness.context.startEdit(() => new Promise(resolve => { complete = () => {
    Object.assign(harness.live, state.trackPatch(harness.live, { artist: "Pasted" })); resolve();
  }; }));
  const saving = harness.context.save();
  assert.equal(harness.submitted(), undefined);
  let admitted = false;
  await harness.context.startEdit(() => { admitted = true; });
  assert.equal(admitted, false);
  complete(); await edit;
  assert.equal(await saving, true, "Save must complete successfully after the edit settles");
  assert.equal(harness.submitted()[0].artist, "Pasted");
  assert.equal(harness.live.savedValues.artist, "Pasted");
  assert.equal(harness.live.dirty, false);
});


test("Quit waits for a pending edit and then prompts for its unsaved value", async () => {
  const harness = saveHarness();
  let quit = false, prompted = false;
  Object.assign(harness.context, {
    closeRequestedAfterSave: false, closePromptOpen: false,
    saveErrorModal: { classList: { contains: () => true } }, closeModal: {},
    quitApplication: () => { quit = true; }, showModal: () => { prompted = true; },
  });
  vm.runInContext(functionSource("function continueQueuedClose()", '\n$("#close-save-errors")') + "\n"
    + functionSource("function requestAppClose()", '\n$("#close-cancel")') + ";this.close=requestAppClose", harness.context);
  let finish;
  const pending = harness.context.startEdit(() => new Promise(resolve => { finish = () => {
    Object.assign(harness.live, state.trackPatch(harness.live, { title: "Pending" })); resolve();
  }; }));
  harness.context.close();
  assert.equal(quit, false); assert.equal(prompted, false);
  finish(); await pending;
  assert.equal(quit, false); assert.equal(prompted, true);
});


test("Save excludes rows removed while it waits for a pending edit", async () => {
  const harness = saveHarness();
  harness.context.state.tracksById = new Map([[harness.live.id, harness.live]]);
  let finish;
  const pending = harness.context.startEdit(() => new Promise(resolve => { finish = resolve; }));
  const saving = harness.context.save([harness.live]);
  harness.context.state.tracks = [];
  harness.context.state.tracksById.clear();
  Object.assign(harness.live, state.trackPatch(harness.live, { title: "Detached edit" }));
  finish(); await pending; await saving;
  assert.equal(harness.submitted(), undefined);
});

test("authoritative retry retains unrelated failures and does not save successful peers again", async () => {
  const harness = saveHarness();
  const live = harness.live;
  live.sourceRevision = "a".repeat(64);
  Object.assign(live, state.trackPatch(live, { title: "Vauta" }));
  const peer = track({ id: 2, path: "/music/B.mp3", canonicalPath: "/music/B.mp3", sourceRevision: "a".repeat(64) });
  Object.assign(peer, state.trackPatch(peer, { title: "Missing" }));
  harness.context.state.tracks.push(peer);
  harness.context.state.tracksById.set(peer.id, peer);
  const failure = { index: 0, kind: "sourceChanged", observedSourceRevision: "b".repeat(64), filename: "A.mp3", error: "Changed" };
  harness.context.saveFailureRecords = state.mergeSaveFailures([], [live, peer], [], [failure, { index: 1, kind: "other", filename: "B.mp3", error: "Missing" }]);
  let submitted;
  harness.context.invoke = async (_command, args) => {
    submitted = args.tracks;
    return { successful: [{ index: 0, path: live.path, sourceRevision: "c".repeat(64), hasArtwork: false }], failed: [] };
  };
  assert.equal(await harness.context.save([live], { overwriteRevisions: new Map([[live.id, "b".repeat(64)]]) }), false);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].overwriteSourceRevision, "b".repeat(64));
  assert.equal(live.sourceRevision, "c".repeat(64));
  assert.equal(live.dirty, false);
  assert.equal(peer.dirty, true);
  assert.deepEqual(harness.context.saveFailureRecords.map(record => record.trackId), [2]);
});

test("authoritative retry rechecks eligibility after pending edits and preserves the baseline on failure", async () => {
  const harness = saveHarness();
  const live = harness.live;
  live.sourceRevision = "a".repeat(64);
  Object.assign(live, state.trackPatch(live, { title: "Vauta" }));
  const failure = { index: 0, kind: "sourceChanged", observedSourceRevision: "b".repeat(64), filename: "A.mp3", error: "Changed" };
  harness.context.saveFailureRecords = state.mergeSaveFailures([], [live], [], [failure]);
  let finish;
  const pending = harness.context.startEdit(() => new Promise(resolve => { finish = resolve; }));
  const saving = harness.context.save([live], { overwriteRevisions: new Map([[live.id, "b".repeat(64)]]) });
  live.sourceRevision = "c".repeat(64);
  finish(); await pending;
  assert.equal(await saving, false);
  assert.equal(harness.submitted(), undefined);
  assert.equal(live.savedValues.title, "Original");
  assert.equal(live.dirty, true);
});

test("aborted saves keep the retry dialog open and do not queue a later close", async () => {
  for (const reason of ["recovery", "rename", "invalid"]) {
    const { context, live, submitted } = saveHarness();
    const hidden = [], statuses = [];
    context.hideModal = modal => hidden.push(modal);
    context.status = text => statuses.push(text);
    Object.assign(live, state.trackPatch(live, { title: "Pending" }));
    let finish;
    const pending = context.startEdit(() => new Promise(resolve => { finish = resolve; }));
    const saving = context.save([live], { overwriteRevisions: new Map([[1, "b".repeat(64)]]), closeAfterSave: true });
    assert.equal(hidden.includes(context.saveErrorModal), false, "Waiting must preserve the visible retry dialog");
    if (reason === "recovery") context.startupRecoveryBlocked = true;
    if (reason === "rename") context.filenameRenameInProgress = true;
    if (reason === "invalid") context.finishActiveEdit = () => { context.status("Invalid track number."); return false; };
    finish(); await pending;
    assert.equal(await saving, false);
    assert.equal(submitted(), undefined);
    assert.equal(hidden.includes(context.saveErrorModal), false);
    assert.equal(context.closeRequestedAfterSave, false);
    assert(statuses.at(-1).length > 0);
    assert.equal(live.dirty, true);
  }
});

test("a Save and close rejected before waiting cannot close after an unrelated save", async () => {
  const { context, live } = saveHarness();
  context.filenameRenameInProgress = true;
  assert.equal(await context.save(null, { closeAfterSave: true }), false);
  assert.equal(context.closeRequestedAfterSave, false);
  context.filenameRenameInProgress = false;
  Object.assign(live, state.trackPatch(live, { title: "Later save" }));
  assert.equal(await context.save(), true);
  assert.equal(context.closeRequestedAfterSave, false);
});

test("a pending edit cannot substitute a new retry authorization token", async () => {
  const { context, live, submitted } = saveHarness();
  live.sourceRevision = "a".repeat(64);
  Object.assign(live, state.trackPatch(live, { title: "Pending" }));
  const failure = { index: 0, kind: "sourceChanged", observedSourceRevision: "b".repeat(64) };
  context.saveFailureRecords = state.mergeSaveFailures([], [live], [], [failure]);
  const statuses = [];
  context.status = text => statuses.push(text);
  let finish;
  const pending = context.startEdit(() => new Promise(resolve => { finish = resolve; }));
  const saving = context.save([live], { overwriteRevisions: new Map([[1, "b".repeat(64)]]) });
  context.saveFailureRecords[0].observedSourceRevision = "c".repeat(64);
  finish(); await pending;
  assert.equal(await saving, false);
  assert.equal(submitted(), undefined);
  assert.match(statuses.at(-1), /cannot be retried with the previous result/);
});

test("a clean save clears stale retry context and save-and-remove reports its removal", async () => {
  for (const removeAfterSave of [false, true]) {
    const { context, live } = saveHarness();
    context.saveFailureRecords = [{ trackId: live.id }];
    context.saveRemovalIds.add(live.id);
    const statuses = [];
    context.status = text => statuses.push(text);
    let removed = false;
    context.removeTracks = () => { removed = true; return 0; };
    assert.equal(await context.save(null, { removeAfterSave }), true);
    assert.equal(context.saveFailureRecords.length, 0);
    assert.equal(context.saveRemovalIds.size, 0);
    assert.equal(removed, removeAfterSave);
    assert.equal(statuses.at(-1), removeAfterSave ? "Removed 1 track from the list." : "There are no changes to save.");
  }
});

test("save-and-remove confirms removed successes while retaining failed peers", async () => {
  const { context, live } = saveHarness();
  const peer = track({ id: 2 });
  for (const item of [live, peer]) Object.assign(item, state.trackPatch(item, { title: "Pending" }));
  context.state.tracks.push(peer);
  context.state.tracksById.set(peer.id, peer);
  const statuses = [];
  context.status = text => statuses.push(text);
  context.removeTracks = tracks => { for (const track of tracks) context.state.tracksById.delete(track.id); };
  context.invoke = async () => ({ successful: [{ index: 0, path: live.path }], failed: [{ index: 1, kind: "other", error: "Missing file" }] });
  assert.equal(await context.save([live, peer], { removeAfterSave: true }), false);
  assert.equal(statuses.at(-1), "Removed 1 track from the list. 1 track could not be saved and remains in the list.");
  assert.equal(context.saveRemovalIds.has(peer.id), true);
  assert.equal(context.saveRemovalIds.has(live.id), false);
});

test("filename replacement preserves extension-like text already in the stem", () => {
  const item = track({ filename: "old.mp3.mp3" });
  const result = state.findReplaceAction([item], [{ trackId: item.id, key: "filename" }], "old", "new");
  assert.equal(result.action.changes[0].after.filename, "new.mp3.mp3");
  const unchanged = state.findReplaceAction([item], [{ trackId: item.id, key: "filename" }], "absent", "new");
  assert.equal(unchanged.action.changes.length, 0);
});

test("Undo retention evicts oldest actions by byte and action budgets", () => {
  const first = { changes: [{ before: { title: "x".repeat(100) } }] };
  const latest = { changes: [{ before: { title: "new" } }] };
  const actions = [first, latest];
  assert.deepEqual(state.trimUndoHistory(actions, state.historyValueBytes(latest)), [first]);
  assert.deepEqual(actions, [latest]);
  assert.deepEqual(state.trimUndoHistory(actions, 0), [latest]);
  const counts = [1, 2, 3];
  assert.deepEqual(state.trimUndoHistory(counts, 1000, 2), [1]);
});

test("Revert cannot begin while Save awaits an admitted edit", async () => {
  const harness = saveHarness();
  harness.context.state.selected = { size: 1, clone() { throw new Error("Revert was admitted during Save waiting"); } };
  vm.runInContext(functionSource("async function revertSelection()", "function clearSelection()") + ";this.revert=revertSelection", harness.context);
  let finish;
  const pending = harness.context.startEdit(() => new Promise(resolve => { finish = resolve; }));
  const saving = harness.context.save();
  await harness.context.revert();
  finish(); await pending; await saving;
});

test("sorted arrivals remap keyboard focus and selection anchor to stable tracks", () => {
  const existing = track({ title: "Zebra" });
  const context = {
    ...state, state: { tracks: [existing], tracksById: new Map([[1, existing]]), rowsByTrackId: new Map([[1, 0]]),
      trackPaths: new Set([existing.path]), nextTrackId: 2, nextOriginalIndex: 1, sort: { column: "title", direction: 1 } },
    MAX_SESSION_TRACKS: 50000, sessionTextBudget: state.createSessionTextBudget(), lastCellPointerDown: null, selectionAnchor: { row: 0, key: "title" }, activeCell: { row: 0, key: "artist" }, selectionRect: {},
    filenameContentWidthCache: { append() {} }, compareTracks: (a, b) => a.title.localeCompare(b.title),
    dirtyCounter: { bump() {} }, selectionControlsCacheValid: true,
    invalidateSelectionBounds() {}, refreshFindResults() {}, applyColumnWidths() {},
  };
  context.rebuildTrackIndexes = () => state.rebuildTrackIndexes(context.state.tracks, context.state.tracksById, context.state.rowsByTrackId);
  context.targetForTrackId = (id, key) => state.trackTarget(context.state.tracks, id, key, context.state.rowsByTrackId);
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function appendTracks(incoming)", "async function addPaths(") + ";this.append=appendTracks", context);
  context.append([{ path: "/music/B.mp3", filename: "B.mp3", title: "Alpha" }]);
  assert.equal(context.activeCell.row, 1); assert.equal(context.selectionAnchor.row, 1);
  assert.equal(context.state.tracks[context.activeCell.row].id, existing.id);
  assert.equal(context.selectionRect, null);
});

test("formatter invalidates Rename during debounce and native planning", async () => {
  const entry = { sourcePath: "/fixture/source.mp3", currentFilename: "source.mp3", proposedFilename: "Title.mp3", status: "ready", reason: "" };
  let finishPlan;
  const ui = createFormatterHarness(command => {
    if (command === "collect_filename_sources") return { entries: [{ ...entry, status: "pending" }], limitReached: false };
    return new Promise(resolve => { finishPlan = resolve; });
  });
  ui.add([entry.sourcePath]);
  await ui.advance(0);
  finishPlan({ planId: "old", readyCount: 1, entries: [entry] });
  await ui.flush();
  assert.equal(ui.$("#rename-files").disabled, false);
  ui.pattern("{Title}");
  assert.equal(ui.state.preview, null);
  assert.equal(ui.$("#rename-files").disabled, true);
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.state.confirming, false);
  await ui.advance(250);
  assert.equal(ui.state.planning, true);
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.calls.filter(call => call.command === "apply_filename_rename_plan").length, 0);
  finishPlan({ planId: "new", readyCount: 1, entries: [entry] });
  await ui.drain();
  assert.equal(ui.$("#rename-files").disabled, false);
});

test("OS-open events during recovery drain once even after editor startup", async () => {
  let listener;
  const imports = [];
  const context = {
    startupRecoveryBlocked: true, editorStartupActivated: true, filenameRenameInProgress: false,
    MAX_SESSION_TRACKS: 50000, maxDeferredOpenPathBytes: state.maxDeferredOpenPathBytes,
    statusEl: { textContent: "" },
    status(message) { context.statusEl.textContent = message; }, console, trackLoadProgressListenerReady: Promise.resolve(),
    listenWithRetry(name, callback) { if (name === "open-paths") listener = callback; return Promise.resolve(); },
    addPaths: async paths => { imports.push(paths); return true; },
  };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("const deferredOpenPaths =", "function startupRecoveryDetails(") + ";this.activate=activateEditorStartup", context);
  listener({ payload: ["/isolated/A.mp3"] });
  listener({ payload: ["/isolated/A.mp3", "/isolated/B.flac"] });
  assert.equal(imports.length, 0);
  context.startupRecoveryBlocked = false;
  await context.activate(); await context.activate();
  assert.equal(imports.length, 1);
  assert.deepEqual(Array.from(imports[0]), ["/isolated/A.mp3", "/isolated/B.flac"]);
});


test("a drag after sorted arrival replaces the old nonrectangular selection", () => {
  const selected = new Set([2, 4]);
  const context = {
    selectionRectangleDelta: state.selectionRectangleDelta,
    state: { selected: { clear: () => selected.clear() } }, editable: ["title"],
    selectionRect: null, invalidateSelectionBounds() {}, clearSelectionClasses() {},
    updateSelectionControls() {}, scheduleSelectionControlsRefresh() {},
    paintSelectionRectangles(rectangles, adding) {
      for (const rectangle of rectangles) for (let row = rectangle.firstRow; row <= rectangle.lastRow; row++) {
        if (adding) selected.add(row); else selected.delete(row);
      }
    },
  };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function selectRange(", "function selectCell(") + ';selectRange({ row: 2, key: "title" }, { row: 2, key: "title" })', context);
  assert.deepEqual([...selected], [2]);
});

test("empty typed or pasted filename is rejected before creating edits", () => {
  const item = track();
  for (const text of ["", "   ", ".mp3", " .MP3", ".", "...", " ... ", ". ."]) {
    const expected = ["", ".mp3"].includes(text) ? "Filename cannot be empty." : "Filename cannot contain only spaces or periods.";
    assert.throws(() => state.filenameForTrack(item, text), { message: expected });
    assert.throws(() => state.pasteTrackUpdates([item], [{row: 0, key: "filename"}], ["filename"], {firstRow: 0, firstColumn: 0}, [[text]]), { message: expected });
  }
  assert.equal(item.filename, "A.mp3");
  const replacement = state.findReplaceAction([item], [{trackId: item.id, key: "filename"}], "A", "");
  assert.equal(replacement.error, "Filename cannot be empty.");
  assert.equal(replacement.action.changes.length, 0);
});

test("sort preserves stable anchors and requests a non-navigating Find refresh", () => {
  const tracks = [{id: 1, title: "Z"}, {id: 2, title: "A"}];
  let refresh;
  const context = {state: {tracks}, selectionAnchor: {row: 0, key: "title"}, activeCell: {row: 1, key: "artist"},
    compareTracks: (a,b) => a.title.localeCompare(b.title), rebuildTrackIndexes() {}, invalidateSelectionBounds() {},
    targetForTrackId: (id,key) => ({row: tracks.findIndex(t => t.id === id), key}), refreshFindResults: options => {refresh = options;}};
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function applyCurrentSort()", "function sortTracks("), context);
  context.applyCurrentSort();
  assert.equal(context.selectionAnchor.row, 1); assert.equal(context.activeCell.row, 0);
  assert.equal(refresh.preserveViewport, true); assert.equal(refresh.reveal, false);
});

test("close prompt focuses Continue editing while other modals keep their first control", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<button id="close-cancel"[^>]*data-initial-focus[^>]*>Continue editing<\/button>/);
  let focused;
  const first = { getClientRects: () => [{}], hasAttribute: () => false, focus() { focused = "first"; } };
  const continuation = { getClientRects: () => [{}], hasAttribute: () => true, focus() { focused = "continue"; } };
  const context = { document: {activeElement: {}, querySelector: () => null},
    settingsPanel: {contains: () => false}, closeSettingsPanel() {}, getComputedStyle: () => ({ visibility: "visible" }), requestAnimationFrame: callback => callback() };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("let modalReturnFocus =", 'function trapModalFocus('), context);
  const modal = preferred => ({ classList: {remove() {}, contains: () => false},
    querySelectorAll: () => preferred ? [first, preferred] : [first] });
  context.showModal(modal(continuation));
  assert.equal(focused, "continue");
  context.showModal(modal(null));
  assert.equal(focused, "first");
});

test("overlapping save modals retain the original focus target until the last closes", () => {
  let focused = 0;
  const visible = new Set();
  const modal = () => { const value = {querySelector: () => null, classList: {remove: () => visible.add(value), add: () => visible.delete(value)}}; return value; };
  const first = modal(), second = modal();
  const context = { document: {activeElement: {focus: () => focused++}, querySelector: () => visible.size ? {} : null},
    settingsPanel: {contains: () => false}, closeSettingsPanel() {}, requestAnimationFrame() {} };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("let modalReturnFocus =", 'function trapModalFocus('), context);
  context.showModal(first);
  context.document.activeElement = {focus() {throw new Error("Focus returned to hidden progress dialog");}};
  context.showModal(second); context.hideModal(first);
  assert.equal(focused, 0); context.hideModal(second); assert.equal(focused, 1);
});

test("invalid offscreen edit returns the viewport to its retained input", () => {
  let revealed;
  const context = { cancelUiCallback() {}, virtualRenderFrame: null, updateControls() {}, state: {tracks: Array(100), editing: {}}, dropZone: {classList: {toggle() {}}}, grid: {classList: {toggle() {}}},
    table: {setAttribute() {}}, editable: ["trackNumber"], currentVisibleRange: () => ({start: 50,end: 60}),
    targetVisibleRange: () => ({range: {start: 45,end:65}, guardRows: 5}), renderedStructureVersion: 0, trackStructureVersion: 1,
    renderedRange: {start:0,end:10}, cancelStaleCoverPreviewLoads() {}, editingTarget: () => ({row:0,key:"trackNumber"}),
    body: {querySelector: () => ({value: "invalid"})}, commitEdit: () => false, revealRow: row => {revealed=row;},
  };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function render()", "function refreshSelection()"), context);
  context.render(); assert.equal(revealed, 0);
});


test("temporary cover cleanup sends bounded batches and drains the pending paths", async () => {
  const paths = Array.from({length: 1025}, (_, i) => `/tmp/cover-${i}.jpg`);
  const batches = [];
  const context = { ...state, tempCoverCleanupScheduled: false, tempCoverCleanupRunning: false,
    failedTempCoverCleanup: new Map(), pendingTempCoverCleanup: new Set(paths), ownedTempCoverPaths: new Set(paths),
    activeTempCoverPaths: new Map(), inFlightTempCoverCleanup: new Set(),
    state: {tracks: [], undo: [], redo: []}, MAX_TEMP_COVER_CLEANUP_PATHS: 512, TEMP_COVER_CLEANUP_DELAY_MS: 100,
    setTimeout() {}, invoke: async (_command, args) => {batches.push([...args.paths]);}, console,
  };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("async function runTempCoverCleanup()", "function registerActiveTempCoverPath("), context);
  await context.runTempCoverCleanup();
  context.activeTempCoverPaths.set(paths[700], 1);
  await context.runTempCoverCleanup(); await context.runTempCoverCleanup();
  assert.deepEqual(batches.map(batch => batch.length), [512, 511, 1]);
  assert.equal(new Set(batches.flat()).size, 1024);
  assert.equal(batches.flat().includes(paths[700]), false);
  assert.equal(context.ownedTempCoverPaths.has(paths[700]), true);
  context.activeTempCoverPaths.delete(paths[700]); context.pendingTempCoverCleanup.add(paths[700]);
  await context.runTempCoverCleanup();
  assert.deepEqual(batches.at(-1), [paths[700]]);
  assert.equal(context.ownedTempCoverPaths.size, 0);
  assert.equal(context.pendingTempCoverCleanup.size, 0);
  assert.equal(context.inFlightTempCoverCleanup.size, 0);
});


test("picker rejection explains unsupported paths and releases picker state", async () => {
  let message;
  const context = {startupRecoveryBlocked: false, nativePickerOpen: false, filenameRenameInProgress: false,
    invoke: async () => {throw "1 selected path(s) cannot be represented as Unicode. No files were added";},
    status: text => {message=text;}, addPaths() {throw new Error("Rejected selection must not be imported");}};
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("async function selectImportPaths(", "function selectFiles()"), context);
  await context.selectImportPaths("select_audio_files", "Could not open file picker");
  assert.match(message, /1 selected path.*Unicode/); assert.equal(context.nativePickerOpen, false);
});

test("native artwork drops use platform-scaled view coordinates on Windows and GTK", async () => {
  for (const [platform, ratio, zoom, x, y] of [
    ["Linux x86_64", 2, 100, 10, 20], ["Linux x86_64", 2, 150, 15, 30], ["Win32", 2, 100, 20, 40], ["Win32", 3, 150, 30, 60], ["Win32", 1.5, 100, 15, 30],
  ]) {
    const item = track();
    let handler, normalized = null, imported = false;
    const context = { startupRecoveryBlocked: false, savingChanges: false, revertingSelection: false, filenameRenameInProgress: false,
      saveWaiting: false, trackStructureVersion: 0,
      state: { tracks: [item], tracksById: new Map([[item.id, item]]) },
      getCurrentWindow: () => ({ onDragDropEvent(callback) { handler = callback; } }),
      artworkDropScale, isSupportedZoomPercent:state.isSupportedZoomPercent, navigator: { platform }, window: { devicePixelRatio: ratio },
      document: { documentElement: {dataset: {zoomPercent: String(zoom), zoomRevision:"0"}}, querySelector: () => null, body: { classList: { toggle() {} } }, elementFromPoint: (actualX, actualY) => {
        assert.equal(actualX, 10, platform); assert.equal(actualY, 20, platform);
        return { closest: () => ({ dataset: { row: "0", key: "coverPath" } }) };
      } },
      runPendingEdit: operation => operation(), registerActiveTempCoverPath: path => path,
      invoke: async (command, args) => { assert.equal(command, "save_temp_image_from_path"); normalized = args.path; return "/tmp/cover.jpg"; },
      preserveOriginalCovers: async () => {}, updateTracks: () => true, render() {}, releaseActiveTempCoverPath() {},
      addPaths() { imported = true; }, status(message) { assert.fail(message); },
    };
    context.artworkDropPreview = { nativeHover() {}, end() {} };
    context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
    context.artworkImagePath = state.artworkImagePath;
    vm.runInContext(functionSource("function artworkDropBlocked()", "function handleMacosFileDrop("), context);
    handler = vm.runInContext("artworkDragListener", context);
    await handler({ payload: { type: "drop", paths: ["/tmp/art.BMP"], position: { x, y } } });
    assert.equal(normalized, "/tmp/art.BMP");
    assert.equal(imported, false);
  }
});

test("macOS DOM drop snapshots the browser target when hover is absent and never imports an image", async () => {
  for (const percent of [80, 100, 150]) {
    const intended = {...track(), id: 10}, neighbor = {...track(), id: 20};
    let finishPaths, installedId, imports = [], message;
    const context = {startupRecoveryBlocked: false, savingChanges: false, saveWaiting: false, revertingSelection: false, filenameRenameInProgress: false,
      state: {tracks: [intended, neighbor], tracksById: new Map([[10, intended], [20, neighbor]])},
      artworkDropScale() {assert.fail("Browser drop targets must bypass native zoom conversion");},
      navigator: {platform: "MacIntel"}, runPendingEdit: operation => operation(),
      document: {documentElement: {dataset: {zoomPercent: String(percent)}}, body: {classList: {toggle(name, enabled) {assert.equal(name, "drop-active"); assert.equal(enabled, false);}}},
        querySelector() {assert.fail("Drop must not depend on :hover");}, elementFromPoint() {assert.fail("Drop must not reinterpret native coordinates");}},
      invoke: (command, args) => {
        if (command === "read_macos_drop_paths") {assert.deepEqual([...args.fileNames], ["cover.png"]); return new Promise(resolve => {finishPaths = resolve;});}
        assert.equal(command, "save_temp_image_from_path"); return Promise.resolve("/tmp/normalized.jpg");
      }, registerActiveTempCoverPath: value => value,
      preserveOriginalCovers: async () => {}, updateTracks: updates => {installedId = updates[0].track.id; return true;},
      render() {}, releaseActiveTempCoverPath() {}, addPaths: paths => imports.push([...paths]), status: value => {message = value;}};
    context.artworkDropPreview = { nativeHover() {}, end() {} };
    context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
    context.artworkImagePath = state.artworkImagePath;
    vm.runInContext(functionSource("function artworkDropBlocked()", 'if (navigator.platform.startsWith("Mac")) {'), context);
    const event = cell => ({preventDefault() {}, target: {closest: () => cell}, dataTransfer: {files: [{name: "cover.png"}]}});
    const pending = context.handleMacosFileDrop(event({dataset: {row: "0", key: "coverPath"}}));
    context.state.tracks.reverse(); finishPaths(["/tmp/cover.png"]); await pending;
    assert.equal(installedId, 10, "Native path lookup and sorting cannot redirect the browser's release target");
    assert.deepEqual(imports, []);
    const outside = context.handleMacosFileDrop(event({dataset: {row: "0", key: "title"}}));
    finishPaths(["/tmp/cover.png"]); await outside;
    assert.deepEqual(imports, [], "An image dropped outside art must never enter audio import");
    assert.match(message, /artwork cell/);
    const mixed = context.handleMacosFileDrop(event(null));
    finishPaths(["/tmp/cover.png", "/tmp/track.mp3"]); await mixed;
    assert.deepEqual(imports, [["/tmp/track.mp3"]], "Mixed imports exclude images");
    context.saveWaiting = true; finishPaths = undefined;
    const blocked = context.handleMacosFileDrop(event(null));
    assert.equal(typeof finishPaths, "function", "Blocked drops still consume their native snapshot");
    finishPaths(["/tmp/cover.png"]); await blocked;
    assert.deepEqual(imports, [["/tmp/track.mp3"]]);
    assert.equal(installedId, 10, "A blocked drop cannot edit artwork");
    context.saveWaiting = false; context.runPendingEdit = () => null;
    finishPaths = undefined; context.handleMacosFileDrop(event(null));
    assert.equal(typeof finishPaths, "function", "Full edit queues still consume native snapshots");
    finishPaths(["/tmp/cover.png"]); await Promise.resolve();
    assert.equal(installedId, 10);
  }
});

test("artwork drops retain the release target through asynchronous normalization and reject blocked edits", async () => {
  const first = {...track(), id: 10}, second = {...track(), id: 20};
  const cells = [0, 1].map(row => ({dataset: {row: String(row), key: "coverPath"},
    classList: {add() {}, remove() {}}}));
  let hit = cells[0], installedId, resolveImage;
  const context = {startupRecoveryBlocked: false, savingChanges: false, saveWaiting: false, revertingSelection: false, filenameRenameInProgress: false,
    state: {tracks: [first, second], tracksById: new Map([[10, first], [20, second]])},
    navigator: {platform: "MacIntel"},
    document: {querySelector: () => null, body: {classList: {toggle() {}}}, elementFromPoint: () => hit ? {closest: () => hit} : null},
    registerActiveTempCoverPath: path => path,
    invoke: () => new Promise(resolve => {resolveImage = resolve;}),
    preserveOriginalCovers: async () => {}, updateTracks: updates => {installedId = updates[0].track.id; return true;},
    render() {}, releaseActiveTempCoverPath() {}, addPaths() {assert.fail("Image drop should not import audio");}, status: message => assert.fail(message),
  };
  context.artworkDropPreview = { nativeHover() {}, end() {} };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  context.artworkImagePath = state.artworkImagePath;
  vm.runInContext(functionSource("function artworkDropBlocked()", "async function resolveArtworkDragPosition("), context);
  const event = type => context.handleArtworkDrag({payload: {type, paths: ["/tmp/cover.png"], position: {x: 10, y: 20}}});
  await event("enter"); hit = cells[1]; await event("over"); await event("leave");
  context.saveWaiting = true; await event("drop"); assert.equal(resolveImage, undefined);
  context.saveWaiting = false;
  const pending = event("drop");
  context.state.tracks.reverse(); hit = cells[0]; resolveImage("/tmp/normalized.jpg"); await pending;
  assert.equal(installedId, second.id, "An async drop must retain the identity hit at release even after reorder");
});

test("native artwork hover converts coordinates and decorates without IPC or pending edits", async () => {
  for (const platform of ["Win32", "Linux x86_64"]) {
    const classes = new Set();
    let hitTests = 0;
    const scheduled = new Set();
    const context = {startupRecoveryBlocked: false, savingChanges: false, saveWaiting: false, revertingSelection: false, filenameRenameInProgress: false,
      navigator: {platform}, window: {devicePixelRatio: 2}, artworkDropScale, isSupportedZoomPercent: state.isSupportedZoomPercent,
      document: {documentElement: {dataset: {zoomPercent: "100", zoomRevision: "0"}}, body: {classList: {toggle() {}}},
        elementFromPoint(x, y) {hitTests++; assert.equal(x, 10); assert.equal(y, 20); return {closest: () => ({dataset: {key: "coverPath"}, classList: {add: name => classes.add(name), remove: name => classes.delete(name)}})};}},
      invoke() {assert.fail("Hover cannot invoke IPC");}, runPendingEdit() {assert.fail("Hover cannot join the edit queue");}, status: message => assert.fail(message),
    };
    context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
    context.artworkImagePath = state.artworkImagePath;
    vm.runInContext(functionSource("function artworkDropBlocked()", "function handleMacosFileDrop("), context);
    context.artworkDropPreview = createArtworkDropPreview({
      blocked: context.artworkDropBlocked, targetAtPoint: context.artworkDropTarget,
      resolvePosition: context.resolveArtworkDragCoordinates,
      schedule: callback => {scheduled.add(callback); return callback;}, cancel: callback => scheduled.delete(callback),
    });
    const handler = vm.runInContext("artworkDragListener", context);
    const position = platform === "Win32" ? {x:20,y:40} : {x:10,y:20};
    await handler({payload: {type: "enter", paths: ["/tmp/a.png"], position}});
    for (let i = 0; i < 100; i++) await handler({payload: {type: "over", position}});
    assert.equal(scheduled.size, 1);
    for (const callback of [...scheduled]) {scheduled.delete(callback); callback();}
    assert.equal(hitTests, 1); assert(classes.has("artwork-drop-target"));
    await handler({payload: {type: "leave"}});
    assert.equal(classes.size, 0); assert.equal(scheduled.size, 0);
  }
});

test("a macOS drop is admitted before native path lookup so Save and Quit await it", async () => {
  const item = {...track(), id: 42};
  let finishPaths, pendingRegistered = false, installedId;
  const context = {startupRecoveryBlocked: false, savingChanges: false, saveWaiting: false, revertingSelection: false, filenameRenameInProgress: false,
    state: {tracks: [item], tracksById: new Map([[42, item]])}, navigator: {platform: "MacIntel"},
    document: {body: {classList: {toggle() {}}}},
    invoke: command => command === "read_macos_drop_paths" ? new Promise(resolve => {finishPaths = resolve;}) : Promise.resolve("/tmp/normalized.jpg"),
    registerActiveTempCoverPath: path => path, preserveOriginalCovers: async () => {},
    updateTracks: updates => {installedId = updates[0].track.id; return true;}, render() {}, releaseActiveTempCoverPath() {},
    addPaths() {assert.fail("Image must not be imported as audio");}, status: message => assert.fail(message),
    runPendingEdit: operation => {pendingRegistered = true; return operation();},
  };
  context.artworkDropPreview = { end() {} };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  context.artworkImagePath = state.artworkImagePath;
  vm.runInContext(functionSource("function artworkDropBlocked()", 'if (navigator.platform.startsWith("Mac")) {'), context);
  const pending = context.handleMacosFileDrop({preventDefault() {}, target: {closest: () => ({dataset: {row: "0", key: "coverPath"}})}, dataTransfer: {files: [{name: "cover.png"}]}});
  assert.equal(pendingRegistered, true);
  assert.equal(installedId, undefined);
  context.saveWaiting = true; finishPaths(["/tmp/cover.png"]); await pending;
  assert.equal(installedId, 42, "Save waiting after admission must not discard the pending drop");
});


test("a native artwork drop rejects a zoom transition before hit testing", async () => {
  let message;
  const context = {startupRecoveryBlocked: false, savingChanges: false, revertingSelection: false, filenameRenameInProgress: false, saveWaiting: false, trackStructureVersion: 0,
    document: {documentElement: {dataset: {zoomRevision: "1"}}, body: {classList: {toggle() {}}}},
    artworkDropBlocked: () => false, runPendingEdit: operation => operation(),
    handleArtworkDrag: async () => {}, status: text => {message = text;},
    resolveArtworkDragPosition: async event => {context.document.documentElement.dataset.zoomRevision = "2"; return event;},
  };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("const artworkDragListener =", "function handleMacosFileDrop(") + ";globalThis.handler = artworkDragListener;", context);
  let applied = false;
  context.handleArtworkDrag = async event => {if (event.payload.type === "drop") applied = true;};
  await context.handler({payload: {type: "drop", paths: ["/tmp/cover.png"], position: {x:10,y:20}}});
  assert.equal(applied, false);
  assert.match(message, /Zoom changed during the drop/);
});


test("native artwork drops reject unknown zoom before hit testing or importing paths", async () => {
  for (const platform of ["Linux x86_64", "Win32"]) for (const dataset of [{}, {zoomPercent:"130"}, {zoomPercent:"115", zoomRevision:"0"}]) {
    let message;
    const context = {startupRecoveryBlocked:false, savingChanges:false, revertingSelection:false, filenameRenameInProgress:false, saveWaiting:false, trackStructureVersion:0,
      document: {documentElement:{dataset}, body:{classList:{toggle(){}}}, elementFromPoint(){assert.fail("Unknown zoom cannot target a row");}},
      navigator:{platform}, window:{devicePixelRatio:1.3}, artworkDropScale, isSupportedZoomPercent:state.isSupportedZoomPercent,
      artworkDropBlocked:()=>false, runPendingEdit:operation=>operation(),
      handleArtworkDrag:async event=>{if(event.payload.type === "drop") assert.fail("Unknown zoom cannot install artwork or import audio");},
      status:text=>{message=text;},
    };
    context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
    vm.runInContext(functionSource("function resolveArtworkDragCoordinates(", "function handleMacosFileDrop(")+";globalThis.handler=artworkDragListener;",context);
    await context.handler({payload:{type:"drop", paths:["/tmp/art.png", "/tmp/audio.mp3"], position:{x:130,y:260}}});
    assert.match(message,/Zoom is not ready/);
  }
});
