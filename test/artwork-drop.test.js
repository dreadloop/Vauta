import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createArtworkDropPreview } from "../artwork-drop.js";
import { DROP_FLAGS, deferred, dropHarness, dropTrack, settle, within } from "./helpers/artwork-drop.js";
import { sourceSection } from "./helpers/source-section.js";
import { runMainSlices } from "./helpers/main-slices.js";

function harness() {
  const cells = [0, 1].map(() => {
    const classes = new Set(["cell", "selected", "dirty"]);
    return { classes, classList: { add: name => classes.add(name), remove: name => classes.delete(name) } };
  });
  let hit = cells[0], blocked = false, conversions = 0;
  const callbacks = new Set();
  const preview = createArtworkDropPreview({
    schedule: callback => { callbacks.add(callback); return callback; },
    cancel: callback => callbacks.delete(callback),
    blocked: () => blocked,
    targetAtPoint: point => point && hit,
    resolvePosition: position => { conversions++; if (position?.unknown) throw new Error("Unknown zoom"); return position; },
  });
  return { preview, cells, callbacks,
    hit: value => { hit = value; }, block: value => { blocked = value; },
    conversions: () => conversions,
    flush() { for (const callback of [...callbacks]) { callbacks.delete(callback); callback(); } },
    highlighted: () => cells.filter(cell => cell.classes.has("artwork-drop-target")),
  };
}

test("native hover retains image classification when over events omit paths and coalesces work", () => {
  const h = harness();
  h.preview.nativeHover({ type: "enter", paths: ["/tmp/audio.mp3", "/tmp/ART.BMP"], position: {x: 1, y: 2} });
  for (let i = 0; i < 100; i++) h.preview.nativeHover({type: "over", position: {x: i, y: 2}});
  assert.equal(h.callbacks.size, 1);
  h.flush(); assert.deepEqual(h.highlighted(), [h.cells[0]]);
  h.hit(h.cells[1]); h.preview.nativeHover({type: "over", position: {x: 2, y: 2}}); h.flush();
  assert.deepEqual(h.highlighted(), [h.cells[1]]);
  for (const cell of h.cells) assert.deepEqual([...cell.classes].filter(name => name !== "artwork-drop-target"), ["cell", "selected", "dirty"]);
  h.preview.end(); assert.deepEqual(h.highlighted(), []); assert.equal(h.callbacks.size, 0);
});

test("audio, unsupported files, and hover without entry never highlight", () => {
  const h = harness();
  for (const paths of [[], ["/tmp/a.mp3"], ["/tmp/a.gif"], ["/tmp/a.png.txt"]]) {
    h.preview.nativeHover({type: "enter", paths, position: {x: 1, y: 2}}); h.flush();
    assert.deepEqual(h.highlighted(), []);
    h.preview.end();
  }
  h.preview.nativeHover({type: "over", position: {x: 1, y: 2}}); h.flush();
  assert.deepEqual(h.highlighted(), []);
});

test("macOS protected hover uses the native hint and never converts DOM coordinates", () => {
  const h = harness();
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true}); h.flush();
  assert.deepEqual(h.highlighted(), [h.cells[0]]); assert.equal(h.conversions(), 0);
  h.preview.nativeHint({sessionId: 1, phase: "leave", hasImageFile: false});
  assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true}); h.flush();
  assert.deepEqual(h.highlighted(), []);
});

test("macOS hint can arrive before DOM hover and stale sessions cannot redirect or clear it", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true}); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.equal(h.highlighted().length, 1);
  for (const phase of ["enter", "leave", "drop"]) h.preview.nativeHint({sessionId: 1, phase, hasImageFile: false});
  h.flush(); assert.equal(h.highlighted().length, 1);
  h.preview.end();
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 3, phase: "enter", hasImageFile: false}); h.flush();
  assert.deepEqual(h.highlighted(), []);
});

test("cancellation cancels pending painting and suppresses the same drag until exit", () => {
  const h = harness();
  h.preview.domHover({x: 1, y: 2});
  const stale = [...h.callbacks][0];
  h.preview.cancelDrag();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); stale(); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 1, phase: "leave", hasImageFile: false});
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.equal(h.highlighted().length, 1);
});

test("render refresh repairs stripped classes and re-hit-tests replacement mounted cells", () => {
  const h = harness();
  h.preview.nativeHover({type: "enter", paths: ["/tmp/a.png"], position: {x: 1, y: 2}}); h.flush();
  h.cells[0].classes.delete("artwork-drop-target"); h.preview.refresh();
  assert.deepEqual(h.highlighted(), [h.cells[0]]);
  h.hit(h.cells[1]); h.preview.refresh(); assert.deepEqual(h.highlighted(), [h.cells[1]]);
  h.hit(null); h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
});

