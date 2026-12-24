import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { sourceSection } from "./helpers/source-section.js";
import * as state from "../track-state.js";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");

class FakeElement {
  constructor(tag = "td") {
    this.tag = tag;
    this.dataset = {};
    this.attributes = {};
    this.children = [];
    this.text = "";
    this.classList = { add() {}, remove() {} };
  }
  get firstElementChild() { return this.children[0] || null; }
  get textContent() { return this.text; }
  set textContent(value) { this.text = value; this.children = []; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this.text = ""; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener() {}
  matches() { return false; }
}

function gridContext() {
  const requestedPreviews = [];
  const context = {
    ...state,
    editable: [...state.fieldsForTagLayout("spotify")],
    searchable: [],
    state: { selected: { size: 0 }, editing: null, tracksById: new Map() },
    find: { state: { open: false }, currentMatchId: () => null, markCellText() {} },
    HTMLImageElement: class {},
    document: { createElement: tag => new FakeElement(tag) },
    gridSymbol: name => ({ symbol: name }),
    assetUrl: path => `asset:${path}`,
    displayValue: (track, key) => track[key] || "",
    setCellSelected() {},
    invalidateCells() {},
    scheduleVirtualRender() {},
    ensureTrackCoverPreview: track => { requestedPreviews.push(track.id); },
    requestedPreviews,
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "function updateTrackCell(", "function viewportHeight("), context);
  return context;
}

function track(overrides = {}) {
  return { id: 1, title: "Title", hasArtwork: false, coverKey: "", coverPath: "", coverPreviewPath: "", coverPreviewState: "none", ...overrides };
}

test("cover placeholders show a symbol that matches their artwork state", () => {
  const context = gridContext();
  const placeholder = candidate => {
    const cell = new FakeElement();
    context.updateTrackCell(cell, candidate, 0, "coverPath");
    const [content] = cell.children;
    return { className: content.className, state: content.dataset.state, label: content.ariaLabel, title: content.title, symbols: content.children.map(child => child.symbol), text: content.text };
  };
  const embedded = { hasArtwork: true, coverKey: state.embeddedArtworkKey };

  assert.deepEqual(placeholder(track()),
    { className: "cover-placeholder", state: "none", label: "No cover art", title: "No cover art", symbols: ["no-artwork"], text: "" });
  assert.deepEqual(placeholder(track({ id: 2, ...embedded, coverPreviewState: "idle" })),
    { className: "cover-placeholder", state: "loading", label: "Loading cover art…", title: "Loading cover art…", symbols: ["loading"], text: "" });
  assert.deepEqual(placeholder(track({ id: 3, ...embedded, coverPreviewState: "error" })),
    { className: "cover-placeholder", state: "unavailable", label: "Cover art unavailable", title: "Cover art unavailable", symbols: ["warning"], text: "" });
  // Only artwork that can still load asks for a preview.
  assert.deepEqual(context.requestedPreviews, [2]);
});

test("an available cover renders as an image without a placeholder symbol", () => {
  const context = gridContext();
  const cell = new FakeElement();
  context.updateTrackCell(cell, track({ hasArtwork: true, coverKey: "replacement", coverPath: "/tmp/cover.jpg" }), 0, "coverPath");
  const [content] = cell.children;
  assert.equal(content.className, "cover");
  assert.equal(content.src, "asset:/tmp/cover.jpg");
  assert.deepEqual(content.children, []);
  assert.equal(content.dataset.state, undefined);
});

test("an unreadable track replaces its row number with a labelled warning symbol", () => {
  const context = gridContext();
  const row = { dataset: {}, attributes: {}, classList: { add() {}, remove() {} }, cells: [new FakeElement()],
    setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; } };
  const [rowNumber] = row.cells;

  context.updateTrackRow(row, track({ tagError: "Could not read ID3 tags" }), 4, []);
  assert.deepEqual(rowNumber.children.map(child => child.symbol), ["warning"]);
  assert.equal(rowNumber.text, "");
  assert.equal(rowNumber.attributes["aria-label"], "Row 5, unreadable metadata");
  assert.equal(row.title, "Unreadable metadata: Could not read ID3 tags");

  // Re-rendering the same row keeps one symbol rather than stacking another.
  const [symbol] = rowNumber.children;
  context.updateTrackRow(row, track({ tagError: "Could not read ID3 tags" }), 6, []);
  assert.deepEqual(rowNumber.children, [symbol]);
  assert.equal(rowNumber.attributes["aria-label"], "Row 7, unreadable metadata");

  // A reused row element returns to a plain number for a readable track.
  context.updateTrackRow(row, track(), 6, []);
  assert.deepEqual(rowNumber.children, []);
  assert.equal(rowNumber.text, "7");
  assert.equal(rowNumber.attributes["aria-label"], undefined);
});

