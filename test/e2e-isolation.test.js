import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("the embedded WebDriver server is restricted to explicit end-to-end builds", async () => {
  const [manifest, backend, scripts] = await Promise.all([
    readFile(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8"),
    readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8").then(JSON.parse),
  ]);

  assert.match(manifest, /e2e = \["dep:tauri-plugin-wdio-webdriver"\]/);
  assert.match(manifest, /tauri-plugin-wdio-webdriver = \{ version = "=1\.3\.0", optional = true \}/);
  assert.match(backend, /#\[cfg\(not\(feature = "e2e"\)\)\][\s\S]+?tauri_plugin_single_instance::init/);
  assert.match(backend, /#\[cfg\(feature = "e2e"\)\][\s\S]+?tauri_plugin_wdio_webdriver::init/);
  assert.match(scripts.scripts["build:e2e"], /--features e2e/);
  assert.doesNotMatch(scripts.scripts.build, /e2e/);
  assert.match(backend, /#\[cfg\(feature = "e2e"\)\]\s+let context = \{[\s\S]+?window\.incognito = true;/);
  assert.match(backend, /#\[cfg\(feature = "e2e"\)\]\s+let window = window\.incognito\(true\);/);
});