test("blocked editing and geometry invalidation clear the target until fresh hover", () => {
  const h = harness();
  const over = () => h.preview.nativeHover({type: "over", position: {x: 1, y: 2}});
  h.preview.nativeHover({type: "enter", paths: ["/tmp/a.webp"], position: {x: 1, y: 2}}); h.flush();
  h.block(true); h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
  h.block(false); h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
  over(); h.flush(); assert.equal(h.highlighted().length, 1);
  h.preview.invalidatePosition(); assert.deepEqual(h.highlighted(), []);
  h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
  over(); h.flush(); assert.equal(h.highlighted().length, 1);
  h.preview.nativeHover({type: "over", position: {unknown: true}}); h.flush();
  assert.deepEqual(h.highlighted(), []);
});

test("malformed metadata cannot enable or cancel a live preview", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush();
  for (const hint of [null, {}, {sessionId: -1, phase: "enter", hasImageFile: true},
    {sessionId: 2, phase: "other", hasImageFile: true}, {sessionId: 2, phase: "enter", hasImageFile: "true"}]) h.preview.nativeHint(hint);
  h.flush(); assert.equal(h.highlighted().length, 1);
});

test("cancelling a known native session permits a fresh drag after its leave hint", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush();
  h.preview.cancelDrag(); h.preview.domHover({x: 1, y: 2}); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 1, phase: "leave", hasImageFile: false});
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.equal(h.highlighted().length, 1);
  h.preview.end(); h.preview.cancelDrag();
  h.preview.nativeHint({sessionId: 3, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.equal(h.highlighted().length, 1);
});

test("a new native session discards a lost non-image session's coordinates", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: false});
  h.preview.domHover({x: 1, y: 2}); h.flush();
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true}); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.hit(h.cells[1]); h.preview.domHover({x: 3, y: 4}); h.flush();
  assert.deepEqual(h.highlighted(), [h.cells[1]]);
});

test("a new native session recovers after a cancelled drag loses its leave hint", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush(); h.preview.cancelDrag();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 3, y: 4}); h.flush();
  assert.deepEqual(h.highlighted(), [h.cells[0]]);
});

test("scroll refreshes coalesce with hover and blocked hover schedules no painting", () => {
  const h = harness();
  h.preview.nativeHover({type: "enter", paths: ["/tmp/a.png"], position: {x: 1, y: 2}});
  for (let i = 0; i < 100; i++) h.preview.scheduleRefresh();
  assert.equal(h.callbacks.size, 1);
  h.hit(h.cells[1]); h.flush(); assert.deepEqual(h.highlighted(), [h.cells[1]]);
  h.block(true);
  h.preview.domHover({x: 1, y: 2}); h.preview.scheduleRefresh();
  assert.equal(h.callbacks.size, 0); assert.deepEqual(h.highlighted(), []);
  h.block(false); h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
});


// The tests below install the real routing module with fakes, as main.js does.

const IMAGE_ARGS = path => ["save_temp_image_from_path", { path }];
const NO_DROP_PATHS = "Drop between 1 and 50,000 local files or folders.";

// Each macOS drop gets its own native snapshot, which the test resolves when it chooses.
function macSnapshots(h) {
  const calls = [];
  h.env.commands.set("read_macos_drop_paths", args => {
    const snapshot = deferred();
    calls.push({ fileNames: args.fileNames, ...snapshot });
    return snapshot.promise;
  });
  return calls;
}
function normalizeTo(h, path = "/tmp/normalized.jpg") { h.env.commands.set("save_temp_image_from_path", () => path); }
const nativeDrop = (h, paths, position = { x: 10, y: 20 }) => h.native({ type: "drop", paths, position });

test("native artwork drops use platform-scaled view coordinates on Windows and GTK", async () => {
  for (const [platform, ratio, zoom, x, y] of [
    ["Linux x86_64", 2, 100, 10, 20], ["Linux x86_64", 2, 150, 15, 30], ["Win32", 2, 100, 20, 40], ["Win32", 3, 150, 30, 60], ["Win32", 1.5, 100, 15, 30],
  ]) {
    const h = dropHarness({ platform, devicePixelRatio: ratio, dataset: { zoomPercent: String(zoom), zoomRevision: "0" }, tracks: [dropTrack(1)] });
    h.env.hit = h.cells[0];
    normalizeTo(h, "/tmp/cover.jpg");
    await within(nativeDrop(h, ["/tmp/art.BMP"], { x, y }));
    assert.deepEqual(h.hits, [[10, 20]], platform);
    assert.deepEqual(h.log.invokes, [IMAGE_ARGS("/tmp/art.BMP")], platform);
    assert.deepEqual(h.log.updates, [[[1, { coverPath: "/tmp/cover.jpg", coverChanged: true, dirty: true }]]], platform);
    assert.deepEqual(h.log.imports, [], platform);
    assert.deepEqual(h.log.statuses, [], platform);
  }
});

