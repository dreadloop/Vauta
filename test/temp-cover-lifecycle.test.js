import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { coverPathsInAction, trimHistory } from "../track-state.js";
import { coverStoreHarness, coverTrack, settle } from "./helpers/cover-store.js";
import { plain, runMainSlices } from "./helpers/main-slices.js";


function coverAction(id, path) {
  return { type: "patch", changes: [{ id, before: { coverPath: "" }, after: { coverPath: path, coverKey: path } }] };
}

function historyHarness({ undo = [], redo = [] } = {}) {
  const queued = [];
  const context = {
    state: { undo, redo }, trimHistory, coverPathsInAction,
    queueTempCoverCleanup: paths => queued.push([...paths].sort()),
    updateHistoryControls() {},
  };
  runMainSlices(context, ["function record(action)", "function applyAction("]);
  return { context, queued };
}

test("history changes queue the covers they release for cleanup", () => {
  const dropped = coverAction(1, "/tmp/redo.jpg");
  const { context, queued } = historyHarness({ undo: [coverAction(2, "/tmp/undo.jpg")], redo: [dropped] });

  context.record(coverAction(3, "/tmp/new.jpg"));
  assert.deepEqual(queued, [["/tmp/redo.jpg"]], "a new edit discards the Redo steps and their covers");
  assert.equal(context.state.redo.length, 0);

  queued.length = 0;
  context.state.undo = Array.from({ length: 50 }, (_, index) => coverAction(index, `/tmp/old-${index}.jpg`));
  context.record(coverAction(99, "/tmp/newest.jpg"));
  assert.deepEqual(queued, [["/tmp/old-0.jpg"]], "the oldest step expires past the history limit");
  assert.equal(context.state.undo.length, 50);

  queued.length = 0;
  context.state.undo = Array.from({ length: 51 }, (_, index) => coverAction(index, `/tmp/budget-${index}.jpg`));
  context.enforceHistoryBudget();
  assert.deepEqual(queued, [["/tmp/budget-0.jpg"]]);

  queued.length = 0;
  context.state.redo = [coverAction(7, "/tmp/redo-7.jpg")];
  context.clearHistory();
  assert.equal(queued.length, 1);
  assert.equal(queued[0].length, 51, "Clear history queues every cover in both stacks");
  assert.ok(queued[0].includes("/tmp/redo-7.jpg"));
  assert.deepEqual(plain([context.state.undo, context.state.redo]), [[], []]);
});

test("copying cover art retains the file while the native copy runs and releases it afterwards", async () => {
  const run = async ({ coverPath = "/tmp/cover.jpg", ensure = async () => "/tmp/loaded.jpg", failure = null } = {}) => {
    const log = [];
    const context = {
      ensureTrackCover: async () => { log.push("ensure"); return ensure(); },
      retainActiveTempCoverPath: path => { log.push(`retain:${path}`); return true; },
      releaseActiveTempCoverPath: path => log.push(`release:${path}`),
      invoke: async (command, args) => { log.push(`invoke:${command}:${args.path}`); if (failure) throw failure; },
      status: text => log.push(`status:${text}`), statusError: (text, error) => log.push(`error:${text}:${error.message}`),
      console: { error() {} },
    };
    runMainSlices(context, ["async function copyCoverToSystemClipboard(", "function selectedCellBounds()"]);
    await context.copyCoverToSystemClipboard({ coverPath });
    return log;
  };
  assert.deepEqual(await run(), ["retain:/tmp/cover.jpg", "invoke:copy_cover_art_to_clipboard:/tmp/cover.jpg", "status:Copied cover art.", "release:/tmp/cover.jpg"]);
  assert.deepEqual((await run({ coverPath: "" })).slice(0, 3), ["ensure", "retain:/tmp/loaded.jpg", "invoke:copy_cover_art_to_clipboard:/tmp/loaded.jpg"]);
  assert.deepEqual(await run({ failure: new Error("busy") }), ["retain:/tmp/cover.jpg", "invoke:copy_cover_art_to_clipboard:/tmp/cover.jpg", "error:Could not copy cover art.:busy", "release:/tmp/cover.jpg"]);
  assert.deepEqual(await run({ coverPath: "", ensure: async () => "" }), ["ensure", "status:This cover art could not be loaded.", "release:null"]);
});

// Mock timers make the 100 ms cleanup delay explicit. Only setTimeout is
// mocked, so settle() still advances with the real event loop.
async function withCleanupTimers(run) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await run(async () => { mock.timers.tick(100); await settle(); });
  } finally {
    mock.timers.reset();
  }
}

const removeOk = async () => {};
const paths = count => Array.from({ length: count }, (_, i) => `/tmp/cover-${i}.jpg`);

