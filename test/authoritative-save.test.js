import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const baseline = "a".repeat(64), observed = "b".repeat(64);
function track(id = 1, values = {}) {
  const track = { id, path: `/music/${id}.mp3`, canonicalPath: `/music/${id}.mp3`, filename: `${id}.mp3`, title: "Old", coverKey: "", coverPath: "", sourceRevision: baseline, ...values };
  track.savedValues = state.savedValues(track);
  Object.assign(track, state.trackPatch(track, { title: "Pending" }));
  return track;
}
const failure = (index = 0) => ({ index, filename: `${index + 1}.mp3`, kind: "sourceChanged", observedSourceRevision: observed, error: "Changed" });

test("retry selection uses stable IDs, source identities and baseline revisions", () => {
  const a = track(), b = track(2);
  const records = state.mergeSaveFailures([], [a, b], [], [failure(), failure(1)]);
  const tracks = new Map([[b.id, b], [a.id, a]]);
  assert.deepEqual(state.authoritativeRetryTargets(tracks, records, new Set([a.id])), [{ track: a, overwriteSourceRevision: observed }]);
  assert.equal(state.authoritativeRetryTargets(tracks, records).length, 2);
  a.sourceRevision = "c".repeat(64);
  b.canonicalPath = "/music/renamed.mp3";
  assert.deepEqual(state.authoritativeRetryTargets(tracks, records), []);
  tracks.delete(a.id);
  assert.deepEqual(state.authoritativeRetryTargets(tracks, records), []);
});

test("a retry preserves unselected failures and replaces the chosen failure", () => {
  const a = track(), b = track(2), c = track(3);
  const records = state.mergeSaveFailures([], [a, b, c], [], [failure(), failure(1), { ...failure(2), kind: "other" }]);
  assert.equal(state.authoritativeRetryTargets(new Map([[1,a],[2,b],[3,c]]), records).length, 2);
  const fresh = { ...failure(), observedSourceRevision: "c".repeat(64) };
  const retry = state.mergeSaveFailures(records, [a], [], [fresh]);
  assert.equal(retry.length, 3);
  assert.equal(retry[0].observedSourceRevision, fresh.observedSourceRevision);
  const finished = state.mergeSaveFailures(retry, [a], [{ index: 0 }], []);
  assert.deepEqual(finished.map(record => record.trackId), [2, 3]);
});

test("authoritative acknowledgement refreshes untouched artwork without losing later edits", () => {
  for (const hasArtwork of [true, false]) {
    const live = track(1, { hasArtwork: true, coverKey: state.embeddedArtworkKey, coverPath: "/tmp/old.jpg", coverPreviewPath: "/tmp/old-preview.jpg" });
    const submitted = { ...structuredClone(live), overwriteSourceRevision: observed, coverChanged: false };
    state.acknowledgeTrackSave(live, submitted, live.path, "c".repeat(64), hasArtwork);
    assert.equal(live.hasArtwork, hasArtwork);
    assert.equal(live.coverPath, "");
    assert.equal(live.coverPreviewPath, "");
    assert.equal(live.savedValues.coverPath, hasArtwork ? state.embeddedArtworkKey : "");
    assert.equal(live.coverPreviewState, hasArtwork ? "idle" : "none");
    assert.equal(live.dirty, false);
  }
  const live = track();
  const submitted = { ...structuredClone(live), overwriteSourceRevision: observed, coverChanged: false };
  Object.assign(live, state.trackPatch(live, { coverPath: "/tmp/new.jpg", title: "Later" }));
  state.acknowledgeTrackSave(live, submitted, live.path, "c".repeat(64), true);
  assert.equal(live.coverPath, "/tmp/new.jpg");
  assert.equal(live.title, "Later");
  assert.deepEqual(live.dirtyFields, { title: true, coverPath: true });
});

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
function extract(start, end) { return sourceSection(source, start, end); }
test("closing save errors discards retry and removal context while preserving pending edits", () => {
  const live = track();
  const button = {};
  let closed = false, continued = false;
  const context = { saveFailureRecords: state.mergeSaveFailures([], [live], [], [failure()]),
    saveRemovalIds: new Set([1]), saveErrorModal: {}, $: () => button,
    hideModal() { closed = true; }, continueQueuedClose() { continued = true; } };
  vm.createContext(context);
  vm.runInContext(extract('function dismissSaveErrors()', '$("#close-save-errors").onclick'), context);
  context.dismissSaveErrors();
  assert.equal(context.saveFailureRecords.length, 0);
  assert.equal(context.saveRemovalIds.size, 0);
  assert.equal(live.title, "Pending");
  assert.equal(live.dirty, true);
  assert.equal(closed && continued, true);
});

test("failure records discard submission indices and reject uppercase or malformed retry tokens", () => {
  const live = track();
  const records = state.mergeSaveFailures([], [live], [], [failure()]);
  assert.equal(Object.hasOwn(records[0], "index"), false);
  for (const revision of [observed.toUpperCase(), "b".repeat(63), "g".repeat(64)]) {
    assert.deepEqual(state.authoritativeRetryTargets(new Map([[1, live]]), [{ ...records[0], observedSourceRevision: revision }]), []);
  }
});

