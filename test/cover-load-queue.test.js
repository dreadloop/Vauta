import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { controlledLoads, coverStoreHarness, coverTrack, settle } from "./helpers/cover-store.js";

const tracksFor = (count, start = 1) => Array.from({ length: count }, (_, i) => coverTrack(start + i));
const tick = async ms => { mock.timers.tick(ms); await settle(); };

test("at most four cover loads run at once and the rest start as slots free", async () => {
  const loads = controlledLoads();
  const h = coverStoreHarness({ tracks: tracksFor(10), invoke: loads.handler });
  h.session.tracks.forEach(track => void h.store.ensureTrackCoverPreview(track));
  await settle();

  assert.equal(loads.calls.length, 4);
  assert.deepEqual(loads.calls.map(call => call.command), Array(4).fill("load_track_cover_preview"));
  assert.deepEqual(loads.calls.map(call => call.path), h.session.tracks.slice(0, 4).map(track => track.path));
  loads.calls[0].resolve("/tmp/preview-1.jpg");
  await settle();
  assert.equal(loads.calls.length, 5, "a finished load starts the next queued load");
  assert.equal(loads.running(), 4);
  for (const call of loads.calls.slice()) call.resolve("/tmp/preview.jpg");
  await settle();
  for (let round = 0; round < 3; round++) {
    for (const call of loads.calls.slice()) call.resolve("/tmp/preview.jpg");
    await settle();
  }
  assert.equal(loads.calls.length, 10);
  assert.equal(loads.peak(), 4);
});

test("a failed load frees its slot", async () => {
  const loads = controlledLoads();
  const h = coverStoreHarness({ tracks: tracksFor(5), invoke: loads.handler });
  mock.method(console, "error", () => {});
  try {
    h.session.tracks.forEach(track => void h.store.ensureTrackCoverPreview(track));
    await settle();
    loads.calls[0].reject(new Error("unreadable"));
    await settle();
    assert.equal(loads.calls.length, 5);
    assert.equal(h.session.tracks[0].coverPreviewState, "error");
  } finally {
    mock.restoreAll();
  }
});

test("previews beyond 128 pending loads are cancelled without calling native code", async () => {
  const loads = controlledLoads();
  const tracks = tracksFor(140);
  const h = coverStoreHarness({ tracks, invoke: loads.handler });
  tracks.forEach(track => void h.store.ensureTrackCoverPreview(track));
  await settle();

  assert.equal(loads.calls.length, 4, "four active");
  // 4 active + 128 pending admit 132 previews; the remaining 8 are dropped.
  const dropped = tracks.slice(132);
  for (const track of dropped) assert.equal(track.coverPreviewState, "idle", `track ${track.id} should return to idle`);
  for (const track of tracks.slice(4, 132)) assert.equal(track.coverPreviewState, "loading");

  for (let round = 0; round < 40; round++) {
    for (const call of loads.calls.slice()) call.resolve("/tmp/preview.jpg");
    await settle();
  }
  assert.equal(loads.calls.length, 132);
  assert.equal(loads.peak(), 4);
  assert.equal(dropped.some(track => loads.calls.some(call => call.path === track.path)), false);
});

test("a full-quality load at the pending limit evicts the newest queued preview", async () => {
  const loads = controlledLoads();
  const tracks = tracksFor(133);
  const h = coverStoreHarness({ tracks, invoke: loads.handler });
  tracks.slice(0, 132).forEach(track => void h.store.ensureTrackCoverPreview(track));
  await settle();
  const evicted = tracks[131];
  assert.equal(evicted.coverPreviewState, "loading");

  const original = h.store.ensureTrackCover(tracks[132]);
  await settle();
  assert.equal(evicted.coverPreviewState, "idle", "the newest queued preview gives up its place");
  assert.equal(tracks[130].coverPreviewState, "loading");

  loads.calls[0].resolve("/tmp/preview.jpg");
  await settle();
  assert.deepEqual([loads.calls[4].command, loads.calls[4].path], ["load_track_cover", tracks[132].path],
    "the full-quality load runs before every queued preview");
  loads.calls[4].resolve("/tmp/original.jpg");
  assert.equal(await original, "/tmp/original.jpg");
});