test("macOS DOM drop snapshots the browser target when hover is absent and never imports an image", async () => {
  for (const percent of [80, 100, 150]) {
    const h = dropHarness({ dataset: { zoomPercent: String(percent), zoomRevision: "0" }, tracks: [dropTrack(10), dropTrack(20)] });
    normalizeTo(h);
    const snapshots = macSnapshots(h);
    const drop = target => { const dropped = h.macDrop({ target }); return within(dropped.results[0]); };

    const pending = drop(h.cells[0]);
    h.session.tracks.reverse();
    snapshots[0].resolve(["/tmp/cover.png"]);
    await pending;
    assert.deepEqual(snapshots[0].fileNames, ["cover.png"]);
    assert.deepEqual(h.log.updates.map(([[id]]) => id), [10], "Native path lookup and sorting cannot redirect the browser's release target");
    assert.deepEqual(h.log.imports, []);
    assert.deepEqual(h.hits, [], "Browser drop targets bypass native coordinate hit testing");

    const outside = drop(h.fakeCell(0, "title"));
    snapshots[1].resolve(["/tmp/cover.png"]);
    await outside;
    assert.deepEqual(h.log.imports, [], "An image dropped outside art must never enter audio import");
    assert.deepEqual(h.log.statuses, ["Drop the image onto an artwork cell."]);

    const mixed = drop(null);
    snapshots[2].resolve(["/tmp/cover.png", "/tmp/track.mp3"]);
    await mixed;
    assert.deepEqual(h.log.imports, [["/tmp/track.mp3"]], "Mixed imports exclude images");
    assert.equal(h.log.updates.length, 1);

    h.flags.saveWaiting = true;
    const blocked = drop(null);
    assert.equal(snapshots.length, 4, "Blocked drops still consume their native snapshot");
    snapshots[3].resolve(["/tmp/cover.png"]);
    await blocked;
    assert.deepEqual(h.log.imports, [["/tmp/track.mp3"]]);
    assert.equal(h.log.updates.length, 1, "A blocked drop cannot edit artwork");

    h.flags.saveWaiting = false;
    h.env.pending = () => null;
    h.macDrop({ target: null });
    assert.equal(snapshots.length, 5, "Full edit queues still consume native snapshots");
    snapshots[4].reject(new Error("snapshot expired"));
    await settle();
    assert.equal(h.log.updates.length, 1);
    assert.deepEqual(h.log.imports, [["/tmp/track.mp3"]]);
  }
});

test("dropped audio goes to import and an image goes to the cell under it, never both", async () => {
  for (const platform of ["Linux x86_64", "MacIntel"]) {
    const h = dropHarness({ platform, tracks: [dropTrack(1)] });
    normalizeTo(h);
    const snapshots = platform === "MacIntel" ? macSnapshots(h) : null;
    const drop = async (paths, cell) => {
      h.env.hit = cell;
      if (!snapshots) return within(nativeDrop(h, paths));
      const dropped = h.macDrop({ target: cell });
      snapshots.at(-1).resolve(paths);
      return within(dropped.results[0]);
    };
    await drop(["/tmp/a.mp3", "/tmp/b.flac"], h.cells[0]);
    assert.deepEqual(h.log.imports, [["/tmp/a.mp3", "/tmp/b.flac"]], `${platform}: audio on an artwork cell imports`);
    assert.deepEqual(h.log.updates, []);

    await drop(["/tmp/a.mp3", "/tmp/cover.png"], h.cells[0]);
    assert.equal(h.log.updates.length, 1, `${platform}: an image on an artwork cell becomes its cover`);
    assert.equal(h.log.imports.length, 1, `${platform}: the audio beside it is not imported`);

    await drop(["/tmp/cover.png"], h.fakeCell(0, "title"));
    await drop(["/tmp/cover.png"], null);
    assert.deepEqual(h.log.statuses, ["Drop the image onto an artwork cell.", "Drop the image onto an artwork cell."], platform);
    assert.equal(h.log.updates.length, 1);
    assert.equal(h.log.imports.length, 1, `${platform}: an unresolved image never becomes an audio import`);

    await drop(["/tmp/cover.png", "/tmp/c.m4a"], null);
    assert.deepEqual(h.log.imports.at(-1), ["/tmp/c.m4a"], `${platform}: mixed drops outside art import only the audio`);
  }
});

test("an open cover preview takes a dropped image for its own track wherever it lands", async () => {
  for (const platform of ["Linux x86_64", "MacIntel"]) {
    const h = dropHarness({ platform, tracks: [dropTrack(1), dropTrack(2)] });
    normalizeTo(h);
    const snapshots = platform === "MacIntel" ? macSnapshots(h) : null;
    const drop = async (paths, cell) => {
      h.env.hit = cell;
      if (!snapshots) return within(nativeDrop(h, paths));
      const dropped = h.macDrop({ target: cell });
      snapshots.at(-1).resolve(paths);
      return within(dropped.results[0]);
    };
    h.env.previewTrackId = 2;
    await drop(["/tmp/track.mp3", "/tmp/cover.png"], h.cells[0]);
    assert.deepEqual(h.log.updates.map(([[id]]) => id), [2], `${platform}: the previewed track, not the cell under the pointer, gets the cover`);
    assert.deepEqual(h.log.imports, [], `${platform}: audio dropped on the preview is not imported`);

    await drop(["/tmp/track.mp3"], null);
    assert.deepEqual(h.log.imports, [], platform);
    assert.deepEqual(h.log.statuses, ["Drop an image to replace this cover art."], platform);
    assert.equal(h.log.updates.length, 1);

    h.env.previewTrackId = undefined;
    await drop(["/tmp/cover.png"], h.cells[0]);
    assert.deepEqual(h.log.updates.map(([[id]]) => id), [2, 1], `${platform}: with the preview closed, the cell under the pointer gets the cover`);
  }
});

