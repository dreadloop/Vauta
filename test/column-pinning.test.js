import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { savePinnedColumn, storedPinnedColumn } from "../settings-panel.js";
import * as state from "../track-state.js";
import { keyEvent } from "./helpers/fake-dom.js";
import { plain, runMainSlices } from "./helpers/main-slices.js";
import { memoryStorage } from "./helpers/settings-panel.js";

const pinStateRange = ["let pinnedColumn = storedPinnedColumn(settingsStorage);", "function applyColumnWidths()"];
const revealRange = ["function revealColumn(", "function centerRow("];

function layoutWidths(fields, gridWidth) {
  return state.columnLayout({ adjustableWidths: {}, availableWidth: gridWidth, fields, filenameContentWidth: 0 });
}

// A table whose classes and header attributes record what main.js applies. A
// grid's scrollLeft clamps to the scrollable range like a browser's.
function pinHarness({ stored = {}, fields = state.fieldsForTagLayout("appleMusic"), gridWidth = 760 } = {}) {
  const storage = memoryStorage(stored);
  const classes = new Set();
  const headers = new Map(fields.map(field => [state.tagFieldDefinitions[field].column, { pinned: false, toggleAttribute(name, on) { assert.equal(name, "data-pinned"); this.pinned = Boolean(on); } }]));
  let tableWidth = 0;
  let scrollLeft = 0;
  const grid = {
    clientWidth: gridWidth,
    get scrollLeft() { return scrollLeft; },
    set scrollLeft(value) { scrollLeft = Math.max(0, Math.min(value, tableWidth - grid.clientWidth)); },
  };
  const table = {
    classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } },
    querySelector: selector => headers.get(selector.match(/data-column="([^"]+)"/)[1]),
  };
  const context = {
    settingsStorage: () => storage, storedPinnedColumn, savePinnedColumn, grid, table, editable: fields,
    pinCoversColumns: state.pinCoversColumns, pinPlacement: state.pinPlacement, pinnableColumns: state.pinnableColumns,
    togglePinnedColumn: state.togglePinnedColumn, tagFieldDefinitions: state.tagFieldDefinitions,
    pinnedRevealScrollLeft: state.pinnedRevealScrollLeft, columnLayout: state.columnLayout,
    measureFilenameContentWidth: () => 0, adjustableColumnWidths: {}, columnElements: new Map(), columnResizers: new Map(), state: { tracks: [] },
  };
  table.style = {};
  runMainSlices(context, pinStateRange, revealRange, ["function applyColumnWidths()", "function persistColumnWidths()"]);
  // The scrollable width follows the same layout main.js applies.
  const apply = () => {
    tableWidth = layoutWidths(context.editable, grid.clientWidth).tableWidth;
    context.applyColumnWidths();
  };
  return {
    context, storage, classes, headers, grid, fields, apply,
    toggle(field) { tableWidth = layoutWidths(context.editable, grid.clientWidth).tableWidth; context.togglePinnedField(field); },
    pin: () => vm.runInContext("activePin", context),
    pinned: () => vm.runInContext("pinnedColumn", context),
  };
}

const pinClasses = h => [...h.classes].filter(name => name.startsWith("pin-") && name !== "pin-covering").sort();

test("nothing is pinned by default", () => {
  const h = pinHarness();
  h.apply();
  assert.deepEqual(pinClasses(h), []);
  assert.equal(h.pin(), null);
  assert.equal([...h.headers.values()].some(header => header.pinned), false);
});

test("the stored pinned column is applied at startup", () => {
  const h = pinHarness({ stored: { "vauta-pinned-column": "filename" } });
  h.apply();
  assert.deepEqual(pinClasses(h), ["pin-filename"]);
  assert.equal(h.headers.get("filename").pinned, true);
  assert.equal(h.headers.get("title").pinned, false);
});

test("an unknown stored value pins nothing", () => {
  const h = pinHarness({ stored: { "vauta-pinned-column": "artist" } });
  h.apply();
  assert.deepEqual(pinClasses(h), []);
  assert.equal(h.pinned(), null);
});

test("pinning one column unpins the other, and pinning it again unpins it", () => {
  const h = pinHarness();
  h.apply();
  h.toggle("title");
  assert.deepEqual(pinClasses(h), ["pin-title"]);
  assert.equal(h.storage.getItem("vauta-pinned-column"), "title");
  assert.deepEqual([h.headers.get("title").pinned, h.headers.get("filename").pinned], [true, false]);

  h.toggle("filename");
  assert.deepEqual(pinClasses(h), ["pin-filename"]);
  assert.equal(h.storage.getItem("vauta-pinned-column"), "filename");
  assert.deepEqual([h.headers.get("title").pinned, h.headers.get("filename").pinned], [false, true]);

  h.toggle("filename");
  assert.deepEqual(pinClasses(h), []);
  assert.equal(h.storage.getItem("vauta-pinned-column"), null);
  assert.equal(h.headers.get("filename").pinned, false);
});

