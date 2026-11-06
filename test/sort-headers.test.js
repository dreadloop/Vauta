import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const stylesheet = await readFile(new URL("../styles.css", import.meta.url), "utf8");

test("every sortable column uses a keyboard-operable button with a decorative direction indicator", () => {
  const sortableHeaders = [...html.matchAll(/<th data-column="([^"]+)">([\s\S]*?)<\/th>/g)];

  assert.deepEqual(sortableHeaders.map(match => match[1]), ["cover_path", "title", "artist", "album", "filename"]);
  for (const [, , contents] of sortableHeaders) {
    assert.match(contents, /<button class="column-sort" type="button">/);
    assert.match(contents, /<svg class="sort-indicator"[^>]*aria-hidden="true">/);
  }
});

test("sorting is activated by the header button and exposes only the active direction", () => {
  assert.match(source, /button\.addEventListener\("click"/);
  assert.match(source, /header\.setAttribute\("aria-sort", state\.sort\.direction === 1 \? "ascending" : "descending"\)/);
  assert.match(source, /header\.removeAttribute\("aria-sort"\)/);
  assert.doesNotMatch(source, /header\.addEventListener\("click", \(\) => sortTracks/);
});

test("sort indicators reserve space without appearing on inactive columns", () => {
  assert.match(stylesheet, /\.sort-indicator \{[^}]*width:\s*12px;[^}]*flex:\s*none;[^}]*opacity:\s*0;/);
  assert.match(stylesheet, /th\[data-column\]:hover \.sort-indicator,\s*th\[data-column\]:focus-within \.sort-indicator \{[^}]*opacity:\s*0\.55;/);
  assert.match(stylesheet, /th\[aria-sort="ascending"\],\s*th\[aria-sort="descending"\] \{[^}]*background:\s*var\(--selected\);[^}]*color:\s*var\(--text\);[^}]*box-shadow:\s*inset 0 -2px 0 var\(--accent\);/);
  assert.match(stylesheet, /th\[data-column\]\[aria-sort="ascending"\] \.sort-indicator,\s*th\[data-column\]\[aria-sort="descending"\] \.sort-indicator \{[^}]*opacity:\s*1;/);
  assert.doesNotMatch(stylesheet, /aria-sort[^}]+\.sort-indicator[^}]+color:/);
  assert.match(stylesheet, /th\[aria-sort="descending"\] \.sort-indicator \{[^}]*transform:\s*rotate\(180deg\);/);
  assert.match(stylesheet, /\.column-sort:focus-visible \{[^}]*outline:\s*2px solid var\(--accent\);/);
});

test("track comparison uses one hoisted collator instead of per-call localeCompare", () => {
  assert.match(source, /const trackCollator = new Intl\.Collator\(undefined, \{ sensitivity: "base", numeric: true \}\)/);
  assert.match(source, /const trackFieldByColumn = new Map\([\s\S]+?Object\.entries\(tagFieldDefinitions\)[\s\S]+?\[definition\.column, field\]/);
  const compareTracks = source.slice(source.indexOf("function compareTracks"), source.indexOf("function applyCurrentSort"));
  assert.match(compareTracks, /const field = trackFieldByColumn\.get\(column\) \|\| column/);
  assert.match(compareTracks, /trackCollator\.compare\(leftValue, rightValue\)/);
  assert.doesNotMatch(compareTracks, /localeCompare/);
  assert.doesNotMatch(compareTracks, /new Intl\.Collator/);
});

function functionSource(start, end) { return sourceSection(source, start, end); }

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