test("full-quality loads are never dropped for previews and fail clearly when the queue is full of them", async () => {
  const loads = controlledLoads();
  const tracks = tracksFor(134);
  const h = coverStoreHarness({ tracks, invoke: loads.handler });
  mock.method(console, "error", () => {});
  try {
    const results = tracks.slice(0, 132).map(track => h.store.ensureTrackCover(track));
    await settle();
    assert.equal(loads.calls.length, 4);

    assert.equal(await h.store.ensureTrackCover(tracks[132]), null, "the 133rd queued load is refused");
    assert.equal(console.error.mock.calls.at(-1).arguments[1].message, "Too many cover art operations are queued. Wait and try again.");
    await assert.rejects(
      h.store.loadSavedCoverPaths([tracks[133]]),
      { message: "Too many cover art operations are queued. Wait and try again." },
    );
    assert.equal(loads.calls.length, 4, "refused loads never reach native code");

    for (let round = 0; round < 40; round++) {
      for (const call of loads.calls.slice()) call.resolve(`/tmp/original-${call.path}.jpg`);
      await settle();
    }
    assert.equal((await Promise.all(results)).every(Boolean), true);
    assert.equal(loads.calls.length, 132);
    assert.equal(loads.peak(), 4);
  } finally {
    mock.restoreAll();
  }
});

test("full-quality loads run in arrival order ahead of queued previews", async () => {
  const loads = controlledLoads();
  const tracks = tracksFor(8);
  const h = coverStoreHarness({ tracks, invoke: loads.handler });
  tracks.slice(0, 6).forEach(track => void h.store.ensureTrackCoverPreview(track));
  void h.store.ensureTrackCover(tracks[6]);
  void h.store.ensureTrackCover(tracks[7]);
  await settle();
  const order = [];
  for (let round = 0; round < 6; round++) {
    for (const call of loads.calls.slice(order.length)) order.push(`${call.command}:${call.path}`);
    for (const call of loads.calls.slice()) call.resolve("/tmp/x.jpg");
    await settle();
  }
  assert.deepEqual(order.slice(4), [
    `load_track_cover:${tracks[6].path}`, `load_track_cover:${tracks[7].path}`,
    `load_track_cover_preview:${tracks[4].path}`, `load_track_cover_preview:${tracks[5].path}`,
  ]);
});

test("scrolling away cancels queued previews outside the range but not full-quality loads", async () => {
  const loads = controlledLoads();
  const tracks = tracksFor(12);
  const h = coverStoreHarness({ tracks, invoke: loads.handler });
  tracks.slice(0, 10).forEach(track => void h.store.ensureTrackCoverPreview(track));
  const original = h.store.ensureTrackCover(tracks[11]);
  await settle();

  h.store.cancelStaleCoverPreviewLoads({ start: 6, end: 8 });
  await settle();
  assert.deepEqual(tracks.slice(4, 10).map(track => track.coverPreviewState), ["idle", "idle", "loading", "loading", "idle", "idle"]);
  assert.deepEqual(tracks.slice(0, 4).map(track => track.coverPreviewState), Array(4).fill("loading"), "started loads continue");

  for (let round = 0; round < 6; round++) {
    for (const call of loads.calls.slice()) call.resolve("/tmp/x.jpg");
    await settle();
  }
  assert.equal(await original, "/tmp/x.jpg");
  assert.equal(loads.calls.some(call => call.path === tracks[4].path), false);
  assert.equal(loads.calls.some(call => call.path === tracks[6].path), true);
});

test("an empty range cancels every queued preview", async () => {
  const loads = controlledLoads();
  const tracks = tracksFor(8);
  const h = coverStoreHarness({ tracks, invoke: loads.handler });
  tracks.forEach(track => void h.store.ensureTrackCoverPreview(track));
  await settle();
  h.store.cancelStaleCoverPreviewLoads({ start: 0, end: 0 });
  await settle();
  assert.deepEqual(tracks.slice(4).map(track => track.coverPreviewState), Array(4).fill("idle"));
});

