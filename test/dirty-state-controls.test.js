import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as trackState from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");

function run(context, ...slices) {
  vm.createContext(context);
  for (const [start, end] of slices) vm.runInContext(sourceSection(source, start, end), context);
  return context;
}

function track(id, values = {}) {
  const next = { id, path: `/music/${id}.mp3`, canonicalPath: `/music/${id}.mp3`, filename: `${id}.mp3`, title: "Original", artist: "", album: "", coverPath: "", coverKey: "", ...values };
  next.savedValues = trackState.savedValues(next);
  return next;
}

function dirtyTrack(id) {
  const next = track(id);
  Object.assign(next, trackState.trackPatch(next, { title: "Edited" }));
  assert.equal(next.dirty, true);
  return next;
}

function toolbarContext(tracks) {
  const elements = {
    saveButton: { disabled: null, attributes: {}, classes: new Set(), setAttribute(name, value) { this.attributes[name] = value; },
      classList: { toggle: (name, on) => elements.saveButton.classes[on ? "add" : "delete"](name) } },
    saveLabel: { textContent: "" },
    dirtyCount: { textContent: "", hiddenClass: null, classList: { toggle: (name, on) => { if (name === "hidden") elements.dirtyCount.hiddenClass = on; } } },
    trackCount: { textContent: "" },
  };
  const disabledButton = () => ({ disabled: null });
  const documentEdited = [];
  const context = { countText: trackState.countText,
    ...elements, elements, documentEdited,
    artworkDropPreview: { refresh() {} }, state: { tracks }, saveWaiting: false, savingChanges: false, revertingSelection: false,
    filenameRenameInProgress: false, startupRecoveryBlocked: false,
    saveErrorModal: { querySelectorAll: () => [] },
    cleanList: disabledButton(), openDirectory: disabledButton(), openMusicEmpty: disabledButton(), pickFilesEmpty: disabledButton(), pickFoldersEmpty: disabledButton(),
    updateHistoryControls() {}, updateSelectionControls() {}, find: { updateControls() {} },
    dirtyCounter: trackState.createDirtyCounter(),
    syncDocumentEdited: edited => { documentEdited.push(edited); return Promise.resolve(); },
  };
  return run(context, ["function updateControls()", "function createSpacerRow()"]);
}

test("the toolbar shows the unsaved count and fills Save only while tracks are unsaved", () => {
  const clean = toolbarContext([track(1)]);
  clean.updateControls();
  assert.equal(clean.elements.saveButton.classes.has("has-unsaved-changes"), false);
  assert.equal(clean.elements.dirtyCount.textContent, "0 unsaved tracks");
  assert.equal(clean.elements.dirtyCount.hiddenClass, true);
  assert.deepEqual(clean.documentEdited, [false]);

  const one = toolbarContext([dirtyTrack(1), track(2)]);
  one.updateControls();
  assert.equal(one.elements.saveButton.classes.has("has-unsaved-changes"), true);
  assert.equal(one.elements.dirtyCount.textContent, "1 unsaved track");
  assert.equal(one.elements.dirtyCount.hiddenClass, false);
  assert.deepEqual(one.documentEdited, [true]);

  const several = toolbarContext([dirtyTrack(1), dirtyTrack(2), dirtyTrack(3)]);
  several.updateControls();
  assert.equal(several.elements.dirtyCount.textContent, "3 unsaved tracks");

  for (const toolbar of [clean, one, several]) {
    assert.equal(toolbar.elements.saveLabel.textContent, "Save all", "the visible label does not change with the count");
    assert.equal(toolbar.elements.saveButton.attributes["aria-label"], "Save all");
  }
});

