import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as model from "../track-state.js";
import { coverStoreHarness, settle } from "./helpers/cover-store.js";
import { plain, runMainSlices } from "./helpers/main-slices.js";

const SOURCE_COVER = "/tmp/source.jpg";
const SOURCE_TEXT = "\tSource title";
const fields = ["coverPath", "title"];

function destination(id, values = {}) {
  const result = {
    id, title: `Old ${id}`, filename: `old-${id}.mp3`, path: `/music/old-${id}.mp3`,
    coverPath: "", coverKey: "", hasArtwork: false, ...values,
  };
  result.savedValues = model.savedValues(result);
  return result;
}
const embedded = (id, values = {}) => destination(id, { coverKey: model.embeddedArtworkKey, hasArtwork: true, ...values });

// Selection of whole rows: each listed row has its Title cell, and its Art cell
// unless the row is listed in `withoutArt`.
function selection(tracks, { withoutArt = [], firstColumn = 0, fields: columns = fields } = {}) {
  const targets = [];
  tracks.forEach((_, row) => {
    if (!withoutArt.includes(row)) targets.push({ row, key: "coverPath" });
    targets.push({ row, key: "title" });
  });
  return { tracks, fields: columns, targets, bounds: { firstRow: 0, lastRow: tracks.length - 1, firstColumn, lastColumn: columns.length - 1 } };
}

function harness(tracks, { clipboard = { count: 5, text: SOURCE_TEXT }, rowCopy = undefined, imagePath = "/tmp/image.jpg", readText = null } = {}) {
  const covers = coverStoreHarness({
    tracks,
    invoke: async (command, args) => {
      if (command === "load_track_cover") return `/tmp/original-${tracks.find(track => track.path === args.path).id}.jpg`;
      if (command === "remove_temp_cover_images") return undefined;
      throw new Error(`Unexpected ${command}`);
    },
  });
  const state = Object.assign(covers.session, { selected: { size: 1 }, editing: null });
  const statuses = [];
  const commands = [];
  const queued = [];
  const elements = new Map();
  const context = {
    ...model, state, console,
    $: selector => { if (!elements.has(selector)) elements.set(selector, { textContent: "" }); return elements.get(selector); },
    status: text => statuses.push(text),
    statusError: (text, error) => statuses.push(`${text} ${error.message}`),
    showModal() {}, hideModal() {}, coverUndoModal: {}, pendingCoverConfirmation: null,
    editable: fields, savingChanges: false, revertingSelection: false, startupRecoveryBlocked: false,
    runPendingEdit: operation => Promise.resolve().then(operation),
    clipboardRowCopy: rowCopy === undefined ? { text: SOURCE_TEXT, changeCount: 5, coverPath: SOURCE_COVER, coverOffset: 0 } : rowCopy,
    clipboardSelectionSnapshot: () => selection(tracks),
    registerActiveTempCoverPath: covers.store.registerActiveTempCoverPath,
    releaseActiveTempCoverPath: covers.store.releaseActiveTempCoverPath,
    preserveOriginalCovers: covers.store.preserveOriginalCovers,
    queueTempCoverCleanup: covers.store.queueTempCoverCleanup,
    invoke: async command => {
      commands.push(command);
      if (command === "clipboard_change_count") return clipboard.count;
      if (command === "read_text_from_clipboard") {
        if (readText) throw readText;
        return clipboard.text;
      }
      if (command === "paste_cover_art_from_clipboard") return imagePath;
      throw new Error(`Unexpected ${command}`);
    },
    // applyAction touches the DOM and the Find index; only the track patch matters here.
    applyAction: (action, forward) => {
      action.changes.forEach(change => model.applyTrackChange(state.tracksById.get(change.id), change, forward));
      return true;
    },
    updateHistoryControls() {}, render() {},
  };
  // The paste path owns the source cover while it installs; the copy owns one reference.
  if (context.clipboardRowCopy) covers.store.registerActiveTempCoverPath(context.clipboardRowCopy.coverPath);
  runMainSlices(context,
    ["function record(action)", "function enforceHistoryBudget()"],
    ["function clearHistory()", "function applyAction("],
    ["function updateTracks(", "async function revertSelection()"],
    ["function replaceClipboardRowCopy(", "async function copySelection("],
    ["async function installCoverImage(", 'window.addEventListener("paste"'],
  );
  const text = () => tracks.map(track => track.title);
  const covers_ = () => tracks.map(track => track.coverPath);
  return { context, covers, state, statuses, commands, text, covers_, elements };
}

const flushCleanup = async () => { mock.timers.tick(100); await settle(); };
async function withTimers(run) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try { await run(); } finally { mock.timers.reset(); }
}

