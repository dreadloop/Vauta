import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createCellSelection } from "../track-state.js";

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
function extract(start, end) {
  return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
}
function harness(count = 2) {
  const selected = createCellSelection(["title", "artist"]);
  if (count === 1) selected.addCell(0, "title");
  else if (count) selected.selectAll(Array.from({ length: count }, (_, i) => i));
  const cancelled = [];
  const context = {
    state: { selected, editing: null, tracks: [{ title: "Pending", dirty: true }], undo: ["edit"], redo: ["redo"] },
    startupRecoveryBlocked: false, nativePickerOpen: false, saveWaiting: false,
    savingChanges: false, revertingSelection: false, find: { state: { open: false } },
    selectionAnchor: {}, selectionRect: {}, activeCell: {},
    selectionDrag: true, selectionAdditiveDrag: true, selectionDragMoved: true,
    selectionPointer: {}, selectionPointerId: 1, selectionDragOrigin: {}, selectionDragStartScrollTop: 20,
    selectionPaintFrame: "paint", selectionControlsFrame: "controls",
    cancelUiCallback: value => cancelled.push(value),
    invalidateSelectionBounds() { context.invalidated = true; },
    clearSelectionClasses() { context.highlightsCleared = true; },
    updateSelectionControls() { context.controlsUpdated = true; },
    document: { querySelector: () => null },
  };
  for (const name of ["findMenu", "toolsMenu", "contextMenu", "settingsPanel"]) {
    context[name] = { classList: { contains: () => true } };
  }
  vm.createContext(context);
  vm.runInContext(extract("function clearSelection()", "function undo()"), context);
  vm.runInContext(extract("function handleSelectionEscape(", 'document.addEventListener("keydown", handleSelectionEscape)'), context);
  vm.runInContext(extract("function preventEscapeFullscreenExit(", 'window.addEventListener("keydown", preventEscapeFullscreenExit)'), context);
  const event = {
    key: "Escape", repeat: false, defaultPrevented: false,
    target: { closest: () => null },
    preventDefault() { this.defaultPrevented = true; },
  };
  return { context, event, cancelled };
}

test("Escape clears selection and cancels queued drag work without touching edits or history", () => {
  for (const count of [1, 2, 40]) {
    const { context, event, cancelled } = harness(count);
    const before = JSON.stringify([context.state.tracks, context.state.undo, context.state.redo]);
    context.handleSelectionEscape(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(context.state.selected.size, 0);
    for (const key of ["selectionAnchor", "selectionRect", "activeCell", "selectionPointer", "selectionPointerId", "selectionPaintFrame", "selectionControlsFrame"]) assert.equal(context[key], null, key);
    assert.equal(context.selectionDrag, false);
    assert.deepEqual(cancelled, ["paint", "controls"]);
    assert.equal(context.invalidated, true);
    assert.equal(context.highlightsCleared, true);
    assert.equal(context.controlsUpdated, true);
    assert.equal(JSON.stringify([context.state.tracks, context.state.undo, context.state.redo]), before);
  }
});

test("Escape leaves selection intact when another interaction owns it", () => {
  const cases = [
    (c, e) => { e.defaultPrevented = true; },
    (c, e) => { e.repeat = true; },
    (c, e) => { e.key = "Enter"; },
    (c, e) => { e.target.closest = () => ({}); },
    ...["startupRecoveryBlocked", "nativePickerOpen", "saveWaiting", "savingChanges", "revertingSelection"].map(key => c => { c[key] = true; }),
    c => { c.state.editing = {}; },
    c => { c.find.state.open = true; },
    c => { c.document.querySelector = () => ({}); },
    ...["findMenu", "toolsMenu", "contextMenu", "settingsPanel"].map(key => c => { c[key].classList.contains = () => false; }),
  ];
  for (const configure of cases) {
    const { context, event, cancelled } = harness();
    configure(context, event);
    context.handleSelectionEscape(event);
    assert.equal(context.state.selected.size, 4);
    assert.deepEqual(cancelled, []);
  }
});

test("fullscreen prevention consumes Escape even with empty selection, repeats, or blocked editing", () => {
  for (const count of [0, 2]) {
    const { context, event } = harness(count);
    context.state.editing = {};
    event.repeat = true;
    context.handleSelectionEscape(event);
    context.preventEscapeFullscreenExit(event);
    assert.equal(event.defaultPrevented, true);
  }
  const { context, event } = harness(0);
  context.handleSelectionEscape(event);
  assert.equal(event.defaultPrevented, false);
  context.preventEscapeFullscreenExit(event);
  assert.equal(event.defaultPrevented, true);
  event.key = "Enter";
  event.defaultPrevented = false;
  context.preventEscapeFullscreenExit(event);
  assert.equal(event.defaultPrevented, false);
});