test("a dropped image's temporary file is released as kept or discarded", async () => {
  const run = async mutate => {
    const h = dropHarness({ platform: "Linux x86_64", tracks: [dropTrack(1)] });
    h.env.hit = h.cells[0];
    normalizeTo(h, "/tmp/n.jpg");
    mutate(h);
    await within(nativeDrop(h, ["/tmp/cover.png"]));
    return h;
  };
  let h = await run(() => {});
  assert.deepEqual(h.log.registered, ["/tmp/n.jpg"]);
  assert.deepEqual(h.log.released, [["/tmp/n.jpg", false]], "an installed cover is kept");
  assert.deepEqual(h.log.preserved, [[1]]);
  assert.equal(h.log.renders, 1);

  h = await run(drop => { drop.env.updateResult = false; });
  assert.deepEqual(h.log.released, [["/tmp/n.jpg", true]], "a rejected update discards the file");

  h = await run(drop => { drop.env.commands.set("save_temp_image_from_path", () => { drop.session.tracksById.clear(); return "/tmp/n.jpg"; }); });
  assert.deepEqual(h.log.released, [["/tmp/n.jpg", true]], "a track removed during normalization discards the file");
  assert.deepEqual(h.log.updates, []);
  assert.equal(h.log.renders, 0);

  h = await run(drop => { drop.env.commands.set("save_temp_image_from_path", () => { throw new Error("unreadable"); }); });
  assert.deepEqual(h.log.registered, [], "a failed normalization registers nothing");
  assert.match(h.log.statuses[0], /Could not use the dropped files/);
});

test("artwork drops retain the release target through asynchronous normalization and reject blocked edits", async () => {
  const [first, second] = [dropTrack(10), dropTrack(20)];
  const h = dropHarness({ platform: "Linux x86_64", tracks: [first, second] });
  const image = deferred();
  h.env.commands.set("save_temp_image_from_path", () => image.promise);
  const event = type => h.native({ type, paths: ["/tmp/cover.png"], position: { x: 10, y: 20 } });
  await event("enter"); h.env.hit = h.cells[1]; await event("over"); await event("leave");
  h.flags.saveWaiting = true;
  await within(event("drop"));
  assert.deepEqual(h.log.invokes, [], "a blocked drop does not normalize the image");
  assert.equal(h.log.admitted, 0);
  h.flags.saveWaiting = false;
  const pending = event("drop");
  await settle();
  assert.equal(h.log.invokes.length, 1);
  h.session.tracks.reverse(); h.env.hit = h.cells[0];
  image.resolve("/tmp/normalized.jpg");
  await within(pending);
  assert.deepEqual(h.log.updates.map(([[id]]) => id), [second.id], "An async drop must retain the identity hit at release even after reorder");
});

test("native artwork hover converts coordinates and decorates without IPC or pending edits", async () => {
  for (const platform of ["Win32", "Linux x86_64"]) {
    const h = dropHarness({ platform, devicePixelRatio: 2 });
    h.env.hit = h.cells[0];
    const position = platform === "Win32" ? { x: 20, y: 40 } : { x: 10, y: 20 };
    await h.native({ type: "enter", paths: ["/tmp/a.png"], position });
    for (let i = 0; i < 100; i++) await h.native({ type: "over", position });
    assert.equal(h.scheduled.size, 1);
    h.flushPreview();
    assert.deepEqual(h.hits, [[10, 20]]);
    assert(h.cells[0].classes.has("artwork-drop-target"));
    await h.native({ type: "leave" });
    assert.equal(h.cells[0].classes.size, 0);
    assert.equal(h.scheduled.size, 0);
    assert.deepEqual(h.log.invokes, []);
    assert.equal(h.log.admitted, 0);
    assert.deepEqual(h.log.statuses, []);
  }
});

test("a macOS drop is admitted before native path lookup so Save and Quit await it", async () => {
  const h = dropHarness({ tracks: [dropTrack(42)] });
  normalizeTo(h);
  const snapshots = macSnapshots(h);
  const { results: [pending] } = h.macDrop({ target: h.cells[0] });
  assert.equal(h.log.admitted, 1);
  assert.deepEqual(h.log.updates, []);
  h.flags.saveWaiting = true;
  snapshots[0].resolve(["/tmp/cover.png"]);
  await within(pending);
  assert.deepEqual(h.log.updates.map(([[id]]) => id), [42], "Save waiting after admission must not discard the pending drop");
});

