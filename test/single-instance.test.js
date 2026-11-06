import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// run() builds the whole Tauri app, and a second instance only exists in a running
// desktop session, so the plugin and cleanup order can only be checked in the source.
test("temporary cover cleanup only runs after the single-instance guard", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const runFunction = source.match(/pub fn run\(\) \{[\s\S]+?\n\}/)?.[0];

  assert(runFunction, "run function was not found");
  const guard = runFunction.indexOf(".plugin(tauri_plugin_single_instance::init");
  const setup = runFunction.indexOf(".setup(|app|");
  const cleanup = runFunction.indexOf("cleanup_stale_cover_dirs();");
  assert(guard >= 0 && guard < setup, "single-instance plugin must be registered before app setup");
  assert(cleanup > setup, "cover cleanup must only run during accepted app setup");
  assert.match(runFunction, /window\.unminimize\(\)/);
  assert.match(runFunction, /window\.set_focus\(\)/);
});
