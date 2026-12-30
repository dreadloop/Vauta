import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { plain, runMainSlices } from "./helpers/main-slices.js";
import { shortcutHarness } from "./helpers/shortcuts.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function contextMenuHarness({ savingChanges = false, revertingSelection = false } = {}) {
  const calls = [];
  const tracks = [{ id: 1, hasArtwork: true }, { id: 2, hasArtwork: false }];
  const context = {
    savingChanges, revertingSelection,
    state: { tracks },
    editCell: (...args) => calls.push(["editCell", ...args]),
    revertSelection: () => calls.push(["revertSelection"]),
    clearCells: cells => calls.push(["clearCells", cells]),
    selectedCells: () => [{ trackId: 1, key: "title" }],
    requestTrackRemoval: removed => calls.push(["requestTrackRemoval", removed.map(track => track.id)]),
    selectedRows: () => [1, 7, 0],
    copySelection: () => calls.push(["copySelection"]),
    pasteSelection: () => calls.push(["pasteSelection"]),
    previewCoverArt: track => calls.push(["previewCoverArt", track.id]),
    extractCoverArt: track => calls.push(["extractCoverArt", track.id]),
  };
  runMainSlices(context, ["function runContextMenuAction(", "// Menu key hints come from the same table"]);
  return { calls, run: (action, target = { row: 0, key: "title" }) => context.runContextMenuAction(action, target) };
}

function historyControlsHarness(overrides = {}) {
  const context = {
    savingChanges: false, revertingSelection: false, filenameRenameInProgress: false,
    state: { editing: null, undo: [{}], redo: [{}] },
    undoAction: { disabled: null }, redoAction: { disabled: null },
    ...overrides,
  };
  runMainSlices(context, ["function updateHistoryControls()", "function updateControls()"]);
  context.updateHistoryControls();
  return context;
}

test("toolbar and context menu expose shared clipboard commands", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");

  assert.match(html, /id="copy-selected"/);
  assert.match(html, /id="paste-selected"/);
  assert.match(html, /data-action="copy"/);
  assert.match(html, /data-action="paste"/);
});

test("context menu actions run the shared commands on the preserved selection", () => {
  const { calls, run } = contextMenuHarness();
  run("copy");
  run("paste");
  run("revert");
  run("clear");
  run("remove");
  run("edit", { row: 3, key: "album" });
  assert.deepEqual(plain(calls), [
    ["copySelection"], ["pasteSelection"], ["revertSelection"],
    ["clearCells", [{ trackId: 1, key: "title" }]],
    ["requestTrackRemoval", [2, 1]],
    ["editCell", 3, "album"],
  ]);
});

test("context menu cover actions need artwork on the target row", () => {
  const { calls, run } = contextMenuHarness();
  run("preview", { row: 0, key: "coverPath" });
  run("extract-cover", { row: 0, key: "coverPath" });
  run("preview", { row: 1, key: "coverPath" });
  run("extract-cover", { row: 1, key: "coverPath" });
  run("preview", { row: 9, key: "coverPath" });
  assert.deepEqual(plain(calls), [["previewCoverArt", 1], ["extractCoverArt", 1]]);
});

test("context menu actions do nothing while saving or reverting", () => {
  for (const blocked of [{ savingChanges: true }, { revertingSelection: true }]) {
    const { calls, run } = contextMenuHarness(blocked);
    for (const action of ["copy", "paste", "revert", "clear", "remove", "edit", "preview", "extract-cover"]) run(action);
    assert.deepEqual(calls, [], JSON.stringify(blocked));
  }
});

test("toolbar exposes state-aware undo and redo commands", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");

  assert.match(html, /id="undo-action"[^>]*disabled/);
  assert.match(html, /id="redo-action"[^>]*disabled/);
});

test("Undo and Redo are enabled only with history and no blocking operation", () => {
  const ready = historyControlsHarness();
  assert.deepEqual([ready.undoAction.disabled, ready.redoAction.disabled], [false, false]);

  const empty = historyControlsHarness({ state: { editing: null, undo: [], redo: [] } });
  assert.deepEqual([empty.undoAction.disabled, empty.redoAction.disabled], [true, true]);

  const onlyUndo = historyControlsHarness({ state: { editing: null, undo: [{}], redo: [] } });
  assert.deepEqual([onlyUndo.undoAction.disabled, onlyUndo.redoAction.disabled], [false, true]);

  for (const blocker of [{ savingChanges: true }, { revertingSelection: true }, { filenameRenameInProgress: true }, { state: { editing: { trackId: 1, key: "title" }, undo: [{}], redo: [{}] } }]) {
    const blocked = historyControlsHarness(blocker);
    assert.deepEqual([blocked.undoAction.disabled, blocked.redoAction.disabled], [true, true], JSON.stringify(blocker));
  }
});

