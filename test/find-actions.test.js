import vm from "node:vm";
import { sourceSection } from "./helpers/source-section.js";
import { runMainSlices } from "./helpers/main-slices.js";
import { shortcutHarness } from "./helpers/shortcuts.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as state from "../track-state.js";
import { shortcutKeys } from "../shortcuts.js";

const [html, source, findSource, styles] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
  readFile(new URL("../find-replace.js", import.meta.url), "utf8"),
  readFile(new URL("../styles.css", import.meta.url), "utf8"),
]);

test("find and replace exposes an accessible keyboard-operated search surface", () => {
  assert.match(html, /id="find-action"[^>]*aria-controls="find-bar"[^>]*aria-expanded="false"/);
  assert.match(html, /id="find-action"[^>]*class="find-toolbar-main"[^>]*aria-keyshortcuts="Control\+F Meta\+F"/);
  assert.match(html, /id="find-menu-action"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"/);
  assert.match(html, /id="find-menu"[^>]*role="menu"[\s\S]+?data-find-mode="find"[\s\S]+?data-find-mode="replace"/);
  assert.match(html, /id="find-bar"[^>]*role="search"[^>]*aria-label="Find tracks"/);
  assert.match(html, /id="find-query"[^>]*maxlength="256"[^>]*aria-controls="track-grid"/);
  assert.match(html, /id="find-field"[^>]*aria-label="Find in"[\s\S]+?<option value="filename">Filename<\/option>/);
  assert.match(html, /id="find-match-case"[^>]*aria-label="Match case"[^>]*aria-pressed="false"/);
  assert.match(html, /id="find-empty"[^>]*class="find-option"[^>]*title="Find empty fields"[^>]*aria-pressed="false">Empty<\/button>/);
  assert.match(html, /id="replace-query"[^>]*maxlength="256"[^>]*aria-keyshortcuts="Control\+Shift\+F Meta\+Shift\+F"/);
  assert.match(html, /id="replace-current"[^>]*disabled[^>]*><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg><span>Replace and next<\/span><\/button>/);
  assert.match(html, /id="replace-all"[^>]*disabled[^>]*><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg><span>Replace all<\/span><\/button>/);
  assert.match(html, /id="find-results"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"><\/span>/);
  // The empty-query result text is covered in find-replace.test.js.
  assert.doesNotMatch(html + source + findSource, /Type to search/);
});

test("Cmd or Ctrl+F opens Find, and Shift opens it with Replace", () => {
  const { calls, press } = shortcutHarness();
  assert.equal(press("f").prevented, true);
  press("F", { shiftKey: true, metaKey: false, ctrlKey: true });
  assert.deepEqual(calls, ["find:false", "find:true"]);
});

test("Cmd or Ctrl+F opens Find even from a text field, but text shortcuts stay native there", () => {
  const field = { closest: selector => (/input/.test(selector) ? {} : null) };
  const { calls, press } = shortcutHarness();
  assert.equal(press("f", { target: field }).prevented, true);
  for (const key of ["a", "c", "v", "x", "z"]) assert.equal(press(key, { target: field }).prevented, false, key);
  assert.deepEqual(calls, ["find:false"]);
  assert.equal(press("a").prevented, true, "outside a text field Select all is a grid command");
  assert.deepEqual(shortcutHarness({ startupRecoveryBlocked: true }).press("f").prevented, false, "Find stays closed while startup recovery blocks the editor");
});

function shortcutLabels(platform) {
  const texts = {};
  const element = name => ({ set textContent(value) { texts[name] = value; }, get textContent() { return texts[name]; }, set title(value) { texts[`${name}.title`] = value; } });
  const lookup = prefix => ({ querySelector: selector => element(`${prefix}${selector}`) });
  const context = {
    navigator: { platform }, shortcutKeys, findMenu: lookup("find"), contextMenu: lookup("context"),
    $: selector => element(selector),
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "// Menu key hints come from the same table", "const shortcutsModal ="), context);
  return texts;
}

test("Find and the context menu show the platform's shortcut keys", () => {
  const mac = shortcutLabels("MacIntel");
  assert.equal(mac["#find-action.title"], "Find tracks (⌘F)");
  assert.equal(mac['find[data-find-mode="find"] kbd'], "⌘F");
  assert.equal(mac['find[data-find-mode="replace"] kbd'], state.shortcutLabel("F", "MacIntel", { shift: true }));
  assert.deepEqual(
    ["preview", "edit", "copy", "paste", "revert", "clear"].map(name => mac[`context[data-shortcut="${name}"]`]),
    ["Space", "↩", "⌘C", "⌘V", "⌘R", "⌫"]);

  const windows = shortcutLabels("Win32");
  assert.equal(windows["#find-action.title"], "Find tracks (Ctrl+F)");
  assert.equal(windows['find[data-find-mode="replace"] kbd'], state.shortcutLabel("F", "Win32", { shift: true }));
  assert.deepEqual(
    ["preview", "edit", "copy", "paste", "revert", "clear"].map(name => windows[`context[data-shortcut="${name}"]`]),
    ["Space", "Enter", "Ctrl+C", "Ctrl+V", "Ctrl+R", "Backspace"]);
});

function highlightCell() {
  const classes = new Set();
  const attributes = new Map();
  return {
    classes, attributes, dataset: {}, tabIndex: 0, firstElementChild: null, textContent: "",
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
    setAttribute: (name, value) => attributes.set(name, value), removeAttribute: name => attributes.delete(name),
  };
}

test("find highlights virtualized cells by stable identity", () => {
  const matches = [{ trackId: 7, key: "title" }, { trackId: 9, key: "artist" }];
  const findState = { open: true, matchMasks: state.createFieldMaskIndex(matches) };
  const context = {
    state: { selected: { size: 0, hasCell: () => false }, editing: null },
    find: { state: findState, currentMatchId: () => "9:artist", markCellText: (cell, matching, rewritten) => { cell.marked = { matching, rewritten }; } },
    searchable: state.searchableTrackFields, fieldMaskIncludes: state.fieldMaskIncludes,
    setCellSelected() {}, currentCoverKey: () => "", embeddedArtworkKey: state.embeddedArtworkKey,
    shouldReplaceCellContent: () => true, displayValue: (track, key) => track[key], cellText: (track, key) => track[key],
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "function updateTrackCell(", "function updateTrackRow("), context);
  const paint = (track, key) => {
    const cell = highlightCell();
    context.updateTrackCell(cell, track, 0, key);
    // Rewritten text loses its marks, so Find must rebuild them whatever it drew before.
    assert.deepEqual(cell.marked, { matching: cell.classes.has("find-match"), rewritten: true });
    return [[...cell.classes].sort(), cell.attributes.get("aria-current")];
  };
  assert.deepEqual(paint({ id: 7, title: "x" }, "title"), [["find-match"], undefined]);
  assert.deepEqual(paint({ id: 9, artist: "y" }, "artist"), [["find-current", "find-match"], "true"]);
  assert.deepEqual(paint({ id: 9, title: "y" }, "title"), [[], undefined], "another field of a matching track is not highlighted");
  assert.deepEqual(paint({ id: 8, title: "z" }, "title"), [[], undefined]);
  findState.open = false;
  assert.deepEqual(paint({ id: 7, title: "x" }, "title"), [[], undefined], "a closed Find leaves no highlight");
});

