import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const stylesheet = await readFile(new URL("../styles.css", import.meta.url), "utf8");

function functionSource(start, end) { return sourceSection(source, start, end); }

test("every sortable column uses a keyboard-operable button with a decorative direction indicator", () => {
  const sortableHeaders = [...html.matchAll(/<th data-column="([^"]+)">([\s\S]*?)<\/th>/g)];

  assert.deepEqual(sortableHeaders.map(match => match[1]), ["cover_path", "title", "artist", "album", "filename"]);
  for (const [, , contents] of sortableHeaders) {
    assert.match(contents, /<button class="column-sort" type="button">/);
    assert.match(contents, /<svg class="sort-indicator"[^>]*aria-hidden="true">/);
  }
});

function fakeNode(tag) {
  const node = {
    tag, dataset: {}, className: "", children: [], attributes: new Map(), listeners: new Map(), focusCount: 0,
    classList: { add() {} },
    setAttribute: (name, value) => node.attributes.set(name, value),
    removeAttribute: name => node.attributes.delete(name),
    addEventListener: (type, callback) => node.listeners.set(type, callback),
    append: (...children) => node.children.push(...children),
    replaceChildren: (...children) => { node.children = children; },
    focus: () => { node.focusCount += 1; },
  };
  return node;
}

function headerHarness({ sort = { column: null, direction: 0 } } = {}) {
  const sorted = [];
  const headerRow = fakeNode("tr");
  const colgroup = fakeNode("colgroup");
  colgroup.querySelectorAll = () => [];
  const context = {
    editable: ["coverPath", "title", "artist"], tagFieldDefinitions: state.tagFieldDefinitions,
    pinnableColumns: state.pinnableColumns, pinGlyphPaths: ["M0 0"],
    state: { sort }, document: { createElement: fakeNode, createElementNS: (_namespace, tag) => fakeNode(tag) },
    table: { querySelector: () => colgroup, tHead: { rows: [headerRow] } },
    sortTracks: column => sorted.push(column), setupResizableColumns() {}, columnElements: null,
  };
  vm.createContext(context);
  vm.runInContext(functionSource("function rebuildGridColumns()", "rebuildGridColumns();\n\nconst trackCollator"), context);
  context.rebuildGridColumns();
  const headers = headerRow.children.slice(1);
  return { headers, sorted };
}

test("sorting is activated by the header button", () => {
  const { headers, sorted } = headerHarness();
  assert.deepEqual(headers.map(header => header.dataset.column), ["cover_path", "title", "artist"]);
  for (const header of headers) {
    const [button] = header.children;
    assert.equal(button.tag, "button");
    assert.equal(button.type, "button");
    assert.equal(header.listeners.has("click"), false, "the header cell itself is not a click target");
    const event = { currentTarget: button };
    button.listeners.get("click")(event);
    assert.equal(button.focusCount, 1, "focus stays on the button after a click");
  }
  assert.deepEqual(sorted, ["cover_path", "title", "artist"]);
});

test("a rebuilt header row exposes only the active direction", () => {
  const none = headerHarness();
  assert.deepEqual(none.headers.map(header => header.attributes.get("aria-sort")), [undefined, undefined, undefined]);
  const ascending = headerHarness({ sort: { column: "title", direction: 1 } });
  assert.deepEqual(ascending.headers.map(header => header.attributes.get("aria-sort")), [undefined, "ascending", undefined]);
  const descending = headerHarness({ sort: { column: "artist", direction: -1 } });
  assert.deepEqual(descending.headers.map(header => header.attributes.get("aria-sort")), [undefined, undefined, "descending"]);
  const cleared = headerHarness({ sort: { column: "artist", direction: 0 } });
  assert.deepEqual(cleared.headers.map(header => header.attributes.get("aria-sort")), [undefined, undefined, undefined]);
});

test("only the pinnable headers carry a hidden pin glyph and a pinned label for assistive technology", () => {
  const { headers } = headerHarness();
  const [art, title, artist] = headers;
  const parts = header => header.children[0].children;
  assert.equal(parts(art).length, 2, "Art has a label and a sort chevron");
  assert.equal(parts(artist).length, 2, "Artist has a label and a sort chevron");
  // ", pinned" follows the label so the name reads "Title, pinned"; the glyph is
  // positioned at the trailing edge and comes last.
  const [label, pinned, chevron, glyph] = parts(title);
  assert.equal(label.textContent, "Title");
  assert.equal(glyph.tag, "svg");
  assert.equal(glyph.attributes.get("aria-hidden"), "true");
  assert.equal(pinned.textContent, ", pinned");
  assert.equal(chevron.attributes.get("aria-hidden"), "true");
});