test("a pin pauses without room but keeps the setting and glyph, then resumes", () => {
  const h = pinHarness({ gridWidth: 150 });
  h.toggle("title");
  assert.deepEqual(pinClasses(h), [], "Title is wider than the grid minus 110 pixels");
  assert.equal(h.headers.get("title").pinned, true);
  assert.equal(h.storage.getItem("vauta-pinned-column"), "title");
  h.grid.clientWidth = 760;
  h.apply();
  assert.deepEqual(pinClasses(h), ["pin-title"]);
});

test("the same pin applies in both layouts, and a layout without the column pins nothing", () => {
  const spotify = pinHarness({ fields: state.fieldsForTagLayout("spotify"), stored: { "vauta-pinned-column": "title" } });
  spotify.apply();
  assert.deepEqual(pinClasses(spotify), ["pin-title"]);
  const withoutTitle = pinHarness({ fields: ["coverPath", "artist", "filename"], stored: { "vauta-pinned-column": "title" } });
  withoutTitle.apply();
  assert.deepEqual(pinClasses(withoutTitle), []);
  assert.equal(withoutTitle.pinned(), "title", "the setting survives for the next layout");
});

test("the divider strengthens only while the pinned column covers others", () => {
  const title = pinHarness({ stored: { "vauta-pinned-column": "title" } });
  title.apply();
  assert.equal(title.classes.has("pin-covering"), false);
  title.grid.scrollLeft = 80;
  title.context.updatePinDivider();
  assert.equal(title.classes.has("pin-covering"), false, "Title has not reached the left edge");
  title.grid.scrollLeft = 200;
  title.context.updatePinDivider();
  assert.equal(title.classes.has("pin-covering"), true);

  const filename = pinHarness({ stored: { "vauta-pinned-column": "filename" } });
  filename.apply();
  assert.equal(filename.classes.has("pin-covering"), true, "Filename covers columns at the start");
  filename.grid.scrollLeft = 10_000;
  filename.context.updatePinDivider();
  assert.equal(filename.classes.has("pin-covering"), false, "scrolled to the end, Filename covers nothing");
});

// Where a column appears: columns after a left pin or before a right pin must
// sit beside the pinned column, not beneath it.
function visuallyClear(h, column, scrollLeft) {
  const layout = layoutWidths(h.context.editable, h.grid.clientWidth);
  const pin = h.pin();
  const start = h.context.editable.slice(0, h.context.editable.indexOf(column)).reduce((total, field) => total + layout.widths[state.tagFieldDefinitions[field].column], layout.widths.row);
  const end = start + layout.widths[state.tagFieldDefinitions[column].column];
  const viewportRight = scrollLeft + h.grid.clientWidth;
  if (!pin || column === pin.field) return start >= scrollLeft || column === pin?.field;
  if (pin.side === "left") return end <= viewportRight && (start < pin.left ? start >= scrollLeft : start >= Math.max(pin.left, scrollLeft) + pin.width);
  return start >= scrollLeft && end <= Math.min(pin.left, viewportRight - pin.width);
}

for (const [pinned, layoutName] of [["title", "appleMusic"], ["filename", "appleMusic"], ["title", "spotify"], ["filename", "spotify"]]) {
  test(`revealing each column in order keeps it clear of the ${pinned} pin in the ${layoutName} layout`, () => {
    const fields = state.fieldsForTagLayout(layoutName);
    const h = pinHarness({ fields, gridWidth: 480, stored: { "vauta-pinned-column": pinned } });
    h.apply();
    assert.equal(h.pin()?.field, pinned);
    const layout = layoutWidths(fields, 480);
    let left = layout.widths.row;
    const headerCells = [{}, ...fields.map(field => {
      const natural = left;
      const width = layout.widths[state.tagFieldDefinitions[field].column];
      left += width;
      // A stuck sticky header reports where it sticks, not where the column sits.
      return {
        offsetWidth: width,
        get offsetLeft() {
          if (field !== pinned) return natural;
          return pinned === "title" ? Math.max(natural, h.grid.scrollLeft) : Math.min(natural, h.grid.scrollLeft + h.grid.clientWidth - width);
        },
      };
    })];
    h.context.table.tHead = { rows: [{ cells: headerCells }] };
    if (pinned === "filename") {
      h.grid.scrollLeft = 300;
      h.context.revealColumn(fields.indexOf("filename"));
      assert.equal(h.grid.scrollLeft, 300, "a right-pinned Filename is already visible, wherever the grid is scrolled");
    }
    const forward = fields.map((_, index) => index);
    for (const index of [...forward, ...forward.slice(0, -1).reverse()]) {
      h.context.revealColumn(index);
      assert(visuallyClear(h, fields[index], h.grid.scrollLeft), `${fields[index]} must sit beside the pinned ${pinned} at scrollLeft ${h.grid.scrollLeft}`);
    }
  });
}