test("retained save errors display the live filename after a pending rename", () => {
  const live = track();
  const records = state.mergeSaveFailures([], [live], [], [{ ...failure(), error: "Could not save this file: external metadata changed" }]);
  Object.assign(live, state.trackPatch(live, { filename: "Renamed.mp3" }));
  const node = () => ({ children: [], attributes: {}, dataset: {}, classList: { toggle() {} },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(key, value) { this.attributes[key] = value; } });
  const nodes = new Map();
  const context = { ...state, state: { tracksById: new Map([[1, live]]) }, saveFailureRecords: records,
    saveErrorModal: node(), document: { createElement: node },
    $: selector => { if (!nodes.has(selector)) nodes.set(selector, node()); return nodes.get(selector); },
    updateControls() {}, showModal() {} };
  vm.createContext(context);
  vm.runInContext(extract("function appendErrorDetail(", "async function listenWithRetry(") + extract("function showSaveErrors()", "async function retryAuthoritativeSave("), context);
  context.showSaveErrors();
  const item = nodes.get("#save-error-list").children[0];
  assert.equal(item.children[0].textContent, "Renamed.mp3");
  assert.equal(item.children[1].textContent, "Could not save this file.");
  assert.equal(item.children[2].children[1].textContent, "Could not save this file: external metadata changed");
  assert.equal(item.children[3].attributes["aria-label"], "Save Vauta values for Renamed.mp3");
  assert.equal(records[0].filename, "1.mp3", "Rendering must not mutate the submitted failure details");
});

test("modal keyboard navigation skips hidden and disabled controls in both directions", () => {
  let handler;
  const document = { activeElement: null, addEventListener: (_event, callback) => { handler = callback; } };
  const button = (name, visible = true, disabled = false, visibility = "visible") => ({
    name, disabled, visibility, getClientRects: () => visible ? [{}] : [],
    focus() { document.activeElement = this; },
  });
  const retry = button("retry"), close = button("close"), bulk = button("bulk", false);
  const modal = { querySelectorAll: () => [retry, close, bulk, button("disabled", true, true), button("invisible", true, false, "hidden")] };
  document.querySelectorAll = () => [modal];
  const context = { document, getComputedStyle: element => ({ visibility: element.visibility }) };
  vm.createContext(context);
  vm.runInContext(extract("function modalFocusableElements(", "function showModal(") + extract("function trapModalFocus(", "const assetUrl"), context);
  document.activeElement = close;
  handler({ key: "Tab", shiftKey: false, preventDefault() {} });
  assert.equal(document.activeElement, retry);
  handler({ key: "Tab", shiftKey: true, preventDefault() {} });
  assert.equal(document.activeElement, close);
});

test("late artwork responses cannot replace covers from an acknowledged source revision", async () => {
  const live = track(1, { hasArtwork: true, coverKey: state.embeddedArtworkKey });
  let finish;
  const releases = [];
  const context = { ...state, state: { tracksById: new Map([[1, live]]) },
    originalCoverLoadPromises: new Map(), cancelQueuedCoverPreviewForTrack() {},
    queueCoverLoad: () => new Promise(resolve => { finish = resolve; }),
    registerActiveTempCoverPath: path => path, releaseActiveTempCoverPath: (...args) => releases.push(args),
    invalidateCells() {}, scheduleVirtualRender() {}, console };
  vm.createContext(context);
  vm.runInContext(extract("function ensureTrackCover(track)", "function ensureTrackCoverPreview(") + ";this.load=ensureTrackCover", context);
  const pending = context.load(live);
  live.sourceRevision = observed;
  const newer = Promise.resolve("newer");
  context.originalCoverLoadPromises.set(1, newer);
  finish("/tmp/stale.jpg");
  assert.equal(await pending, null);
  assert.equal(live.coverPath, "");
  assert.deepEqual(releases, [["/tmp/stale.jpg", true]]);
  assert.equal(context.originalCoverLoadPromises.get(1), newer);
});

function functionSource(start, end) { return sourceSection(source, start, end); }

function savedTrack(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}

function saveHarness() {
  const live = savedTrack();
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

test("save acknowledgement uses submitted values and keeps later edits dirty", () => {
  const live = savedTrack({ coverKey: state.embeddedArtworkKey, hasArtwork: true });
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
  const live = savedTrack({ sourceRevision: "imported" });
  Object.assign(live, state.trackPatch(live, { title: "Submitted" }));
  const submitted = structuredClone(live);
  Object.assign(live, state.trackPatch(live, { title: "Later" }));
  state.acknowledgeTrackSave(live, submitted, "/music/B.mp3", "committed");
  assert.equal(live.sourceRevision, "committed");
  assert.equal(live.savedValues.title, "Submitted");
  assert.equal(live.title, "Later");
  assert.equal(live.dirty, true);
});

test("save acknowledgement preserves later artwork and marks it unsaved", () => {
  const live = savedTrack({ coverPath: "/tmp/first.jpg", coverKey: "/tmp/first.jpg" });
  const submitted = structuredClone(live);
  Object.assign(live, state.trackPatch(live, { coverPath: "/tmp/second.jpg" }));
  state.acknowledgeTrackSave(live, submitted, live.path);
  assert.equal(live.savedValues.coverPath, "/tmp/first.jpg");
  assert.equal(live.coverPath, "/tmp/second.jpg");
  assert.equal(live.coverChanged, true);
});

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
  const peer = savedTrack({ id: 2, path: "/music/B.mp3", canonicalPath: "/music/B.mp3", sourceRevision: "a".repeat(64) });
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
  const peer = savedTrack({ id: 2 });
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