test("requesting the full-quality cover cancels that track's queued preview", async () => {
  const loads = controlledLoads();
  const tracks = tracksFor(6);
  const h = coverStoreHarness({ tracks, invoke: loads.handler });
  tracks.forEach(track => void h.store.ensureTrackCoverPreview(track));
  await settle();
  void h.store.ensureTrackCover(tracks[5]);
  await settle();
  assert.equal(tracks[5].coverPreviewState, "idle");
  assert.equal(tracks[4].coverPreviewState, "loading");
});

test("a full-quality load installs once, shares concurrent requests, and keeps the file referenced", async () => {
  const track = coverTrack(1);
  const h = coverStoreHarness({ tracks: [track], invoke: async () => "/tmp/original-1.jpg" });
  const first = h.store.ensureTrackCover(track);
  const second = h.store.ensureTrackCover(track);
  assert.equal(first, second, "concurrent callers share the load");
  assert.equal(await first, "/tmp/original-1.jpg");
  assert.deepEqual(h.invokes, [["load_track_cover", { path: track.path }]]);
  assert.equal(track.coverPath, "/tmp/original-1.jpg");
  assert.equal(await h.store.ensureTrackCover(track), "/tmp/original-1.jpg");
  assert.equal(h.invokes.length, 1, "an extracted cover is not loaded again");
  assert.equal(h.store.retainActiveTempCoverPath("/tmp/original-1.jpg"), true, "the store owns the extracted file");
});

test("tracks without embedded artwork load nothing", async () => {
  const none = coverTrack(1, { hasArtwork: false, coverKey: "" });
  const replaced = coverTrack(2, { coverKey: "/tmp/new.jpg" });
  const h = coverStoreHarness({ tracks: [none, replaced] });
  assert.equal(await h.store.ensureTrackCover(none), null);
  assert.equal(await h.store.ensureTrackCover(replaced), null);
  assert.equal(await h.store.ensureTrackCoverPreview(none), null);
  assert.equal(await h.store.ensureTrackCoverPreview(replaced), null);
  assert.deepEqual(h.invokes, []);
});

test("a failed full-quality load reports null and logs the track", async () => {
  const track = coverTrack(1);
  const h = coverStoreHarness({ tracks: [track], invoke: async () => { throw new Error("native failure"); } });
  mock.method(console, "error", () => {});
  try {
    assert.equal(await h.store.ensureTrackCover(track), null);
    assert.equal(console.error.mock.calls[0].arguments[0], "Could not load artwork for track-1.mp3");
    assert.equal(track.coverPath, "");
    await h.store.ensureTrackCover(track);
    assert.equal(h.invokes.length, 2, "a failed load can be retried");
  } finally {
    mock.restoreAll();
  }
});

test("a late full-quality response for a replaced source revision is released and cannot clobber a newer load", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const track = coverTrack(1, { sourceRevision: "imported" });
    const loads = controlledLoads();
    const h = coverStoreHarness({ tracks: [track], invoke: loads.handler });
    const stale = h.store.ensureTrackCover(track);
    await settle();
    track.sourceRevision = "committed";
    h.store.forgetTrackCoverLoads(track.id);
    const newer = h.store.ensureTrackCover(track);
    await settle();
    assert.equal(loads.calls.length, 2);

    loads.calls[0].resolve("/tmp/stale.jpg");
    assert.equal(await stale, null);
    assert.equal(track.coverPath, "", "the stale file is not installed");
    assert.equal(h.store.ensureTrackCover(track), newer, "the stale load did not remove the newer load");
    await tick(100);
    assert.deepEqual(h.removedBatches(), [["/tmp/stale.jpg"]], "the unused stale file is deleted");

    loads.calls[1].resolve("/tmp/fresh.jpg");
    assert.equal(await newer, "/tmp/fresh.jpg");
    assert.equal(track.coverPath, "/tmp/fresh.jpg");
  } finally {
    mock.timers.reset();
  }
});

