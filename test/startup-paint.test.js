import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the native window is revealed only after the themed frontend has painted", async () => {
  const config = JSON.parse(await readFile(path.join(projectRoot, "src-tauri/tauri.conf.json"), "utf8"));
  const rust = await readFile(path.join(projectRoot, "src-tauri/src/lib.rs"), "utf8");
  const themeInitializer = await readFile(path.join(projectRoot, "theme-init.js"), "utf8");

  assert.equal(config.app.windows[0].visible, false);
  assert.doesNotMatch(rust, /PageLoadEvent::Finished/);
  assert.match(rust, /fn reveal_window\(window: tauri::WebviewWindow\)/);
  assert.match(rust, /matches!\(window\.label\(\), "main" \| "filename-formatter"\)/);
  assert.match(rust, /reveal_window,/);
  assert.match(themeInitializer, /window\.addEventListener\("load", \(\) => \{/);
  assert.match(themeInitializer, /setTimeout\(async \(\) => \{/);
  assert.match(themeInitializer, /\}, 0\);/);
  assert.match(themeInitializer, /invoke\("reveal_window"\)/);
  assert.doesNotMatch(rust, /appWindow\.show\(\)/);
});