test("Cmd or Ctrl+Z undoes and Shift+Cmd or Shift+Ctrl+Z redoes unless an editor has focus", () => {
  const { calls, press } = shortcutHarness();
  assert.equal(press("z").prevented, true);
  press("Z", { shiftKey: true, metaKey: false, ctrlKey: true });
  assert.deepEqual(calls, ["undo", "redo"]);

  const editing = shortcutHarness({ editing: { trackId: 1, key: "title" } });
  editing.press("z");
  assert.deepEqual(editing.calls, []);
});

test("Cmd or Ctrl+Z works in the cover preview and keeps its row selected", () => {
  const preview = shortcutHarness({ coverPreviewOpen: true });
  assert.equal(preview.press("z").prevented, true);
  preview.press("z", { shiftKey: true });
  assert.deepEqual(preview.calls, ["undo", "restore preview selection", "redo", "restore preview selection"]);
  assert.equal(preview.press("s").prevented, false, "other shortcuts stay off behind the preview");

  const covered = shortcutHarness({ coverPreviewOpen: true, modalOpen: true });
  assert.equal(covered.press("z").prevented, false, "a dialog over the preview blocks Undo");
  assert.deepEqual(covered.calls, []);
});

test("Cmd or Ctrl+Z is swallowed while a save or revert runs and ignored behind a dialog", () => {
  for (const blocked of [{ savingChanges: true }, { revertingSelection: true }]) {
    const { calls, press } = shortcutHarness(blocked);
    assert.equal(press("z").prevented, true);
    assert.deepEqual(calls, []);
  }
  const modal = shortcutHarness({ modalOpen: true });
  assert.equal(modal.press("z").prevented, false);
  assert.deepEqual(modal.calls, []);
});

function contextOpenerHarness({ selectedKeys = [], tracks = [{ id: 7, hasArtwork: true }] } = {}) {
  const calls = [];
  const hidden = new Map();
  const classList = name => ({ toggle: (_class, value) => hidden.set(name, value) });
  const context = {
    state: { tracks, editing: null, selected: { hasCell: (id, key) => selectedKeys.includes(`${id}:${key}`) } },
    selectCell: (...args) => calls.push(["selectCell", ...args]),
    previewContextAction: { classList: classList("preview") },
    extractCoverContextAction: { classList: classList("extract") },
    updateSelectionControls: () => calls.push(["updateSelectionControls"]),
    updateContextMenuActions: () => calls.push(["updateContextMenuActions"]),
    cellContextMenu: { show: (target, x, y) => calls.push(["show", target, x, y]) },
  };
  runMainSlices(context, ["function openCellContextMenu(", "function openContextMenuForActiveCell("]);
  return { calls, hidden, open: (target, x, y) => context.openCellContextMenu(target, x, y) };
}

test("right-click keeps a selected range and stores a stable context target", () => {
  const inside = contextOpenerHarness({ selectedKeys: ["7:title"] });
  inside.open({ row: 0, key: "title" }, 30, 40);
  assert.deepEqual(plain(inside.calls), [
    ["updateSelectionControls"], ["updateContextMenuActions"],
    ["show", { trackId: 7, key: "title" }, 30, 40],
  ]);

  const outside = contextOpenerHarness();
  outside.open({ row: 0, key: "title" }, 1, 2);
  assert.deepEqual(plain(outside.calls[0]), ["selectCell", 0, "title"]);
  assert.deepEqual(plain(outside.calls.at(-1)), ["show", { trackId: 7, key: "title" }, 1, 2]);

  const missing = contextOpenerHarness();
  missing.open({ row: 5, key: "title" }, 1, 2);
  assert.deepEqual(missing.calls, []);
});

