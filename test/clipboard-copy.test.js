import assert from "node:assert/strict";
import test from "node:test";
import * as trackState from "../track-state.js";
import { plain, runMainSlices } from "./helpers/main-slices.js";

const editable = ["coverPath", "title", "artist", "album", "filename"];

function item(id, values = {}) {
  return { id, filename: `${id}.mp3`, title: `Title ${id}`, artist: `Artist ${id}`, album: "", hasArtwork: false, ...values };
}

function copyHarness({ tracks = [item(1), item(2)], cells = [[1, "title"], [1, "artist"]], editing = null } = {}) {
  const selected = trackState.createCellSelection(editable);
  for (const [id, key] of cells) selected.addCell(id, key);
  const log = [];
  const written = [];
  const context = {
    editable, savingChanges: false, revertingSelection: false,
    selectionBoundsCacheValid: false, selectionBoundsCache: null,
    state: { selected, editing, tracks, rowsByTrackId: new Map(tracks.map((track, row) => [track.id, row])) },
    selectionBounds: trackState.selectionBounds, serializeSelectedText: trackState.serializeSelectedText, parseClipboardText: trackState.parseClipboardText,
    status: text => log.push(`status:${text}`),
    statusError: (text, error) => log.push(`error:${text}:${error.message}`),
    invoke: async (command, args) => { log.push(`invoke:${command}`); written.push(args.text); },
    copyCoverToSystemClipboard: async track => log.push(`cover:${track.id}`),
  };
  runMainSlices(context,
    ["function selectedCellBounds()", "function selectionControls()"],
    ["function selectedText()", "function selectionClipboardKind()"],
    ["async function copySelection(", "function canHandleGridClipboard("]);
  const clipboardData = { setData: (type, text) => { log.push(`setData:${type}`); written.push(text); } };
  return { context, log, written, clipboardData };
}

test("copying a selection spanning multiple rows is blocked before any clipboard write", async () => {
  const { context, log, written, clipboardData } = copyHarness({ cells: [[1, "title"], [2, "title"]] });
  await context.copySelection(clipboardData);
  await context.copySelection();
  assert.deepEqual(log, ["status:Select cells in one row to copy.", "status:Select cells in one row to copy."]);
  assert.deepEqual(written, []);
});

test("copying one row writes tab-separated text to the browser clipboard or the native clipboard", async () => {
  const browser = copyHarness();
  await browser.context.copySelection(browser.clipboardData);
  assert.deepEqual(browser.log, ["setData:text/plain", "status:Copied selected cells."]);
  assert.deepEqual(browser.written, ["Title 1\tArtist 1"]);

  const native = copyHarness();
  await native.context.copySelection();
  assert.deepEqual(native.log, ["invoke:write_text_to_clipboard", "status:Copied selected cells."]);
  assert.deepEqual(native.written, ["Title 1\tArtist 1"]);
});

test("text copy rejects an oversized serialization before writing clipboard data", async () => {
  const huge = item(1, { title: "x".repeat(trackState.maxClipboardTextBytes + 1) });
  const { context, log, written, clipboardData } = copyHarness({ tracks: [huge], cells: [[1, "title"]] });
  await context.copySelection(clipboardData);
  await context.copySelection();
  assert.deepEqual(log, ["status:Could not copy selected cells: Selected text exceeds 4 MiB. Copy fewer cells.", "status:Could not copy selected cells: Selected text exceeds 4 MiB. Copy fewer cells."]);
  assert.deepEqual(written, []);
});

test("a failed clipboard write reports the error without claiming success", async () => {
  const { context, log, clipboardData } = copyHarness();
  clipboardData.setData = () => { throw new Error("denied"); };
  await context.copySelection(clipboardData);
  assert.deepEqual(log, ["error:Could not copy selected cells.:denied"]);
});

test("copy does nothing with an empty selection, an active editor, or a running save or revert", async () => {
  const empty = copyHarness({ cells: [] });
  await empty.context.copySelection(empty.clipboardData);
  const editing = copyHarness({ editing: { trackId: 1, key: "title" } });
  await editing.context.copySelection(editing.clipboardData);
  for (const flag of ["savingChanges", "revertingSelection"]) {
    const busy = copyHarness();
    busy.context[flag] = true;
    await busy.context.copySelection(busy.clipboardData);
    assert.deepEqual(busy.log, [], flag);
  }
  assert.deepEqual([empty.log, editing.log], [[], []]);
});

