import { sourceSection } from "./helpers/source-section.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("large imports use bounded background work and lazy artwork", async () => {
  const backend = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const importer = await readFile(path.join(projectRoot, "src-tauri", "src", "import.rs"), "utf8");
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(importer, /available_parallelism\(\)[\s\S]+?\.clamp\(1, 8\)/);
  assert.match(importer, /sync_channel\(worker_count \* 4\)/);
  assert.match(backend, /const MAX_IMPORTED_TRACKS: usize = 50_000/);
  assert.match(importer, /const MAX_PENDING_IMPORT_REQUESTS: usize = 32/);
  assert.match(importer, /const BATCH_SIZE: usize = 512/);
  assert.match(importer, /const EMIT_INTERVAL: Duration = Duration::from_millis\(100\)/);
  assert.match(importer, /struct ImportQueueState[\s\S]+?VecDeque<ImportRequest>/);
  assert.match(importer, /struct ImportCoordinator/);
  assert.match(backend, /\.manage\(ImportCoordinator::default\(\)\)/);
  assert.match(importer, /cover_path: None,[\s\S]+?has_artwork/);
  assert.match(frontend, /const MAX_CONCURRENT_COVER_LOADS = 4/);
  assert.match(frontend, /const MAX_PENDING_COVER_LOADS = 128/);
  assert.match(frontend, /queueCoverLoad\("load_track_cover_preview", track\.path, \{ trackId: track\.id \}\)/);
  assert.match(frontend, /queueCoverLoad\("load_track_cover", track\.path, \{ priority: true \}\)/);
  assert.match(frontend, /cancelStaleCoverPreviewLoads\(targetVisibleRange\(\)\.range\)/);
  assert.match(frontend, /cancelQueuedCoverPreviewForTrack\(track\.id\)/);
  assert.match(frontend, /Import stopped at Vauta's \$\{MAX_SESSION_TRACKS\.toLocaleString\(\)\}-file import limit/);
});

test("cover previews are deduplicated, bounded thumbnails while original artwork stays separate", async () => {
  const backend = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const artwork = await readFile(path.join(projectRoot, "src-tauri", "src", "artwork.rs"), "utf8");
  const tagCache = await readFile(path.join(projectRoot, "src-tauri", "src", "tag_cache.rs"), "utf8");
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(artwork, /Sha256::digest\(data\)/);
  assert.match(artwork, /const THUMBNAIL_DIMENSION: u32 = 128/);
  assert.match(artwork, /const MAX_THUMBNAIL_CACHE_ENTRIES: usize = 512/);
  assert.match(tagCache, /const MAX_PARSED_TAG_CACHE_ENTRIES: usize = 512/);
  assert.match(backend, /const MAX_PARSED_TAG_CACHE_BYTES: usize = 128 \* 1024 \* 1024/);
  assert.match(artwork, /Arc<OnceLock<ThumbnailResult>>/);
  assert.match(frontend, /coverPreviewPath: ""/);
  assert.match(frontend, /track\.coverPreviewPath \|\| track\.coverPath/);
  assert.match(frontend, /track\.coverPath \|\| await ensureTrackCover\(track\)/);
  assert.match(frontend, /track\.coverPreviewPath = "";[\s\S]+?coverPreviewAssetFailures >= 2 \? "error" : "idle"/);
});

test("background import arrivals preserve the user's active selection", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const handler = frontend.match(/listenWithRetry\("track-load-progress"[\s\S]+?\n\}\);/)?.[0];

  assert(handler, "track-load-progress handler was not found");
  assert.doesNotMatch(handler, /clearSelection\(\)/);
  assert.doesNotMatch(handler, /cancelSelectionDrag\(\)/);
  assert.match(handler, /queueMicrotask\(flushLoadProgress\)/);
});

test("sorted incremental imports never rebuild the path dedupe set wholesale per batch", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const appendTracks = sourceSection(frontend, "function appendTracks", "async function addPaths");

  assert.match(appendTracks, /rebuildTrackIndexes\(\{ trackPaths: false \}\)/);
  assert.match(appendTracks, /mergeSortedTracks\(state\.tracks, newTracks, compareTracks\)/);
  assert.doesNotMatch(appendTracks, /new Set\(state\.tracks\.map/);
});
