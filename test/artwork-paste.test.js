import assert from "node:assert/strict";
import test from "node:test";
import { clipboardMatrix, parseClipboardText, pasteTrackUpdates } from "../track-state.js";
import { mainSource, plain, runMainSlices } from "./helpers/main-slices.js";

const pasteSlices = [
  ["async function installCoverImage(", 'window.addEventListener("paste"'],
];

function track(id) { return { id, hasArtwork: false }; }

function pasteHarness({ tracks = [track(1), track(2)], liveIds = [1, 2], coverTargets = [[0, "coverPath"]], coverChange = { undoable: true }, clipboardText = "Pasted", invokeResult } = {}) {
  const log = [];
  const updated = [];
  const live = new Map(tracks.filter(item => liveIds.includes(item.id)).map(item => [item.id, item]));
  const context = {
    savingChanges: false, revertingSelection: false, clipboardRowCopy: null,
    state: { selected: { size: 1 }, editing: null, tracksById: live },
    editable: ["coverPath", "title"],
    clipboardSelectionSnapshot: () => {
      log.push("snapshot");
      return { bounds: { firstColumn: 0, lastColumn: 0 }, fields: ["coverPath", "title"], tracks, targets: coverTargets.map(([row, key]) => ({ row, key })) };
    },
    runPendingEdit: operation => Promise.resolve().then(operation),
    registerActiveTempCoverPath: path => { log.push(`register:${path}`); return path; },
    releaseActiveTempCoverPath: (path, deleteFile) => log.push(`release:${path}:${deleteFile}`),
    prepareCoverChange: async (coverTracks, kind, options) => { log.push(`prepare:${coverTracks.map(item => item.id)}:${kind}:${options.reportProgress}`); return coverChange; },
    clipboardMatrix, parseClipboardText, pasteTrackUpdates,
    updateTracks: (updates, options) => { updated.push(updates.map(({ values }) => values)); log.push(`update:${updates.map(({ track: item, values }) => `${item.id}=${values.coverPath}`)}:${options?.undoable}`); return true; },
    render: () => log.push("render"),
    status: text => log.push(`status:${text}`),
    statusError: (text, error) => log.push(`error:${text}:${error.message}`),
    invoke: async command => {
      log.push(`invoke:${command}`);
      if (invokeResult instanceof Error) throw invokeResult;
      return command === "paste_cover_art_from_clipboard" ? "temp-cover.jpg" : clipboardText;
    },
  };
  runMainSlices(context, ...pasteSlices);
  return { context, log, live, updated };
}

test("every artwork paste entry point uses the native clipboard pipeline", async () => {
  const { context, log } = pasteHarness();
  await context.pasteSelection();
  assert.deepEqual(log, [
    "snapshot", "status:Processing pasted artwork…", "invoke:paste_cover_art_from_clipboard",
    "register:temp-cover.jpg", "prepare:1:replace:true", "update:1=temp-cover.jpg:true", "render",
    "status:Pasted cover art.", "release:temp-cover.jpg:false",
  ]);
});

test("artwork paste ignores clipboard text and never reads the browser clipboard data", async () => {
  const { context, log } = pasteHarness();
  let read = false;
  await context.pasteSelection({ getData() { read = true; return "text"; } });
  assert.equal(read, false);
  assert.ok(log.includes("invoke:paste_cover_art_from_clipboard"));
  assert.ok(!log.includes("invoke:read_text_from_clipboard"));
});

test("text paste reads the event clipboard data, or the native clipboard when there is none", async () => {
  const textHarness = () => {
    const harness = pasteHarness({ tracks: [track(1)], liveIds: [1] });
    harness.context.clipboardSelectionSnapshot = () => ({
      bounds: { firstRow: 0, lastRow: 0, firstColumn: 1, lastColumn: 1 }, fields: ["coverPath", "title"],
      tracks: [harness.live.get(1)], targets: [{ row: 0, key: "title" }],
    });
    return harness;
  };
  const withEvent = textHarness();
  await withEvent.context.pasteSelection({ getData: type => `event:${type}` });
  assert.deepEqual(withEvent.log, ["update:1=undefined:undefined", "render", "status:Pasted cell value."]);
  assert.ok(!withEvent.log.includes("invoke:read_text_from_clipboard"));
  assert.equal(withEvent.updated[0][0].title, "event:text/plain");

  const native = textHarness();
  await native.context.pasteSelection();
  assert.equal(native.log[0], "invoke:read_text_from_clipboard");
  assert.equal(native.updated[0][0].title, "Pasted");
});