test("a lone cover cell copies the artwork, or reports that it has none", async () => {
  const withArt = copyHarness({ tracks: [item(1, { hasArtwork: true })], cells: [[1, "coverPath"]] });
  await withArt.context.copySelection();
  assert.deepEqual(withArt.log, ["cover:1"]);

  const without = copyHarness({ cells: [[1, "coverPath"]] });
  await without.context.copySelection();
  assert.deepEqual(without.log, ["status:This cell has no cover art to copy."]);
});

function copyListener({ selectedSize = 1, editing = null, activeIsGrid = true, targetInGrid = true } = {}) {
  const calls = [];
  const handlers = {};
  const grid = {};
  const context = {
    state: { selected: { size: selectedSize }, editing },
    document: { activeElement: activeIsGrid ? grid : null },
    window: { addEventListener: (type, callback, capture) => { handlers[type] = { callback, capture }; } },
    $: () => grid,
    copySelection: clipboardData => calls.push(clipboardData),
  };
  runMainSlices(context, [
    "function canHandleGridClipboard(",
    "async function installCoverImage(",
  ]);
  const event = { target: { closest: () => (targetInGrid ? grid : null) }, clipboardData: { id: "data" }, prevented: false, preventDefault() { this.prevented = true; } };
  return { calls, handlers, event };
}

test("the copy event copies through the event's clipboardData in the capture phase", () => {
  const { calls, handlers, event } = copyListener();
  assert.equal(handlers.copy.capture, true);
  handlers.copy.callback(event);
  assert.equal(event.prevented, true);
  assert.deepEqual(plain(calls), [{ id: "data" }]);
});

test("the copy event is left alone with no selection, an active editor, or focus outside the grid", () => {
  for (const options of [{ selectedSize: 0 }, { editing: { trackId: 1, key: "title" } }, { activeIsGrid: false, targetInGrid: false }]) {
    const { calls, handlers, event } = copyListener(options);
    handlers.copy.callback(event);
    assert.equal(event.prevented, false, JSON.stringify(options));
    assert.deepEqual(calls, []);
  }
});

function pasteTextHarness({ tracks = [item(1), item(2)], liveTracks = tracks, updateResult = true } = {}) {
  const log = [];
  const updates = [];
  const context = {
    state: { tracksById: new Map(liveTracks.map(track => [track.id, track])) },
    parseClipboardText: trackState.parseClipboardText, pasteTrackUpdates: trackState.pasteTrackUpdates,
    updateTracks: list => { updates.push(list.map(({ track, values }) => [track.id, plain(values)])); return updateResult; },
    render: () => log.push("render"),
    status: text => log.push(`status:${text}`),
  };
  runMainSlices(context, ["function pasteText(", "function pasteSelection("]);
  const snapshot = {
    tracks, fields: editable,
    targets: [{ row: 0, key: "title" }, { row: 1, key: "title" }],
    bounds: { firstRow: 0, lastRow: 1, firstColumn: 1, lastColumn: 1 },
  };
  return { context, log, updates, snapshot };
}

test("text pasting applies parsed clipboard rows to the snapshot targets", () => {
  const { context, log, updates, snapshot } = pasteTextHarness();
  context.pasteText("New one\nNew two", snapshot);
  assert.deepEqual(updates, [[[1, { title: "New one", dirty: true }], [2, { title: "New two", dirty: true }]]]);
  assert.deepEqual(log, ["render", "status:Pasted cell values."]);
});

test("text pasting skips tracks that left the list and reports when nothing remains", () => {
  const tracks = [item(1), item(2)];
  const one = pasteTextHarness({ tracks, liveTracks: [tracks[1]] });
  one.context.pasteText("A\nB", one.snapshot);
  assert.deepEqual(one.updates, [[[2, { title: "B", dirty: true }]]]);
  assert.deepEqual(one.log, ["render", "status:Pasted cell value."]);

  const none = pasteTextHarness({ tracks, liveTracks: [] });
  none.context.pasteText("A\nB", none.snapshot);
  assert.deepEqual(none.updates, []);
  assert.deepEqual(none.log, ["status:Select text cells to paste into."]);
});

test("a rejected paste validation leaves the grid and status unchanged", () => {
  const { context, log, snapshot } = pasteTextHarness({ updateResult: null });
  context.pasteText("A\nB", snapshot);
  assert.deepEqual(log, []);
});