test("sorting by a column updates aria-sort on exactly that header", () => {
  const headers = ["title", "artist"].map(column => {
    const node = fakeNode("th");
    node.dataset.column = column;
    return node;
  });
  const context = {
    state: { sort: { column: null, direction: 0 } },
    nextSortState: state.nextSortState,
    applyCurrentSort() {}, clearSelection() {}, render() {},
    document: { querySelectorAll: () => headers },
  };
  vm.createContext(context);
  vm.runInContext(functionSource("function sortTracks(", "// Selection must survive reordering."), context);
  const sortOf = () => headers.map(header => header.attributes.get("aria-sort"));
  context.sortTracks("title");
  assert.deepEqual(sortOf(), ["ascending", undefined]);
  context.sortTracks("title");
  assert.deepEqual(sortOf(), ["descending", undefined]);
  context.sortTracks("artist");
  assert.deepEqual(sortOf(), [undefined, "ascending"]);
  context.sortTracks("artist");
  context.sortTracks("artist");
  assert.deepEqual(sortOf(), [undefined, undefined], "the third click clears the sort");
});

test("focus from a mouse click shows no preview chevron until focus leaves the header", () => {
  const { headers } = headerHarness();
  const [title, artist] = headers.slice(1);
  title.children[0].listeners.get("mousedown")();
  title.children[0].listeners.get("click")({ currentTarget: title.children[0] });
  assert.equal(Object.hasOwn(title.dataset, "pointerFocus"), true, "a mouse click marks its header");
  artist.children[0].listeners.get("click")({ currentTarget: artist.children[0] });
  assert.equal(Object.hasOwn(artist.dataset, "pointerFocus"), false, "Enter or Space keeps the keyboard focus preview");
  title.listeners.get("focusout")();
  assert.equal(Object.hasOwn(title.dataset, "pointerFocus"), false);
});

test("sort indicators reserve space without appearing on inactive columns", () => {
  assert.match(stylesheet, /\.sort-indicator \{[^}]*width:\s*var\(--icon-size-small\);[^}]*flex:\s*none;[^}]*opacity:\s*0;/);
  assert.match(stylesheet, /th\[data-column\]:hover \.sort-indicator,\s*th\[data-column\]:where\(:not\(\[data-pointer-focus\]\):focus-within\) \.sort-indicator \{[^}]*opacity:\s*0\.55;/);
  assert.match(stylesheet, /th\[aria-sort="ascending"\],\s*th\[aria-sort="descending"\] \{[^}]*background:\s*var\(--selected\);[^}]*color:\s*var\(--text\);[^}]*box-shadow:\s*inset 0 -2px 0 var\(--selection-edge\);/);
  assert.match(stylesheet, /th\[data-column\]\[aria-sort="ascending"\] \.sort-indicator,\s*th\[data-column\]\[aria-sort="descending"\] \.sort-indicator \{[^}]*opacity:\s*1;/);
  assert.doesNotMatch(stylesheet, /aria-sort[^}]+\.sort-indicator[^}]+color:/);
  assert.match(stylesheet, /th\[aria-sort="descending"\] \.sort-indicator \{[^}]*transform:\s*rotate\(180deg\);/);
  assert.match(stylesheet, /\.column-sort:focus-visible \{[^}]*outline:\s*var\(--focus-ring\);/);
});

function track(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}

