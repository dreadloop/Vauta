import vm from "node:vm";
import { countText } from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";
import { runMainSlices } from "./helpers/main-slices.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const runner = await readFile(new URL("../e2e/run.js", import.meta.url), "utf8");
const client = await readFile(new URL("../e2e/webdriver-client.js", import.meta.url), "utf8");
const findJourney = await readFile(new URL("../e2e/find.e2e.js", import.meta.url), "utf8");

test("scheduled UI work races rAF against a watchdog so starved frames still commit", () => {
  for (const mode of ["frame", "watchdog", "hidden"]) {
    const frames = new Map(), timers = new Map();
    let next = 0, calls = 0;
    const context = { document: { hidden: mode === "hidden" },
      requestAnimationFrame: callback => { frames.set(++next, callback); return next; },
      cancelAnimationFrame: id => frames.delete(id),
      setTimeout: (callback, delay) => { timers.set(++next, { callback, delay }); return next; },
      clearTimeout: id => timers.delete(id) };
    vm.createContext(context);
    vm.runInContext(sourceSection(source, "const UI_WATCHDOG_MS =", "function scheduleVirtualRender()"), context);
    const scheduled = context.scheduleUiCallback(() => calls++);
    const frame = frames.get(scheduled.frame);
    const timer = timers.get(scheduled.timeout);
    assert.equal(timer.delay, mode === "hidden" ? 0 : 100);
    assert.equal(frames.size, mode === "hidden" ? 0 : 1);
    if (mode === "frame") frame(); else timer.callback();
    // A callback already queued by the losing scheduler must not run twice.
    frame?.(); timer.callback();
    assert.equal(calls, 1);
    assert.equal(frames.size, 0);
    assert.equal(timers.size, 0);
    context.cancelUiCallback(context.scheduleUiCallback(() => calls++));
    context.cancelUiCallback(null);
    assert.equal(frames.size, 0);
    assert.equal(timers.size, 0);
    assert.equal(calls, 1);
  }
});

// A hidden document starves animation frames, so work scheduled through the
// hidden-aware scheduler must run from the zero-delay timer and never ask for a frame.
function hiddenScheduler(extra = {}) {
  const timers = [];
  const log = { frameRequests: 0, cancelledTimers: 0 };
  const context = {
    document: { hidden: true },
    requestAnimationFrame: () => { log.frameRequests += 1; return log.frameRequests; },
    cancelAnimationFrame() {},
    setTimeout: (callback, delay) => { timers.push({ callback, delay, cancelled: false }); return timers.length - 1; },
    clearTimeout: id => { if (timers[id]) { timers[id].cancelled = true; log.cancelledTimers += 1; } },
    ...extra,
  };
  const runTimers = () => timers.splice(0).forEach(timer => { if (!timer.cancelled) timer.callback(); });
  return { context, log, timers, runTimers };
}

test("virtual renders use the hidden-aware scheduler and coalesce into one render", () => {
  const renders = [];
  const { context, log, timers, runTimers } = hiddenScheduler({ virtualRenderFrame: null, render: () => renders.push("render") });
  runMainSlices(context, ["const UI_WATCHDOG_MS =", "function handleVirtualScroll()"]);
  context.scheduleVirtualRender();
  context.scheduleVirtualRender();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 0);
  assert.equal(log.frameRequests, 0);
  runTimers();
  assert.deepEqual(renders, ["render"]);
  assert.equal(context.virtualRenderFrame, null);
});

test("a render cancels the render that was scheduled for later", () => {
  const cancelled = [];
  const token = { frame: null, timeout: 4 };
  const context = {
    virtualRenderFrame: token, cancelUiCallback: scheduled => cancelled.push(scheduled), updateControls() { throw new Error("stop after the cancellation"); },
  };
  runMainSlices(context, ["function render()", "function refreshSelection()"]);
  assert.throws(() => context.render(), /stop after the cancellation/);
  assert.deepEqual(cancelled, [token]);
  assert.equal(context.virtualRenderFrame, null);
});

test("an unmounted scroll renders at once and drops the pending render", () => {
  const log = [];
  const token = { frame: null, timeout: 7 };
  const context = {
    virtualRenderFrame: token, renderedStructureVersion: 1, trackStructureVersion: 2, renderedRange: { start: 0, end: 10 },
    currentVisibleRange: () => ({ start: 40, end: 50 }), cancelStaleCoverPreviewLoads() {}, targetVisibleRange: () => ({ range: {} }),
    cancelUiCallback: scheduled => log.push(["cancel", scheduled]), render: () => log.push(["render"]),
  };
  runMainSlices(context, ["function handleVirtualScroll()", 'grid.addEventListener("scroll"']);
  context.handleVirtualScroll();
  assert.deepEqual(log, [["cancel", token], ["render"]]);
  assert.equal(context.virtualRenderFrame, null);
});

