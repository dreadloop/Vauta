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

test("invalid offscreen edit returns the viewport to its retained input", () => {
  let revealed;
  const context = { cancelUiCallback() {}, virtualRenderFrame: null, updateControls() {}, syncOpenCoverPreview() {}, state: {tracks: Array(100), editing: {}}, dropZone: {classList: {toggle() {}}}, grid: {classList: {toggle() {}}},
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

test("a multi-line edit refuses one-line cells in the same selection", () => {
  const live = track({ comment: "", savedValues: undefined });
  live.savedValues = state.savedValues(live);
  const input = { value: "one\ntwo", attributes: {}, setAttribute(key, value) { this.attributes[key] = value; }, focus() {} };
  const editing = { trackId: live.id, key: "comment" };
  let message = "";
  const context = { ...state, state: { tracks: [live], editing }, savingChanges: false,
    editingTarget: () => ({ row: 0, key: "comment" }), displayValue: (item, key) => item[key] || "",
    selectedCells: () => [{ trackId: live.id, key: "comment" }, { trackId: live.id, key: "title" }],
    targetForTrackId: () => ({ row: 0 }), body: { querySelector: () => input },
    updateTracks() { assert.fail("A refused edit must not change tracks"); },
    scheduleUiCallback: callback => callback(), status: value => { message = value; },
    stopEditing() { assert.fail("Refused input was discarded"); }, render() { assert.fail("Refused input was replaced"); } };
  vm.createContext(context);
  vm.runInContext(functionSource("function commitEdit(", "function nextCellInRowOrder("), context);
  assert.equal(context.commitEdit(input.value), false);
  assert.equal(message, "Title cannot hold line breaks. Remove them, or select only Comment or Lyrics cells.");
  assert.equal(live.title, "Original");
  assert.equal(live.comment, "");
  assert.equal(input.attributes["aria-invalid"], "true");
});

test("a multi-cell edit reports only the cells it changed", () => {
  const edit = (artists, value) => {
    const tracks = artists.map((artist, index) => track({ id: index + 1, artist }));
    const statuses = [];
    const rowOf = id => tracks.findIndex(item => item.id === id);
    const context = { ...state, state: { tracks, editing: { trackId: 1, key: "artist" } }, savingChanges: false,
      editingTarget: () => ({ row: 0, key: "artist" }), displayValue: (item, key) => item[key] || "",
      selectedCells: () => tracks.map(({ id }) => ({ trackId: id, key: "artist" })),
      targetForTrackId: id => ({ row: rowOf(id) }),
      applyAction(action, forward) {
        action.changes.forEach(change => state.applyTrackChange(tracks[rowOf(change.id)], change, forward));
        return true;
      },
      record() {}, stopEditing() {}, render() {}, status: message => { statuses.push(message); } };
    vm.createContext(context);
    vm.runInContext(functionSource("function updateTracks(", "const COVER_PROGRESS_INTERVAL_MS"), context);
    vm.runInContext(functionSource("function commitEdit(", "function nextCellInRowOrder("), context);
    assert.equal(context.commitEdit(value, false), true);
    assert.deepEqual(tracks.map(({ artist }) => artist), artists.map(() => value));
    return { statuses, dirty: tracks.filter(item => item.dirty).length };
  };

  assert.deepEqual(edit(["Old", "New", "Old", "Old"], "New"), { statuses: ["Changed 3 cells."], dirty: 3 });
  assert.deepEqual(edit(["New", "Old"], "New"), { statuses: ["Changed 1 cell."], dirty: 1 });
  assert.deepEqual(edit(["New", "New"], "New"), { statuses: [], dirty: 0 });
});

// Runs the real updateTracks and commitEdit with `keys` selected on every track.
function editSelection(tracks, keys, value) {
  const statuses = [];
  const rowOf = id => tracks.findIndex(item => item.id === id);
  const input = { setAttribute() {}, focus() {} };
  const context = { ...state, state: { tracks, editing: { trackId: tracks[0].id, key: keys[0] } }, savingChanges: false,
    editingTarget: () => ({ row: 0, key: keys[0] }), displayValue: (item, key) => item[key] || "",
    selectedCells: () => tracks.flatMap(({ id }) => keys.map(key => ({ trackId: id, key }))),
    targetForTrackId: id => ({ row: rowOf(id) }), body: { querySelector: () => input },
    applyAction(action, forward) {
      action.changes.forEach(change => state.applyTrackChange(tracks[rowOf(change.id)], change, forward));
      return true;
    },
    scheduleUiCallback: callback => callback(),
    record() {}, stopEditing() {}, render() {}, status: message => { statuses.push(message); } };
  vm.createContext(context);
  vm.runInContext(functionSource("function updateTracks(", "const COVER_PROGRESS_INTERVAL_MS"), context);
  vm.runInContext(functionSource("function commitEdit(", "function nextCellInRowOrder("), context);
  return { committed: context.commitEdit(value, false), statuses };
}

test("typing into a blank number and its total together fills both, in either order", () => {
  for (const keys of [["trackNumber", "trackTotal"], ["discTotal", "discNumber"]]) {
    const tracks = [track({ id: 1 }), track({ id: 2 })];
    assert.deepEqual(editSelection(tracks, keys, "3"), { committed: true, statuses: ["Changed 4 cells."] });
    for (const item of tracks) assert.deepEqual(keys.map(key => item[key]), ["3", "3"]);
  }
});

test("typing into a total alone is still refused while its number is blank", () => {
  const live = track();
  assert.deepEqual(editSelection([live], ["trackTotal"], "3"),
    { committed: false, statuses: ["Enter a Track # before a Track Total."] });
  assert.equal(live.trackTotal || "", "");
});

test("a multi-cell edit counts every changed cell on a track, not the track", () => {
  assert.deepEqual(editSelection([track({ title: "Same", artist: "A", album: "B" })], ["title", "artist", "album"], "Same").statuses,
    ["Changed 2 cells."]);
});