test("a track whose save failed keeps a labelled warning until it saves or its edits are reverted", () => {
  const context = gridContext();
  context.state.saveErrors = new Map([[1, "The file changed outside Vauta."]]);
  const classes = new Set();
  const row = { dataset: {}, attributes: {}, classList: { add: name => classes.add(name), remove: name => classes.delete(name) }, cells: [new FakeElement()],
    setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; delete this[name]; } };
  const [rowNumber] = row.cells;

  context.updateTrackRow(row, track({ dirty: true }), 2, []);
  assert.deepEqual([...classes], ["save-error"]);
  assert.deepEqual(rowNumber.children.map(child => child.symbol), ["warning"]);
  assert.equal(rowNumber.attributes["aria-label"], "Row 3, not saved");
  assert.equal(row.title, "Not saved: The file changed outside Vauta.");
  assert.equal(rowNumber.className, "row-number row-dirty", "the gutter also flags the unsaved row");

  // Reverting the edits leaves nothing unsaved, so the warning goes without another save.
  context.updateTrackRow(row, track({ dirty: false }), 2, []);
  assert.deepEqual([...classes], []);
  assert.equal(rowNumber.text, "3");
  assert.equal(rowNumber.className, "row-number");
  assert.equal(row.title, undefined);

  // Unreadable metadata is the stronger fact about a row and keeps its own label.
  context.updateTrackRow(row, track({ dirty: true, tagError: "Could not read ID3 tags" }), 2, []);
  assert.deepEqual([...classes], ["load-error"]);
  assert.equal(rowNumber.attributes["aria-label"], "Row 3, unreadable metadata");
});

test("Save is marked as holding unsaved changes only while a track is dirty", () => {
  const classes = new Map();
  const control = () => ({ disabled: false, textContent: "", setAttribute() {}, classList: { toggle() {} } });
  const context = { countText: state.countText,
    artworkDropPreview: { refresh() {} },
    state: { tracks: [{}] },
    saveWaiting: false, savingChanges: false, revertingSelection: false, filenameRenameInProgress: false, startupRecoveryBlocked: false,
    saveButton: { disabled: true, setAttribute() {}, classList: { toggle(name, enabled) { classes.set(name, enabled); } } },
    saveErrorModal: { querySelectorAll: () => [] },
    saveLabel: control(), dirtyCount: control(), trackCount: control(),
    cleanList: control(), openDirectory: control(), openMusicEmpty: control(), pickFilesEmpty: control(), pickFoldersEmpty: control(),
    updateHistoryControls() {}, updateSelectionControls() {}, find: { updateControls() {} },
    syncDocumentEdited: async () => {},
    dirtyCounter: { countOf: () => context.dirtyTracks },
    dirtyTracks: 0,
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "function updateControls()", "function createSpacerRow()"), context);

  context.updateControls();
  assert.equal(classes.get("has-unsaved-changes"), false);
  assert.equal(context.saveButton.disabled, false, "a clean session keeps Save available");

  context.dirtyTracks = 2;
  context.updateControls();
  assert.equal(classes.get("has-unsaved-changes"), true);

  // The mark describes the session, so it stays set while a save disables the button.
  context.savingChanges = true;
  context.updateControls();
  assert.equal(context.saveButton.disabled, true);
  assert.equal(classes.get("has-unsaved-changes"), true);

  context.savingChanges = false;
  context.dirtyTracks = 0;
  context.updateControls();
  assert.equal(classes.get("has-unsaved-changes"), false);
});

test("a multi-cell edit previews the typed text in the other selected text cells only", () => {
  const cell = (key, { selected = true, editor = false } = {}) => ({
    dataset: { key }, firstElementChild: editor ? { tagName: "INPUT" } : null,
    classList: { contains: name => name === "selected" && selected },
  });
  const cells = [cell("title", { editor: true }), cell("artist"), cell("coverPath"), cell("album", { selected: false })];
  const context = {
    state: { editing: { trackId: 1, key: "title" } },
    body: { querySelectorAll: selector => selector === "td.cell" ? cells : cells.filter(each => "preview" in each.dataset) },
  };
  vm.createContext(context);
  vm.runInContext(`${sourceSection(source, "let editPreview = null;", "function forEachRenderedCell(")}
    this.type = text => { editPreview = text; refreshEditPreview(); };`, context);
  const previews = () => cells.map(each => each.dataset.preview);

  context.refreshEditPreview();
  assert.deepEqual(previews(), [undefined, undefined, undefined, undefined], "nothing is drawn before an edit sets a preview");
  context.type("Batch value");
  assert.deepEqual(previews(), [undefined, "Batch value", undefined, undefined], "the editor, artwork, and unselected cells keep their own content");
  context.type("");
  assert.deepEqual(previews(), [undefined, "", undefined, undefined], "cleared text previews as an empty cell");

  // Leaving the edit by Enter or Escape re-renders the grid; the next refresh removes every preview.
  context.state.editing = null;
  context.refreshEditPreview();
  assert.deepEqual(previews(), [undefined, undefined, undefined, undefined]);
  assert.equal(cells.some(each => "preview" in each.dataset), false);
});
