import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { gridHarness } from "./helpers/grid-keys.js";
import { runMainSlices } from "./helpers/main-slices.js";

const [html, source] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
]);

test("grid cells are not tab stops and the grid container is the single tab stop", () => {
  const classes = new Set();
  const cell = {
    dataset: {}, tabIndex: 0, firstElementChild: null, textContent: "",
    classList: { add: name => classes.add(name), remove: name => classes.delete(name) }, removeAttribute() {}, setAttribute() {},
  };
  const context = {
    state: { selected: { size: 0, hasCell: () => false }, editing: null },
    find: { state: { open: false }, markCellText() {} }, searchable: [], setCellSelected() {},
    currentCoverKey: () => "", embeddedArtworkKey: "embedded-artwork",
    shouldReplaceCellContent: () => true, displayValue: (track, key) => track[key], cellText: (track, key) => track[key],
  };
  runMainSlices(context, ["function updateTrackCell(", "function updateTrackRow("]);
  context.updateTrackCell(cell, { id: 1, title: "Song" }, 0, "title");
  assert.equal(cell.tabIndex, -1);
  assert.equal(cell.textContent, "Song");

  assert.doesNotMatch(source, /cell\.tabIndex = 0/);
  assert.match(html, /<section id="grid-wrap"[^>]*tabindex="0"[^>]*aria-label="Tracks"/);
});

test("the first Arrow key or Enter selects the first visible cell when nothing is selected", () => {
  for (const key of ["ArrowDown", "ArrowRight", "Enter"]) {
    const { calls, press } = gridHarness({ scrollTop: 44 * 3 + 10, scrollLeft: 250 });
    const event = press(key);
    assert.equal(event.prevented, true, key);
    assert.deepEqual(calls, [["selectCell", 4, "artist", false, { revealHorizontally: true }]], key);
  }
});

test("keys other than Arrow and Enter leave an empty selection alone", () => {
  const { calls, press } = gridHarness();
  for (const [key, init] of [["a", {}], ["Tab", {}], ["Backspace", {}], ["ArrowDown", { metaKey: true }]]) {
    assert.equal(press(key, init).prevented, false, key);
  }
  assert.deepEqual(calls, []);
});

test("the grid ignores keys that confirm an IME composition", () => {
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    const empty = gridHarness();
    assert.equal(empty.press("Enter", init).prevented, false);
    assert.deepEqual(empty.calls, []);
    const selected = gridHarness({ selected: { row: 1, key: "title" } });
    selected.press("a", init);
    selected.press("ArrowDown", init);
    assert.deepEqual(selected.calls, []);
  }
});

test("Tab moves through cells and leaves the grid after the last cell and before the first", () => {
  const last = gridHarness({ selected: { row: 9, key: "filename" } });
  const lastEvent = last.press("Tab");
  assert.equal(lastEvent.prevented, false);
  assert.deepEqual(last.calls, []);

  const first = gridHarness({ selected: { row: 0, key: "coverPath" } });
  const firstEvent = first.press("Tab", { shiftKey: true });
  assert.equal(firstEvent.prevented, false);
  assert.deepEqual(first.calls, []);

  const middle = gridHarness({ selected: { row: 2, key: "album" } });
  assert.equal(middle.press("Tab").prevented, true);
  assert.deepEqual(middle.calls, [["selectCell", 2, "filename", false, { revealHorizontally: true }]]);
  assert.equal(middle.press("Tab", { shiftKey: true }).prevented, true);
});

test("Arrow moves reveal the target column, including when extending a range", () => {
  const move = gridHarness({ selected: { row: 2, key: "album" } });
  move.press("ArrowRight");
  assert.deepEqual(move.calls, [["selectCell", 2, "filename", false, { revealHorizontally: true }]]);

  const extend = gridHarness({ selected: { row: 2, key: "album" } });
  extend.press("ArrowRight", { shiftKey: true });
  assert.deepEqual(extend.calls.at(-1), ["revealColumn", 4]);
});