// The header menu wiring: a right-click or the keyboard on a Title or Filename
// header opens the column menu, and every other header is left alone.
function headerMenuHarness({ pinned = null, fields = state.fieldsForTagLayout("appleMusic") } = {}) {
  const listeners = new Map();
  const shown = [];
  const grid = { name: "grid" };
  const context = {
    document: {}, window: {}, grid, editable: fields, pinnedColumn: pinned, togglePinnedField() {},
    pinnableColumns: state.pinnableColumns, tagFieldDefinitions: state.tagFieldDefinitions,
    $: selector => ({ selector }),
    installColumnContextMenu: options => { context.menuOptions = options; return { show: (target, ...rest) => shown.push([plain(target), ...rest]) }; },
    table: { tHead: { addEventListener: (name, handler) => listeners.set(name, handler) } },
  };
  runMainSlices(context, ["const columnContextMenu = installColumnContextMenu(", "function runContextMenuAction("]);
  const header = column => ({ closest: selector => (selector === "th[data-column]" ? { dataset: { column } } : null) });
  const button = (column, rect = { left: 40, bottom: 76 }) => ({ ...header(column), getBoundingClientRect: () => rect });
  const rightClick = (column, extra = {}) => {
    const event = { target: header(column), clientX: 120, clientY: 30, prevented: false, preventDefault() { this.prevented = true; }, ...extra };
    listeners.get("contextmenu")(event);
    return event;
  };
  const press = (column, key, extra = {}) => {
    const target = button(column);
    const event = { ...keyEvent(key, extra), target: { closest: selector => (selector === ".column-sort" ? target : null) } };
    listeners.get("keydown")(event);
    return { event, target };
  };
  return { context, shown, grid, rightClick, press };
}

test("the column menu toggles the pin through main.js", () => {
  const h = headerMenuHarness();
  assert.equal(h.context.menuOptions.togglePin, h.context.togglePinnedField);
});

test("right-clicking the Title or Filename header opens the column menu with the column's pin state", () => {
  const h = headerMenuHarness({ pinned: "filename" });
  const title = h.rightClick("title");
  assert.equal(title.prevented, true);
  const filename = h.rightClick("filename");
  assert.equal(filename.prevented, true);
  assert.deepEqual(h.shown, [
    [{ field: "title", pinned: false }, 120, 30, h.grid],
    [{ field: "filename", pinned: true }, 120, 30, h.grid],
  ]);
});

test("right-clicking other headers, or a header whose column is not in the layout, opens nothing", () => {
  const h = headerMenuHarness();
  for (const column of ["cover_path", "artist", "album_artist", "album", "genre", "track_number"]) assert.equal(h.rightClick(column).prevented, false, column);
  assert.deepEqual(h.shown, []);
  const noTitle = headerMenuHarness({ fields: ["coverPath", "artist", "filename"] });
  assert.equal(noTitle.rightClick("title").prevented, false);
  assert.deepEqual(noTitle.shown, []);
});

test("the ContextMenu key and Shift+F10 open the column menu below the focused header button", () => {
  const h = headerMenuHarness({ pinned: "title" });
  const menuKey = h.press("title", "ContextMenu");
  assert.equal(menuKey.event.prevented, true);
  assert.equal(menuKey.event.stopped, true, "the grid's cell menu must not open as well");
  const shiftF10 = h.press("filename", "F10", { shiftKey: true });
  assert.equal(shiftF10.event.prevented, true);
  assert.deepEqual(h.shown, [
    [{ field: "title", pinned: true }, 40, 76, menuKey.target],
    [{ field: "filename", pinned: false }, 40, 76, shiftF10.target],
  ]);
});

test("other keys and other headers leave the key event to the grid", () => {
  const h = headerMenuHarness();
  for (const [column, key, extra] of [["title", "F10", {}], ["title", "Enter", {}], ["title", "a", { shiftKey: true }], ["artist", "ContextMenu", {}], ["album", "F10", { shiftKey: true }]]) {
    const { event } = h.press(column, key, extra);
    assert.equal(event.prevented, false, `${column} ${key}`);
    assert.equal(event.stopped, false, `${column} ${key}`);
  }
  assert.deepEqual(h.shown, []);
});