test("selection controls refresh through the hidden-aware scheduler once per burst", () => {
  const refreshes = [];
  const { context, log, timers, runTimers } = hiddenScheduler({ selectionControlsFrame: null, updateSelectionControls: () => refreshes.push("controls") });
  runMainSlices(context, ["const UI_WATCHDOG_MS =", "function handleVirtualScroll()"], ["function scheduleSelectionControlsRefresh()", "function selectRange("]);
  context.scheduleSelectionControlsRefresh();
  context.scheduleSelectionControlsRefresh();
  assert.equal(timers.length, 1);
  assert.equal(log.frameRequests, 0);
  runTimers();
  assert.deepEqual(refreshes, ["controls"]);
  assert.equal(context.selectionControlsFrame, null);
});

test("drag painting uses the hidden-aware scheduler and cancelling a drag cancels the paint and refresh", () => {
  const painted = [];
  const { context, log, timers, runTimers } = hiddenScheduler({
    selectionPaintFrame: null, selectionControlsFrame: null, selectionDrag: true, selectionPointer: { x: 1, y: 1 },
    paintDragSelectionFrame: () => painted.push("paint"),
  });
  runMainSlices(context,
    ["const UI_WATCHDOG_MS =", "function handleVirtualScroll()"],
    ["function cancelSelectionDrag()", "function undo()"],
    ["function scheduleSelectionPaint()", "function flushSelectionPaint()"]);
  context.scheduleSelectionPaint();
  context.scheduleSelectionPaint();
  assert.equal(timers.length, 1);
  assert.equal(log.frameRequests, 0);
  runTimers();
  assert.deepEqual(painted, ["paint"]);

  context.selectionPaintFrame = context.scheduleUiCallback(() => painted.push("late"));
  context.selectionControlsFrame = context.scheduleUiCallback(() => painted.push("late"));
  context.cancelSelectionDrag();
  runTimers();
  assert.deepEqual(painted, ["paint"], "a cancelled drag never paints or refreshes afterwards");
  assert.equal(context.selectionPaintFrame, null);
  assert.equal(context.selectionControlsFrame, null);
});

test("save progress keeps plain rAF scheduling and draws the latest count once per frame", () => {
  const frames = [];
  let listener;
  const context = { countText,
    activeSaveJob: 7, PREPARING_PERCENT: 90, pendingSaveProgress: { jobId: null, phase: "", completed: 0, total: 0 },
    progressBar: { style: {}, classList: { add() {}, toggle() {} }, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } }, progressText: { textContent: "" },
    listenWithRetry: (name, callback) => { assert.equal(name, "track-save-progress"); listener = callback; return Promise.resolve(); },
    requestAnimationFrame: callback => { frames.push(callback); return frames.length; },
    setTimeout: () => { throw new Error("save progress must not use the watchdog timer"); },
    statusError() {},
  };
  runMainSlices(context, ["let saveProgressFrame = null;", "async function saveAll("]);
  listener({ payload: { jobId: 7, phase: "preparing", completed: 1, total: 4 } });
  listener({ payload: { jobId: 7, phase: "preparing", completed: 2, total: 4 } });
  listener({ payload: { jobId: 6, phase: "preparing", completed: 4, total: 4 } });
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(context.progressText.textContent, "Preparing 2 of 4 tracks…");
  assert.equal(context.progressBar.style.width, "45%");
  assert.deepEqual(context.progressBar.attributes, { "aria-valuenow": "45", "aria-valuetext": "Preparing 2 of 4 tracks…" });

  listener({ payload: { jobId: 7, phase: "installing", completed: 0, total: 3 } });
  assert.equal(frames.length, 1, "a later event schedules a fresh frame");
  frames.shift()();
  assert.equal(context.progressText.textContent, "Saving 0 of 3 tracks…", "a track that could not be prepared leaves the total");
  assert.equal(context.progressBar.style.width, "90%", "the bar does not go back when replacing starts");
  listener({ payload: { jobId: 7, phase: "installing", completed: 3, total: 3 } });
  frames.shift()();
  assert.equal(context.progressBar.style.width, "100%");
});

test("the e2e harness activates the native window before every sequential journey", () => {
  assert.match(runner, /browser = await WebDriverClient\.connect\(port\);(?:\s+\/\/[^\n]*)*\s+await browser\.activateWindow\(\);\s+await browser\.waitForStartup\(\);/);
  assert.doesNotMatch(runner, /journeyBatches|runBatch\(|parallelSafe|VAUTA_E2E_WORKERS/);
  assert.match(client, /async activateWindow\(timeout = 5_000\) \{[\s\S]+?core\.invoke\("force_activate_window"\)[\s\S]+?return document\.hasFocus\(\);[\s\S]+?"Expected Vauta's window to be active"/);
  assert.match(findJourney, /async function revealMainWindow\(browser\) \{\s+await browser\.activateWindow\(\);\s+\}/);
});