test("a native drop admitted before Save waits keeps going, but another blocker discards it", async () => {
  for (const [flag, installed] of [["saveWaiting", true], ["saving", false], ["recovery", false], ["reverting", false], ["renaming", false]]) {
    const h = dropHarness({ platform: "Linux x86_64", tracks: [dropTrack(1)] });
    h.env.hit = h.cells[0];
    normalizeTo(h);
    h.env.pending = operation => { h.flags[flag] = true; return operation(); };
    await within(nativeDrop(h, ["/tmp/cover.png"]));
    assert.equal(h.log.updates.length, installed ? 1 : 0, flag);
    assert.deepEqual(h.log.invokes.map(([command]) => command), installed ? ["save_temp_image_from_path"] : [], flag);
  }
});

test("a native artwork drop rejects a zoom transition before hit testing", async () => {
  const h = dropHarness({ platform: "Linux x86_64" });
  h.env.hit = h.cells[0];
  h.env.pending = operation => { h.document.documentElement.dataset.zoomRevision = "1"; return operation(); };
  await within(nativeDrop(h, ["/tmp/cover.png"]));
  assert.match(h.log.statuses[0], /Zoom changed during the drop/);
  assert.deepEqual(h.hits, []);
  assert.deepEqual(h.log.invokes, []);
  assert.deepEqual(h.log.updates, []);
});

test("a native artwork drop rejects a track list change before hit testing", async () => {
  const h = dropHarness({ platform: "Linux x86_64" });
  h.env.hit = h.cells[0];
  h.env.pending = operation => { h.env.structureVersion += 1; return operation(); };
  await within(nativeDrop(h, ["/tmp/cover.png", "/tmp/audio.mp3"]));
  assert.match(h.log.statuses[0], /The track list changed during the drop/);
  assert.deepEqual(h.hits, []);
  assert.deepEqual(h.log.invokes, []);
  assert.deepEqual(h.log.imports, []);
});

test("native artwork drops reject unknown zoom before hit testing or importing paths", async () => {
  for (const platform of ["Linux x86_64", "Win32"]) for (const dataset of [{}, { zoomPercent: "130" }, { zoomPercent: "115", zoomRevision: "0" }]) {
    const h = dropHarness({ platform, devicePixelRatio: 1.3, dataset });
    h.env.hit = h.cells[0];
    await within(nativeDrop(h, ["/tmp/art.png", "/tmp/audio.mp3"], { x: 130, y: 260 }));
    assert.match(h.log.statuses[0], /Zoom is not ready/);
    assert.deepEqual(h.hits, [], "Unknown zoom cannot target a row");
    assert.deepEqual(h.log.invokes, []);
    assert.deepEqual(h.log.imports, []);
    assert.deepEqual(h.log.updates, []);
  }
});

test("a macOS drop of 1 to 50,000 items reads native paths and anything else is refused", async () => {
  const names = count => Array.from({ length: count }, (_, i) => `file-${i}.mp3`);
  const h = dropHarness();
  const snapshots = macSnapshots(h);
  const preview = { ended: 0 };
  const originalEnd = h.preview.end;
  h.preview.end = () => { preview.ended += 1; return originalEnd(); };

  const zero = h.macDrop({ names: [] });
  assert.equal(zero.event.prevented, 1);
  await within(zero.results[0]);
  assert.deepEqual(h.log.statuses, [NO_DROP_PATHS]);
  assert.deepEqual(h.log.invokes, [], "An empty drop has no native snapshot to consume");
  assert.equal(h.log.admitted, 0);

  const missing = { preventDefault() {}, target: null };
  await within(h.dispatchDocument("drop", missing)[0]);
  assert.deepEqual(h.log.statuses, [NO_DROP_PATHS, NO_DROP_PATHS]);

  const tooMany = h.macDrop({ names: names(50_001) });
  await within(tooMany.results[0]);
  assert.deepEqual(h.log.invokes, [["read_macos_drop_paths", { fileNames: [] }]], "An oversized drop consumes its snapshot without names");
  assert.equal(h.log.statuses.length, 3);
  assert.equal(h.log.statuses[2], NO_DROP_PATHS);
  assert.equal(h.log.admitted, 0);
  assert.equal(h.log.imports.length, 0);

  const limit = h.macDrop({ names: names(50_000) });
  assert.equal(h.log.invokes.at(-1)[1].fileNames.length, 50_000);
  assert.equal(h.log.admitted, 1);
  snapshots.at(-1).resolve(["/tmp/a.mp3"]);
  await within(limit.results[0]);
  assert.deepEqual(h.log.imports, [["/tmp/a.mp3"]]);
  assert.equal(h.log.statuses.length, 3, "The limit itself is accepted");
  assert.equal(preview.ended, 4, "every drop ends the drag preview");
});

test("a blocked macOS drop that is out of bounds consumes the snapshot without a status", async () => {
  const h = dropHarness();
  h.flags.recovery = true;
  await within(h.macDrop({ names: Array.from({ length: 50_001 }, (_, i) => `f${i}.mp3`) }).results[0]);
  await within(h.macDrop({ names: [] }).results[0]);
  assert.deepEqual(h.log.invokes, [["read_macos_drop_paths", { fileNames: [] }]]);
  assert.deepEqual(h.log.statuses, []);
});

