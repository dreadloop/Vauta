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
