import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { importProgressHarness, settle, track } from "./helpers/import-progress.js";
import { sourceSection } from "./helpers/source-section.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The numeric limits (50,000 tracks, 32 queued requests, 100 details, 128 px
// thumbnails, 512 cache entries, 128 MiB parsed tags) are checked by the
// *_match_the_documented_runtime_limits Rust tests. The eviction and queue
// behavior behind them has its own Rust tests in import.rs, artwork.rs, and
// tag_cache.rs, and thumbnail reuse by matching_artwork_reuses_one_grid_sized_thumbnail.
// import_coordinator_runs_requests_one_at_a_time_in_fifo_order covers the queue, and
// importing_detects_embedded_artwork_without_extracting_it covers lazy artwork. A
// missing managed ImportCoordinator fails every desktop journey that imports, such as
// "Vauta imported, edited, saved, reopened, then renamed an isolated audio file
// without rewriting its bytes" (runGoldenPath). The "Import stopped at ..." status is
// checked in import-scan-errors.test.js.
test("large imports use bounded background work", async () => {
  // The worker pool and batch constants live inside process_import_request, which
  // needs a live AppHandle, so only the source can pin them.
  const importer = await readFile(path.join(projectRoot, "src-tauri", "src", "import.rs"), "utf8");
  assert.match(importer, /available_parallelism\(\)[\s\S]+?\.clamp\(1, 8\)/);
  assert.match(importer, /sync_channel\(worker_count \* 4\)/);
  assert.match(importer, /const BATCH_SIZE: usize = 512/);
  assert.match(importer, /const EMIT_INTERVAL: Duration = Duration::from_millis\(100\)/);
});

test("the frontend drops stale cover previews while the grid scrolls", async () => {
  // This call sits in main.js's render code, which no module owns.
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");
  assert.match(frontend, /cancelStaleCoverPreviewLoads\(targetVisibleRange\(\)\.range\)/);
});

test("cover previews stay separate from original artwork in the grid", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");
  assert.match(frontend, /track\.coverPreviewPath \|\| track\.coverPath/);
  assert.match(frontend, /track\.coverPath \|\| await ensureTrackCover\(track\)/);
  assert.match(frontend, /track\.coverPreviewPath = "";[\s\S]+?coverPreviewAssetFailures >= 2 \? "error" : "idle"/);
});

test("background import arrivals preserve the user's active selection", async () => {
  const h = importProgressHarness({ existing: [track("/music/open.mp3")] });
  h.context.selectionAnchor = { row: 0, key: "title" };
  h.context.activeCell = { row: 0, key: "title" };
  const job = h.jobs.start();
  // The harness throws if the progress path clears the selection, cancels a drag,
  // or waits for an animation frame.
  h.progress({ jobId: job, scanned: 1, loaded: 1, finished: false, tracks: [track("/music/a.mp3")] });
  assert.equal(h.state.tracks.length, 1, "arrivals wait for the microtask flush instead of a visible animation frame");
  await settle();
  assert.equal(h.state.tracks.length, 2);
  assert.deepEqual(h.context.selectionAnchor, { row: 0, key: "title" });
  assert.deepEqual(h.context.activeCell, { row: 0, key: "title" });
  assert.equal(h.events.filter(event => event[0] === "render").length, 1);
});

// The behavior tests above run these paths, but they stub render and the rest of
// the editor, so the bans stay as source checks over the handler text.
test("the import progress handler never clears the selection or waits for an animation frame", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const handler = frontend.match(/listenWithRetry\("track-load-progress"[\s\S]+?\n\}\);/)?.[0];
  assert(handler, "track-load-progress handler was not found");
  assert.doesNotMatch(handler, /clearSelection\(\)/);
  assert.doesNotMatch(handler, /cancelSelectionDrag\(\)/);
  const progressListener = sourceSection(frontend, 'const trackLoadProgressListenerReady = listenWithRetry("track-load-progress"', "const importDetailsModal");
  assert.doesNotMatch(progressListener, /requestAnimationFrame/);
  const appendTracks = sourceSection(frontend, "function appendTracks", "async function addPaths");
  assert.doesNotMatch(appendTracks, /new Set\(state\.tracks\.map/);
});

test("several arrivals before the flush share one flush", async () => {
  const h = importProgressHarness();
  const job = h.jobs.start();
  h.progress({ jobId: job, scanned: 1, loaded: 1, finished: false, tracks: [track("/music/a.mp3")] });
  h.progress({ jobId: job, scanned: 2, loaded: 2, finished: false, tracks: [track("/music/b.mp3")] });
  await settle();
  assert.equal(h.state.tracks.length, 2);
  assert.equal(h.events.filter(event => event[0] === "render").length, 1, "the arrivals render once");
  assert.equal(h.statuses().at(-1), "Loaded 2 tracks; scanned 2 files…");
  h.progress({ jobId: "unknown", scanned: 1, loaded: 1, finished: false, tracks: [track("/music/c.mp3")] });
  await settle();
  assert.equal(h.state.tracks.length, 2, "progress for a job the editor did not start is ignored");
});

test("sorted incremental imports merge in order and never rebuild the path dedupe set per batch", async () => {
  const sort = { column: "title", direction: 1 };
  const h = importProgressHarness({ sort, existing: [track("/music/b.mp3"), track("/music/d.mp3")] });
  const pathsBefore = h.state.trackPaths;
  const job = h.jobs.start();
  h.progress({ jobId: job, scanned: 2, loaded: 2, finished: false, tracks: [track("/music/c.mp3"), track("/music/a.mp3")] });
  await settle();
  assert.deepEqual(h.state.tracks.map(item => item.path), ["/music/a.mp3", "/music/b.mp3", "/music/c.mp3", "/music/d.mp3"]);
  assert.deepEqual(h.events.filter(event => event[0] === "rebuildTrackIndexes").map(event => ({ ...event[1] })), [{ trackPaths: false }]);
  assert.equal(h.state.trackPaths, pathsBefore, "the path set is extended in place");
  assert.equal(h.state.trackPaths.size, 4);
  for (const item of h.state.tracks) assert.equal(h.state.rowsByTrackId.get(item.id), h.state.tracks.indexOf(item));
});
