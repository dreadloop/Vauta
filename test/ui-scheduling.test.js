import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const runner = await readFile(new URL("../e2e/run.js", import.meta.url), "utf8");
const client = await readFile(new URL("../e2e/webdriver-client.js", import.meta.url), "utf8");
const findJourney = await readFile(new URL("../e2e/find.e2e.js", import.meta.url), "utf8");

test("scheduled UI work races rAF against a watchdog so starved frames still commit", () => {
  assert.match(source, /const UI_WATCHDOG_MS = 100;\s+function scheduleUiCallback\(callback\) \{\s+let fired = false;\s+const fire = \(\) => \{\s+if \(fired\) return;\s+fired = true;\s+if \(scheduled\.frame !== null\) cancelAnimationFrame\(scheduled\.frame\);\s+clearTimeout\(scheduled\.timeout\);\s+callback\(\);\s+\};\s+const scheduled = \{\s+frame: document\.hidden \? null : requestAnimationFrame\(fire\),\s+timeout: setTimeout\(fire, document\.hidden \? 0 : UI_WATCHDOG_MS\),\s+\};\s+return scheduled;/);
  assert.match(source, /function cancelUiCallback\(scheduled\) \{\s+if \(!scheduled\) return;\s+if \(scheduled\.frame !== null\) cancelAnimationFrame\(scheduled\.frame\);\s+clearTimeout\(scheduled\.timeout\);\s+\}/);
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
  assert.match(runner, /browser = await WebDriverClient\.connect\(port\);\s+await browser\.activateWindow\(\);/);
  assert.doesNotMatch(runner, /journeyBatches|runBatch\(|parallelSafe|VAUTA_E2E_WORKERS/);
  assert.match(client, /async activateWindow\(timeout = 5_000\) \{[\s\S]+?core\.invoke\("force_activate_window"\)[\s\S]+?return document\.hasFocus\(\);[\s\S]+?"Expected Vauta's window to be active"/);
  assert.match(findJourney, /async function revealMainWindow\(browser\) \{\s+await browser\.activateWindow\(\);\s+\}/);
});
