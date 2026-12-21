import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { visibleRowRange } from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");

// A grid whose clientHeight counts how often layout is read.
function viewportContext() {
  const layoutReads = { count: 0 };
  let observed;
  const grid = { scrollTop: 0, observed: null, get clientHeight() { layoutReads.count += 1; return grid.height; }, height: 500 };
  const context = {
    visibleRowRange, grid, layoutReads, cachedViewportHeight: null, rowHeight: 44, HEADER_HEIGHT: 36,
    state: { tracks: Array.from({ length: 1000 }) },
    ResizeObserver: class { constructor(callback) { observed = callback; } observe(element) { grid.observed = element; } },
    resized: [],
    applyColumnWidths() { context.resized.push("columns"); },
    scheduleVirtualRender() { context.resized.push("render"); },
    notifyResize: () => observed(),
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "function viewportHeight()", "function viewportRowCount()"), context);
  vm.runInContext(sourceSection(source, "function currentVisibleRange(", "function targetVisibleRange()"), context);
  vm.runInContext(sourceSection(source, "new ResizeObserver(() => {", "function setRangeCell("), context);
  return context;
}

test("the visible range reads the cached viewport height instead of layout", () => {
  const context = viewportContext();
  assert.equal(context.grid.observed, context.grid, "the grid is observed for size changes");
  context.notifyResize();
  const reads = context.layoutReads.count;
  context.grid.scrollTop = 2000;
  const range = context.currentVisibleRange(3);
  assert.equal(context.layoutReads.count, reads, "scrolling must not read layout");
  assert.deepEqual({ ...range }, { ...visibleRowRange(1000, 2000, 500, 44, 36, 3) });
});

test("a resize refreshes the cached height, column widths, and the virtual render", () => {
  const context = viewportContext();
  context.notifyResize();
  assert.equal(context.viewportHeight(), 500);
  context.grid.height = 320;
  assert.equal(context.viewportHeight(), 500, "the cache holds until the next resize");
  context.notifyResize();
  assert.equal(context.viewportHeight(), 320);
  assert.deepEqual(context.resized, ["columns", "render", "columns", "render"]);
});

test("before the first resize the viewport height falls back to layout", () => {
  const context = viewportContext();
  assert.equal(context.viewportHeight(), 500);
  assert.equal(context.layoutReads.count, 1);
});

test("a new row size keeps the top visible row in place and rebuilds the mounted rows", async () => {
  const { rowSizes } = await import("../track-state.js");
  const calls = [];
  const context = {
    rowSizes, rowSize: "compact", rowHeight: 32, renderedStructureVersion: 7,
    grid: { scrollTop: 32 * 40 + 8 },
    document: { documentElement: { dataset: { rowSize: "compact" } } },
    render: () => calls.push(["render", context.rowHeight, context.grid.scrollTop]),
    artworkDropPreview: { invalidatePosition: () => calls.push(["invalidate"]) },
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "function applyRowSize(", "function scheduleVirtualRender()"), context);
  context.applyRowSize("comfortable");
  assert.equal(context.rowSize, "comfortable");
  assert.equal(context.rowHeight, 44);
  assert.equal(context.document.documentElement.dataset.rowSize, "comfortable");
  const target = Math.round((40 + 8 / 32) * 44);
  assert.equal(context.renderedStructureVersion, -1, "every mounted row is rebuilt");
  assert.deepEqual(calls, [["render", 44, 32 * 40 + 8], ["render", 44, target], ["invalidate"]],
    "the last render mounts rows around the restored scroll position, not the old one");
  assert.equal(context.grid.scrollTop, target, "row 40 stays at the top");
  calls.length = 0;
  context.applyRowSize("comfortable");
  context.applyRowSize("huge");
  assert.deepEqual(calls, [], "the current size and unknown sizes change nothing");
});