test("every editor blocker stops drops and drag highlighting", async () => {
  for (const flag of DROP_FLAGS) {
    const mac = dropHarness({ tracks: [dropTrack(1)] });
    normalizeTo(mac);
    const snapshots = macSnapshots(mac);
    mac.flags[flag] = true;
    const { results: [pending] } = mac.macDrop({ target: mac.cells[0], names: ["cover.png"] });
    assert.equal(snapshots.length, 1, `${flag}: the native snapshot is consumed`);
    assert.deepEqual(snapshots[0].fileNames, ["cover.png"], flag);
    snapshots[0].resolve(["/tmp/cover.png", "/tmp/a.mp3"]);
    await within(pending);
    assert.equal(mac.log.admitted, 0, flag);
    assert.deepEqual([mac.log.updates, mac.log.imports, mac.log.statuses], [[], [], []], flag);
    mac.dispatchDocument("dragover", { preventDefault() {}, clientX: 5, clientY: 6 });
    assert.equal(mac.bodyClasses.has("drop-active"), false, `${flag}: no drop highlight`);

    const native = dropHarness({ platform: "Linux x86_64", tracks: [dropTrack(1)] });
    native.env.hit = native.cells[0];
    normalizeTo(native);
    native.flags[flag] = true;
    await native.native({ type: "enter", paths: ["/tmp/cover.png"], position: { x: 10, y: 20 } });
    assert.equal(native.bodyClasses.has("drop-active"), false, `${flag}: no native highlight`);
    await within(nativeDrop(native, ["/tmp/cover.png", "/tmp/a.mp3"]));
    assert.equal(native.log.admitted, 0, flag);
    assert.deepEqual([native.log.invokes, native.log.updates, native.log.imports, native.log.statuses], [[], [], [], []], flag);
  }
});

test("main.js blocks drops while recovery, saving, Save waiting, reverting, or a filename rename is active", () => {
  const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
  const context = vm.createContext({});
  const names = ["startupRecoveryBlocked", "savingChanges", "saveWaiting", "revertingSelection", "filenameRenameInProgress"];
  vm.runInContext(`let ${names.join(" = false, ")} = false;\n${sourceSection(source, "function artworkDropBlocked(", "installArtworkDrop({")}`, context);
  const blockedWith = (name, options) => {
    for (const other of names) vm.runInContext(`${other} = ${other === name}`, context);
    return context.artworkDropBlocked(options);
  };
  assert.equal(blockedWith(null), false);
  for (const name of names) {
    assert.equal(blockedWith(name), true, name);
    assert.equal(blockedWith(name, { ignoreSaveWaiting: true }), name !== "saveWaiting", `${name} with an admitted drop`);
  }
});

test("main.js gives the drop preview and the drop handler the same blocker", () => {
  const names = ["startupRecoveryBlocked", "savingChanges", "saveWaiting", "revertingSelection", "filenameRenameInProgress"];
  let previewOptions;
  let dropOptions;
  const context = {
    ...Object.fromEntries(names.map(name => [name, false])),
    document: { querySelector: () => null }, navigator: {}, window: {}, grid: {}, state: {},
    scheduleUiCallback() {}, cancelUiCallback() {}, artworkDropTarget() {}, resolveArtworkDragCoordinates() {},
    getCurrentWindow() {}, invoke() {}, listenWithRetry() {}, status() {}, statusError() {}, addPaths() {}, runPendingEdit() {},
    trackStructureVersion: 0, registerActiveTempCoverPath() {}, releaseActiveTempCoverPath() {}, preserveOriginalCovers() {},
    updateTracks() {}, render() {}, coverPreviewDropTrackId() {}, artworkHoverTarget() {},
    createArtworkDropPreview: options => { previewOptions = options; return {}; },
    installArtworkDrop: options => { dropOptions = options; },
  };
  runMainSlices(context,
    ["const artworkDropPreview = createArtworkDropPreview(", "const contextMenu = $("],
    ["function artworkDropBlocked(", "let closePromptOpen = false;"]);
  for (const name of names) {
    for (const other of names) context[other] = other === name;
    assert.equal(previewOptions.blocked(), true, `preview: ${name}`);
    assert.equal(dropOptions.isBlocked(), true, `drop: ${name}`);
    assert.equal(dropOptions.isBlocked({ ignoreSaveWaiting: true }), name !== "saveWaiting", `drop that was already admitted: ${name}`);
  }
  for (const other of names) context[other] = false;
  assert.equal(previewOptions.blocked(), false);
  assert.equal(dropOptions.isBlocked(), false);
  assert.equal(dropOptions.previewDropTrackId, context.coverPreviewDropTrackId, "an open cover preview receives drops");
});

