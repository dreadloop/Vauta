import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as model from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

function track(id, title = "Title") {
  const result = { id, title, filename: "track.mp3", path: "/music/track.mp3", canonicalPath: "/music/track.mp3" };
  result.savedValues = model.savedValues(result);
  return result;
}

test("session, search, path, and field budgets retain their documented limits", () => {
  assert.equal(model.maxSessionTextBytes, 128 * 1024 * 1024);
  assert.equal(model.maxSearchIndexBytes, 32 * 1024 * 1024);
  assert.equal(model.maxDeferredOpenPathBytes, 4 * 1024 * 1024);
  assert.equal(model.maxTrackFieldLength, 65_536);
});

test("session text admission is atomic across hidden fields and multiple tracks", () => {
  const first = track(1), second = track(2);
  const measuring = model.createSessionTextBudget();
  assert.equal(measuring.admit([first, second]), null);
  const budget = model.createSessionTextBudget(measuring.retainedBytes + 16);
  assert.equal(budget.admit([first, second]), null);
  const before = budget.retainedBytes;
  assert.match(budget.admit([{ ...first, title: "Changed" }, { ...second, albumArtist: "x".repeat(100) }]), /Too much tag text/);
  assert.equal(budget.retainedBytes, before);
  assert.equal(first.title, "Title");
  assert.match(budget.admit([{ ...first, genre: "x".repeat(model.maxTrackFieldLength + 1) }]), /A tag field is too long/);
  assert.equal(budget.retainedBytes, before);
});

test("session reservations protect save baselines and release only on removal", () => {
  const original = track(1);
  const budget = model.createSessionTextBudget();
  budget.admit([original]);
  const submitted = { ...original, title: "x".repeat(1000) };
  assert.equal(budget.admit([submitted]), null);
  const peak = budget.retainedBytes;
  const current = { ...submitted, title: "later" };
  budget.admit([current]);
  model.acknowledgeTrackSave(current, submitted, "/music/renamed.mp3");
  assert.equal(current.title, "later");
  assert.equal(current.savedValues.title, submitted.title);
  assert.equal(budget.admit([current]), null);
  assert.equal(budget.retainedBytes, peak);
  assert.equal(budget.admit([], [1]), null);
  assert.equal(budget.retainedBytes, 0);
  assert.equal(budget.admit([current]), null);
});

test("bounded folded cache evicts entries without truncating search results", () => {
  const tracks = Array.from({ length: 50 }, (_, index) => track(index, `Track ${index} \ufdfa`));
  const cache = model.createBoundedSearchIndex(200);
  const options = { searchableFields: ["title"] };
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(model.findTrackMatches(tracks, "Track", options, cache), model.findTrackMatches(tracks, "Track", options));
    assert(cache.retainedBytes <= 200);
    assert(cache.size < tracks.length);
  }
  cache.set(99, { title: "x".repeat(1000) });
  assert.equal(cache.get(99), undefined);
  cache.clear();
  assert.equal(cache.retainedBytes, 0);
});

test("expanding replacement rejects the complete patch before constructing oversized fields", () => {
  const tracks = [track(1, "a"), track(2, "a".repeat(1000))];
  const plan = model.findReplaceAction(tracks, tracks.map(track => ({ trackId: track.id, key: "title" })), "a", "x".repeat(256));
  assert.match(plan.error, /tag field too long/);
  assert.deepEqual(plan.action.changes, []);
  assert.equal(tracks[0].title, "a");
});

test("track-number validation bounds integer conversion and retains leading-zero behavior", () => {
  assert.equal(model.normalizeTrackNumber("9".repeat(65_536)).valid, false);
  assert.deepEqual(model.normalizeTrackNumber(`${"0".repeat(65_535)}1`), { valid: true, value: "1" });
});

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
test("replacement planning has an aggregate allocation budget before session admission", () => {
  const tracks = [track(1, "aaa"), track(2, "aaa")];
  const plan = model.findReplaceAction(tracks, tracks.map(track => ({ trackId: track.id, key: "title" })), "a", "x".repeat(100), { maxPlanBytes: 1000 });
  assert.match(plan.error, /replacement is too large/);
  assert.deepEqual(plan.action.changes, []);
  assert.equal(tracks[0].title, "aaa");
});
function section(start, end) {
  return sourceSection(source, start, end);
}

