import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { countText, createCellSelection, selectionRectangleDelta } from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");

// Runs main.js slices in a context whose globals are the stubs a test passes in.
function run(context, ...slices) {
  vm.createContext(context);
  for (const [start, end] of slices) vm.runInContext(sourceSection(source, start, end), context);
  return context;
}

function selectionControlsContext(overrides = {}) {
  const buttons = new Map();
  const button = selector => {
    if (!buttons.has(selector)) {
      const classes = new Set();
      buttons.set(selector, { disabled: null, classes, classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } } });
    }
    return buttons.get(selector);
  };
  const selected = createCellSelection(["title", "artist"]);
  const context = { countText,
    $: button, buttons,
    state: { editing: null, selected },
    saveWaiting: false, savingChanges: false, revertingSelection: false,
    selectionClipboardKind: () => "text",
    selectionControls: () => ({ revertable: true, clearable: true, removable: true }),
    selectionCount: { textContent: "", hidden: null, classList: { toggle(name, on) { if (name === "hidden") context.selectionCount.hidden = on; } } },
    copyContextAction: {}, pasteContextAction: {}, revertContextAction: {}, clearContextAction: {}, removeContextAction: {},
    ...overrides,
  };
  return run(context, ["function updateSelectionControls()", "function updateContextMenuActions()"]);
}

test("Clear selection is enabled only with a selection and while no edit or save is running", () => {
  const cases = [
    { selectedCells: 0, expected: true },
    { selectedCells: 2, expected: false },
    { selectedCells: 2, expected: true, editing: { trackId: 1, key: "title" } },
    { selectedCells: 2, expected: true, saveWaiting: true },
    { selectedCells: 2, expected: true, savingChanges: true },
    { selectedCells: 2, expected: true, revertingSelection: true },
  ];
  for (const { selectedCells, expected, editing = null, ...blockers } of cases) {
    const context = selectionControlsContext(blockers);
    context.state.editing = editing;
    for (let id = 0; id < selectedCells; id += 1) context.state.selected.addCell(id, "title");
    context.updateSelectionControls();
    const label = JSON.stringify({ selectedCells, editing, ...blockers });
    assert.equal(context.buttons.get("#clear-selection-action").disabled, expected, label);
    assert.equal(context.selectionCount.textContent, selectedCells ? `${selectedCells} cell${selectedCells === 1 ? "" : "s"} selected` : "", label);
    assert.equal(context.selectionCount.hidden, selectedCells === 0, "the status bar shows the count only for a selection");
    // A selection is the grid's focus indicator, so the grid drops its own focus ring.
    assert.equal(context.buttons.get("#grid-wrap").classes.has("has-selection"), selectedCells > 0, label);
  }
});

test("large counts are grouped so they can be read at a glance", () => {
  const context = selectionControlsContext();
  for (let id = 0; id < 1234; id += 1) context.state.selected.addCell(id, "title");
  context.updateSelectionControls();
  assert.equal(context.selectionCount.textContent, `${(1234).toLocaleString()} cells selected`);
});

test("Clear selection button clears the selection and cancels a drag in progress", () => {
  const cancelled = [];
  const context = {
    $: () => context.button,
    button: {},
    state: { selected: createCellSelection(["title"]) },
    selectionDrag: true, selectionAdditiveDrag: true, selectionDragMoved: true, selectionPointer: {}, selectionPointerId: 1,
    selectionDragOrigin: {}, selectionDragStartScrollTop: 0, selectionPaintFrame: "paint", selectionControlsFrame: "controls",
    selectionAnchor: {}, selectionRect: {}, activeCell: {},
    cancelUiCallback: value => cancelled.push(value),
    invalidateSelectionBounds() {}, clearSelectionClasses() {}, updateSelectionControls() {},
  };
  context.state.selected.addCell(1, "title");
  run(context, ["function clearSelection()", "function undo()"], ['$("#clear-selection-action").onclick =', "\n"]);
  context.button.onclick();
  assert.equal(context.state.selected.size, 0);
  assert.equal(context.selectionDrag, false);
  assert.equal(context.selectionPaintFrame, null);
  assert.deepEqual(cancelled, ["paint", "controls"]);
});

function cleanListContext({ tracks, savingChanges = false, revertingSelection = false }) {
  const calls = [];
  const context = { countText,
    cleanList: {}, state: { tracks }, savingChanges, revertingSelection, calls,
    closeToolsMenu: () => calls.push("closeToolsMenu"),
    removeTracks: removed => calls.push(["removeTracks", removed.map(track => track.id)]),
    status: message => calls.push(["status", message]),
  };
  run(context, ["cleanList.onclick = () => {", '\n$("#cancel-remove")']);
  return context;
}

test("Remove unchanged tracks closes the Tools menu on every path", () => {
  const clean = { id: 1, dirty: false }, edited = { id: 2, dirty: true }, otherClean = { id: 3, dirty: false };

  const removing = cleanListContext({ tracks: [clean, edited, otherClean] });
  removing.cleanList.onclick();
  assert.deepEqual(removing.calls, ["closeToolsMenu", ["removeTracks", [1, 3]], ["status", "Removed 2 unchanged tracks from the list."]]);

  const single = cleanListContext({ tracks: [clean, edited] });
  single.cleanList.onclick();
  assert.deepEqual(single.calls.at(-1), ["status", "Removed 1 unchanged track from the list."]);

  const nothing = cleanListContext({ tracks: [edited] });
  nothing.cleanList.onclick();
  assert.deepEqual(nothing.calls, ["closeToolsMenu", ["status", "Only tracks with unsaved changes remain in the list."]]);

  for (const blocker of ["savingChanges", "revertingSelection"]) {
    const blocked = cleanListContext({ tracks: [clean], [blocker]: true });
    blocked.cleanList.onclick();
    assert.deepEqual(blocked.calls, ["closeToolsMenu"], `${blocker} must close the menu and change nothing`);
  }
});

