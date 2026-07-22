import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("large imports use bounded background work and lazy artwork", async () => {
  const backend = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(backend, /available_parallelism\(\)[\s\S]+?\.clamp\(1, 8\)/);
  assert.match(backend, /sync_channel\(worker_count \* 4\)/);
  assert.match(backend, /cover_path: None,[\s\S]+?has_artwork/);
  assert.match(frontend, /const MAX_CONCURRENT_COVER_LOADS = 4/);
  assert.match(frontend, /invoke\("load_track_cover", \{ path: task\.path \}\)/);
});

test("background import arrivals preserve the user's active selection", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const handler = frontend.match(/tauri\.event\.listen\("track-load-progress"[\s\S]+?\n\}\);/)?.[0];

  assert(handler, "track-load-progress handler was not found");
  assert.doesNotMatch(handler, /clearSelection\(\)/);
  assert.doesNotMatch(handler, /cancelSelectionDrag\(\)/);
  assert.match(handler, /requestAnimationFrame\(flushLoadProgress\)/);
});
