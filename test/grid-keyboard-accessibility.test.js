import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { isImeKey } from "../track-state.js";
import { gridEditable, gridHarness } from "./helpers/grid-keys.js";
import { plain, runMainSlices } from "./helpers/main-slices.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");

function fakeElement() {
  const attributes = new Map();
  const element = { attributes, children: [], setAttribute: (name, value) => attributes.set(name, value), append(...nodes) { element.children.push(...nodes); } };
  return element;
}

test("the virtualized track table exposes multiselectable grid semantics", () => {
  assert.match(html, /id="track-grid"[^>]*role="grid"[^>]*aria-multiselectable="true"/);
});

test("a rendered track row has row, rowheader, and gridcell roles", () => {
  const context = { editable: gridEditable, document: { createElement: fakeElement } };
  runMainSlices(context, ["function createTrackRow()", "function updateTrackCell("]);
  const row = context.createTrackRow();
  assert.equal(row.attributes.get("role"), "row");
  assert.deepEqual(row.children.map(cell => cell.attributes.get("role")), ["rowheader", ...gridEditable.map(() => "gridcell")]);
});

test("selecting or clearing a cell updates aria-selected as a string", () => {
  const classes = new Map();
  const cell = { classList: { toggle: (name, on) => classes.set(name, on) }, ...fakeElement() };
  const context = {};
  runMainSlices(context, ["function setCellSelected(", "function scheduleSelectionControlsRefresh()"]);
  context.setCellSelected(cell, true);
  assert.equal(cell.attributes.get("aria-selected"), "true");
  assert.equal(classes.get("selected"), true);
  context.setCellSelected(cell, false);
  assert.equal(cell.attributes.get("aria-selected"), "false");
  assert.doesNotThrow(() => context.setCellSelected(null, true));
});

test("the table reports its row and column counts including the header", () => {
  const table = fakeElement();
  const toggles = {};
  const hideable = name => ({ classList: { toggle: (_class, hidden) => { toggles[name] = hidden; } } });
  const context = {
    editable: gridEditable, virtualRenderFrame: null, trackStructureVersion: 0, renderedStructureVersion: -1,
    renderedRange: null, renderedRowsByIndex: null, renderedRowsByTrackId: null,
    state: { tracks: [] }, table, dropZone: hideable("dropZone"), grid: hideable("grid"),
    body: { replaceChildren() {} }, invalidatedCells: new Map(),
    cancelUiCallback() {}, updateControls() {}, syncOpenCoverPreview() {}, cancelStaleCoverPreviewLoads() {},
    artworkDropPreview: { invalidatePosition() {} },
  };
  runMainSlices(context, ["function render()", "function refreshSelection()"]);
  context.render();
  assert.equal(table.attributes.get("aria-rowcount"), "1");
  assert.equal(table.attributes.get("aria-colcount"), String(gridEditable.length + 1));
});

test("Tab and Shift+Tab traverse cells in row order and wrap across rows", () => {
  const forward = gridHarness({ selected: { row: 3, key: "filename" } });
  assert.equal(forward.press("Tab").prevented, true);
  assert.deepEqual(forward.calls, [["selectCell", 4, "coverPath", false, { revealHorizontally: true }]]);

  const backward = gridHarness({ selected: { row: 3, key: "coverPath" } });
  assert.equal(backward.press("Tab", { shiftKey: true }).prevented, true);
  assert.deepEqual(backward.calls, [["selectCell", 2, "filename", false, { revealHorizontally: true }]]);

  const inRow = gridHarness({ selected: { row: 3, key: "album" } });
  inRow.press("Tab", { shiftKey: true });
  assert.deepEqual(inRow.calls, [["selectCell", 3, "artist", false, { revealHorizontally: true }]]);
});

test("Shift+Arrow extends the range from the anchor, or from the focused cell without one", () => {
  const anchored = gridHarness({ selected: { row: 2, key: "album" }, selectionAnchor: { row: 1, key: "title" } });
  anchored.press("ArrowDown", { shiftKey: true });
  assert.deepEqual(anchored.calls[0], ["selectRange", { row: 1, key: "title" }, { row: 3, key: "album" }, false, true]);
  assert.deepEqual(plain(anchored.context.activeCell), { row: 3, key: "album" });

  const bare = gridHarness({ selected: { row: 2, key: "album" }, selectionAnchor: null });
  bare.press("ArrowLeft", { shiftKey: true });
  assert.deepEqual(bare.calls[0], ["selectRange", { row: 2, key: "album" }, { row: 2, key: "artist" }, false, true]);
});

test("Tab inside a cell editor commits, then moves to the next or previous cell", () => {
  const run = shiftKey => {
    const calls = [];
    const listeners = {};
    const input = { value: "typed", focus() {}, select() {}, addEventListener: (type, callback) => { listeners[type] = callback; } };
    const context = {
      editable: gridEditable, savingChanges: false, revertingSelection: false, activeCell: null, selectionAnchor: null,
      state: { tracks: Array.from({ length: 6 }, (_, id) => ({ id, title: "" })), editing: null, selected: { clear() {}, addCell() {} } },
      clearSelectionClasses() {}, invalidateSelectionBounds() {}, revealRow() {}, revealColumn() {}, render() {}, cellAt: () => ({ replaceChildren() {}, classList: { toggle() {} } }),
      setCellSelected() {}, displayValue: () => "", tagFieldDefinitions: {}, document: { createElement: () => input }, isImeKey,
      editingTarget: () => ({ row: 2, key: "album" }),
      commitEdit: (value, focusGrid) => { calls.push(["commitEdit", value, focusGrid]); return true; },
      selectCell: (...args) => calls.push(["selectCell", ...args]),
      $: () => ({ focus: () => calls.push(["focusGrid"]) }),
    };
    runMainSlices(context, ["function nextCellInRowOrder(", "function pickCover("]);
    context.editCell(2, "album");
    input.value = "typed";
    const event = { key: "Tab", shiftKey, preventDefault() {}, stopPropagation() {} };
    listeners.keydown(event);
    return calls;
  };
  assert.deepEqual(plain(run(false)), [["commitEdit", "typed", false], ["selectCell", 2, "filename", false, { revealHorizontally: true }]]);
  assert.deepEqual(plain(run(true)), [["commitEdit", "typed", false], ["selectCell", 2, "artist", false, { revealHorizontally: true }]]);
});
