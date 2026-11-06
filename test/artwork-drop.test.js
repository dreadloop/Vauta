import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createArtworkDropPreview } from "../artwork-drop.js";
import * as state from "../track-state.js";
import { artworkDropScale } from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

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

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
function functionSource(start, end) { return sourceSection(source, start, end); }

function track(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}

test("native artwork drops use platform-scaled view coordinates on Windows and GTK", async () => {
  for (const [platform, ratio, zoom, x, y] of [
    ["Linux x86_64", 2, 100, 10, 20], ["Linux x86_64", 2, 150, 15, 30], ["Win32", 2, 100, 20, 40], ["Win32", 3, 150, 30, 60], ["Win32", 1.5, 100, 15, 30],
  ]) {
    const item = track();
    let handler, normalized = null, imported = false;
    const context = { startupRecoveryBlocked: false, savingChanges: false, revertingSelection: false, filenameRenameInProgress: false,
      saveWaiting: false, trackStructureVersion: 0,
      state: { tracks: [item], tracksById: new Map([[item.id, item]]) },
      getCurrentWindow: () => ({ onDragDropEvent(callback) { handler = callback; } }),
      artworkDropScale, isSupportedZoomPercent:state.isSupportedZoomPercent, navigator: { platform }, window: { devicePixelRatio: ratio },
      document: { documentElement: {dataset: {zoomPercent: String(zoom), zoomRevision:"0"}}, querySelector: () => null, body: { classList: { toggle() {} } }, elementFromPoint: (actualX, actualY) => {
        assert.equal(actualX, 10, platform); assert.equal(actualY, 20, platform);
        return { closest: () => ({ dataset: { row: "0", key: "coverPath" } }) };
      } },
      runPendingEdit: operation => operation(), registerActiveTempCoverPath: path => path,
      invoke: async (command, args) => { assert.equal(command, "save_temp_image_from_path"); normalized = args.path; return "/tmp/cover.jpg"; },
      preserveOriginalCovers: async () => {}, updateTracks: () => true, render() {}, releaseActiveTempCoverPath() {},
      addPaths() { imported = true; }, status(message) { assert.fail(message); },
    };
    context.artworkDropPreview = { nativeHover() {}, end() {} };
    context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
    context.artworkImagePath = state.artworkImagePath;
    vm.runInContext(functionSource("function artworkDropBlocked()", "function handleMacosFileDrop("), context);
    handler = vm.runInContext("artworkDragListener", context);
    await handler({ payload: { type: "drop", paths: ["/tmp/art.BMP"], position: { x, y } } });
    assert.equal(normalized, "/tmp/art.BMP");
    assert.equal(imported, false);
  }
});

test("macOS DOM drop snapshots the browser target when hover is absent and never imports an image", async () => {
  for (const percent of [80, 100, 150]) {
    const intended = {...track(), id: 10}, neighbor = {...track(), id: 20};
    let finishPaths, installedId, imports = [], message;
    const context = {startupRecoveryBlocked: false, savingChanges: false, saveWaiting: false, revertingSelection: false, filenameRenameInProgress: false,
      state: {tracks: [intended, neighbor], tracksById: new Map([[10, intended], [20, neighbor]])},
      artworkDropScale() {assert.fail("Browser drop targets must bypass native zoom conversion");},
      navigator: {platform: "MacIntel"}, runPendingEdit: operation => operation(),
      document: {documentElement: {dataset: {zoomPercent: String(percent)}}, body: {classList: {toggle(name, enabled) {assert.equal(name, "drop-active"); assert.equal(enabled, false);}}},
        querySelector() {assert.fail("Drop must not depend on :hover");}, elementFromPoint() {assert.fail("Drop must not reinterpret native coordinates");}},
      invoke: (command, args) => {
        if (command === "read_macos_drop_paths") {assert.deepEqual([...args.fileNames], ["cover.png"]); return new Promise(resolve => {finishPaths = resolve;});}
        assert.equal(command, "save_temp_image_from_path"); return Promise.resolve("/tmp/normalized.jpg");
      }, registerActiveTempCoverPath: value => value,
      preserveOriginalCovers: async () => {}, updateTracks: updates => {installedId = updates[0].track.id; return true;},
      render() {}, releaseActiveTempCoverPath() {}, addPaths: paths => imports.push([...paths]), status: value => {message = value;}};
    context.artworkDropPreview = { nativeHover() {}, end() {} };
    context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
    context.artworkImagePath = state.artworkImagePath;
    vm.runInContext(functionSource("function artworkDropBlocked()", 'if (navigator.platform.startsWith("Mac")) {'), context);
    const event = cell => ({preventDefault() {}, target: {closest: () => cell}, dataTransfer: {files: [{name: "cover.png"}]}});
    const pending = context.handleMacosFileDrop(event({dataset: {row: "0", key: "coverPath"}}));
    context.state.tracks.reverse(); finishPaths(["/tmp/cover.png"]); await pending;
    assert.equal(installedId, 10, "Native path lookup and sorting cannot redirect the browser's release target");
    assert.deepEqual(imports, []);
    const outside = context.handleMacosFileDrop(event({dataset: {row: "0", key: "title"}}));
    finishPaths(["/tmp/cover.png"]); await outside;
    assert.deepEqual(imports, [], "An image dropped outside art must never enter audio import");
    assert.match(message, /artwork cell/);
    const mixed = context.handleMacosFileDrop(event(null));
    finishPaths(["/tmp/cover.png", "/tmp/track.mp3"]); await mixed;
    assert.deepEqual(imports, [["/tmp/track.mp3"]], "Mixed imports exclude images");
    context.saveWaiting = true; finishPaths = undefined;
    const blocked = context.handleMacosFileDrop(event(null));
    assert.equal(typeof finishPaths, "function", "Blocked drops still consume their native snapshot");
    finishPaths(["/tmp/cover.png"]); await blocked;
    assert.deepEqual(imports, [["/tmp/track.mp3"]]);
    assert.equal(installedId, 10, "A blocked drop cannot edit artwork");
    context.saveWaiting = false; context.runPendingEdit = () => null;
    finishPaths = undefined; context.handleMacosFileDrop(event(null));
    assert.equal(typeof finishPaths, "function", "Full edit queues still consume native snapshots");
    finishPaths(["/tmp/cover.png"]); await Promise.resolve();
    assert.equal(installedId, 10);
  }
});

