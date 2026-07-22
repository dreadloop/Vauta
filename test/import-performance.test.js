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
  assert.match(frontend, /queueCoverLoad\("load_track_cover_preview", track\.path\)/);
  assert.match(frontend, /queueCoverLoad\("load_track_cover", track\.path, true\)/);
});

test("cover previews are deduplicated, bounded thumbnails while original artwork stays separate", async () => {
  const backend = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(backend, /Sha256::digest\(data\)/);
  assert.match(backend, /const THUMBNAIL_DIMENSION: u32 = 96/);
  assert.match(backend, /const MAX_THUMBNAIL_CACHE_ENTRIES: usize = 512/);
  assert.match(backend, /Arc<OnceLock<ThumbnailResult>>/);
  assert.match(frontend, /coverPreviewPath: ""/);
  assert.match(frontend, /track\.coverPreviewPath \|\| track\.coverPath/);
  assert.match(frontend, /track\.coverPath \|\| await ensureTrackCover\(track\)/);
  assert.match(frontend, /track\.coverPreviewPath = "";[\s\S]+?coverPreviewAssetFailures >= 2 \? "error" : "idle"/);
});

test("background import arrivals preserve the user's active selection", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const handler = frontend.match(/tauri\.event\.listen\("track-load-progress"[\s\S]+?\n\}\);/)?.[0];

  assert(handler, "track-load-progress handler was not found");
  assert.doesNotMatch(handler, /clearSelection\(\)/);
  assert.doesNotMatch(handler, /cancelSelectionDrag\(\)/);
  assert.match(handler, /requestAnimationFrame\(flushLoadProgress\)/);
});