test("Revert preserves rejection status and distinguishes unchanged values", async () => {
  for (const result of [null, false]) {
    const current = track(1, "Edited");
    current.savedValues.title = "Original";
    const selected = model.createCellSelection(["title"]);
    selected.addCell(current.id, "title");
    let message = "";
    const context = { ...model, state: { selected, tracksById: new Map([[1, current]]) },
      savingChanges: false, saveWaiting: false, revertingSelection: false, editable: ["title"],
      status: value => { message = value; }, updateSelectionControls() {}, updateControls() {},
      continueQueuedClose() {}, updateTracks() { message = "Safety limit rejected Revert"; return result; } };
    vm.createContext(context);
    vm.runInContext(section("async function revertSelection()", "function clearSelection()"), context);
    await context.revertSelection();
    assert.equal(message, result === null ? "Safety limit rejected Revert" : "The selected cells already match their last saved values.");
    assert.equal(current.title, "Edited");
  }
});

test("rejected cover paste preserves its error and releases uninstalled artwork", async () => {
  const current = track(1);
  const released = [];
  let message = "";
  const context = { state: { tracksById: new Map([[1, current]]) },
    registerActiveTempCoverPath: path => path, prepareCoverChange: async () => ({ undoable: true }),
    releaseActiveTempCoverPath: (...args) => released.push(args),
    updateTracks() { message = "Safety limit rejected artwork"; return null; },
    render() { assert.fail("Rejected artwork must not render"); }, status: value => { message = value; } };
  vm.createContext(context);
  vm.runInContext(section("async function installPastedCover(", "function pasteText("), context);
  await context.installPastedCover("/tmp/test-art.jpg", { tracks: [current], targets: [{ row: 0, key: "coverPath" }] });
  assert.equal(message, "Safety limit rejected artwork");
  assert.deepEqual(released, [["/tmp/test-art.jpg", true]]);
});

test("rejected editor actions preserve tracks and do not refresh or record history", () => {
  const current = track(1);
  const budget = model.createSessionTextBudget(2200);
  assert.equal(budget.admit([current]), null);
  const context = { ...model, state: { tracks: [current], tracksById: new Map([[1, current]]) },
    sessionTextBudget: budget, status() {}, statusError() {}, refreshFindResults() { throw new Error("Rejected edits must not refresh"); } };
  vm.createContext(context);
  vm.runInContext(section("function applyAction(", "function stopEditing(") + ";this.apply=applyAction", context);
  const action = { type: "patch", changes: [model.createTrackChange(current, { title: "x".repeat(1000) })] };
  assert.equal(context.apply(action, true), false);
  assert.equal(current.title, "Title");
});

test("rejected Undo and non-undoable Replace preserve their history stacks", () => {
  const action = { type: "patch", changes: [] };
  let cleared = false;
  const context = { state: { undo: [action], redo: [] }, historyActionTouchesDeletingCover: () => false,
    applyAction: () => false, status() {}, clearHistory() { cleared = true; } };
  vm.createContext(context);
  vm.runInContext(section("function undo()", "function selectedRows()")
    + section("function applyReplacement(", "function requestReplacement(")
    + ';this.undo=undo;this.replace=applyReplacement', context);
  context.undo();
  assert.equal(context.state.undo[0], action);
  assert.equal(context.state.redo.length, 0);
  context.replace({ fieldCount: 1, action }, "all", { undoable: false });
  assert.equal(cleared, false);
});

test("removal records history and clears selection only after admission", () => {
  const current = track(1);
  const context = { state: { tracks: [current] }, savingChanges: false, revertingSelection: false,
    structuredClone, applyAction: () => false,
    record() { assert.fail("Rejected removal entered history"); },
    clearSelection() { assert.fail("Rejected removal cleared selection"); } };
  vm.createContext(context);
  vm.runInContext(section("function removeRowsUnchecked(", "function removeTracks("), context);
  context.removeRowsUnchecked(new Set([0]));
  assert.equal(context.state.tracks[0], current);
});

