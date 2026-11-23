import assert from "node:assert/strict";
import test from "node:test";
import { isImeKey } from "../track-state.js";
import { gridHarness } from "./helpers/grid-keys.js";
import { runMainSlices } from "./helpers/main-slices.js";

test("IME composition keys are distinguished from committed text input", () => {
  assert.equal(isImeKey({ isComposing: true }), true);
  assert.equal(isImeKey({ isComposing: false, keyCode: 229 }), true);
  assert.equal(isImeKey({ isComposing: false, keyCode: 13 }), false);
  assert.ok(!isImeKey({}));
});

function editorHarness() {
  const calls = [];
  const listeners = {};
  const input = { value: "", focus() {}, select() {}, addEventListener: (type, callback) => { listeners[type] = callback; } };
  const context = {
    editable: ["coverPath", "title"], savingChanges: false, revertingSelection: false, activeCell: null, selectionAnchor: null,
    state: { tracks: [{ id: 1, title: "" }], editing: null, selected: { clear() {}, addCell() {} } },
    clearSelectionClasses() {}, invalidateSelectionBounds() {}, revealRow() {}, revealColumn() {}, render() {}, cellAt: () => ({ replaceChildren() {}, classList: { toggle() {} } }),
    setCellSelected() {}, displayValue: () => "", tagFieldDefinitions: {}, document: { createElement: () => input }, isImeKey,
    editingTarget: () => ({ row: 0, key: "title" }),
    commitEdit: value => { calls.push(["commitEdit", value]); return true; },
    stopEditing: () => calls.push(["stopEditing"]),
    selectCell: (...args) => calls.push(["selectCell", ...args]),
    $: () => ({ focus: () => calls.push(["focusGrid"]) }),
  };
  runMainSlices(context, ["function nextCellInRowOrder(", "function pickCover("]);
  context.editCell(0, "title");
  const press = (key, init = {}) => {
    const event = { key, shiftKey: false, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...init };
    listeners.keydown(event);
    return event;
  };
  return { calls, press };
}

test("IME composition keys do not trigger inline edit actions", () => {
  const { calls, press } = editorHarness();
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Tab", "Escape"]) {
      const event = press(key, init);
      assert.equal(event.prevented, false, key);
      assert.equal(event.stopped, false, key);
    }
  }
  assert.deepEqual(calls, []);
  press("Enter");
  assert.deepEqual(calls, [["commitEdit", ""]]);
});

test("type-to-edit accepts AltGr characters while plain Ctrl shortcuts stay ignored", () => {
  const typed = (key, init) => {
    const { calls, press } = gridHarness({ selected: { row: 2, key: "title" } });
    const event = press(key, init);
    return { calls, prevented: event.prevented };
  };
  // Typing replaces the cell, so a multi-line value may be typed over.
  assert.deepEqual(typed("a", {}), { calls: [["editCell", 2, "title", false, { replacing: true }]], prevented: true });
  assert.deepEqual(typed("€", { ctrlKey: true, altKey: true }), { calls: [["editCell", 2, "title", false, { replacing: true }]], prevented: true });
  assert.deepEqual(typed("a", { ctrlKey: true }), { calls: [], prevented: false });
  assert.deepEqual(typed("a", { metaKey: true }), { calls: [], prevented: false });

  const cover = gridHarness({ selected: { row: 2, key: "coverPath" } });
  cover.press("a");
  assert.deepEqual(cover.calls, [], "typing never starts a text edit in the cover column");
});
