import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the native window is revealed by Rust after the initial page finishes loading", async () => {
  const config = JSON.parse(await readFile(path.join(projectRoot, "src-tauri/tauri.conf.json"), "utf8"));
  const rust = await readFile(path.join(projectRoot, "src-tauri/src/lib.rs"), "utf8");

  assert.equal(config.app.windows[0].visible, false);
  assert.match(rust, /\.on_page_load\(\|webview, payload\|/);
  assert.match(rust, /PageLoadEvent::Finished/);
  assert.match(rust, /window\.show\(\)/);
  assert.doesNotMatch(rust, /appWindow\.show\(\)/);
});