test("an open cover preview is the hover target, so only an image drag lights its card", () => {
  const card = { id: "card" };
  const cell = { id: "cell" };
  let previewTrack;
  let modalOpen = false;
  const context = {
    coverPreviewCard: card,
    coverPreviewDropTrackId: () => previewTrack,
    document: { querySelector: selector => (selector === ".modal:not(.hidden)" && modalOpen ? {} : null) },
    artworkDropTarget: () => cell,
  };
  runMainSlices(context, ["function artworkHoverTarget(", "function coverPreviewDropTrackId("]);
  assert.equal(context.artworkHoverTarget({ x: 1, y: 1 }), cell);
  modalOpen = true;
  assert.equal(context.artworkHoverTarget({ x: 1, y: 1 }), null, "another dialog hides the grid's drop targets");
  previewTrack = 7;
  assert.equal(context.artworkHoverTarget({ x: 1, y: 1 }), card);

  const h = harness();
  h.hit(card);
  card.classes = new Set();
  card.classList = { add: name => card.classes.add(name), remove: name => card.classes.delete(name) };
  h.preview.nativeHover({ type: "enter", paths: ["/tmp/track.mp3"], position: { x: 1, y: 1 } });
  h.flush();
  assert.equal(card.classes.has("artwork-drop-target"), false, "an audio drag leaves the preview unmarked");
  h.preview.nativeHover({ type: "enter", paths: ["/tmp/cover.png"], position: { x: 1, y: 1 } });
  h.flush();
  assert.equal(card.classes.has("artwork-drop-target"), true);
});

test("the drop highlight follows native drags and clears when they end or are blocked", async () => {
  const h = dropHarness({ platform: "Linux x86_64" });
  h.env.hit = h.cells[0];
  const position = { x: 10, y: 20 };
  await h.native({ type: "enter", paths: ["/tmp/a.mp3"], position });
  assert.equal(h.bodyClasses.has("drop-active"), true, "enter highlights the window");
  await h.native({ type: "over", position });
  assert.equal(h.bodyClasses.has("drop-active"), true);
  await h.native({ type: "leave" });
  assert.equal(h.bodyClasses.has("drop-active"), false);
  await h.native({ type: "over", position });
  h.flags.saveWaiting = true;
  await h.native({ type: "over", position });
  assert.equal(h.bodyClasses.has("drop-active"), false, "a blocked editor is not a drop target");
  await within(nativeDrop(h, ["/tmp/a.mp3"]));
  assert.equal(h.bodyClasses.has("drop-active"), false);
});

test("macOS drag events paint the preview from DOM coordinates and the native hint", async () => {
  const h = dropHarness();
  h.env.hit = h.cells[0];
  const hint = payload => h.listeners.get("artwork-drag-hint")({ payload });
  const over = (name, extra = {}) => {
    const event = { prevented: 0, preventDefault() { this.prevented += 1; }, clientX: 5, clientY: 6, ...extra };
    h.dispatchDocument(name, event);
    return event;
  };
  hint({ sessionId: 1, phase: "enter", hasImageFile: true });
  assert.equal(h.bodyClasses.has("drop-active"), false, "an enter hint alone does not highlight the window");
  assert.equal(over("dragenter").prevented, 1);
  assert.equal(over("dragover").prevented, 2, "the shared dragover handler also allows the drop");
  assert.equal(h.bodyClasses.has("drop-active"), true);
  h.flushPreview();
  assert.deepEqual(h.hits, [[5, 6]], "macOS uses browser coordinates without native conversion");
  assert(h.cells[0].classes.has("artwork-drop-target"));

  over("dragleave", { relatedTarget: {} });
  over("dragleave", { relatedTarget: null, clientX: 100, clientY: 100 });
  assert.equal(h.bodyClasses.has("drop-active"), true, "child transitions keep the drag alive");
  assert(h.cells[0].classes.has("artwork-drop-target"));
  for (const [clientX, clientY] of [[0, 100], [100, 0], [940, 100], [100, 680]]) {
    over("dragover"); h.flushPreview();
    assert(h.cells[0].classes.has("artwork-drop-target"));
    over("dragleave", { relatedTarget: null, clientX, clientY });
    assert.equal(h.bodyClasses.has("drop-active"), false, `leaving at ${clientX},${clientY} clears the highlight`);
    assert.equal(h.cells[0].classes.size, 0);
  }

  over("dragover"); h.flushPreview();
  hint({ sessionId: 1, phase: "leave", hasImageFile: false });
  assert.equal(h.bodyClasses.has("drop-active"), false, "a leave hint clears the highlight");
  over("dragover");
  hint({ sessionId: 2, phase: "enter", hasImageFile: true });
  assert.equal(h.bodyClasses.has("drop-active"), true, "an enter hint leaves the highlight alone");
  hint({}); hint({ sessionId: 2, phase: "bogus", hasImageFile: true });
  assert.equal(h.bodyClasses.has("drop-active"), true, "a malformed hint changes nothing");

  h.flushPreview();
  assert(h.cells[0].classes.has("artwork-drop-target"));
  const dropped = h.macDrop({ names: [] });
  assert.equal(dropped.event.prevented, 1);
  assert.equal(h.bodyClasses.has("drop-active"), false, "a drop clears the highlight");
  assert.equal(h.cells[0].classes.size, 0);
});