test("sorted arrivals remap keyboard focus and selection anchor to stable tracks", () => {
  const existing = track({ title: "Zebra" });
  const context = {
    ...state, state: { tracks: [existing], tracksById: new Map([[1, existing]]), rowsByTrackId: new Map([[1, 0]]),
      trackPaths: new Set([existing.path]), nextTrackId: 2, nextOriginalIndex: 1, sort: { column: "title", direction: 1 } },
    MAX_SESSION_TRACKS: 50000, sessionTextBudget: state.createSessionTextBudget(), lastCellPointerDown: null, selectionAnchor: { row: 0, key: "title" }, activeCell: { row: 0, key: "artist" }, selectionRect: {},
    filenameContentWidthCache: { append() {} }, compareTracks: (a, b) => a.title.localeCompare(b.title),
    dirtyCounter: { bump() {} }, selectionControlsCacheValid: true,
    invalidateSelectionBounds() {}, find: { refreshResults() {} }, applyColumnWidths() {},
  };
  context.rebuildTrackIndexes = () => state.rebuildTrackIndexes(context.state.tracks, context.state.tracksById, context.state.rowsByTrackId);
  context.targetForTrackId = (id, key) => state.trackTarget(context.state.tracks, id, key, context.state.rowsByTrackId);
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function appendTracks(incoming)", "async function addPaths(") + ";this.append=appendTracks", context);
  context.append([{ path: "/music/B.mp3", filename: "B.mp3", title: "Alpha" }]);
  assert.equal(context.activeCell.row, 1); assert.equal(context.selectionAnchor.row, 1);
  assert.equal(context.state.tracks[context.activeCell.row].id, existing.id);
  assert.equal(context.selectionRect, null);
});

test("a drag after sorted arrival replaces the old nonrectangular selection", () => {
  const selected = new Set([2, 4]);
  const context = {
    selectionRectangleDelta: state.selectionRectangleDelta,
    state: { selected: { clear: () => selected.clear() } }, editable: ["title"],
    selectionRect: null, invalidateSelectionBounds() {}, clearSelectionClasses() {},
    updateSelectionControls() {}, scheduleSelectionControlsRefresh() {},
    paintSelectionRectangles(rectangles, adding) {
      for (const rectangle of rectangles) for (let row = rectangle.firstRow; row <= rectangle.lastRow; row++) {
        if (adding) selected.add(row); else selected.delete(row);
      }
    },
  };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function selectRange(", "function selectCell(") + ';selectRange({ row: 2, key: "title" }, { row: 2, key: "title" })', context);
  assert.deepEqual([...selected], [2]);
});

test("sort preserves stable anchors and requests a non-navigating Find refresh", () => {
  const tracks = [{id: 1, title: "Z"}, {id: 2, title: "A"}];
  let refresh;
  const context = {state: {tracks}, selectionAnchor: {row: 0, key: "title"}, activeCell: {row: 1, key: "artist"},
    compareTracks: (a,b) => a.title.localeCompare(b.title), rebuildTrackIndexes() {}, invalidateSelectionBounds() {},
    targetForTrackId: (id,key) => ({row: tracks.findIndex(t => t.id === id), key}), find: { refreshResults: options => {refresh = options;} }};
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function applyCurrentSort()", "function sortTracks("), context);
  context.applyCurrentSort();
  assert.equal(context.selectionAnchor.row, 1); assert.equal(context.activeCell.row, 0);
  assert.equal(refresh.preserveViewport, true); assert.equal(refresh.reveal, false);
});

function compareHarness(sort) {
  const context = { state: { sort }, tagFieldDefinitions: state.tagFieldDefinitions, constructed: 0, localeCompares: 0 };
  vm.createContext(context);
  vm.runInContext(`
    const RealCollator = Intl.Collator;
    Intl.Collator = class extends RealCollator { constructor(...args) { super(...args); constructed += 1; } };
    String.prototype.localeCompare = function () { localeCompares += 1; return 0; };
    ${functionSource("const trackCollator =", "function applyCurrentSort()")}
  `, context);
  return context;
}

test("track comparison sorts names without regard to case, numbers numerically, and ties by import order", () => {
  const { compareTracks } = compareHarness({ column: "title", direction: 1 });
  const tracks = [
    { originalIndex: 0, title: "track 10" }, { originalIndex: 1, title: "Track 2" },
    { originalIndex: 2, title: "track 2" }, { originalIndex: 3, title: "Alpha" },
  ];
  assert.deepEqual([...tracks].reverse().sort(compareTracks).map(track => track.originalIndex), [3, 1, 2, 0]);
  const descending = compareHarness({ column: "title", direction: -1 });
  assert.deepEqual([...tracks].reverse().sort(descending.compareTracks).map(track => track.originalIndex), [0, 1, 2, 3]);
  const unsorted = compareHarness({ column: null, direction: 0 });
  assert.deepEqual([...tracks].reverse().sort(unsorted.compareTracks).map(track => track.originalIndex), [0, 1, 2, 3]);
});

test("track comparison orders the cover column by whether a track has artwork", () => {
  const { compareTracks } = compareHarness({ column: "cover_path", direction: 1 });
  const tracks = [{ originalIndex: 0, hasArtwork: true }, { originalIndex: 1, hasArtwork: false }, { originalIndex: 2, hasArtwork: true }];
  assert.deepEqual([...tracks].sort(compareTracks).map(track => track.originalIndex), [1, 0, 2]);
});

test("track comparison reuses one collator instead of building one or calling localeCompare per comparison", () => {
  const context = compareHarness({ column: "title", direction: 1 });
  assert.equal(context.constructed, 1);
  const tracks = Array.from({ length: 200 }, (_, index) => ({ originalIndex: index, title: `Song ${(index * 37) % 200}` }));
  tracks.sort(context.compareTracks);
  assert.equal(context.constructed, 1);
  assert.equal(context.localeCompares, 0);
});