const editable = ["coverPath", "title", "artist"];

// The real drag path: updateDragSelectionTarget calls selectRange, which defers the toolbar refresh.
function dragContext() {
  const callbacks = [];
  const context = {
    editable, selectionDrag: true, selectionAdditiveDrag: false, selectionDragMoved: false,
    selectionAnchor: { row: 0, key: "title" }, selectionRect: null, activeCell: null, selectionControlsFrame: null,
    state: { selected: { clear() {} } },
    selectionRectangleDelta, invalidateSelectionBounds() {}, clearSelectionClasses() {}, paintSelectionRectangles() {},
    scheduleUiCallback: callback => { callbacks.push(callback); return callbacks.length; },
    controlUpdates: 0, updateSelectionControls() { context.controlUpdates += 1; },
    callbacks,
  };
  return run(context, ["function scheduleSelectionControlsRefresh()", "function selectCell("], ["function updateDragSelectionTarget(", "function selectionScrollVelocity("]);
}

test("drag selection refreshes the toolbar once per frame instead of on every cell change", () => {
  const context = dragContext();
  context.updateDragSelectionTarget({ row: 1, key: "title" });
  context.updateDragSelectionTarget({ row: 2, key: "title" });
  context.updateDragSelectionTarget({ row: 3, key: "artist" });
  assert.equal(context.controlUpdates, 0, "no toolbar refresh while the pointer is moving");
  assert.equal(context.callbacks.length, 1, "one scheduled frame covers every move");
  context.callbacks[0]();
  assert.equal(context.controlUpdates, 1);
  assert.equal(context.selectionControlsFrame, null, "the next drag move can schedule again");
  context.updateDragSelectionTarget({ row: 4, key: "artist" });
  assert.equal(context.callbacks.length, 2);
});

test("a selection outside a drag refreshes the toolbar immediately", () => {
  const context = dragContext();
  context.selectRange({ row: 0, key: "title" }, { row: 2, key: "title" }, false, true);
  assert.equal(context.controlUpdates, 1);
  assert.equal(context.callbacks.length, 0);
});

function finishDragContext({ startScrollTop, scrollTop }) {
  const context = {
    selectionDrag: true, selectionAdditiveDrag: false, selectionDragMoved: true, selectionAnchor: { row: 0, key: "title" },
    selectionPointer: null, selectionPointerId: 5, selectionDragOrigin: { x: 0, y: 0 }, selectionDragStartScrollTop: startScrollTop,
    selectionPaintFrame: null, selectionControlsFrame: "pending-controls", grid: { scrollTop },
    cancelled: [], renders: 0, controlUpdates: 0,
    cancelUiCallback(value) { context.cancelled.push(value); },
    flushSelectionPaint() {}, toggleCell() {},
    updateSelectionControls() { context.controlUpdates += 1; },
    render() { context.renders += 1; },
  };
  return run(context, ["function cancelSelectionDrag()", "function undo()"], ["function finishSelectionDrag(event)", 'window.addEventListener("pointerup"']);
}

test("releasing a drag flushes the toolbar and re-renders only when the grid scrolled", () => {
  const still = finishDragContext({ startScrollTop: 40, scrollTop: 40 });
  still.finishSelectionDrag({ type: "pointerup", pointerId: 5 });
  assert.equal(still.renders, 0, "an unscrolled drag keeps the rendered rows");
  assert.equal(still.controlUpdates, 1, "release applies the deferred toolbar refresh");
  assert.deepEqual(still.cancelled, ["pending-controls"]);
  assert.equal(still.selectionDrag, false);
  assert.equal(still.selectionDragStartScrollTop, null);

  const scrolled = finishDragContext({ startScrollTop: 40, scrollTop: 400 });
  scrolled.finishSelectionDrag({ type: "pointerup", pointerId: 5 });
  assert.equal(scrolled.renders, 1, "auto-scroll during the drag needs one final render");
  assert.equal(scrolled.controlUpdates, 1);
  assert.equal(scrolled.selectionDrag, false);
});

test("pointer down records the grid scroll position the drag started from", () => {
  const listeners = {};
  const context = {
    $: () => ({ focus() {} }),
    body: { addEventListener: (name, handler) => { listeners[name] = handler; }, setPointerCapture() {} },
    grid: { scrollTop: 123 }, performance: { now: () => 5000 },
    state: { editing: null, tracks: [{ id: 1 }] }, savingChanges: false, lastCellPointerDown: null,
    selectionAnchor: null, selectionRect: null, activeCell: null, selectionDrag: false, selectionAdditiveDrag: false,
    selectionDragMoved: false, selectionPointerId: null, selectionDragOrigin: null, selectionDragStartScrollTop: null,
    ignoreGridClick: false, pendingCellSelection: null,
    cancelSelectionDrag() {}, selectRange() {}, editCell() {}, editingTarget: () => null,
  };
  run(context, ['body.addEventListener("pointerdown"', 'body.addEventListener("selectstart"']);
  const cell = { dataset: { row: "0", key: "title" } };
  listeners.pointerdown({
    target: { closest: () => cell }, button: 0, shiftKey: false, metaKey: false, ctrlKey: false,
    pointerId: 9, clientX: 30, clientY: 60, preventDefault() {},
  });
  assert.equal(context.selectionDragStartScrollTop, 123);
  assert.deepEqual({ ...context.selectionDragOrigin }, { x: 30, y: 60 });
  assert.equal(context.selectionPointerId, 9);
  assert.equal(context.selectionDrag, true);
});