test("a matching copy pastes the text and the cover in one patch that Undo reverses together", async () => {
  const tracks = [embedded(1), destination(2)];
  const h = harness(tracks);
  await h.context.pasteSelection();

  assert.deepEqual(h.text(), ["Source title", "Source title"]);
  assert.deepEqual(h.covers_(), [SOURCE_COVER, SOURCE_COVER]);
  assert.deepEqual(tracks.map(track => track.dirty), [true, true]);
  assert.equal(h.state.undo.length, 1, "text and cover are one undo step");
  assert.deepEqual(h.commands, ["read_text_from_clipboard", "clipboard_change_count"]);
  assert.equal(h.statuses.at(-1), "Pasted cell values and cover art.");
  const keys = new Set(h.state.undo[0].changes.flatMap(change => Object.keys(change.after)));
  assert.ok(keys.has("title") && keys.has("coverPath"));

  h.context.applyAction(h.state.undo[0], false);
  assert.deepEqual(h.text(), ["Old 1", "Old 2"]);
  assert.equal(tracks[0].coverPath, "/tmp/original-1.jpg", "Undo restores the extracted original");
  assert.equal(tracks[0].coverKey, model.embeddedArtworkKey);
  assert.equal(tracks[1].coverPath, "");
  assert.equal(tracks[1].hasArtwork, false);
});

test("a clipboard change count that differs pastes text only and releases the copied cover", async () => {
  await withTimers(async () => {
    const tracks = [embedded(1, { coverPath: "/tmp/mine.jpg", coverKey: "/tmp/mine.jpg" })];
    const h = harness(tracks, { clipboard: { count: 6, text: SOURCE_TEXT } });
    await h.context.pasteSelection();
    assert.deepEqual(h.text(), ["Source title"]);
    assert.deepEqual(h.covers_(), ["/tmp/mine.jpg"]);
    assert.equal(h.statuses.at(-1), "Pasted cell value.");
    assert.deepEqual(plain(h.state.undo[0].changes.flatMap(change => Object.keys(change.after))), ["title"]);
    assert.equal(h.context.clipboardRowCopy, null);
    await flushCleanup();
    assert.deepEqual(h.covers.removedBatches(), [[SOURCE_COVER]], "the superseded copy's temporary file is deleted");
  });
});

test("matching counts with different clipboard text paste text only and keep the copy", async () => {
  const tracks = [destination(1)];
  const h = harness(tracks, { clipboard: { count: 5, text: "\tOther title" } });
  await h.context.pasteSelection();
  assert.deepEqual(h.text(), ["Other title"]);
  assert.deepEqual(h.covers_(), [""]);
  assert.notEqual(h.context.clipboardRowCopy, null);
});

test("a destination Art cell that is not selected keeps its cover", async () => {
  const tracks = [destination(1), embedded(2, { coverPath: "/tmp/keep.jpg", coverKey: "/tmp/keep.jpg" })];
  const h = harness(tracks);
  h.context.clipboardSelectionSnapshot = () => selection(tracks, { withoutArt: [1] });
  await h.context.pasteSelection();
  assert.deepEqual(h.text(), ["Source title", "Source title"]);
  assert.deepEqual(h.covers_(), [SOURCE_COVER, "/tmp/keep.jpg"]);
});

test("no change count is read when the paste has no Art cell to fill", async () => {
  const tracks = [destination(1)];
  const h = harness(tracks);
  h.context.clipboardSelectionSnapshot = () => ({
    tracks, fields, targets: [{ row: 0, key: "title" }], bounds: { firstRow: 0, lastRow: 0, firstColumn: 1, lastColumn: 1 },
  });
  await h.context.pasteSelection();
  assert.deepEqual(h.commands, ["read_text_from_clipboard"]);
  assert.deepEqual(h.covers_(), [""]);
});

test("a rejected value pastes nothing and extracts no cover", async () => {
  const columns = ["coverPath", "title", "trackNumber"];
  const tracks = [embedded(1)];
  const h = harness(tracks, { clipboard: { count: 5, text: "\tSource title\tnot a number" }, rowCopy: { text: "\tSource title\tnot a number", changeCount: 5, coverPath: SOURCE_COVER, coverOffset: 0 } });
  h.context.clipboardSelectionSnapshot = () => selection(tracks, { fields: columns });
  await h.context.pasteSelection();
  assert.deepEqual(h.text(), ["Old 1"]);
  assert.deepEqual(h.covers_(), [""]);
  assert.equal(h.state.undo.length, 0);
  assert.deepEqual(h.covers.invokes, [], "no original is extracted before validation");
});