test("a drag-hint listener that cannot start is logged and the drop handlers still work", async t => {
  const errors = t.mock.method(console, "error", () => {});
  const h = dropHarness({ listenFails: true });
  await settle();
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(errors.mock.calls[0].arguments[0], "Artwork drag preview is unavailable");
  assert.equal(h.handlers(h.documentListeners, "drop").length, 1);
  await within(h.macDrop({ names: [] }).results[0]);
  assert.deepEqual(h.log.statuses, [NO_DROP_PATHS]);
});

test("macOS routes browser drag events and Windows or GTK route native ones", () => {
  const mac = dropHarness({ platform: "MacIntel" });
  assert.equal(mac.hasNativeHandler(), false, "macOS disables Tauri's native drag interception");
  assert.deepEqual([...mac.listeners.keys()], ["artwork-drag-hint"]);
  for (const name of ["dragenter", "dragover", "dragleave", "drop"]) assert(mac.documentListeners.has(name), name);

  for (const platform of ["Win32", "Linux x86_64"]) {
    const other = dropHarness({ platform });
    assert.equal(other.hasNativeHandler(), true, platform);
    assert.deepEqual([...other.listeners.keys()], [], "the native drag hint exists only on macOS");
    for (const name of ["dragenter", "dragleave"]) assert.equal(other.documentListeners.has(name), false, `${platform} ${name}`);
    const dropEvent = { prevented: 0, preventDefault() { this.prevented += 1; } };
    other.dispatchDocument("drop", dropEvent);
    assert.equal(dropEvent.prevented, 1, "the webview never navigates to a dropped file");
    assert.equal(other.log.admitted, 0);
    assert.deepEqual(other.log.invokes, []);
    const dragover = { prevented: 0, preventDefault() { this.prevented += 1; } };
    other.dispatchDocument("dragover", dragover);
    assert.equal(dragover.prevented, 1);
  }
});

test("scrolling, resizing, and drag cancellation keep the preview in step with the grid", () => {
  const h = dropHarness();
  h.env.hit = h.cells[0];
  let sessionId = 0;
  const hint = payload => h.listeners.get("artwork-drag-hint")({ payload });
  const hover = () => {
    hint({ sessionId: ++sessionId, phase: "enter", hasImageFile: true });
    h.dispatchDocument("dragover", { preventDefault() {}, clientX: 5, clientY: 6 });
    h.flushPreview();
  };
  hover();
  assert(h.cells[0].classes.has("artwork-drop-target"));
  const [scroll] = h.gridListeners.get("scroll");
  assert.equal(scroll.options.passive, true);
  h.env.hit = h.cells[1];
  for (let i = 0; i < 100; i++) scroll.handler();
  assert.equal(h.scheduled.size, 1, "scroll refreshes coalesce");
  h.flushPreview();
  assert.equal(h.cells[1].classes.has("artwork-drop-target"), true);
  assert.equal(h.cells[0].classes.has("artwork-drop-target"), false);

  h.dispatch(h.windowListeners, "resize", {});
  assert.equal(h.cells[1].classes.size, 0, "resizing invalidates the pointer");
  h.flushPreview();
  assert.equal(h.cells[1].classes.size, 0);

  for (const [name, cancel] of [
    ["blur", () => h.dispatch(h.windowListeners, "blur", {})],
    ["hidden page", () => { h.document.hidden = true; h.dispatchDocument("visibilitychange", {}); h.document.hidden = false; }],
    ["Escape", () => h.dispatchDocument("keydown", { key: "Escape" })],
  ]) {
    h.env.hit = h.cells[0];
    hover();
    assert.equal(h.bodyClasses.has("drop-active"), true, name);
    cancel();
    assert.equal(h.bodyClasses.has("drop-active"), false, name);
    assert.equal(h.cells[0].classes.size, 0, name);
    h.dispatchDocument("dragover", { preventDefault() {}, clientX: 5, clientY: 6 });
    h.flushPreview();
    assert.equal(h.cells[0].classes.size, 0, `${name} suppresses the same drag until its native exit`);
    hint({ sessionId, phase: "leave", hasImageFile: false });
  }

  h.env.hit = h.cells[0];
  hover();
  h.dispatchDocument("visibilitychange", {});
  h.dispatchDocument("keydown", { key: "a" });
  assert.equal(h.bodyClasses.has("drop-active"), true, "a visible page and other keys keep the drag");
  assert(h.cells[0].classes.has("artwork-drop-target"));
  assert.equal(h.documentListeners.get("keydown")[0].options, true, "Escape is handled before focused controls");
  h.dispatchDocument("dragend", {});
  assert.equal(h.bodyClasses.has("drop-active"), false);
  assert.equal(h.cells[0].classes.size, 0);
});
