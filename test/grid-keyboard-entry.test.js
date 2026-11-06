import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { sourceSection } from "./helpers/source-section.js";

const [html, source] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
]);
const { isImeKey, menuFocusIndex } = await import("../track-state.js");

const rowOrderHelpers = sourceSection(source, "function nextCellInRowOrder(", "function commitInputBlur(");
const gridKeyHandler = sourceSection(source, "function firstVisibleCell()", "async function copyCoverToSystemClipboard(");

function gridHarness({ selected = null, scrollTop = 0, scrollLeft = 0, rows = 10, editing = null } = {}) {
  const editable = ["coverPath", "title", "artist", "album", "filename"];
  const calls = [];
  // Clone into this realm so deepEqual does not compare vm-realm prototypes.
  const record = (...args) => calls.push(JSON.parse(JSON.stringify(args)));
  let handler;
  const headers = editable.map((_, index) => ({ offsetLeft: index * 100, offsetWidth: 100 }));
  const context = {
    editable,
    isImeKey,
    ROW_HEIGHT: 44,
    activeCell: selected,
    selectionAnchor: selected,
    savingChanges: false,
    revertingSelection: false,
    state: {
      editing,
      tracks: Array.from({ length: rows }, (_, id) => ({ id })),
      selected: { size: selected ? 1 : 0, hasCell: () => Boolean(selected) },
    },
    grid: { scrollTop, scrollLeft },
    table: { tHead: { rows: [{ cells: [{}, ...headers] }] } },
    $: () => ({ addEventListener: (_type, callback) => { handler = callback; } }),
    selectedTargets: () => (selected ? [selected] : []),
    selectedCells: () => [],
    selectCell: (...args) => record("selectCell", ...args),
    selectRange: (...args) => record("selectRange", ...args),
    revealRow: () => false,
    revealColumn: column => record("revealColumn", column),
    render() {},
    editCell: () => record("editCell"),
    clearCells: () => record("clearCells"),
    openContextMenuForActiveCell: target => record("contextMenu", target),
    body: { querySelector: () => null },
  };
  vm.createContext(context);
  vm.runInContext(`${rowOrderHelpers}${gridKeyHandler}`, context);
  const press = (key, init = {}) => {
    const event = { key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, prevented: false, preventDefault() { this.prevented = true; }, ...init };
    handler(event);
    return event;
  };
  return { calls, press };
}

test("grid cells are not tab stops and the grid container is the single tab stop", () => {
  assert.match(source, /function updateTrackCell[\s\S]+?cell\.tabIndex = -1;/);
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

test("the cell context menu declares menu semantics", () => {
  const menu = html.match(/<menu id="cell-context-menu"[^>]*>([\s\S]*?)<\/menu>/);
  assert.match(menu[0], /role="menu"/);
  const buttons = menu[1].match(/<button [^>]*>/g);
  assert.ok(buttons.length > 0);
  for (const button of buttons) assert.match(button, /role="menuitem"/);
});

test("Find, Tools, and cell menus share one keyboard helper", () => {
  const helper = sourceSection(source, "function installMenuKeyboard(", "function closeFindMenu(");
  const makeMenu = (labels) => {
    const items = labels.map(name => ({ name, focus() { context.document.activeElement = this; } }));
    let keydown;
    const trigger = { handlers: {}, addEventListener(_type, callback) { this.handlers.keydown = callback; } };
    return { items, trigger, menu: { addEventListener: (_type, callback) => { keydown = callback; } }, press: (key) => {
      const event = { key, prevented: false, preventDefault() { this.prevented = true; } };
      keydown(event);
      return event;
    } };
  };
  const context = { document: { activeElement: null }, menuFocusIndex };
  vm.createContext(context);
  vm.runInContext(helper, context);

  const { items, trigger, menu, press } = makeMenu(["a", "b", "c"]);
  let closed = 0, opened = 0;
  context.installMenuKeyboard(menu, { items: () => items, close: () => { closed += 1; }, trigger, open: () => { opened += 1; } });
  context.document.activeElement = items[0];
  press("ArrowUp");
  assert.equal(context.document.activeElement, items[2]);
  press("ArrowDown");
  assert.equal(context.document.activeElement, items[0]);
  press("End");
  assert.equal(context.document.activeElement, items[2]);
  press("Home");
  assert.equal(context.document.activeElement, items[0]);
  assert.equal(press("Escape").prevented, true);
  assert.equal(closed, 1);
  assert.equal(press("x").prevented, false);
  assert.equal(press("Tab").prevented, false);
  assert.equal(closed, 1);

  trigger.handlers.keydown({ key: "ArrowUp", preventDefault() {} });
  assert.equal(opened, 1);
  assert.equal(context.document.activeElement, items[2]);
  trigger.handlers.keydown({ key: "ArrowDown", preventDefault() {} });
  assert.equal(context.document.activeElement, items[0]);

  for (const menuName of ["findMenu", "toolsMenu", "contextMenu"]) {
    assert.match(source, new RegExp(`installMenuKeyboard\\(${menuName},`));
  }
});

test("the cell menu closes on Tab, keeps mouse clicks, and returns focus after an action", () => {
  const wiring = sourceSection(source, "installMenuKeyboard(contextMenu, {", "const coverPreviewModal =");
  assert.match(wiring, /closeOnTab: true/);
  let focusout;
  let closed = 0;
  const context = {
    contextMenu: { addEventListener: (type, callback) => { if (type === "focusout") focusout = callback; }, contains: node => node === "item" },
    installMenuKeyboard() {},
    enabledMenuItems: () => () => [],
    closeContextMenu: () => { closed += 1; },
  };
  vm.createContext(context);
  vm.runInContext(wiring, context);
  // WebKit reports a null relatedTarget when a mousedown on a menu button clears focus.
  focusout({ relatedTarget: null });
  focusout({ relatedTarget: "item" });
  assert.equal(closed, 0);
  focusout({ relatedTarget: "outside" });
  assert.equal(closed, 1);

  const click = sourceSection(source, 'contextMenu.addEventListener("click", e => {', "const shortcutModifier =");
  assert.match(click, /closeContextMenu\(true\);\s*if \(!action/);
});
