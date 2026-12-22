import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as trackState from "../track-state.js";
import { plain, runMainSlices } from "./helpers/main-slices.js";
import { shortcutHarness } from "./helpers/shortcuts.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const editable = ["coverPath", "title", "artist", "album", "filename"];

function track(values = {}) {
  const item = { id: 1, path: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  item.savedValues = trackState.savedValues({ ...item, ...values.saved });
  return item;
}

function controlsHarness({ cells = ["title"], tracks = [track({ title: "Edited", dirty: true, dirtyFields: { title: true } })], flags = {} } = {}) {
  const selected = trackState.createCellSelection(editable);
  for (const cell of cells) selected.addCell(1, cell);
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { disabled: null, textContent: "", classList: { toggle() {} }, toggleAttribute() {} });
    return elements.get(selector);
  };
  const context = { countText: trackState.countText,
    editable, selectionRect: null,
    state: { selected, editing: null, tracks, tracksById: new Map(tracks.map(item => [item.id, item])), rowsByTrackId: new Map(tracks.map((item, row) => [item.id, row])) },
    saveWaiting: false, savingChanges: false, revertingSelection: false,
    selectionBoundsCacheValid: false, selectionControlsCacheValid: false,
    selectionBounds: trackState.selectionBounds, selectionControlState: trackState.selectionControlState,
    $: element,
    selectionCount: element("count"),
    copyContextAction: element("copy-menu"), pasteContextAction: element("paste-menu"), revertContextAction: element("revert-menu"),
    clearContextAction: element("clear-menu"), removeContextAction: element("remove-menu"),
    ...flags,
  };
  runMainSlices(context,
    ["function selectedCellBounds()", "function selectedText()"],
    ["function selectionClipboardKind()", "function updateContextMenuActions()"]);
  context.updateSelectionControls();
  const disabled = names => Object.fromEntries(names.map(name => [name, element(name).disabled]));
  return { context, element, disabled };
}

test("toolbar and context menu expose one state-aware revert command", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");

  assert.match(html, /id="revert-selected"[^>]*disabled[^>]*title="Revert selected cells to their last saved values"/);
  assert.match(html, /data-action="revert"[^>]*disabled[\s\S]+?data-shortcut="revert"/);
});

test("the toolbar and the context menu enable Revert, Clear, and Remove together from the same selection state", () => {
  const edited = controlsHarness();
  assert.equal(edited.element("#revert-selected").disabled, false);
  assert.equal(edited.element("revert-menu").disabled, false);
  assert.equal(edited.element("#clear-tag").disabled, false);
  assert.equal(edited.element("clear-menu").disabled, false);
  assert.equal(edited.element("#remove-rows").disabled, false);
  assert.equal(edited.element("remove-menu").disabled, false);
  assert.equal(edited.element("count").textContent, "1 cell selected");

  const clean = controlsHarness({ tracks: [track()] });
  assert.equal(clean.element("#revert-selected").disabled, true);
  assert.equal(clean.element("revert-menu").disabled, true);
  assert.equal(clean.element("#clear-tag").disabled, false);
});

test("Revert, Clear, Remove, and Paste are disabled while a save, a revert, or an edit runs", () => {
  for (const flags of [{ savingChanges: true }, { revertingSelection: true }, { saveWaiting: true }]) {
    const { disabled } = controlsHarness({ flags });
    assert.deepEqual(disabled(["#revert-selected", "revert-menu", "#clear-tag", "clear-menu", "#remove-rows", "remove-menu", "#paste-selected", "paste-menu"]),
      { "#revert-selected": true, "revert-menu": true, "#clear-tag": true, "clear-menu": true, "#remove-rows": true, "remove-menu": true, "#paste-selected": true, "paste-menu": true },
      JSON.stringify(flags));
  }
  const editing = controlsHarness();
  editing.context.state.editing = { trackId: 1, key: "title" };
  editing.context.updateSelectionControls();
  assert.equal(editing.element("#revert-selected").disabled, true);
  assert.equal(editing.element("#paste-selected").disabled, true);
});