test("frontend open-path queue limits retained text across events and releases admitted batches", async () => {
  let accepted = false;
  const messages = [];
  const context = { MAX_SESSION_TRACKS: 50000, maxDeferredOpenPathBytes: 24,
    startupRecoveryBlocked: false, filenameRenameInProgress: false, status: message => messages.push(message),
    addPaths: async () => accepted, listenWithRetry: () => Promise.resolve() };
  vm.createContext(context);
  vm.runInContext(section("const deferredOpenPaths =", "function startupRecoveryDetails(")
    + ';this.enqueue=enqueueDeferredOpenPaths;this.drain=drainDeferredOpenPaths;this.paths=deferredOpenPaths;this.bytes=()=>deferredOpenPathBytes', context);
  context.enqueue(["/a.mp3", "/a.mp3", "/b.mp3", "/c.mp3", "/d.mp3"]);
  assert.equal(messages.length, 1, "One status per rejected batch");
  assert.equal(context.paths.size, 2);
  assert.equal(context.bytes(), 24);
  await context.drain();
  assert.equal(context.paths.size, 2);
  accepted = true;
  await context.drain();
  assert.equal(context.paths.size, 0);
  assert.equal(context.bytes(), 0);
  context.enqueue(["/c.mp3"]);
  assert.equal(context.paths.size, 1);
  assert(messages.some(message => message.includes("file-open requests were not loaded")));
});

test("OS-open rejections remain a session report and do not contaminate another import", () => {
  const counts = { unsupported: 0, duplicate: 0, access: 0, tagRead: 0 };
  const messages = [];
  const context = { MAX_SESSION_TRACKS: 50000, maxDeferredOpenPathBytes: 24, MAX_IMPORT_ISSUE_DETAILS: 100,
    state: { tracks: [], loadingJobs: new Map([[1, { loaded: 0, issueCounts: { ...counts }, localIssues: [] }]]) },
    status: message => messages.push(message), listenWithRetry: () => Promise.resolve(),
    statusWithImportIssues() { assert.fail("A clean import inherited unrelated queue failures"); },
    appendTracks: () => ({ addedTracks: [], rejectedIssues: [] }), emptyImportIssueCounts: () => ({ ...counts }),
    drainDeferredOpenPaths() {} };
  vm.createContext(context);
  vm.runInContext(section("const deferredOpenPaths =", "async function drainDeferredOpenPaths()")
    + section("const pendingLoadProgress =", "const trackLoadProgressListenerReady =")
    + ';pendingLoadProgress.set(1, {jobId: 1, tracks: [], scanned: 0, finished: true, issueCounts: {}, issues: []});', context);
  context.reportRejectedOpenPaths(3);
  assert.match(messages[0], /3 file-open requests/);
  context.flushLoadProgress();
  assert.equal(messages.at(-1), "Loaded 0 tracks after scanning 0 files.");
});


test("Revert failures expose diagnostics and release the operation without changing values", async () => {
  const current = track(1, "Edited");
  current.savedValues.title = "Saved";
  const selected = model.createCellSelection(["title"]);
  selected.addCell(current.id, "title");
  const classes = new Set(["hidden"]);
  let closed = 0;
  const context = {
    ...model, state: { selected, tracksById: new Map([[1, current]]) },
    editable: ["title"], savingChanges: false, saveWaiting: false, revertingSelection: false,
    statusEl: { textContent: "", title: "" }, importIssueReport: null, statusErrorReport: null,
    importDetailsButton: { classList: { add: key => classes.add(key), remove: key => classes.delete(key) } },
    updateSelectionControls() {}, updateControls() {}, continueQueuedClose() { closed++; },
    updateTracks() { throw new Error("Permission denied (os error 13)"); },
    render() { assert.fail("A rejected revert must not render changes"); },
    applyColumnWidths() { assert.fail("A rejected revert must not refresh columns"); },
  };
  vm.createContext(context);
  vm.runInContext(section("const status = (text)", "function appendErrorDetail(")
    + section("async function revertSelection()", "function clearSelection()"), context);
  await context.revertSelection();
  assert.equal(context.statusEl.textContent, "Could not revert selected values.");
  assert.equal(context.statusErrorReport.detail, "Permission denied (os error 13)");
  assert.equal(classes.has("hidden"), false, "Show details must expose the failure");
  assert.equal(current.title, "Edited");
  assert.equal(current.savedValues.title, "Saved");
  assert.equal(context.revertingSelection, false);
  assert.equal(closed, 1);
});