test("Save is disabled without tracks and while an operation runs", () => {
  const cases = [
    { tracks: [], disabled: true },
    { tracks: [track(1)], disabled: false },
    { tracks: [track(1)], disabled: true, saveWaiting: true },
    { tracks: [track(1)], disabled: true, savingChanges: true },
    { tracks: [track(1)], disabled: true, revertingSelection: true },
    { tracks: [track(1)], disabled: true, filenameRenameInProgress: true },
  ];
  for (const { tracks, disabled, ...blockers } of cases) {
    const toolbar = toolbarContext(tracks);
    Object.assign(toolbar, blockers);
    toolbar.updateControls();
    assert.equal(toolbar.elements.saveButton.disabled, disabled, JSON.stringify({ tracks: tracks.length, ...blockers }));
  }
});

test("Open is disabled while a save, revert, or filename rename runs", () => {
  for (const [blocker, disabled] of [[null, false], ["savingChanges", true], ["revertingSelection", true], ["filenameRenameInProgress", true]]) {
    const toolbar = toolbarContext([track(1)]);
    if (blocker) toolbar[blocker] = true;
    toolbar.updateControls();
    assert.equal(toolbar.openDirectory.disabled, disabled, String(blocker));
  }
});

function spyCounter() {
  const counter = { bumps: 0, bump() { counter.bumps += 1; }, countOf: () => 0 };
  return counter;
}

function mutationContext(tracks, extra = {}) {
  const state = {
    tracks, tracksById: new Map(), rowsByTrackId: new Map(), trackPaths: new Set(), undo: [], redo: [],
    sort: { column: null, direction: 0 }, nextTrackId: 100, nextOriginalIndex: 100, selected: {},
  };
  const context = {
    ...trackState, state,
    sessionTextBudget: { admit: () => null }, statusError() {}, invalidateCells() {},
    find: { invalidateSearchText() {}, refreshResults() {} },
    filenameContentWidthCache: { invalidate() {}, append() {} },
    rebuildTrackIndexes: () => trackState.rebuildTrackIndexes(state.tracks, state.tracksById, state.rowsByTrackId),
    dirtyCounter: trackState.createDirtyCounter(), selectionControlsCacheValid: true,
    ...extra,
  };
  context.rebuildTrackIndexes();
  return context;
}

test("an edit or undo changes the dirty count the toolbar reads", () => {
  const edited = track(1);
  const context = run(mutationContext([edited]), ["function applyAction(", "function stopEditing()"]);
  const action = { type: "patch", changes: [{ id: 1, before: { title: "Original" }, after: { title: "Edited" } }] };
  assert.equal(context.dirtyCounter.countOf(context.state.tracks), 0);
  assert.equal(context.applyAction(action, true), true);
  assert.equal(context.dirtyCounter.countOf(context.state.tracks), 1, "redo of an edit must invalidate the cached count");
  assert.equal(context.applyAction(action, false), true);
  assert.equal(context.dirtyCounter.countOf(context.state.tracks), 0, "undo of an edit must invalidate the cached count");
});

test("removing a changed track changes the dirty count the toolbar reads", () => {
  const context = mutationContext([dirtyTrack(1), track(2)], { structuredClone, savingChanges: false, revertingSelection: false, record() {}, clearSelection() {}, cancelSelectionDrag() {}, render() {} });
  run(context, ["function applyAction(", "function stopEditing()"], ["function removeRowsUnchecked(rows)", "function removeTracks("]);
  assert.equal(context.dirtyCounter.countOf(context.state.tracks), 1);
  context.removeRowsUnchecked(new Set([0]));
  assert.deepEqual(context.state.tracks.map(item => item.id), [2]);
  assert.equal(context.dirtyCounter.countOf(context.state.tracks), 0);
});

function appendContext(sorting) {
  const counter = spyCounter();
  const context = mutationContext([track(1)], {
    dirtyCounter: counter, trackStructureVersion: 0, selectionAnchor: null, activeCell: null, lastCellPointerDown: null, selectionRect: null,
    MAX_SESSION_TRACKS: 50_000, embeddedArtworkKey: "embedded-artwork", compareTracks: (left, right) => left.id - right.id,
    invalidateSelectionBounds() {}, targetForTrackId: () => null, applyColumnWidths() {},
  });
  context.state.sort = sorting ? { column: "title", direction: 1 } : { column: null, direction: 0 };
  run(context, ["function appendTracks(incoming)", "async function addPaths("]);
  return context;
}