test("a full-quality response for a removed track is deleted instead of installed", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const track = coverTrack(1);
    const loads = controlledLoads();
    const h = coverStoreHarness({ tracks: [track], invoke: loads.handler });
    const pending = h.store.ensureTrackCover(track);
    await settle();
    h.session.tracksById.delete(track.id);
    loads.calls[0].resolve("/tmp/orphan.jpg");
    assert.equal(await pending, null);
    await tick(100);
    assert.deepEqual(h.removedBatches(), [["/tmp/orphan.jpg"]]);
  } finally {
    mock.timers.reset();
  }
});

test("a full-quality load invalidates the cell only when a preview had failed", async () => {
  const ok = coverTrack(1);
  const failedPreview = coverTrack(2, { coverPreviewState: "error" });
  const h = coverStoreHarness({ tracks: [ok, failedPreview], invoke: async (_command, { path }) => `/tmp/${path.split("/").pop()}.jpg` });
  await h.store.ensureTrackCover(ok);
  assert.deepEqual(h.invalidated, []);
  await h.store.ensureTrackCover(failedPreview);
  assert.deepEqual(h.invalidated, [[2, ["coverPath"]]]);
  assert.equal(h.counts.renders, 1);
});

test("preview loads record loaded, error, cancelled, and stale outcomes on the track", async () => {
  const loaded = coverTrack(1), empty = coverTrack(2), failing = coverTrack(3), removed = coverTrack(4), revised = coverTrack(5);
  const loads = controlledLoads();
  const h = coverStoreHarness({ tracks: [loaded, empty, failing, removed, revised], invoke: loads.handler });
  mock.method(console, "error", () => {});
  try {
    const results = [loaded, empty, failing, removed].map(track => h.store.ensureTrackCoverPreview(track));
    assert.equal(loaded.coverPreviewState, "loading");
    assert.deepEqual(h.invalidated.slice(0, 4), [1, 2, 3, 4].map(id => [id, ["coverPath"]]));
    await settle();
    h.session.tracksById.delete(removed.id);
    loads.calls[0].resolve("/tmp/thumb-1.jpg");
    loads.calls[1].resolve("");
    loads.calls[2].reject(new Error("decode failed"));
    loads.calls[3].resolve("/tmp/thumb-4.jpg");
    assert.deepEqual(await Promise.all(results), ["/tmp/thumb-1.jpg", null, null, null]);

    assert.equal(loaded.coverPreviewPath, "/tmp/thumb-1.jpg");
    assert.equal(loaded.coverPreviewState, "loaded");
    assert.equal(empty.coverPreviewState, "error");
    assert.equal(failing.coverPreviewState, "error");
    assert.equal(removed.coverPreviewPath, undefined, "a removed track is left alone");
    assert.equal(h.counts.renders, 3);
    assert.equal(await h.store.ensureTrackCoverPreview(loaded), "/tmp/thumb-1.jpg");
    assert.equal(await h.store.ensureTrackCoverPreview(empty), null, "a failed preview is not retried");
    assert.equal(loads.calls.length, 4);

    const pending = h.store.ensureTrackCoverPreview(revised);
    await settle();
    revised.sourceRevision = "committed";
    loads.calls[4].resolve("/tmp/thumb-5.jpg");
    assert.equal(await pending, null);
    assert.equal(revised.coverPreviewPath, undefined, "a preview of a replaced revision is dropped");
  } finally {
    mock.restoreAll();
  }
});

test("concurrent preview requests for one track share one load", async () => {
  const track = coverTrack(1);
  const h = coverStoreHarness({ tracks: [track], invoke: async () => "/tmp/thumb.jpg" });
  const first = h.store.ensureTrackCoverPreview(track);
  assert.equal(h.store.ensureTrackCoverPreview(track), first);
  await first;
  assert.equal(h.invokes.length, 1);
});

test("forgetting a track's loads cancels its queued preview and lets a new load start", async () => {
  const loads = controlledLoads();
  const tracks = tracksFor(6);
  const h = coverStoreHarness({ tracks, invoke: loads.handler });
  tracks.forEach(track => void h.store.ensureTrackCoverPreview(track));
  await settle();
  const queued = tracks[5];
  assert.equal(queued.coverPreviewState, "loading");
  h.store.forgetTrackCoverLoads(queued.id);
  await settle();
  assert.equal(queued.coverPreviewState, "idle");
  const before = h.invalidated.length;
  void h.store.ensureTrackCoverPreview(queued);
  assert.equal(queued.coverPreviewState, "loading", "the forgotten promise no longer deduplicates");
  assert.equal(h.invalidated.length, before + 1);
});