test("Home, End, Page Up, Page Down, and Cmd/Ctrl move the active cell across the grid", () => {
  const cases = [
    ["Home", {}, 40, "coverPath"],
    ["End", {}, 40, "filename"],
    ["Home", { ctrlKey: true }, 0, "coverPath"],
    ["End", { metaKey: true }, 99, "filename"],
    ["PageUp", {}, 36, "artist"],
    ["PageDown", {}, 44, "artist"],
    ["ArrowUp", { metaKey: true }, 0, "artist"],
    ["ArrowDown", { ctrlKey: true }, 99, "artist"],
    ["ArrowLeft", { metaKey: true }, 40, "coverPath"],
    ["ArrowRight", { ctrlKey: true }, 40, "filename"],
  ];
  for (const [key, init, row, column] of cases) {
    const label = `${key} ${JSON.stringify(init)}`;
    const move = gridHarness({ selected: { row: 40, key: "artist" }, rows: 100 });
    assert.equal(move.press(key, init).prevented, true, label);
    assert.deepEqual(move.calls, [["selectCell", row, column, false, { revealHorizontally: true }]], label);

    const extend = gridHarness({ selected: { row: 40, key: "artist" }, rows: 100 });
    extend.press(key, { ...init, shiftKey: true });
    assert.deepEqual(extend.calls[0], ["selectRange", { row: 40, key: "artist" }, { row, key: column }, false, true], label);
  }
});

test("page moves stop at the first and last track and always move at least one row", () => {
  const top = gridHarness({ selected: { row: 1, key: "title" } });
  top.press("PageUp");
  assert.equal(top.calls[0][1], 0);
  const bottom = gridHarness({ selected: { row: 8, key: "title" } });
  bottom.press("PageDown");
  assert.equal(bottom.calls[0][1], 9);
  const short = gridHarness({ selected: { row: 5, key: "title" }, visibleRows: 1 });
  short.press("PageDown");
  assert.equal(short.calls[0][1], 6);
});

test("the ContextMenu key and Shift+F10 open the cell menu for the active cell", () => {
  for (const [key, init] of [["ContextMenu", {}], ["F10", { shiftKey: true }]]) {
    const { calls, press } = gridHarness({ selected: { row: 3, key: "title" } });
    assert.equal(press(key, init).prevented, true, key);
    assert.deepEqual(calls, [["contextMenu", { row: 3, key: "title" }]], key);
  }
  const { calls, press } = gridHarness({ selected: { row: 3, key: "title" } });
  assert.equal(press("F10").prevented, false);
  assert.deepEqual(calls, []);
});

test("Space on an Art cell previews its cover, and in a text cell it still starts an edit", () => {
  const art = gridHarness({ selected: { row: 3, key: "coverPath" } });
  assert.equal(art.press(" ").prevented, true);
  assert.deepEqual(art.calls, [["previewCoverArt", 3, { selectionKey: "coverPath" }]]);
  const text = gridHarness({ selected: { row: 3, key: "title" } });
  text.press(" ");
  assert.deepEqual(text.calls, [["editCell", 3, "title", false, { replacing: true }]]);

  const held = gridHarness({ selected: { row: 3, key: "coverPath" } });
  assert.equal(held.press(" ", { repeat: true }).prevented, true, "a held Space does not reopen the preview");
  assert.deepEqual(held.calls, []);
  for (const init of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
    const modified = gridHarness({ selected: { row: 3, key: "coverPath" } });
    modified.press(" ", init);
    assert.ok(!modified.calls.some(([name]) => name === "previewCoverArt"), JSON.stringify(init));
  }
});

test("the cell context menu declares menu semantics", () => {
  const menu = html.match(/<menu id="cell-context-menu"[^>]*>([\s\S]*?)<\/menu>/);
  assert.match(menu[0], /role="menu"/);
  const buttons = menu[1].match(/<button [^>]*>/g);
  assert.ok(buttons.length > 0);
  for (const button of buttons) assert.match(button, /role="menuitem"/);
});