test("above the cover limit the paste asks first, and Cancel pastes neither text nor cover", async () => {
  const tracks = Array.from({ length: 201 }, (_, i) => embedded(i + 1));
  const h = harness(tracks);
  h.context.clipboardSelectionSnapshot = () => selection(tracks);
  const pasting = h.context.pasteSelection();
  await settle();
  assert.equal(h.elements.get("#cover-undo-title").textContent, "Replace cover art on 201 tracks without undo?");
  assert.equal(h.covers.invokes.length, 0, "no original is extracted before the answer");
  h.context.settleCoverConfirmation(false);
  await pasting;
  assert.ok(tracks.every(track => track.title.startsWith("Old ") && track.coverPath === ""));
  assert.equal(h.state.undo.length, 0);
  assert.equal(h.statuses.at(-1), "Nothing was changed.");
});

test("a confirmed paste above the limit applies text and cover without undo", async () => {
  const tracks = Array.from({ length: 201 }, (_, i) => embedded(i + 1));
  const h = harness(tracks);
  h.context.clipboardSelectionSnapshot = () => selection(tracks);
  h.state.undo.push({ type: "patch", changes: [] });
  const pasting = h.context.pasteSelection();
  await settle();
  h.context.settleCoverConfirmation(true);
  await pasting;
  assert.ok(tracks.every(track => track.title === "Source title" && track.coverPath === SOURCE_COVER));
  assert.equal(h.state.undo.length, 0);
  assert.equal(h.state.redo.length, 0);
  assert.equal(h.covers.invokes.length, 0, "no original is extracted above the limit");
});

test("pasting a copied row onto only Art cells fills the cover and the cells to its right", async () => {
  const tracks = [embedded(1), destination(2)];
  const artCells = {
    tracks, fields, targets: [{ row: 0, key: "coverPath" }, { row: 1, key: "coverPath" }],
    bounds: { firstRow: 0, lastRow: 1, firstColumn: 0, lastColumn: 0 },
  };
  const h = harness(tracks);
  h.context.clipboardSelectionSnapshot = () => artCells;
  await h.context.pasteSelection();
  assert.deepEqual(h.covers_(), [SOURCE_COVER, SOURCE_COVER]);
  assert.deepEqual(h.text(), ["Source title", "Source title"]);
  assert.ok(!h.commands.includes("paste_cover_art_from_clipboard"));
  assert.equal(h.statuses.at(-1), "Pasted cell values and cover art.");
  assert.equal(h.state.undo.length, 1, "text and cover are one undo step");
  h.context.applyAction(h.state.undo[0], false);
  assert.deepEqual(h.text(), ["Old 1", "Old 2"]);
  assert.equal(tracks[1].coverPath, "");
});

test("pasting onto only an Art cell falls back to the clipboard image when the copy no longer matches", async () => {
  const coverOnly = tracks => ({
    tracks, fields, targets: [{ row: 0, key: "coverPath" }], bounds: { firstRow: 0, lastRow: 0, firstColumn: 0, lastColumn: 0 },
  });
  const changed = harness([destination(1)], { clipboard: { count: 9, text: SOURCE_TEXT } });
  changed.context.clipboardSelectionSnapshot = () => coverOnly(changed.state.tracks);
  await changed.context.pasteSelection();
  assert.ok(changed.commands.includes("paste_cover_art_from_clipboard"));
  assert.deepEqual(changed.covers_(), ["/tmp/image.jpg"]);

  const imageOnly = harness([destination(1)], { readText: new Error("no text") });
  imageOnly.context.clipboardSelectionSnapshot = () => coverOnly(imageOnly.state.tracks);
  await imageOnly.context.pasteSelection();
  assert.deepEqual(imageOnly.covers_(), ["/tmp/image.jpg"]);

  const none = harness([destination(1)], { rowCopy: null });
  none.context.clipboardSelectionSnapshot = () => coverOnly(none.state.tracks);
  await none.context.pasteSelection();
  assert.deepEqual(none.commands, ["paste_cover_art_from_clipboard"]);
});

test("the cover follows its Art column and the match needs the same count and text", () => {
  const tracks = [destination(1), destination(2)];
  const targets = [{ row: 0, key: "coverPath" }, { row: 1, key: "title" }];
  const bounds = { firstRow: 0, lastRow: 1, firstColumn: 0, lastColumn: 1 };
  const row = [["", "Source title"]];
  assert.deepEqual(model.rowCopyCoverTracks(tracks, targets, fields, bounds, row, 0), [tracks[0]]);
  assert.deepEqual(model.rowCopyCoverTracks(tracks, targets, fields, bounds, row, 1), [], "Art would land on the Title column");
  assert.deepEqual(model.rowCopyCoverTracks(tracks, targets, fields, bounds, row, 2), []);
  assert.deepEqual(model.rowCopyCoverTracks(tracks, targets, fields, bounds, [...row, ...row], 0), [], "a multi-row paste takes no cover");

  const copy = { text: "a", changeCount: 3 };
  assert.equal(model.rowCopyMatchesClipboard(copy, 3, "a"), true);
  assert.equal(model.rowCopyMatchesClipboard(copy, 4, "a"), false);
  assert.equal(model.rowCopyMatchesClipboard(copy, 3, "b"), false);
  assert.equal(model.rowCopyMatchesClipboard(copy, null, "a"), false);
  assert.equal(model.rowCopyMatchesClipboard(null, 3, "a"), false);
});