test("preserving originals loads each unextracted cover once, four at a time, and reports progress", async () => {
  const loads = controlledLoads();
  const embedded = tracksFor(9);
  const extracted = coverTrack(20, { coverPath: "/tmp/already.jpg" });
  const plain = coverTrack(21, { hasArtwork: false, coverKey: "" });
  const h = coverStoreHarness({ tracks: [...embedded, extracted, plain], invoke: loads.handler });
  const progress = [];
  const done = h.store.preserveOriginalCovers([...embedded, ...embedded, extracted, plain], { onProgress: (finished, total) => progress.push([finished, total]) });
  await settle();
  assert.equal(loads.calls.length, 4);
  for (let round = 0; round < 6; round++) {
    for (const call of loads.calls.slice()) call.resolve(`/tmp/original-${call.path.match(/\d+/)[0]}.jpg`);
    await settle();
  }
  await done;
  assert.equal(loads.calls.length, 9, "duplicates, extracted covers, and tracks without artwork load nothing");
  assert.equal(loads.peak(), 4);
  assert.deepEqual(progress[0], [0, 9]);
  assert.deepEqual(progress.at(-1), [9, 9]);
  assert.equal(progress.length, 10);
  for (const track of embedded) assert.equal(track.coverPath, `/tmp/original-${track.id}.jpg`);
  await h.store.preserveOriginalCovers([extracted, plain]);
  assert.equal(loads.calls.length, 9);
});

test("preserving originals fails without a partial result when any cover cannot load", async () => {
  const tracks = tracksFor(3);
  const h = coverStoreHarness({ tracks, invoke: async (_command, { path }) => (path.endsWith("track-2.mp3") ? "" : `/tmp/${path.split("/").pop()}.jpg`) });
  await assert.rejects(
    h.store.preserveOriginalCovers(tracks),
    { message: "The original cover art could not be loaded, so it was left unchanged." },
  );
});

test("restoring saved covers loads them with full-quality priority and keeps them active", async () => {
  const tracks = tracksFor(7);
  const loads = controlledLoads();
  const h = coverStoreHarness({ tracks, invoke: loads.handler });
  const loading = h.store.loadSavedCoverPaths(tracks);
  await settle();
  assert.equal(loads.calls.length, 4);
  assert.deepEqual(loads.calls.map(call => call.command), Array(4).fill("load_track_cover"));
  for (let round = 0; round < 4; round++) {
    for (const call of loads.calls.slice()) call.resolve(`/tmp/saved-${call.path.match(/\d+/)[0]}.jpg`);
    await settle();
  }
  const { paths, activePaths } = await loading;
  assert.equal(loads.peak(), 4);
  assert.deepEqual([...paths], tracks.map(track => [track.id, `/tmp/saved-${track.id}.jpg`]));
  assert.deepEqual([...activePaths].sort(), tracks.map(track => `/tmp/saved-${track.id}.jpg`).sort());
  assert.equal(h.store.retainActiveTempCoverPath(activePaths[0]), true, "the restored files are owned");
});

test("a failed saved-cover restore releases the files it already loaded and reports the track", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const tracks = tracksFor(3);
    const h = coverStoreHarness({ tracks, invoke: async (command, { path }) => {
      if (command === "remove_temp_cover_images") return;
      return path.endsWith("track-3.mp3") ? "" : `/tmp/${path.split("/").pop()}.jpg`;
    } });
    await assert.rejects(h.store.loadSavedCoverPaths(tracks), { message: "The saved cover art for track-3.mp3 could not be loaded." });
    await tick(100);
    assert.deepEqual(h.removedBatches().flat().sort(), ["/tmp/track-1.mp3.jpg", "/tmp/track-2.mp3.jpg"]);
  } finally {
    mock.timers.reset();
  }
});