test("the cover Preview and Save cover art items show only for a cover cell with artwork", () => {
  const cover = contextOpenerHarness({ selectedKeys: ["7:coverPath"] });
  cover.open({ row: 0, key: "coverPath" }, 0, 0);
  assert.deepEqual([cover.hidden.get("preview"), cover.hidden.get("extract")], [false, false]);

  const text = contextOpenerHarness({ selectedKeys: ["7:title"] });
  text.open({ row: 0, key: "title" }, 0, 0);
  assert.deepEqual([text.hidden.get("preview"), text.hidden.get("extract")], [true, true]);

  const bare = contextOpenerHarness({ selectedKeys: ["7:coverPath"], tracks: [{ id: 7, hasArtwork: false }] });
  bare.open({ row: 0, key: "coverPath" }, 0, 0);
  assert.deepEqual([bare.hidden.get("preview"), bare.hidden.get("extract")], [true, true]);
});

function contextmenuListeners({ savingChanges = false, revertingSelection = false } = {}) {
  const handlers = {};
  const opened = [];
  const input = { closest: selector => (/input/.test(selector) ? input : null) };
  const cell = { dataset: { row: "4", key: "album" } };
  const context = {
    savingChanges, revertingSelection,
    body: { addEventListener: (type, callback) => { if (type === "contextmenu") handlers.body = callback; } },
    document: { addEventListener: (type, callback) => { if (type === "contextmenu") handlers.document = callback; } },
    openCellContextMenu: (...args) => opened.push(args),
    cellContextMenu: {},
  };
  runMainSlices(context, [
    'body.addEventListener("contextmenu", e => {', "function openCellContextMenu(",
  ], [
    '// Tauri\'s WebView otherwise exposes its built-in Reload menu outside a cell.\ndocument.addEventListener("contextmenu"', "const cellContextMenu = installCellContextMenu(",
  ]);
  const event = target => ({ target, clientX: 12, clientY: 34, prevented: false, preventDefault() { this.prevented = true; } });
  return { handlers, opened, input, cell, event };
}

test("text editors retain their native context menu while cells keep Vauta actions", () => {
  const { handlers, opened, input, cell, event } = contextmenuListeners();
  const inEditor = event(input);
  handlers.body(inEditor);
  handlers.document(inEditor);
  assert.equal(inEditor.prevented, false);
  assert.deepEqual(opened, []);

  const onCell = event({ closest: selector => (/td\.cell/.test(selector) ? cell : null) });
  handlers.body(onCell);
  assert.equal(onCell.prevented, true);
  assert.deepEqual(plain(opened), [[{ row: 4, key: "album" }, 12, 34]]);

  const elsewhere = event({ closest: () => null });
  handlers.document(elsewhere);
  assert.equal(elsewhere.prevented, true, "the WebView Reload menu stays hidden outside cells");
});

test("the cell context menu does not open while saving or reverting", () => {
  for (const blocked of [{ savingChanges: true }, { revertingSelection: true }]) {
    const { handlers, opened, cell, event } = contextmenuListeners(blocked);
    handlers.body(event({ closest: selector => (/td\.cell/.test(selector) ? cell : null) }));
    assert.deepEqual(opened, []);
  }
});

test("Ctrl+Y redoes on Windows and Linux and stays free on macOS", () => {
  const h = shortcutHarness({ isMacOS: false });
  assert.equal(h.press("y", { metaKey: false, ctrlKey: true }).prevented, true);
  h.press("z", { metaKey: false, ctrlKey: true, shiftKey: true });
  h.press("z", { metaKey: false, ctrlKey: true });
  assert.deepEqual(h.calls, ["redo", "redo", "undo"]);

  const field = shortcutHarness({ isMacOS: false });
  const inField = field.press("y", { metaKey: false, ctrlKey: true, target: { closest: () => ({}) } });
  assert.equal(inField.prevented, false, "a text field keeps its own redo");
  assert.deepEqual(field.calls, []);

  const preview = shortcutHarness({ isMacOS: false, coverPreviewOpen: true });
  preview.press("y", { metaKey: false, ctrlKey: true });
  assert.deepEqual(preview.calls, ["redo", "restore preview selection"]);

  const saving = shortcutHarness({ isMacOS: false, savingChanges: true });
  assert.equal(saving.press("y", { metaKey: false, ctrlKey: true }).prevented, true);
  assert.deepEqual(saving.calls, []);

  const mac = shortcutHarness({ isMacOS: true });
  assert.equal(mac.press("y").prevented, false);
  assert.deepEqual(mac.calls, []);
});