test("cleanup waits for the delay, then deletes an owned unreferenced file once", async () => {
  await withCleanupTimers(async flush => {
    const h = coverStoreHarness({ invoke: removeOk });
    h.store.registerActiveTempCoverPath("/tmp/a.jpg");
    h.store.releaseActiveTempCoverPath("/tmp/a.jpg");
    h.store.queueTempCoverCleanup(["/tmp/a.jpg", "/tmp/a.jpg"]);
    mock.timers.tick(99);
    await settle();
    assert.deepEqual(h.invokes, [], "cleanup is debounced");
    await flush();
    assert.deepEqual(h.invokes, [["remove_temp_cover_images", { paths: ["/tmp/a.jpg"] }]]);
    h.store.queueTempCoverCleanup(["/tmp/a.jpg"]);
    await flush();
    assert.equal(h.invokes.length, 1, "a deleted file is no longer owned");
    assert.equal(h.store.retainActiveTempCoverPath("/tmp/a.jpg"), false);
  });
});

test("cleanup never deletes a path the store does not own", async () => {
  await withCleanupTimers(async flush => {
    const h = coverStoreHarness({ invoke: removeOk });
    h.store.queueTempCoverCleanup(["/music/user-file.jpg"]);
    h.store.releaseActiveTempCoverPath("/music/user-file.jpg");
    await flush();
    assert.deepEqual(h.invokes, []);
  });
});

test("cleanup skips a file used by a live track, an undo or redo action, or an active operation", async () => {
  await withCleanupTimers(async flush => {
    const live = coverTrack(1, { coverPath: "/tmp/live.jpg", coverKey: "/tmp/live.jpg" });
    const h = coverStoreHarness({
      tracks: [live],
      undo: [{ type: "patch", changes: [{ id: 1, before: { coverPath: "/tmp/undo.jpg" }, after: {} }] }],
      redo: [{ type: "patch", changes: [{ id: 1, before: {}, after: { coverKey: "/tmp/redo.jpg" } }] }],
      invoke: removeOk,
    });
    const candidates = ["/tmp/live.jpg", "/tmp/undo.jpg", "/tmp/redo.jpg", "/tmp/active.jpg", "/tmp/free.jpg"];
    candidates.forEach(path => h.store.registerActiveTempCoverPath(path));
    candidates.filter(path => path !== "/tmp/active.jpg").forEach(path => h.store.releaseActiveTempCoverPath(path, false));
    h.store.queueTempCoverCleanup(candidates);
    await flush();
    assert.deepEqual(h.removedBatches(), [["/tmp/free.jpg"]]);

    h.session.tracks = [];
    h.session.undo = [];
    h.session.redo = [];
    h.store.queueTempCoverCleanup(["/tmp/live.jpg", "/tmp/undo.jpg", "/tmp/redo.jpg", "/tmp/active.jpg"]);
    await flush();
    assert.deepEqual(h.removedBatches().at(-1)?.sort(), ["/tmp/live.jpg", "/tmp/redo.jpg", "/tmp/undo.jpg"],
      "released history and tracks free their files; the active operation still holds its file");
    h.store.releaseActiveTempCoverPath("/tmp/active.jpg");
    await flush();
    assert.deepEqual(h.removedBatches().at(-1), ["/tmp/active.jpg"]);
  });
});

test("a file stays active until every retain is released, and release only queues cleanup when asked", async () => {
  await withCleanupTimers(async flush => {
    const h = coverStoreHarness({ invoke: removeOk });
    h.store.registerActiveTempCoverPath("/tmp/a.jpg");
    assert.equal(h.store.retainActiveTempCoverPath("/tmp/a.jpg"), true);
    assert.equal(h.store.retainActiveTempCoverPath("/tmp/unowned.jpg"), false);
    h.store.releaseActiveTempCoverPath("/tmp/a.jpg");
    await flush();
    assert.deepEqual(h.invokes, [], "one holder remains");
    h.store.releaseActiveTempCoverPath("/tmp/a.jpg", false);
    await flush();
    assert.deepEqual(h.invokes, [], "an installed file is not queued by its release");
    h.store.releaseActiveTempCoverPath("/tmp/a.jpg");
    h.store.queueTempCoverCleanup(["/tmp/a.jpg"]);
    await flush();
    assert.deepEqual(h.invokes, [["remove_temp_cover_images", { paths: ["/tmp/a.jpg"] }]]);
  });
});

test("registering ignores values that are not a file path", () => {
  const h = coverStoreHarness();
  assert.equal(h.store.registerActiveTempCoverPath(""), "");
  assert.equal(h.store.registerActiveTempCoverPath(null), null);
  assert.equal(h.store.retainActiveTempCoverPath(""), false);
  assert.equal(h.store.retainActiveTempCoverPath(null), false);
});

test("temporary cover cleanup sends bounded batches and drains the pending paths", async () => {
  await withCleanupTimers(async flush => {
    const files = paths(1025);
    const h = coverStoreHarness({ invoke: removeOk });
    files.forEach(path => h.store.registerActiveTempCoverPath(path));
    files.forEach(path => h.store.releaseActiveTempCoverPath(path, false));
    h.store.retainActiveTempCoverPath(files[700]);
    h.store.queueTempCoverCleanup(files);
    for (let round = 0; round < 3; round++) await flush();

    const batches = h.removedBatches();
    assert.deepEqual(batches.map(batch => batch.length), [512, 511, 1]);
    assert.equal(new Set(batches.flat()).size, 1024);
    assert.equal(batches.flat().includes(files[700]), false);
    h.store.releaseActiveTempCoverPath(files[700]);
    await flush();
    assert.deepEqual(h.removedBatches().at(-1), [files[700]]);
    assert.equal(h.store.retainActiveTempCoverPath(files[0]), false, "every deleted file is released");
  });
});

