import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";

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
function functionSource(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
function saveHarness() {
  const live = track();
  let submitted;
  const context = {
    ...state, structuredClone, state: { tracks: [live] }, startupRecoveryBlocked: false,
    savingChanges: false, revertingSelection: false, filenameRenameInProgress: false,
    activeSaveJob: null, saveProgressFrame: null, selectionControlsCacheValid: true,
    crypto: { randomUUID: () => "test-job" }, console,
    updateControls() {}, showModal() {}, hideModal() {}, status() {}, render() {},
    finishActiveEdit: () => true, retainActiveTempCoverPath: () => false,
    releaseActiveTempCoverPath() {}, invalidateCells() {}, dirtyCounter: { bump() {} },
    progressModal: {}, progressText: {}, progressBar: { style: {} },
    flushSaveProgress() {}, continueQueuedClose() {},
    invoke: async (_command, args) => {
      submitted = structuredClone(args.tracks);
      return { successful: [{ index: 0, path: live.path }], failed: [] };
    },
  };
  context.state.undo = []; context.state.redo = [];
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
  complete(); await edit; await saving;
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
    MAX_SESSION_TRACKS: 50000, lastCellPointerDown: null, selectionAnchor: { row: 0, key: "title" }, activeCell: { row: 0, key: "artist" }, selectionRect: {},
    filenameContentWidthCache: { append() {} }, compareTracks: (a, b) => a.title.localeCompare(b.title),
    dirtyCounter: { bump() {} }, selectionControlsCacheValid: true,
    invalidateSelectionBounds() {}, refreshFindResults() {}, applyColumnWidths() {},
  };
  context.rebuildTrackIndexes = () => state.rebuildTrackIndexes(context.state.tracks, context.state.tracksById, context.state.rowsByTrackId);
  context.targetForTrackId = (id, key) => state.trackTarget(context.state.tracks, id, key, context.state.rowsByTrackId);
  vm.createContext(context);
  vm.runInContext(functionSource("function appendTracks(incoming)", "async function addPaths(") + ";this.append=appendTracks", context);
  context.append([{ path: "/music/B.mp3", filename: "B.mp3", title: "Alpha" }]);
  assert.equal(context.activeCell.row, 1); assert.equal(context.selectionAnchor.row, 1);
  assert.equal(context.state.tracks[context.activeCell.row].id, existing.id);
  assert.equal(context.selectionRect, null);
});

test("formatter review disables Rename and rejects a direct apply while planning", async () => {
  const formatter = readFileSync(new URL("../formatter.js", import.meta.url), "utf8");
  const nodes = new Map();
  const $ = selector => { if (!nodes.has(selector)) nodes.set(selector, {}); return nodes.get(selector); };
  let calls = 0;
  const context = { $, state: { planning: false, applying: false, preview: { readyCount: 1 } }, schemeInput: {},
    document: { querySelectorAll: () => [] }, updateSourceSummary() {}, setStatus() {}, invoke() { calls++; } };
  vm.createContext(context);
  const start = formatter.indexOf("function setPlanning(");
  const end = formatter.indexOf("async function reviewNames", start);
  const applyStart = formatter.indexOf("function setApplying(");
  const applyEnd = formatter.indexOf('$("#retry-problems").onclick', applyStart);
  vm.runInContext(formatter.slice(start, end) + formatter.slice(applyStart, applyEnd) + ";setPlanning(true)", context);
  assert.equal($("#rename-files").disabled, true);
  await $("#rename-files").onclick();
  assert.equal(calls, 0);
});

test("OS-open events during recovery drain once even after editor startup", async () => {
  let listener;
  const imports = [];
  const context = {
    startupRecoveryBlocked: true, editorStartupActivated: true, filenameRenameInProgress: false,
    MAX_SESSION_TRACKS: 50000, status() {}, console, trackLoadProgressListenerReady: Promise.resolve(),
    listenWithRetry(_name, callback) { listener = callback; return Promise.resolve(); },
    addPaths: async paths => { imports.push(paths); return true; },
  };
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
  vm.createContext(context);
  vm.runInContext(functionSource("function selectRange(", "function selectCell(") + ';selectRange({ row: 2, key: "title" }, { row: 2, key: "title" })', context);
  assert.deepEqual([...selected], [2]);
});