test("the copied row's cover survives cleanup until the next copy replaces it", async () => {
  await withTimers(async () => {
    const tracks = [embedded(1), embedded(2)];
    const selected = model.createCellSelection(fields);
    const covers = coverStoreHarness({
      tracks,
      invoke: async (command, args) => {
        if (command === "load_track_cover") return `/tmp/original-${tracks.find(track => track.path === args.path).id}.jpg`;
        return undefined;
      },
    });
    let count = 0;
    const context = {
      editable: fields, savingChanges: false, revertingSelection: false,
      selectionBoundsCacheValid: false, selectionBoundsCache: null, clipboardRowCopy: null,
      state: Object.assign(covers.session, { selected, editing: null, rowsByTrackId: new Map(tracks.map((track, row) => [track.id, row])) }),
      selectionBounds: model.selectionBounds, serializeSelectedText: model.serializeSelectedText, parseClipboardText: model.parseClipboardText, clipboardMatrix: model.clipboardMatrix,
      status() {}, statusError() {},
      invoke: async command => (command === "clipboard_change_count" ? ++count : undefined),
      ensureTrackCover: covers.store.ensureTrackCover,
      retainActiveTempCoverPath: covers.store.retainActiveTempCoverPath,
      releaseActiveTempCoverPath: covers.store.releaseActiveTempCoverPath,
    };
    runMainSlices(context,
      ["function selectedCellBounds()", "function selectionControls()"],
      ["function selectedText()", "function selectionClipboardKind()"],
      ["function replaceClipboardRowCopy(", "function canHandleGridClipboard("]);
    const copyRow = async id => {
      selected.clear();
      selected.addCell(id, "coverPath");
      selected.addCell(id, "title");
      context.selectionBoundsCacheValid = false;
      await context.copySelection();
    };

    await copyRow(1);
    assert.equal(context.clipboardRowCopy.coverPath, "/tmp/original-1.jpg");
    // The source track no longer references its cover, as after its removal.
    tracks[0].coverPath = "";
    covers.store.queueTempCoverCleanup(["/tmp/original-1.jpg"]);
    await flushCleanup();
    assert.deepEqual(covers.removedBatches(), [], "the held copy keeps the file");

    await copyRow(2);
    assert.equal(context.clipboardRowCopy.coverPath, "/tmp/original-2.jpg");
    await flushCleanup();
    assert.deepEqual(covers.removedBatches(), [["/tmp/original-1.jpg"]], "replacing the copy releases the old file");
  });
});

// A plain text paste over the two columns of a number and its total.
async function pastePair(values, text, keys = ["trackNumber", "trackTotal"]) {
  const track = destination(1, values);
  const h = harness([track], { rowCopy: null, clipboard: { count: 5, text } });
  h.context.clipboardSelectionSnapshot = () => ({
    tracks: [track], fields: keys, targets: keys.map(key => ({ row: 0, key })),
    bounds: { firstRow: 0, lastRow: 0, firstColumn: 0, lastColumn: 1 },
  });
  await h.context.pasteSelection();
  return { values: keys.map(key => track[key] || ""), status: h.statuses.at(-1), undo: h.state.undo.length };
}

test("pasting a number and its total together checks the pasted pair", async () => {
  const pasted = { values: ["5", "12"], status: "Pasted cell values.", undo: 1 };
  assert.deepEqual(await pastePair({}, "5\t12"), pasted);
  assert.deepEqual(await pastePair({}, "5\t12", ["discNumber", "discTotal"]), pasted);
  assert.deepEqual(await pastePair({ trackNumber: "3", trackTotal: "10" }, "\t12"),
    { values: ["3", "10"], status: "Enter a Track # before a Track Total.", undo: 0 },
    "a total whose number the same paste clears would be refused by the save");
});

test("the row-copy paste check judges a pasted number and total together", () => {
  const track = destination(1);
  const updates = [{ track, values: { trackNumber: "5" } }, { track, values: { trackTotal: "12" } }];
  assert.equal(model.pasteValueError(updates), "");
  assert.equal(model.pasteValueError(updates.slice(1)), "Enter a Track # before a Track Total.");
});