test("artwork drops retain the release target through asynchronous normalization and reject blocked edits", async () => {
  const first = {...track(), id: 10}, second = {...track(), id: 20};
  const cells = [0, 1].map(row => ({dataset: {row: String(row), key: "coverPath"},
    classList: {add() {}, remove() {}}}));
  let hit = cells[0], installedId, resolveImage;
  const context = {startupRecoveryBlocked: false, savingChanges: false, saveWaiting: false, revertingSelection: false, filenameRenameInProgress: false,
    state: {tracks: [first, second], tracksById: new Map([[10, first], [20, second]])},
    navigator: {platform: "MacIntel"},
    document: {querySelector: () => null, body: {classList: {toggle() {}}}, elementFromPoint: () => hit ? {closest: () => hit} : null},
    registerActiveTempCoverPath: path => path,
    invoke: () => new Promise(resolve => {resolveImage = resolve;}),
    preserveOriginalCovers: async () => {}, updateTracks: updates => {installedId = updates[0].track.id; return true;},
    render() {}, releaseActiveTempCoverPath() {}, addPaths() {assert.fail("Image drop should not import audio");}, status: message => assert.fail(message),
  };
  context.artworkDropPreview = { nativeHover() {}, end() {} };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  context.artworkImagePath = state.artworkImagePath;
  vm.runInContext(functionSource("function artworkDropBlocked()", "async function resolveArtworkDragPosition("), context);
  const event = type => context.handleArtworkDrag({payload: {type, paths: ["/tmp/cover.png"], position: {x: 10, y: 20}}});
  await event("enter"); hit = cells[1]; await event("over"); await event("leave");
  context.saveWaiting = true; await event("drop"); assert.equal(resolveImage, undefined);
  context.saveWaiting = false;
  const pending = event("drop");
  context.state.tracks.reverse(); hit = cells[0]; resolveImage("/tmp/normalized.jpg"); await pending;
  assert.equal(installedId, second.id, "An async drop must retain the identity hit at release even after reorder");
});

test("native artwork hover converts coordinates and decorates without IPC or pending edits", async () => {
  for (const platform of ["Win32", "Linux x86_64"]) {
    const classes = new Set();
    let hitTests = 0;
    const scheduled = new Set();
    const context = {startupRecoveryBlocked: false, savingChanges: false, saveWaiting: false, revertingSelection: false, filenameRenameInProgress: false,
      navigator: {platform}, window: {devicePixelRatio: 2}, artworkDropScale, isSupportedZoomPercent: state.isSupportedZoomPercent,
      document: {documentElement: {dataset: {zoomPercent: "100", zoomRevision: "0"}}, body: {classList: {toggle() {}}},
        elementFromPoint(x, y) {hitTests++; assert.equal(x, 10); assert.equal(y, 20); return {closest: () => ({dataset: {key: "coverPath"}, classList: {add: name => classes.add(name), remove: name => classes.delete(name)}})};}},
      invoke() {assert.fail("Hover cannot invoke IPC");}, runPendingEdit() {assert.fail("Hover cannot join the edit queue");}, status: message => assert.fail(message),
    };
    context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
    context.artworkImagePath = state.artworkImagePath;
    vm.runInContext(functionSource("function artworkDropBlocked()", "function handleMacosFileDrop("), context);
    context.artworkDropPreview = createArtworkDropPreview({
      blocked: context.artworkDropBlocked, targetAtPoint: context.artworkDropTarget,
      resolvePosition: context.resolveArtworkDragCoordinates,
      schedule: callback => {scheduled.add(callback); return callback;}, cancel: callback => scheduled.delete(callback),
    });
    const handler = vm.runInContext("artworkDragListener", context);
    const position = platform === "Win32" ? {x:20,y:40} : {x:10,y:20};
    await handler({payload: {type: "enter", paths: ["/tmp/a.png"], position}});
    for (let i = 0; i < 100; i++) await handler({payload: {type: "over", position}});
    assert.equal(scheduled.size, 1);
    for (const callback of [...scheduled]) {scheduled.delete(callback); callback();}
    assert.equal(hitTests, 1); assert(classes.has("artwork-drop-target"));
    await handler({payload: {type: "leave"}});
    assert.equal(classes.size, 0); assert.equal(scheduled.size, 0);
  }
});