test("a failed artwork paste reports the artwork error and installs nothing", async () => {
  const { context, log } = pasteHarness({ invokeResult: new Error("no image") });
  await context.pasteSelection();
  assert.deepEqual(log, ["snapshot", "status:Processing pasted artwork…", "invoke:paste_cover_art_from_clipboard", "error:Could not paste cover art.:no image"]);
});

test("a declined no-undo confirmation releases the pasted file for deletion", async () => {
  const { context, log } = pasteHarness({ coverChange: null });
  await context.pasteSelection();
  assert.ok(log.includes("release:temp-cover.jpg:true"));
  assert.ok(!log.some(entry => entry.startsWith("update:")));
});

test("artwork paste keeps the tracks selected when the paste began", async () => {
  const original = [track(1), track(2), track(3)];
  const { context, log, live } = pasteHarness({ tracks: original, coverTargets: [[0, "coverPath"], [1, "coverPath"], [2, "coverPath"]] });
  // Take the snapshot, then change the list while the native paste is in flight.
  const pending = context.pasteSelection();
  assert.equal(log[0], "snapshot", "targets are captured before asynchronous work");
  live.delete(2);
  live.set(3, { ...original[2] });
  await pending;
  assert.ok(log.includes("prepare:1:replace:true"), "only the unchanged, still-listed track receives the cover");
  assert.ok(log.includes("update:1=temp-cover.jpg:true"));
});

function pasteListener({ types = [], selectedSize = 1, editing = null, bounds = { firstColumn: 0, lastColumn: 0 } } = {}) {
  const calls = [];
  const handlers = {};
  const grid = {};
  const context = {
    state: { selected: { size: selectedSize }, editing },
    editable: ["coverPath", "title"],
    document: { activeElement: grid },
    window: { addEventListener: (type, callback, capture) => { handlers[type] = { callback, capture }; } },
    $: () => grid,
    canHandleGridClipboard: () => true,
    selectedCellBounds: () => bounds,
    pasteSelection: clipboardData => calls.push(clipboardData),
  };
  runMainSlices(context, ['window.addEventListener("paste"', '$("#copy-selected").onclick =']);
  const event = { clipboardData: { types, id: "data" }, prevented: false, preventDefault() { this.prevented = true; } };
  return { calls, handlers, event };
}

test("the paste event handles cover cells without text and text cells only with text", () => {
  const cover = pasteListener();
  assert.equal(cover.handlers.paste.capture, true);
  cover.handlers.paste.callback(cover.event);
  assert.equal(cover.event.prevented, true);
  assert.deepEqual(plain(cover.calls), [{ types: [], id: "data" }]);

  const textWithout = pasteListener({ bounds: { firstColumn: 1, lastColumn: 1 } });
  textWithout.handlers.paste.callback(textWithout.event);
  assert.equal(textWithout.event.prevented, false);
  assert.deepEqual(textWithout.calls, []);

  const textWith = pasteListener({ bounds: { firstColumn: 1, lastColumn: 1 }, types: ["text/plain"] });
  textWith.handlers.paste.callback(textWith.event);
  assert.equal(textWith.event.prevented, true);
  assert.equal(textWith.calls.length, 1);
});

test("the paste event is left alone with no selection or an active editor", () => {
  for (const options of [{ selectedSize: 0 }, { editing: { trackId: 1, key: "title" } }]) {
    const { calls, handlers, event } = pasteListener(options);
    handlers.paste.callback(event);
    assert.equal(event.prevented, false);
    assert.deepEqual(calls, []);
  }
});

test("the retired clipboard image paths stay out of the frontend", () => {
  assert.doesNotMatch(mainSource, /clipboardImage|Clipboard artwork is larger than 32 MB|save_temp_image_from_bytes/);
});