test("rendered cells are visited by track ID and column so Find can repaint only what is mounted", () => {
  const cells = id => ({ cells: [{ row: id }, { id, key: "a" }, { id, key: "b" }] });
  const visited = [];
  const context = {
    editable: ["a", "b", "c"], renderedRowsByTrackId: new Map([[4, cells(4)], [8, { cells: [{}, { id: 8, key: "a" }] }]]),
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "function forEachRenderedCell(", "const find = installFindReplace("), context);
  context.forEachRenderedCell((cell, trackId, key) => visited.push([trackId, key, cell.id]));
  assert.deepEqual(JSON.parse(JSON.stringify(visited)), [[4, "a", 4], [4, "b", 4], [8, "a", 8]]);
});

test("centering a match scrolls once to the centered row of the virtual list", () => {
  const grid = { scrollTop: 0 };
  const context = {
    rowHeight: 44, HEADER_HEIGHT: 30, grid, state: { tracks: new Array(100) }, viewportHeight: () => 430,
    centeredRowScrollTop: state.centeredRowScrollTop,
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "function centerRow(", "function forEachRenderedCell("), context);
  assert.equal(context.centerRow(50), true);
  assert.equal(grid.scrollTop, state.centeredRowScrollTop(100, 50, 400, 44));
  assert.equal(context.centerRow(50), false, "no change when the row is already centered");
});

test("Find never rebuilds the highlight index from rendered text", () => {
  assert.doesNotMatch(findSource, /new Set\(findState\.matches\.map\(findMatchId\)\)/);
  assert.match(styles, /td\.cell\.find-current::before/);
  assert.doesNotMatch(source + findSource, /querySelectorAll\([^)]*\)\.filter\([^)]*textContent/);
});