test("history actions wait while their cover is being deleted", async () => {
  await withCleanupTimers(async flush => {
    let finish;
    const h = coverStoreHarness({ invoke: () => new Promise(resolve => { finish = resolve; }) });
    const action = { type: "patch", changes: [{ id: 1, before: { coverPath: "/tmp/a.jpg" }, after: {} }] };
    const other = { type: "patch", changes: [{ id: 2, before: { coverPath: "/tmp/b.jpg" }, after: {} }] };
    h.store.registerActiveTempCoverPath("/tmp/a.jpg");
    h.store.releaseActiveTempCoverPath("/tmp/a.jpg");
    assert.equal(h.store.historyActionTouchesDeletingCover(action), false, "nothing is deleting yet");
    await flush();
    assert.equal(h.store.historyActionTouchesDeletingCover(action), true);
    assert.equal(h.store.historyActionTouchesDeletingCover(other), false);
    assert.ok(!h.store.historyActionTouchesDeletingCover(undefined));
    finish();
    await settle();
    assert.equal(h.store.historyActionTouchesDeletingCover(action), false);
  });
});

// Failed files are candidates again the next time any cleanup runs. A path
// held by an active operation triggers a run without being deleted itself.
function retryTrigger(h, flush) {
  h.store.registerActiveTempCoverPath("/tmp/trigger.jpg");
  return async () => {
    h.store.queueTempCoverCleanup(["/tmp/trigger.jpg"]);
    await flush();
  };
}

test("failed deletions retry up to three attempts, then give up with one notice", async () => {
  await withCleanupTimers(async flush => {
    const h = coverStoreHarness({ invoke: async () => { throw new Error("busy"); } });
    const retry = retryTrigger(h, flush);
    mock.method(console, "error", () => {});
    try {
      h.store.registerActiveTempCoverPath("/tmp/a.jpg");
      h.store.registerActiveTempCoverPath("/tmp/b.jpg");
      h.store.releaseActiveTempCoverPath("/tmp/a.jpg");
      h.store.releaseActiveTempCoverPath("/tmp/b.jpg");
      await flush();
      await retry();
      assert.equal(h.statuses.length, 0, "two failures are still retried");
      await retry();
      assert.equal(h.removedBatches().length, 3);
      assert.deepEqual(h.removedBatches().at(-1)?.sort(), ["/tmp/a.jpg", "/tmp/b.jpg"]);
      assert.deepEqual(h.statuses, ["Some temporary cover art could not be removed. Vauta will retry cleanup on a later launch."]);
      await retry();
      assert.equal(h.removedBatches().length, 3, "abandoned files are not retried again");

      h.store.registerActiveTempCoverPath("/tmp/c.jpg");
      h.store.releaseActiveTempCoverPath("/tmp/c.jpg");
      await flush();
      await retry();
      await retry();
      assert.equal(h.removedBatches().length, 6);
      assert.equal(h.statuses.length, 1, "the notice appears once per session");
      assert.equal(console.error.mock.calls[0].arguments[0], "Could not remove temporary cover art");
    } finally {
      mock.restoreAll();
    }
  });
});

test("the retry list keeps at most 256 failed files", async () => {
  await withCleanupTimers(async flush => {
    const files = paths(300);
    const h = coverStoreHarness({ invoke: async () => { throw new Error("busy"); } });
    const retry = retryTrigger(h, flush);
    mock.method(console, "error", () => {});
    try {
      files.forEach(path => h.store.registerActiveTempCoverPath(path));
      files.forEach(path => h.store.releaseActiveTempCoverPath(path, false));
      h.store.queueTempCoverCleanup(files);
      await flush();
      assert.equal(h.statuses.length, 1, "files that do not fit in the retry list are abandoned with a notice");
      await retry();
      assert.equal(h.removedBatches()[0].length, 300);
      assert.equal(h.removedBatches()[1].length, 256, "the 44 files that did not fit are dropped");
    } finally {
      mock.restoreAll();
    }
  });
});

test("a file referenced again before the delayed cleanup runs is kept", async () => {
  await withCleanupTimers(async flush => {
    const h = coverStoreHarness({ invoke: removeOk });
    h.store.registerActiveTempCoverPath("/tmp/a.jpg");
    h.store.releaseActiveTempCoverPath("/tmp/a.jpg");
    h.session.tracks.push(coverTrack(1, { coverPath: "/tmp/a.jpg", coverKey: "/tmp/a.jpg" }));
    await flush();
    assert.deepEqual(h.invokes, []);
  });
});