test("importing tracks invalidates the cached dirty count, sorted or not", () => {
  for (const sorting of [false, true]) {
    const context = appendContext(sorting);
    const result = context.appendTracks([{ path: "/music/new.mp3", canonicalPath: "/music/new.mp3", filename: "new.mp3", title: "New" }]);
    assert.equal(result.addedTracks.length, 1);
    assert.equal(context.state.tracks.length, 2);
    assert.equal(context.dirtyCounter.bumps >= 1, true, `a ${sorting ? "sorted" : "plain"} import must invalidate the cached count`);
  }
});

test("importing only duplicates leaves the cached count alone", () => {
  const context = appendContext(false);
  context.state.trackPaths.add(trackState.trackFileIdentity(track(1)));
  const result = context.appendTracks([track(1)]);
  assert.equal(result.addedTracks.length, 0);
  assert.equal(context.dirtyCounter.bumps, 0);
});

test("a filename rename invalidates the cached dirty count only when a track changed", () => {
  const run1 = changed => {
    let handler;
    const live = track(1);
    const counter = spyCounter();
    const context = {
      ...trackState, listenWithRetry: (_name, callback) => { handler = callback; return Promise.resolve(); },
      state: { tracks: [live], undo: [], redo: [], trackPaths: new Set() }, enforceHistoryBudget() {}, invalidateCells() {},
      find: { invalidateSearchText() {}, refreshResults() {} }, dirtyCounter: counter,
      filenameContentWidthCache: { invalidate() {} }, selectionControlsCacheValid: true, applyColumnWidths() {},
      filenameRenameInProgress: true, startupOpen: { drainDeferredOpenPaths: () => Promise.resolve() },
      status() {}, render() {}, continueQueuedClose() {},
    };
    run(context, ['const filenameRenameFinishedListenerReady = listenWithRetry("filename-rename-finished"', "\nvoid Promise.all([filenameRenameStartedListenerReady"]);
    handler({ payload: { renamed: changed ? [{ oldPath: live.path, newPath: "/music/Renamed.mp3", filename: "Renamed.mp3" }] : [] } });
    assert.equal(context.filenameRenameInProgress, false);
    return { counter, live };
  };
  const renamed = run1(true);
  assert.equal(renamed.live.path, "/music/Renamed.mp3");
  assert.equal(renamed.counter.bumps, 1);
  assert.equal(run1(false).counter.bumps, 0);
});

test("Save reads Saving… while a save runs and Save all otherwise", () => {
  const context = toolbarContext([dirtyTrack(1)]);
  context.savingChanges = true;
  context.updateControls();
  assert.equal(context.elements.saveLabel.textContent, "Saving…");
  assert.equal(context.elements.saveButton.attributes["aria-label"], "Saving…");
  assert.equal(context.elements.saveButton.disabled, true);
  context.savingChanges = false;
  context.updateControls();
  assert.equal(context.elements.saveLabel.textContent, "Save all");
  assert.equal(context.elements.saveButton.attributes["aria-label"], "Save all");
});