test("Replace keeps its leading replacement icon and label in the markup", () => {
  assert.match(html, /id="toggle-replace"[^>]*aria-label="Replace"[^>]*><svg[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/svg><span>Replace<\/span><\/button>/);
});

test("Find uses a field-independent placeholder and one divider before Replace", () => {
  assert.match(html, /id="find-query"[^>]*placeholder="Find text"/);
  const findBar = html.slice(html.indexOf('<section id="find-bar"'), html.indexOf('<button id="close-find"'));
  assert.equal((findBar.match(/class="find-divider"/g) || []).length, 1);
  assert.match(findBar, /id="find-match-case"[^>]*>Aa<\/button>\s+<button id="find-empty"[^>]*>Empty<\/button>\s+<span class="find-divider"[^>]*><\/span>\s+<button id="toggle-replace"/);
});

test("main.js wires Find to the editor state and installs it before the Tools menu", () => {
  const order = [];
  let options;
  const flags = { savingChanges: false, revertingSelection: false };
  const context = {
    ...flags, document: {}, window: {}, state: {}, grid: {}, findMenu: {}, searchable: ["title"], editable: ["coverPath", "title", "artist"],
    $: selector => ({ selector }),
    forEachRenderedCell() {}, targetForTrackId() {}, centerRow() {}, render() {}, applyAction() {}, record() {}, clearHistory() {},
    updateControls() {}, status() {}, statusError() {}, showModal() {}, hideModal() {},
    revealColumn: column => { order.push(`reveal:${column}`); },
    installFindReplace: received => { options = received; order.push("installFindReplace"); return { closeMenu() {} }; },
    installToolsMenu: () => { order.push("installToolsMenu"); return { close: () => order.push("closeToolsMenu") }; },
    toolsMenuAction: {}, toolsMenu: {}, invoke() {},
  };
  runMainSlices(context, ["const find = installFindReplace(", "function applyTagLayout("]);
  assert.deepEqual(order, ["installFindReplace", "installToolsMenu"], "the Find menu's document pointerdown listener registers first");
  assert.equal(options.isBusy(), false);
  context.savingChanges = true;
  assert.equal(options.isBusy(), true);
  context.savingChanges = false;
  context.revertingSelection = true;
  assert.equal(options.isBusy(), true);
  assert.deepEqual(options.searchableFields(), ["title"]);
  options.revealField("artist");
  options.closeToolsMenu();
  assert.deepEqual(order.slice(2), ["reveal:2", "closeToolsMenu"]);
});

function renderHarness({ dirty }) {
  const log = [];
  const context = {
    virtualRenderFrame: null, trackStructureVersion: 1, renderedStructureVersion: 1, renderedRange: { start: 0, end: 5 },
    state: { tracks: [{ id: 1 }] }, editable: ["title"], table: { setAttribute() {} },
    dropZone: { classList: { toggle() {} } }, grid: { classList: { toggle() {} } },
    cancelUiCallback() {}, updateControls: () => log.push("updateControls"), syncOpenCoverPreview() {},
    currentVisibleRange: () => ({ start: 0, end: 5 }), targetVisibleRange: () => ({ range: { start: 0, end: 5 }, guardRows: 2 }),
    shouldRefreshVisibleRange: () => false, cancelStaleCoverPreviewLoads() {}, editingTarget: () => null,
    rebuildVisibleRows: () => log.push("rebuildVisibleRows"), patchInvalidatedCells: () => log.push("patchInvalidatedCells"),
    find: { state: { findHighlightsDirty: dirty }, refreshHighlights: () => log.push("find.refreshHighlights") },
    invalidatedCells: { clear: () => log.push("invalidatedCells.clear") }, artworkDropPreview: { refresh: () => log.push("artworkDropPreview.refresh") },
  };
  runMainSlices(context, ["function render()", "function refreshSelection()"]);
  return { context, log };
}

test("a render repaints Find highlights only when they are stale, after the cells are current", () => {
  const stale = renderHarness({ dirty: true });
  stale.context.render();
  assert.deepEqual(stale.log, ["updateControls", "patchInvalidatedCells", "find.refreshHighlights", "invalidatedCells.clear", "artworkDropPreview.refresh"]);
  const current = renderHarness({ dirty: false });
  current.context.render();
  assert.ok(!current.log.includes("find.refreshHighlights"));
});

test("the toolbar refresh updates Find along with the history and selection controls", () => {
  const log = [];
  const element = () => ({ disabled: null, textContent: "", classList: { toggle() {} }, setAttribute() {}, querySelectorAll: () => [] });
  const context = { countText: state.countText,
    artworkDropPreview: { refresh() {} }, state: { tracks: [] }, saveWaiting: false, savingChanges: false, revertingSelection: false,
    filenameRenameInProgress: false, startupRecoveryBlocked: false,
    saveButton: element(), saveErrorModal: element(), cleanList: element(), openDirectory: element(), openMusicEmpty: element(),
    pickFilesEmpty: element(), pickFoldersEmpty: element(), saveLabel: element(), dirtyCount: element(), trackCount: element(),
    updateHistoryControls: () => log.push("history"), updateSelectionControls: () => log.push("selection"),
    find: { updateControls: () => log.push("find") }, dirtyCounter: { countOf: () => 0 }, syncDocumentEdited() {},
  };
  runMainSlices(context, ["function updateControls()", "function createSpacerRow()"]);
  context.updateControls();
  assert.deepEqual(log, ["history", "selection", "find"]);
});

test("Find never touches the cell selection", () => {
  assert.doesNotMatch(findSource, /clearSelection\(|state\.selected\s*=/);
});

function applyActionHarness() {
  const refreshes = [];
  const invalidated = [];
  const track = { id: 1, title: "Before", coverPath: "", filename: "A.mp3" };
  const context = {
    state: { tracks: [track], tracksById: new Map([[1, track]]) },
    sessionTextBudget: { admit: () => null }, statusError() {}, applyTrackChange: state.applyTrackChange,
    invalidateCells: (id, keys) => invalidated.push([id, keys]),
    tagFieldDefinitions: state.tagFieldDefinitions,
    find: { invalidateSearchText: id => invalidated.push(["search", id]), refreshResults: options => refreshes.push(options) },
    filenameContentWidthCache: { invalidate() {} }, dirtyCounter: { bump() {} }, selectionControlsCacheValid: true,
    restorableRemovalEntries: state.restorableRemovalEntries, removeTracksForAction: state.removeTracksForAction,
    invalidateHistoryAction() {}, rebuildTrackIndexes() {},
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "function applyAction", "function stopEditing"), context);
  return { context, refreshes, invalidated };
}

test("track mutations ask Find for a non-navigating refresh", () => {
  const { context, refreshes } = applyActionHarness();
  const forward = context.applyAction({ type: "patch", changes: [{ id: 1, before: { title: "Before" }, after: { title: "After" } }] }, true);
  assert.equal(forward, true);
  assert.deepEqual(JSON.parse(JSON.stringify(refreshes)), [{ preserveViewport: true, reveal: false }]);
  context.applyAction({ type: "patch", changes: [{ id: 1, before: { title: "Before" }, after: { title: "After" } }] }, false);
  assert.equal(refreshes.length, 2, "undo refreshes too");
});

test("track mutations re-run find only when a searchable field or the track set changes", () => {
  const { context, refreshes, invalidated } = applyActionHarness();
  context.applyAction({ type: "patch", changes: [{ id: 1, before: { coverPath: "" }, after: { coverPath: "temp.jpg", coverChanged: true } }] }, true);
  assert.deepEqual(refreshes, [], "artwork is not searchable");
  assert.ok(!invalidated.some(entry => entry[0] === "search"));

  context.applyAction({ type: "patch", changes: [{ id: 1, before: { filename: "A.mp3" }, after: { filename: "B.mp3" } }] }, true);
  assert.equal(refreshes.length, 1, "filenames are searchable");
  assert.deepEqual(invalidated.at(-1), ["search", 1]);

  const removal = { type: "remove", removed: [{ index: 0, track: context.state.tracks[0] }] };
  context.applyAction(removal, true);
  assert.equal(refreshes.length, 2, "removing a track refreshes the match list");
});

test("the replace-undo dialog is labelled and offers the primary Cancel action", () => {
  assert.match(html, /id="replace-undo-modal"[^>]*aria-labelledby="replace-undo-title"[^>]*aria-describedby="replace-undo-warning"/);
  assert.match(html, /id="cancel-replace-without-undo"[^>]*class="primary"/);
  assert.match(html, /id="confirm-replace-without-undo"[^>]*>Replace without undo<\/button>/);
  assert.match(html, /continue without undo and clear the undo and redo history/);
});

function track(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}
test("filename replacement preserves extension-like text already in the stem", () => {
  const item = track({ filename: "old.mp3.mp3" });
  const result = state.findReplaceAction([item], [{ trackId: item.id, key: "filename" }], "old", "new");
  assert.equal(result.action.changes[0].after.filename, "new.mp3.mp3");
  const unchanged = state.findReplaceAction([item], [{ trackId: item.id, key: "filename" }], "absent", "new");
  assert.equal(unchanged.action.changes.length, 0);
});