test("a macOS drop is admitted before native path lookup so Save and Quit await it", async () => {
  const item = {...track(), id: 42};
  let finishPaths, pendingRegistered = false, installedId;
  const context = {startupRecoveryBlocked: false, savingChanges: false, saveWaiting: false, revertingSelection: false, filenameRenameInProgress: false,
    state: {tracks: [item], tracksById: new Map([[42, item]])}, navigator: {platform: "MacIntel"},
    document: {body: {classList: {toggle() {}}}},
    invoke: command => command === "read_macos_drop_paths" ? new Promise(resolve => {finishPaths = resolve;}) : Promise.resolve("/tmp/normalized.jpg"),
    registerActiveTempCoverPath: path => path, preserveOriginalCovers: async () => {},
    updateTracks: updates => {installedId = updates[0].track.id; return true;}, render() {}, releaseActiveTempCoverPath() {},
    addPaths() {assert.fail("Image must not be imported as audio");}, status: message => assert.fail(message),
    runPendingEdit: operation => {pendingRegistered = true; return operation();},
  };
  context.artworkDropPreview = { end() {} };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  context.artworkImagePath = state.artworkImagePath;
  vm.runInContext(functionSource("function artworkDropBlocked()", 'if (navigator.platform.startsWith("Mac")) {'), context);
  const pending = context.handleMacosFileDrop({preventDefault() {}, target: {closest: () => ({dataset: {row: "0", key: "coverPath"}})}, dataTransfer: {files: [{name: "cover.png"}]}});
  assert.equal(pendingRegistered, true);
  assert.equal(installedId, undefined);
  context.saveWaiting = true; finishPaths(["/tmp/cover.png"]); await pending;
  assert.equal(installedId, 42, "Save waiting after admission must not discard the pending drop");
});

test("a native artwork drop rejects a zoom transition before hit testing", async () => {
  let message;
  const context = {startupRecoveryBlocked: false, savingChanges: false, revertingSelection: false, filenameRenameInProgress: false, saveWaiting: false, trackStructureVersion: 0,
    document: {documentElement: {dataset: {zoomRevision: "1"}}, body: {classList: {toggle() {}}}},
    artworkDropBlocked: () => false, runPendingEdit: operation => operation(),
    handleArtworkDrag: async () => {}, status: text => {message = text;},
    resolveArtworkDragPosition: async event => {context.document.documentElement.dataset.zoomRevision = "2"; return event;},
  };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("const artworkDragListener =", "function handleMacosFileDrop(") + ";globalThis.handler = artworkDragListener;", context);
  let applied = false;
  context.handleArtworkDrag = async event => {if (event.payload.type === "drop") applied = true;};
  await context.handler({payload: {type: "drop", paths: ["/tmp/cover.png"], position: {x:10,y:20}}});
  assert.equal(applied, false);
  assert.match(message, /Zoom changed during the drop/);
});

test("native artwork drops reject unknown zoom before hit testing or importing paths", async () => {
  for (const platform of ["Linux x86_64", "Win32"]) for (const dataset of [{}, {zoomPercent:"130"}, {zoomPercent:"115", zoomRevision:"0"}]) {
    let message;
    const context = {startupRecoveryBlocked:false, savingChanges:false, revertingSelection:false, filenameRenameInProgress:false, saveWaiting:false, trackStructureVersion:0,
      document: {documentElement:{dataset}, body:{classList:{toggle(){}}}, elementFromPoint(){assert.fail("Unknown zoom cannot target a row");}},
      navigator:{platform}, window:{devicePixelRatio:1.3}, artworkDropScale, isSupportedZoomPercent:state.isSupportedZoomPercent,
      artworkDropBlocked:()=>false, runPendingEdit:operation=>operation(),
      handleArtworkDrag:async event=>{if(event.payload.type === "drop") assert.fail("Unknown zoom cannot install artwork or import audio");},
      status:text=>{message=text;},
    };
    context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
    vm.runInContext(functionSource("function resolveArtworkDragCoordinates(", "function handleMacosFileDrop(")+";globalThis.handler=artworkDragListener;",context);
    await context.handler({payload:{type:"drop", paths:["/tmp/art.png", "/tmp/audio.mp3"], position:{x:130,y:260}}});
    assert.match(message,/Zoom is not ready/);
  }
});