test("the save card blocks input at once and appears only if the save outlasts the delay", () => {
  const timers = new Map();
  let nextTimer = 0;
  const classes = new Set();
  const calls = [];
  const context = {
    progressModal: { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } },
    progressCard: { focus: () => calls.push(["focus card"]) },
    SAVE_PROGRESS_REVEAL_DELAY_MS: 500,
    showModal: modal => calls.push(["show", modal]), hideModal: modal => calls.push(["hide", modal]),
    setTimeout: (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: id => timers.delete(id),
  };
  run(context, ["function showSaveProgress()", 'void listenWithRetry("track-save-progress"']);

  // A quick save: the modal opens and takes focus at once to block input, the timer is cancelled, and the card never shows.
  context.showSaveProgress();
  assert.deepEqual(calls, [["show", context.progressModal], ["focus card"]]);
  assert.equal(classes.has("revealed"), false);
  assert.equal([...timers.values()][0].delay, 500);
  context.hideSaveProgress();
  assert.equal(timers.size, 0, "finishing the save cancels the reveal");
  assert.equal(classes.has("revealed"), false);

  // A slow save: the card is revealed once the delay passes and reset when the save ends.
  context.showSaveProgress();
  [...timers.values()][0].callback();
  assert.equal(classes.has("revealed"), true);
  context.hideSaveProgress();
  assert.equal(classes.has("revealed"), false, "the next save starts hidden again");
});

function saveContext(result) {
  const live = track(1);
  Object.assign(live, trackState.trackPatch(live, { title: "Edited" }));
  const counter = spyCounter();
  const context = {
    ...trackState, structuredClone, console, state: { tracks: [live], tracksById: new Map([[live.id, live]]), undo: [], redo: [], saveErrors: new Map() },
    startupRecoveryBlocked: false, saveFailureRecords: [], saveRemovalIds: new Set(), saveErrorModal: {},
    queueTempCoverCleanup() {}, forgetTrackCoverLoads() {}, removeTracks() {}, showSaveErrors() {},
    savingChanges: false, revertingSelection: false, filenameRenameInProgress: false, activeSaveJob: null, saveProgressFrame: null,
    selectionControlsCacheValid: true, closeRequestedAfterSave: false, crypto: { randomUUID: () => "job" },
    updateControls() {}, showModal() {}, hideModal() {}, showSaveProgress() {}, hideSaveProgress() {}, status() {}, statusError() {}, render() {},
    finishActiveEdit: () => true, retainActiveTempCoverPath: () => false, releaseActiveTempCoverPath() {}, invalidateCells() {},
    dirtyCounter: counter, progressModal: {}, progressText: {}, progressBar: { removeAttribute() {}, style: {}, classList: { add() {}, toggle() {} } }, flushSaveProgress() {}, continueQueuedClose() {},
    enforceHistoryBudget() {}, invoke: async () => result(live),
  };
  run(context, ["const pendingEditOperations =", "function clearCells("], ["async function saveAll(", "\nsaveButton.onclick"]);
  return { context, counter, live };
}

test("a save invalidates the cached dirty count only when a file was saved", async () => {
  const saved = saveContext(live => ({ successful: [{ index: 0, path: live.path }], failed: [] }));
  assert.equal(await saved.context.saveAll(), true);
  assert.equal(saved.live.dirty, false);
  assert.equal(saved.counter.bumps >= 1, true, "the saved track is clean, so the cached count must be recomputed");

  const failed = saveContext(live => ({ successful: [], failed: [{ index: 0, path: live.path, error: "Disk full" }] }));
  await failed.context.saveAll();
  assert.equal(failed.live.dirty, true);
  assert.equal(failed.counter.bumps, 0, "a failed save changes no track values");
});

test("a failed save is remembered for its row and forgotten once the track saves", async () => {
  let fail = true;
  const { context, live } = saveContext(track => fail
    ? { successful: [], failed: [{ index: 0, path: track.path, error: "Disk full" }] }
    : { successful: [{ index: 0, path: track.path }], failed: [] });
  context.state.saveErrors.set(99, "A removed track");
  await context.saveAll();
  assert.deepEqual([...context.state.saveErrors], [[live.id, context.errorPresentation("Disk full", "This file could not be saved.").message]], "records for tracks no longer open are dropped");
  fail = false;
  assert.equal(await context.saveAll(), true);
  assert.equal(context.state.saveErrors.size, 0);
});
