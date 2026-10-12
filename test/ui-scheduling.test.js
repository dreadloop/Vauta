import vm from "node:vm";
import { sourceSection } from "./helpers/source-section.js";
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

test("virtual renders, selection controls, and drag painting use the hidden-aware scheduler", () => {
  assert.match(source, /function scheduleVirtualRender\(\) \{\s+if \(virtualRenderFrame !== null\) return;\s+virtualRenderFrame = scheduleUiCallback\(\(\) => \{\s+virtualRenderFrame = null;\s+render\(\);\s+\}\);/);
  assert.match(source, /function render\(\) \{\s+cancelUiCallback\(virtualRenderFrame\);/);
  assert.match(source, /if \(virtualRenderFrame !== null\) cancelUiCallback\(virtualRenderFrame\);/);
  assert.match(source, /selectionControlsFrame = scheduleUiCallback\(\(\) => \{/);
  assert.match(source, /selectionPaintFrame = scheduleUiCallback\(paintDragSelectionFrame\)/);
  assert.match(source, /if \(selectionPaintFrame !== null\) cancelUiCallback\(selectionPaintFrame\);/);
  assert.match(source, /if \(selectionControlsFrame !== null\) cancelUiCallback\(selectionControlsFrame\);/);
  assert.doesNotMatch(source, /selectionPaintFrame = requestAnimationFrame|selectionControlsFrame = requestAnimationFrame|virtualRenderFrame = requestAnimationFrame/);
});

test("save progress keeps plain rAF scheduling", () => {
  assert.match(source, /saveProgressFrame === null\) saveProgressFrame = requestAnimationFrame\(flushSaveProgress\);/);
});

test("the e2e harness activates the native window before every sequential journey", () => {
  assert.match(runner, /browser = await WebDriverClient\.connect\(port\);(?:\s+\/\/[^\n]*)*\s+await browser\.activateWindow\(\);\s+await browser\.waitForStartup\(\);/);
  assert.doesNotMatch(runner, /journeyBatches|runBatch\(|parallelSafe|VAUTA_E2E_WORKERS/);
  assert.match(client, /async activateWindow\(timeout = 5_000\) \{[\s\S]+?core\.invoke\("force_activate_window"\)[\s\S]+?return document\.hasFocus\(\);[\s\S]+?"Expected Vauta's window to be active"/);
  assert.match(findJourney, /async function revealMainWindow\(browser\) \{\s+await browser\.activateWindow\(\);\s+\}/);
});
