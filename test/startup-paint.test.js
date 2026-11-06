import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { themeInitHarness } from "./helpers/theme-init.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the native windows start hidden and only reveal_window shows them", async () => {
  const config = JSON.parse(await readFile(path.join(projectRoot, "src-tauri/tauri.conf.json"), "utf8"));
  const rust = await readFile(path.join(projectRoot, "src-tauri/src/lib.rs"), "utf8");

  assert.equal(config.app.windows[0].visible, false);
  assert.doesNotMatch(rust, /PageLoadEvent::Finished/);
  assert.doesNotMatch(rust, /appWindow\.show\(\)/);
  // reveal_window needs a live window, so only the source can pin its rules.
  assert.match(rust, /fn reveal_window\(window: tauri::WebviewWindow\)/);
  assert.match(rust, /matches!\(window\.label\(\), "main" \| "filename-formatter"\)/);
  const revealCommand = rust.match(/fn reveal_window\([\s\S]+?\n\}/)?.[0];
  assert(revealCommand, "reveal_window command was not found");
  assert.match(revealCommand, /window\s*\.show\(\)/);
  assert.match(revealCommand, /#\[cfg\(not\(target_os = "macos"\)\)\][\s\S]+?window\s*\.set_focus\(\)/);
  assert.match(rust, /reveal_window,/);
});

test("the frontend asks for the reveal only after the document loads and a task has passed", async () => {
  const h = themeInitHarness();
  assert.equal(h.hasLoadListener(), true);
  assert.deepEqual(h.calls, [], "nothing is revealed while the document is still loading");

  h.fireLoad();
  assert.deepEqual(h.calls, [], "the load event alone does not reveal the window");
  assert.deepEqual(h.timers.map(timer => timer.delay), [0], "the reveal moves to the next task instead of an animation frame");
  await h.runTimers();
  assert.deepEqual(h.calls, ["startup_recovery_status", "reveal_window"], "the window is revealed once, after the recovery state is known");
});
