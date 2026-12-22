import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as model from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";
import { settle, startupOpenHarness } from "./helpers/startup-open.js";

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
  assert.equal(model.maxMultilineFieldLength, 262_144);
});

test("Comment and Lyrics accept longer text than one-line fields", () => {
  assert.equal(model.fieldLengthLimit("title"), model.maxTrackFieldLength);
  assert.equal(model.fieldLengthLimit("filename"), model.maxTrackFieldLength);
  assert.equal(model.fieldLengthLimit("comment"), model.maxMultilineFieldLength);
  assert.equal(model.fieldLengthLimit("lyrics"), model.maxMultilineFieldLength);
  const long = "x".repeat(model.maxTrackFieldLength + 1);
  const budget = model.createSessionTextBudget();
  assert.equal(budget.admit([{ ...track(1), lyrics: long, savedValues: { ...track(1).savedValues, lyrics: long } }]), null);
  assert.match(budget.admit([{ ...track(2), lyrics: "x".repeat(model.maxMultilineFieldLength + 1) }]), /Limit: 262,144/);
  assert.equal(model.replaceLiteralText("ab", "a", "x".repeat(10), { maxLength: 5 }).error?.includes("Limit: 5 "), true);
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

test("bounded folded cache stops growing at its limit without truncating search results", () => {
  const tracks = Array.from({ length: 50 }, (_, index) => track(index, `Track ${index} \ufdfa`));
  const cache = model.createBoundedSearchIndex(200);
  const options = { searchableFields: ["title"] };
  let cached = null;
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(model.findTrackMatches(tracks, "Track", options, cache), model.findTrackMatches(tracks, "Track", options));
    assert(cache.retainedBytes <= 200);
    assert(cache.size > 0 && cache.size < tracks.length);
    // Repeat scans reuse the same entries instead of evicting and refolding them.
    const kept = tracks.filter(item => cache.get(item.id)).map(item => item.id);
    if (cached) assert.deepEqual(kept, cached);
    cached = kept;
  }
  // Invalidating an entry frees room for another track.
  cache.delete(cached[0]);
  model.findTrackMatches(tracks, "Track", options, cache);
  assert(cache.size >= cached.length);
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
  assert.equal(model.normalizeFieldValue("trackNumber", "9".repeat(65_536)).valid, false);
  assert.deepEqual(model.normalizeFieldValue("trackNumber", `${"0".repeat(65_535)}1`), { valid: true, value: "1" });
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
  vm.runInContext(section("async function installCoverImage(", "function pasteText("), context);
  await context.installPastedCover("/tmp/test-art.jpg", { tracks: [current], targets: [{ row: 0, key: "coverPath" }] });
  assert.equal(message, "Safety limit rejected artwork");
  assert.deepEqual(released, [["/tmp/test-art.jpg", true]]);
});

test("rejected editor actions preserve tracks and do not refresh or record history", () => {
  const current = track(1);
  const budget = model.createSessionTextBudget(2200);
  assert.equal(budget.admit([current]), null);
  const context = { ...model, state: { tracks: [current], tracksById: new Map([[1, current]]) },
    sessionTextBudget: budget, status() {}, statusError() {},
    find: { invalidateSearchText() {}, refreshResults() { throw new Error("Rejected edits must not refresh"); } } };
  vm.createContext(context);
  vm.runInContext(section("function applyAction(", "function stopEditing(") + ";this.apply=applyAction", context);
  const action = { type: "patch", changes: [model.createTrackChange(current, { title: "x".repeat(1000) })] };
  assert.equal(context.apply(action, true), false);
  assert.equal(current.title, "Title");
});

test("rejected Undo preserves its history stacks", () => {
  const action = { type: "patch", changes: [] };
  const context = { state: { undo: [action], redo: [] }, historyActionTouchesDeletingCover: () => false,
    applyAction: () => false, status() {} };
  vm.createContext(context);
  vm.runInContext(section("function undo()", "function selectedRows()") + ';this.undo=undo', context);
  context.undo();
  assert.equal(context.state.undo[0], action);
  assert.equal(context.state.redo.length, 0);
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
  const h = startupOpenHarness({
    flags: { blocked: false, renameInProgress: false }, maxSessionTracks: 2,
    addPaths: async paths => { h.imports.push([...paths]); return accepted; },
  });
  h.fire("open-paths", ["/a.mp3", "/a.mp3", "/b.mp3", "/c.mp3", "/d.mp3"]);
  await settle();
  assert.equal(h.status().startsWith("2 file-open requests were not loaded."), true, "One status per rejected batch");
  assert.deepEqual(h.imports, [["/a.mp3", "/b.mp3"]], "Duplicates collapse and only the admitted paths are retained");
  await h.api.drainDeferredOpenPaths();
  assert.deepEqual(h.imports.at(-1), ["/a.mp3", "/b.mp3"], "A rejected handoff retains the batch");
  accepted = true;
  await h.api.drainDeferredOpenPaths();
  h.imports.length = 0;
  await h.api.drainDeferredOpenPaths();
  assert.deepEqual(h.imports, [], "An accepted batch is released");
  h.fire("open-paths", ["/c.mp3"]);
  await settle();
  assert.deepEqual(h.imports, [["/c.mp3"]], "Released slots admit later paths");
  assert(h.status().includes("file-open requests were not loaded"));
});

test("frontend open-path queue stops at its retained-byte budget and rejects unusable paths", async () => {
  let accepted = false;
  const h = startupOpenHarness({
    flags: { blocked: false, renameInProgress: false },
    addPaths: async paths => { h.imports.push([...paths]); return accepted; },
  });
  const longPath = index => `/${String(index).padStart(5, "0")}${"x".repeat(32_768 - 6)}`;
  const budgetPaths = Array.from({ length: model.maxDeferredOpenPathBytes / (32_768 * 2) }, (_, index) => longPath(index));
  h.fire("open-paths", budgetPaths);
  await settle();
  assert.deepEqual(h.imports.at(-1), budgetPaths, "Paths that exactly fill the budget are all retained");
  h.fire("open-paths", [longPath(9999), `/${"x".repeat(32_768)}`, 7, null]);
  await settle();
  assert.match(h.status(), /^4 file-open requests were not loaded\./);
  assert.deepEqual(h.imports.at(-1), budgetPaths, "Over-budget, oversized, and non-string paths are not retained");
  accepted = true;
  await h.api.drainDeferredOpenPaths();
  assert.deepEqual(h.imports.at(-1), budgetPaths);
  h.imports.length = 0;
  h.fire("open-paths", [longPath(9999)]);
  await settle();
  assert.deepEqual(h.imports, [[longPath(9999)]], "An accepted batch returns its bytes to the budget");
});

test("native open-path rejections report counts and ignore invalid values", async () => {
  const h = startupOpenHarness();
  for (const count of [0, -1, 1.5, Number.NaN, "3", null, undefined]) h.fire("open-paths-rejected", count);
  assert.equal(h.status(), "");
  h.fire("open-paths-rejected", 1);
  assert.match(h.status(), /^1 file-open request was not loaded\./);
  h.fire("open-paths-rejected", 2);
  assert.match(h.status(), /^3 file-open requests were not loaded\./);
});

test("OS-open rejections remain a session report and do not contaminate another import", () => {
  const counts = { unsupported: 0, duplicate: 0, access: 0, tagRead: 0 };
  const messages = [];
  const h = startupOpenHarness();
  h.fire("open-paths-rejected", 3);
  assert.match(h.status(), /^3 file-open requests/);
  const context = { countText: model.countText, MAX_SESSION_TRACKS: 50000, MAX_IMPORT_ISSUE_DETAILS: 100,
    state: { tracks: [], loadingJobs: new Map([[1, { loaded: 0, issueCounts: { ...counts }, localIssues: [] }]]) },
    status: message => messages.push(message), listenWithRetry: () => Promise.resolve(),
    statusWithImportIssues() { assert.fail("A clean import inherited unrelated queue failures"); },
    appendTracks: () => ({ addedTracks: [], rejectedIssues: [] }), emptyImportIssueCounts: () => ({ ...counts }),
    startupOpen: { drainDeferredOpenPaths() {} } };
  vm.createContext(context);
  vm.runInContext(section("const pendingLoadProgress =", "const trackLoadProgressListenerReady =")
    + ';pendingLoadProgress.set(1, {jobId: 1, tracks: [], scanned: 0, finished: true, issueCounts: {}, issues: []});', context);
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
    statusEl: { textContent: "", title: "", dataset: {} }, importIssueReport: null, statusErrorReport: null,
    importDetailsButton: { classList: { add: key => classes.add(key), remove: key => classes.delete(key) } },
    updateSelectionControls() {}, updateControls() {}, continueQueuedClose() { closed++; },
    updateTracks() { throw new Error("Permission denied (os error 13)"); },
    render() { assert.fail("A rejected revert must not render changes"); },
    applyColumnWidths() { assert.fail("A rejected revert must not refresh columns"); },
  };
  vm.createContext(context);
  vm.runInContext(section("const status = (text, tone = \"\")", "function appendErrorDetail(")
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
