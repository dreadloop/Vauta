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