test("Revert snapshots stable targets and restores saved artwork through the bounded cover queue", async () => {
  const order = [];
  const saved = track({ coverPath: "temp-new.jpg", coverKey: "new-key", saved: { coverPath: "disk-key" }, dirty: true });
  saved.savedValues = { ...saved.savedValues, coverPath: "disk-key", title: saved.title };
  const replacement = track({ id: 2, title: "Edited", dirty: true });
  const gone = track({ id: 3, title: "Edited elsewhere", dirty: true });
  for (const item of [replacement, gone]) item.savedValues = { ...item.savedValues, title: "Saved" };
  const selected = trackState.createCellSelection(editable);
  for (const item of [saved, replacement, gone]) selected.addCell(item.id, item === saved ? "coverPath" : "title");
  const liveTracks = [saved, replacement];
  const updated = [];
  let resolveLoad;
  const context = {
    editable,
    state: { selected, editing: null, tracksById: new Map([[1, saved], [2, replacement], [3, gone]]) },
    savingChanges: false, saveWaiting: false, revertingSelection: false,
    revertableSelectionCount: trackState.revertableSelectionCount, revertTrackUpdates: trackState.revertTrackUpdates, currentCoverKey: trackState.currentCoverKey,
    updateSelectionControls: () => order.push(`controls:${context.revertingSelection}`),
    loadSavedCoverPaths: tracks => {
      order.push(`load:${tracks.map(item => item.id)}`);
      return new Promise(resolve => { resolveLoad = resolve; });
    },
    releaseActiveTempCoverPath: path => order.push(`release:${path}`),
    updateTracks: updates => { updated.push(updates.map(({ track: item, values }) => [item.id, plain(values)])); return true; },
    render: () => order.push("render"), applyColumnWidths() {},
    status: text => order.push(`status:${text}`), statusError: () => order.push("statusError"),
    updateControls: () => order.push(`updateControls:${context.revertingSelection}`),
    continueQueuedClose: () => order.push("continueQueuedClose"),
  };
  runMainSlices(context, ["async function revertSelection()", "function clearSelection()"]);

  const running = context.revertSelection();
  assert.equal(context.revertingSelection, true);
  // While the cover load runs, replace a selected track in the live list and drop another.
  context.state.tracksById = new Map([[1, saved], [2, { ...replacement }]]);
  resolveLoad({ paths: new Map([[1, "temp-saved.jpg"]]), activePaths: ["temp-saved.jpg"] });
  await running;

  assert.deepEqual(order.slice(0, 3), ["controls:true", "status:Restoring saved cover art…", "load:1"]);
  assert.deepEqual(updated, [[[1, { coverPath: "temp-saved.jpg", coverKey: "disk-key" }]]], "only the track still live and unchanged in identity reverts");
  assert.deepEqual(order.slice(3), ["render", "status:Restored 1 cell to its last saved value.", "release:temp-saved.jpg", "updateControls:false", "continueQueuedClose"]);
  assert.equal(context.revertingSelection, false);
});

test("Revert clears its busy flag and reports a failure when the cover load fails", async () => {
  const saved = track({ coverPath: "temp-new.jpg", coverKey: "new-key", dirty: true });
  saved.savedValues = { ...saved.savedValues, coverPath: "disk-key" };
  const selected = trackState.createCellSelection(editable);
  selected.addCell(1, "coverPath");
  const messages = [];
  const context = {
    editable,
    state: { selected, editing: null, tracksById: new Map([[1, saved]]) },
    savingChanges: false, saveWaiting: false, revertingSelection: false,
    revertableSelectionCount: trackState.revertableSelectionCount, revertTrackUpdates: trackState.revertTrackUpdates, currentCoverKey: trackState.currentCoverKey,
    updateSelectionControls() {}, loadSavedCoverPaths: async () => { throw new Error("queue failed"); },
    releaseActiveTempCoverPath() {}, updateTracks() { throw new Error("must not update"); },
    render() {}, applyColumnWidths() {}, status: text => messages.push(text), statusError: (text) => messages.push(text),
    updateControls() {}, continueQueuedClose: () => messages.push("continueQueuedClose"),
  };
  runMainSlices(context, ["async function revertSelection()", "function clearSelection()"]);
  await context.revertSelection();
  assert.deepEqual(messages, ["Restoring saved cover art…", "Could not revert selected values.", "continueQueuedClose"]);
  assert.equal(context.revertingSelection, false);
});

test("Revert does nothing while editing, saving, or already reverting", async () => {
  for (const flags of [{ savingChanges: true }, { saveWaiting: true }, { revertingSelection: true }]) {
    const selected = trackState.createCellSelection(editable);
    selected.addCell(1, "title");
    const messages = [];
    const context = {
      editable, state: { selected, editing: null, tracksById: new Map() },
      savingChanges: false, saveWaiting: false, revertingSelection: false, ...flags,
      status: text => messages.push(text), updateSelectionControls: () => messages.push("controls"),
      revertableSelectionCount: () => { throw new Error("must not inspect"); },
    };
    runMainSlices(context, ["async function revertSelection()", "function clearSelection()"]);
    await context.revertSelection();
    assert.deepEqual(messages, [], JSON.stringify(flags));
  }
});

test("Cmd or Ctrl+R is reserved from WebView reload and clicks Revert only when safe", () => {
  const safe = shortcutHarness();
  assert.equal(safe.press("r").prevented, true);
  assert.equal(safe.press("R", { metaKey: false, ctrlKey: true }).prevented, true);
  assert.deepEqual(safe.calls, ["click #revert-selected", "click #revert-selected"]);

  for (const blocked of [{ editing: { trackId: 1, key: "title" } }, { savingChanges: true }, { revertingSelection: true }, { modalOpen: true }]) {
    const harness = shortcutHarness(blocked);
    assert.equal(harness.press("r").prevented, true, `${JSON.stringify(blocked)} still blocks the WebView reload`);
    assert.deepEqual(harness.calls, [], JSON.stringify(blocked));
  }
});
