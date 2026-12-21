import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as state from "../track-state.js";
import { runMainSlices } from "./helpers/main-slices.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function track(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}

function removalHarness(tracks) {
  const log = [];
  const warning = { textContent: "" };
  const removeModal = {};
  const context = {
    savingChanges: false, revertingSelection: false, structuredClone,
    state: { tracks },
    selectedRows: () => [0, 1],
    selectedCells: () => [],
    removalWarning: state.removalWarning,
    pendingRemovalTracks: null,
    $: selector => (selector === "#remove-warning" ? warning : {}),
    removeModal,
    showModal: modal => log.push(modal === removeModal ? "showModal:remove" : "showModal"),
    applyAction: (action, forward) => { log.push(`applyAction:${action.removed.map(entry => entry.track.id)}:${forward}`); return true; },
    record: () => log.push("record"),
    clearSelection: () => log.push("clearSelection"),
    cancelSelectionDrag: () => log.push("cancelSelectionDrag"),
    render: () => log.push("render"),
    status: text => log.push(`status:${text}`),
  };
  runMainSlices(context,
    ["function runContextMenuAction(", "// Menu key hints come from the same table"],
    ["function removeRowsUnchecked(", '$("#remove-rows").onclick =']);
  return { context, log, warning };
}

test("context-menu removal asks before discarding unsaved edits", () => {
  const { context, log, warning } = removalHarness([track({ id: 1, dirty: true }), track({ id: 2, dirty: false })]);
  context.runContextMenuAction("remove", { row: 0, key: "title" });
  assert.deepEqual(log, ["showModal:remove"]);
  assert.equal(warning.textContent, state.removalWarning(1, 2));
  assert.equal(context.pendingRemovalTracks.length, 2);
});

test("context-menu removal of unchanged tracks removes them as one undoable action", () => {
  const { context, log } = removalHarness([track({ id: 1 }), track({ id: 2 })]);
  context.runContextMenuAction("remove", { row: 0, key: "title" });
  assert.deepEqual(log, ["applyAction:1,2:true", "record", "clearSelection", "cancelSelectionDrag", "render"]);
});

test("context-menu removal reports an empty selection and does nothing while saving", () => {
  const empty = removalHarness([]);
  empty.context.runContextMenuAction("remove", { row: 0, key: "title" });
  assert.deepEqual(empty.log, ["status:Select cells in the tracks you want to remove."]);

  const saving = removalHarness([track({ id: 1 })]);
  saving.context.savingChanges = true;
  saving.context.runContextMenuAction("remove", { row: 0, key: "title" });
  assert.deepEqual(saving.log, []);
});

test("the context menu cannot bypass the guarded removal workflow", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const contextHandler = source.match(/function runContextMenuAction\([\s\S]+?\n\}\n/)?.[0];

  assert(contextHandler, "context-menu action runner was not found");
  assert.doesNotMatch(contextHandler, /action === "remove"\) remove(?:Rows|Tracks)/);
});

test("removal restoration preserves a reopened row and its edits across aliases", () => {
  const removed = [{ index: 0, track: track() }];
  const reopened = track({ id: 2, path: "/alias/A.mp3", title: "Keep this" });
  const eligible = state.restorableRemovalEntries([reopened], removed);
  assert.deepEqual(eligible, []);
  const restored = state.restoreTracksForAction([reopened], removed);
  assert.deepEqual(restored, [reopened]);
  assert.equal(restored[0], reopened);
  assert.deepEqual(state.removeTracksForAction(restored, eligible), [reopened]);
});
