import assert from "node:assert/strict";
import test from "node:test";
import { fieldMaskIncludes, findReplaceUndoBytes, maxFindReplaceUndoBytes } from "../track-state.js";
import { fakeElement } from "./helpers/fake-dom.js";
import { findHarness, makeTrack } from "./helpers/find-replace.js";

const needleTracks = () => [
  makeTrack(1, { title: "Needle one", artist: "Band" }),
  makeTrack(2, { title: "other", artist: "needle two" }),
  makeTrack(3, { title: "Needle three", album: "needle album" }),
];
// Four matches in grid order: 1:title, 2:artist, 3:title, 3:album.
const matchIds = harness => harness.find.state.matches.map(match => `${match.trackId}:${match.key}`);
const openWithQuery = (harness, query = "needle") => {
  harness.openFind();
  harness.typeQuery(query);
  return harness;
};
const imeEvents = [{ isComposing: true }, { keyCode: 229 }];

test("opening Find shows the bar, marks the toolbar button expanded, and selects the query", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.dom.document.activeElement = h.elements.grid;
  h.openFind();
  const { findBar, findAction, findQuery } = h.elements;
  assert.equal(h.find.state.open, true);
  assert.equal(findBar.classes.has("hidden"), false);
  assert.equal(findAction.getAttribute("aria-expanded"), "true");
  assert(h.dom.document.body.classes.has("find-open"));
  assert.equal(findQuery.focusCount, 1);
  assert.equal(findQuery.selectCount, 1);
  assert.equal(h.elements.replaceRow.classes.has("hidden"), true);
  assert.equal(h.elements.findBar.getAttribute("aria-label"), "Find tracks");
});

test("opening Replace focuses the replacement input only when a query is already typed", () => {
  const h = findHarness({ tracks: needleTracks() });
  const { findQuery, replaceQuery } = h.elements;
  h.openFind({ replace: true });
  assert.equal(h.dom.document.activeElement, findQuery, "an empty query keeps focus on the query input");
  assert.equal(replaceQuery.focusCount, 0);
  assert.equal(findQuery.selectCount, 1);
  assert.equal(h.elements.replaceRow.classes.has("hidden"), false);
  assert.equal(h.elements.findBar.getAttribute("aria-label"), "Find and replace tracks");
  assert(h.dom.document.body.classes.has("find-replace-open"));

  h.typeQuery("needle");
  h.openFind({ replace: true });
  assert.equal(h.dom.document.activeElement, replaceQuery, "a typed query moves focus to the replacement input");
  assert.equal(replaceQuery.selectCount, 1);
});

test("reopening Find with Replace hidden returns focus to the query input", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind({ replace: true });
  h.typeQuery("needle");
  h.openFind({ replace: false });
  assert.equal(h.dom.document.activeElement, h.elements.findQuery);
  assert.equal(h.elements.replaceRow.classes.has("hidden"), true);
  assert.equal(h.find.state.replaceOpen, false);
});

test("opening Find is refused while a modal is open", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.dom.document.modalOpen = true;
  h.openFind();
  assert.equal(h.find.state.open, false);
  assert.equal(h.elements.findQuery.focusCount, 0);
});

test("closing Find clears the replacement text, hides the bar, and returns focus to the opener", () => {
  const h = findHarness({ tracks: needleTracks() });
  const opener = fakeElement(h.dom, { name: "opener" });
  h.dom.document.activeElement = opener;
  h.openFind({ replace: true });
  h.typeReplacement("temporary");
  assert.equal(h.find.state.replacement, "temporary");
  h.elements.closeButton.onclick();
  assert.equal(h.find.state.open, false);
  assert.equal(h.find.state.replaceOpen, false);
  assert.equal(h.find.state.replacement, "");
  assert.equal(h.elements.replaceQuery.value, "");
  assert.equal(h.elements.findBar.classes.has("hidden"), true);
  assert.equal(h.elements.replaceRow.classes.has("hidden"), true);
  assert.equal(h.elements.toggleReplace.getAttribute("aria-expanded"), "false");
  assert.equal(h.elements.findAction.getAttribute("aria-expanded"), "false");
  assert.equal(h.elements.findBar.getAttribute("aria-label"), "Find tracks");
  assert(!h.dom.document.body.classes.has("find-open"));
  assert(!h.dom.document.body.classes.has("find-replace-open"));
  assert.equal(h.dom.document.activeElement, opener);
});

test("closing Find falls back to the grid, then to the Find button, when the opener is gone", () => {
  for (const [tracks, expected] of [[needleTracks(), "grid"], [[], "findAction"]]) {
    const h = findHarness({ tracks });
    const opener = fakeElement(h.dom, { name: "opener" });
    opener.isConnected = false;
    h.dom.document.activeElement = opener;
    h.openFind();
    h.elements.closeButton.onclick();
    assert.equal(h.dom.document.activeElement, h.elements[expected]);
  }
});

test("closing Find when it is already closed does nothing", () => {
  const h = findHarness({ tracks: needleTracks() });
  const before = h.log.renders;
  h.elements.closeButton.onclick();
  assert.equal(h.log.renders, before);
  assert.equal(h.dom.document.activeElement, null);
});

test("the Find button toggles the bar and respects modal ownership", () => {
  const h = findHarness({ tracks: needleTracks() });
  const { findAction } = h.elements;
  findAction.onclick();
  assert.equal(h.find.state.open, true);
  findAction.onclick();
  assert.equal(h.find.state.open, false);
  findAction.onclick();
  assert.equal(h.find.state.open, true);
  h.dom.document.modalOpen = true;
  findAction.onclick();
  assert.equal(h.find.state.open, true, "a modal blocks the toggle in both directions");
});

test("hiding Replace clears the replacement and keeps the toggle's label and icon", () => {
  const h = findHarness({ tracks: needleTracks() });
  const attributes = [];
  const { toggleReplace } = h.elements;
  Object.defineProperty(toggleReplace, "textContent", { set() { assert.fail("Expansion must preserve the label and SVG children"); } });
  const setAttribute = toggleReplace.setAttribute;
  toggleReplace.setAttribute = (key, value) => { attributes.push([key, value]); setAttribute(key, value); };
  h.openFind();
  for (const open of [true, false, true]) {
    toggleReplace.onclick();
    assert.equal(h.find.state.replaceOpen, open);
  }
  assert.deepEqual(attributes.map(([, value]) => value), ["false", "true", "false", "true"]);
  h.typeReplacement("temporary");
  toggleReplace.onclick();
  assert.equal(h.find.state.replaceOpen, false);
  assert.equal(h.find.state.replacement, "");
  assert.equal(h.elements.replaceQuery.value, "");
  assert.equal(h.dom.document.activeElement, h.elements.findQuery, "hiding Replace focuses the query input");
});

test("the Replace toggle focuses the replacement input when it opens", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind();
  h.elements.toggleReplace.onclick();
  assert.equal(h.find.state.replaceOpen, true);
  assert.equal(h.dom.document.activeElement, h.elements.replaceQuery);
});

test("result text is empty without a query, then reports no matches, a count, or the position", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind();
  assert.equal(h.results(), "");
  h.typeQuery("zzz");
  assert.equal(h.results(), "No matching fields");
  h.typeQuery("needle");
  assert.equal(h.results(), "1 of 4");
  h.typeQuery("");
  assert.equal(h.results(), "");
});

test("a detached match reports a count until navigation resumes", () => {
  const h = openWithQuery(findHarness({ tracks: [makeTrack(1, { title: "Needle" }), makeTrack(2, { title: "Needle" }), makeTrack(3, { title: "Needle" })] }));
  const detach = id => {
    h.state.tracksById.get(id).title = "plain";
    h.find.invalidateSearchText(id);
    h.find.refreshResults({ preserveViewport: true, reveal: false });
  };
  detach(1);
  assert.equal(h.results(), "2 matching fields");
  h.elements.findNext.onclick();
  assert.equal(h.results(), "1 of 2");
  detach(2);
  assert.equal(h.results(), "1 matching field");
  h.elements.findNext.onclick();
  assert.equal(h.results(), "1 of 1");
});

test("Replace all keeps its icon and shows the match count", () => {
  const h = findHarness({ tracks: needleTracks() });
  const { replaceAll } = h.elements;
  Object.defineProperty(replaceAll, "textContent", { set() { assert.fail("Count updates must preserve the icon"); } });
  h.openFind();
  assert.equal(h.spanLabel.textContent, "Replace all");
  assert.equal(replaceAll.disabled, true);
  for (const [query, label, disabled] of [["needle", "Replace all (4)", false], ["Needle three", "Replace all (1)", false], ["zzz", "Replace all", true]]) {
    h.typeQuery(query);
    assert.equal(h.spanLabel.textContent, label);
    assert.equal(replaceAll.disabled, disabled);
  }
});

test("navigation and Replace controls follow the matches and the save and revert state", () => {
  const h = findHarness({ tracks: needleTracks() });
  const { findPrevious, findNext, replaceCurrent, replaceAll } = h.elements;
  h.openFind();
  assert.deepEqual([findPrevious.disabled, findNext.disabled, replaceCurrent.disabled, replaceAll.disabled], [true, true, true, true]);
  h.typeQuery("needle");
  assert.deepEqual([findPrevious.disabled, findNext.disabled, replaceCurrent.disabled, replaceAll.disabled], [false, false, false, false]);

  h.env.busy = true;
  h.find.updateControls();
  assert.deepEqual([findPrevious.disabled, findNext.disabled], [false, false], "navigation stays available while busy");
  assert.deepEqual([replaceCurrent.disabled, replaceAll.disabled], [true, true], "Replace is disabled while saving or reverting");

  h.env.busy = false;
  h.find.updateControls();
  assert.deepEqual([replaceCurrent.disabled, replaceAll.disabled], [false, false]);

  h.find.state.currentIndex = -1;
  h.find.updateControls();
  assert.deepEqual([replaceCurrent.disabled, replaceAll.disabled], [true, false], "Replace and next needs a current match");
});

test("Replace does nothing while saving or reverting", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.typeReplacement("pin");
  h.env.busy = true;
  h.elements.replaceCurrent.onclick();
  h.elements.replaceAll.onclick();
  assert.deepEqual(h.log.applied, []);
  assert.deepEqual(h.log.records, []);
  assert.deepEqual(h.log.statuses, []);
  assert.equal(h.state.tracks[0].title, "Needle one");
});

test("Replace with an empty query or no match does nothing", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind();
  h.elements.replaceAll.onclick();
  h.elements.replaceCurrent.onclick();
  h.typeQuery("zzz");
  h.elements.replaceAll.onclick();
  assert.deepEqual([h.log.applied, h.log.records, h.log.statuses], [[], [], []]);
});

test("the match case button and field selector rescan with their own scope", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }), "Needle");
  assert.equal(h.find.state.matches.length, 4);
  h.elements.findMatchCase.onclick();
  assert.equal(h.find.state.caseSensitive, true);
  assert.equal(h.elements.findMatchCase.getAttribute("aria-pressed"), "true");
  assert.deepEqual(matchIds(h), ["1:title", "3:title"]);
  h.elements.findMatchCase.onclick();
  assert.equal(h.elements.findMatchCase.getAttribute("aria-pressed"), "false");
  assert.equal(h.find.state.matches.length, 4);

  h.elements.findField.emit("change", { target: { value: "artist" } });
  assert.equal(h.find.state.field, "artist");
  assert.deepEqual(matchIds(h), ["2:artist"]);
});

test("Empty mode disables the query and Match case but keeps the query text", () => {
  const h = findHarness({ tracks: [makeTrack(1, { title: "", artist: " ", album: "Set" }), makeTrack(2, { title: "Filled", artist: "Set", album: "Set" })] });
  h.openFind();
  h.typeQuery("filled");
  assert.deepEqual(matchIds(h), ["2:title"]);

  h.elements.findEmpty.onclick();

  assert.equal(h.find.state.emptyFields, true);
  assert.equal(h.elements.findEmpty.getAttribute("aria-pressed"), "true");
  assert.equal(h.elements.findQuery.disabled, true);
  assert.equal(h.elements.findMatchCase.disabled, true);
  assert.equal(h.elements.findQuery.classes.has("hidden"), false, "the query stays visible");
  assert.equal(h.elements.findMatchCase.classes.has("hidden"), false, "Match case stays visible");
  assert.equal(h.elements.findBar.classes.has("hidden"), false);
  assert.equal(h.elements.findQuery.value, "filled", "the query is kept for switching back");
  assert.deepEqual(matchIds(h), ["1:title", "1:artist"]);
  assert.equal(h.results(), "1 of 2");

  h.elements.findEmpty.onclick();

  assert.equal(h.find.state.emptyFields, false);
  assert.equal(h.elements.findEmpty.getAttribute("aria-pressed"), "false");
  assert.equal(h.elements.findQuery.disabled, false);
  assert.equal(h.elements.findMatchCase.disabled, false);
  assert.deepEqual(matchIds(h), ["2:title"], "the kept query applies again");
  assert.equal(h.results(), "1 of 1");
});

test("Empty mode reports empty counts, then no empty fields", () => {
  const h = findHarness({ tracks: [makeTrack(1, { title: "", artist: "", album: "Set" }), makeTrack(2, { title: "Set", artist: "Set", album: "Set" })] });
  h.openFind();
  h.elements.findEmpty.onclick();
  assert.equal(h.results(), "1 of 2");

  h.state.tracks[0].title = "Set";
  h.find.refreshResults({ preserveViewport: true, reveal: false });
  assert.equal(h.results(), "1 empty field");

  h.state.tracks[0].artist = "Set";
  h.find.refreshResults({ preserveViewport: true, reveal: false });
  assert.equal(h.results(), "No empty fields");
});

test("Empty mode disables Filename and moves an existing Filename scope to all fields", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind();
  h.elements.findField.emit("change", { target: { value: "filename" } });
  assert.equal(h.find.state.field, "filename");

  h.elements.findEmpty.onclick();

  assert.equal(h.find.state.field, "all");
  assert.equal(h.elements.findField.value, "all");
  h.find.rebuildFieldOptions();
  assert.equal(h.elements.findField.children.find(option => option.value === "filename").disabled, true);
  assert.equal(h.elements.findField.children.find(option => option.value === "title").disabled, false);
});

test("Empty mode relabels Replace and enables fill only for one chosen field and real text", () => {
  const h = findHarness({ tracks: [makeTrack(1, { title: "", artist: "", album: "" })] });
  h.openFind();
  h.elements.toggleReplace.onclick();
  assert.equal(h.elements.replaceLabel.textContent, "Replace");
  assert.equal(h.elements.replaceQuery.placeholder, "Replacement text");

  h.elements.findEmpty.onclick();
  assert.equal(h.elements.replaceLabel.textContent, "Fill");
  assert.equal(h.elements.replaceQuery.placeholder, "Fill text");
  h.typeReplacement("Filled");
  assert.equal(h.elements.replaceCurrent.querySelector("span").textContent, "Fill and next");
  assert.equal(h.elements.replaceAll.querySelector("span").textContent, "Fill all (3)");
  assert.equal(h.elements.replaceCurrent.disabled, true);
  assert.equal(h.elements.replaceAll.disabled, true);
  assert.equal(h.elements.replaceCurrent.getAttribute("title"), "Choose a field to fill");
  assert.equal(h.elements.replaceAll.getAttribute("title"), "Choose a field to fill");

  h.elements.findField.emit("change", { target: { value: "title" } });
  assert.equal(h.elements.replaceCurrent.disabled, false);
  assert.equal(h.elements.replaceAll.disabled, false);
  assert.equal(h.elements.replaceAll.getAttribute("title"), null);

  h.typeReplacement("   ");
  assert.equal(h.elements.replaceCurrent.disabled, true);
  assert.equal(h.elements.replaceAll.disabled, true);

  h.typeReplacement("Filled");
  h.env.busy = true;
  h.find.updateControls();
  assert.equal(h.elements.replaceCurrent.disabled, true);
  assert.equal(h.elements.replaceAll.disabled, true);
});

test("Fill all applies the scoped empty fields as one undoable patch", () => {
  const tracks = [
    makeTrack(1, { title: "" }),
    makeTrack(2, { title: "   " }),
    makeTrack(3, { title: "Set" }),
  ];
  const h = findHarness({ tracks });
  h.openFind();
  h.elements.toggleReplace.onclick();
  h.elements.findEmpty.onclick();
  h.elements.findField.emit("change", { target: { value: "title" } });
  h.typeReplacement("Filled title");
  assert.equal(h.elements.replaceAll.querySelector("span").textContent, "Fill all (2)");

  h.elements.replaceAll.onclick();

  assert.equal(h.log.records.length, 1);
  assert.deepEqual(h.log.records[0].changes.map(change => change.id), [1, 2]);
  assert.deepEqual(h.state.tracks.map(track => track.title), ["Filled title", "Filled title", "Set"]);
  assert.deepEqual(h.log.statuses, ["Filled 2 fields across 2 tracks."]);
  assert.equal(h.results(), "No empty fields");
});

test("Fill and next fills the current field and advances to the next empty one", () => {
  const tracks = [makeTrack(1, { title: "" }), makeTrack(2, { title: "" }), makeTrack(3, { title: "" })];
  const h = findHarness({ tracks });
  h.openFind();
  h.elements.toggleReplace.onclick();
  h.elements.findEmpty.onclick();
  h.elements.findField.emit("change", { target: { value: "title" } });
  h.typeReplacement("Filled");

  h.elements.replaceCurrent.onclick();

  assert.equal(h.state.tracks[0].title, "Filled");
  assert.equal(h.state.tracks[1].title, "");
  assert.deepEqual(h.log.records[0].changes.map(change => change.id), [1]);
  assert.deepEqual(h.log.statuses, ["Filled 1 field across 1 track."]);
  assert.equal(h.find.currentMatchId(), "2:title");
  assert.equal(h.results(), "1 of 2");
});

test("Fill ignores a stale target and reports that nothing would change", () => {
  const h = findHarness({ tracks: [makeTrack(1, { title: "" })] });
  h.openFind();
  h.elements.toggleReplace.onclick();
  h.elements.findEmpty.onclick();
  h.elements.findField.emit("change", { target: { value: "title" } });
  h.typeReplacement("Filled");
  h.state.tracks[0].title = "Set elsewhere";

  h.elements.replaceCurrent.onclick();

  assert.deepEqual([h.log.applied, h.log.records], [[], []]);
  assert.deepEqual(h.log.statuses, ["No empty fields would change."]);
});

test("Fill stays disabled after reopening Find because the fill text was cleared", () => {
  const h = findHarness({ tracks: [makeTrack(1, { title: "" })] });
  h.openFind();
  h.elements.toggleReplace.onclick();
  h.elements.findEmpty.onclick();
  h.elements.findField.emit("change", { target: { value: "title" } });
  h.typeReplacement("Filled");
  assert.equal(h.elements.replaceAll.disabled, false);

  h.elements.closeButton.onclick();
  h.openFind({ replace: true });

  assert.equal(h.elements.replaceQuery.value, "");
  assert.equal(h.elements.replaceCurrent.disabled, true);
  assert.equal(h.elements.replaceAll.disabled, true);
});

test("opening Find in Empty mode focuses the toggle or the fill input, never the disabled query", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind();
  h.elements.findEmpty.onclick();
  h.elements.closeButton.onclick();
  h.openFind();
  assert.equal(h.dom.document.activeElement, h.elements.findEmpty);
  h.elements.toggleReplace.onclick();
  h.elements.closeButton.onclick();
  h.openFind({ replace: true });
  assert.equal(h.dom.document.activeElement, h.elements.replaceQuery);
});

test("mounted cells show matches by stable identity and the current match is marked", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  assert.deepEqual(h.cellClasses(1, "title"), ["find-current", "find-match"]);
  assert.equal(h.cells.get(1).get("title").getAttribute("aria-current"), "true");
  assert.deepEqual(h.cellClasses(2, "artist"), ["find-match"]);
  assert.deepEqual(h.cellClasses(1, "artist"), []);
  assert(fieldMaskIncludes(h.find.state.matchMasks, 3, "album", h.env.searchable));
  assert(!fieldMaskIncludes(h.find.state.matchMasks, 1, "artist", h.env.searchable));

  h.elements.findNext.onclick();
  assert.deepEqual(h.cellClasses(1, "title"), ["find-match"]);
  assert.equal(h.cells.get(1).get("title").getAttribute("aria-current"), null);
  assert.deepEqual(h.cellClasses(2, "artist"), ["find-current", "find-match"]);
  assert.equal(h.cells.get(2).get("artist").getAttribute("aria-current"), "true");
  assert.equal(h.find.currentMatchId(), "2:artist");
});

test("virtualized rows outside the mounted range are skipped and decorated when mounted", () => {
  const h = findHarness({ tracks: needleTracks(), mountedRows: [1] });
  openWithQuery(h);
  assert.equal(h.cells.has(3), false);
  h.env.mountedRows = null;
  h.mountCells();
  h.find.refreshHighlights();
  assert.deepEqual(h.cellClasses(3, "album"), ["find-match"]);
});

test("closing Find removes every highlight and later refreshes leave cells alone", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.elements.closeButton.onclick();
  for (const [id, key] of [[1, "title"], [2, "artist"], [3, "title"], [3, "album"]]) {
    assert.deepEqual(h.cellClasses(id, key), []);
    assert.equal(h.cells.get(id).get(key).getAttribute("aria-current"), null);
  }
  assert.equal(h.find.state.findHighlightsDirty, false);
  h.cells.get(1).get("title").classes.add("find-match");
  h.find.refreshHighlights();
  assert.deepEqual(h.cellClasses(1, "title"), ["find-match"], "a closed Find skips the traversal");
});

test("while Find is closed a refresh defers the scan until Find opens again", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.elements.closeButton.onclick();
  h.state.tracks[1].artist = "gone";
  h.find.invalidateSearchText(2);
  h.find.refreshResults({ preserveViewport: true, reveal: false });
  assert.equal(h.find.state.resultsDirty, true);
  assert.equal(h.find.state.matches.length, 4, "no scan runs while Find is closed");
  h.openFind();
  assert.equal(h.find.state.resultsDirty, false);
  assert.deepEqual(matchIds(h), ["1:title", "3:title", "3:album"]);
});

test("Enter and Shift+Enter in the query input move to the next and previous match and wrap", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  const { findQuery } = h.elements;
  const forward = h.key(findQuery, "Enter");
  assert.equal(forward.prevented && forward.stopped, true);
  assert.equal(h.find.currentMatchId(), "2:artist");
  h.key(findQuery, "Enter");
  h.key(findQuery, "Enter");
  assert.equal(h.find.currentMatchId(), "3:album");
  h.key(findQuery, "Enter");
  assert.equal(h.find.currentMatchId(), "1:title", "next wraps to the first match");
  h.key(findQuery, "Enter", { shiftKey: true });
  assert.equal(h.find.currentMatchId(), "3:album", "previous wraps to the last match");
  h.elements.findPrevious.onclick();
  assert.equal(h.find.currentMatchId(), "3:title");
  h.elements.findNext.onclick();
  assert.equal(h.find.currentMatchId(), "3:album");
});

test("navigation with no matches does nothing", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind();
  h.typeQuery("zzz");
  const renders = h.log.renders;
  h.key(h.elements.findQuery, "Enter");
  assert.equal(h.log.renders, renders);
  assert.equal(h.find.state.currentIndex, -1);
});

test("an edit that removes the current match leaves an anchor that next and previous resume from", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.elements.findNext.onclick();
  h.elements.findNext.onclick();
  assert.equal(h.find.currentMatchId(), "3:title");
  const centeredBefore = h.log.centered.length;
  h.state.tracks[2].title = "nothing";
  h.find.invalidateSearchText(3);
  h.find.refreshResults({ preserveViewport: true, reveal: false });
  assert.equal(h.find.state.currentIndex, -1, "no remaining match is marked current");
  assert.deepEqual(h.find.state.anchor, { trackId: 3, key: "title" });
  assert.equal(h.results(), "3 matching fields");
  assert.equal(h.log.centered.length, centeredBefore, "a mutation-driven refresh does not reposition the viewport");

  h.elements.findNext.onclick();
  assert.equal(h.find.currentMatchId(), "3:album", "next resumes after the anchor");

  h.state.tracks[2].title = "Needle three";
  h.find.invalidateSearchText(3);
  h.find.state.currentIndex = -1;
  h.find.state.anchor = { trackId: 3, key: "title" };
  h.find.refreshResults({ preserveViewport: true, reveal: false });
  assert.equal(h.find.state.currentIndex, 2, "a restored match becomes current again");
});

test("previous resumes before a detached anchor and next wraps past the last match", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.elements.findNext.onclick();
  h.elements.findNext.onclick();
  h.state.tracks[2].title = "nothing";
  h.find.invalidateSearchText(3);
  h.find.refreshResults({ preserveViewport: true, reveal: false });
  h.elements.findPrevious.onclick();
  assert.equal(h.find.currentMatchId(), "2:artist", "previous resumes before the anchor");

  const wrap = openWithQuery(findHarness({ tracks: needleTracks() }));
  wrap.elements.findPrevious.onclick();
  wrap.elements.findPrevious.onclick();
  assert.equal(wrap.find.currentMatchId(), "3:title");
  wrap.elements.findNext.onclick();
  assert.equal(wrap.find.currentMatchId(), "3:album");
  wrap.state.tracks[2].album = "nothing";
  wrap.find.invalidateSearchText(3);
  wrap.find.refreshResults({ preserveViewport: true, reveal: false });
  assert.equal(wrap.find.state.currentIndex, -1);
  wrap.elements.findNext.onclick();
  assert.equal(wrap.find.currentMatchId(), "1:title", "next past the last row wraps to the first match");
  wrap.state.tracks[0].title = "nothing";
  wrap.find.invalidateSearchText(1);
  wrap.find.refreshResults({ preserveViewport: true, reveal: false });
  wrap.elements.findPrevious.onclick();
  assert.equal(wrap.find.currentMatchId(), "3:title", "previous before the first row wraps to the last match");
});

test("a hidden anchor field falls back to the first or last match", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.find.state.currentIndex = -1;
  h.find.state.anchor = { trackId: 99, key: "title" };
  h.elements.findNext.onclick();
  assert.equal(h.find.currentMatchId(), "1:title");
  h.find.state.currentIndex = -1;
  h.find.state.anchor = { trackId: 99, key: "title" };
  h.elements.findPrevious.onclick();
  assert.equal(h.find.currentMatchId(), "3:album");
});

test("navigation centers the row and reveals the match column, but typing never scrolls sideways", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind();
  h.env.centered = true;
  const rendersBefore = h.log.renders;
  h.typeQuery("needle");
  assert.deepEqual(h.log.centered, [0], "a query change centers the first match");
  assert.deepEqual(h.log.revealed, []);
  assert(h.log.renders > rendersBefore, "a viewport move renders the grid");

  h.elements.findNext.onclick();
  assert.deepEqual(h.log.centered, [0, 1]);
  assert.deepEqual(h.log.revealed, ["artist"]);
});

test("a navigation that leaves the viewport in place only refreshes highlights", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  const renders = h.log.renders;
  h.elements.findNext.onclick();
  assert.equal(h.log.renders, renders);
  assert.deepEqual(h.cellClasses(2, "artist"), ["find-current", "find-match"]);
});

test("opening, navigating, and replacing leave the user's cell selection alone", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind({ replace: true });
  h.typeQuery("needle");
  h.elements.findNext.onclick();
  h.typeReplacement("pin");
  h.elements.replaceCurrent.onclick();
  h.elements.replaceAll.onclick();
  h.elements.closeButton.onclick();
  assert.equal(h.selectionUntouched(), true);
});

test("IME composition keys in the query input neither navigate nor close Find", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  for (const ime of imeEvents) {
    for (const key of ["Enter", "Escape"]) {
      const event = h.key(h.elements.findQuery, key, ime);
      assert.equal(event.prevented, false);
      assert.equal(event.stopped, false);
    }
  }
  assert.equal(h.find.currentMatchId(), "1:title");
  assert.equal(h.find.state.open, true);
  h.key(h.elements.findQuery, "Enter", { isComposing: false, keyCode: 13 });
  assert.equal(h.find.currentMatchId(), "2:artist", "a committed Enter navigates");
});

test("IME composition keys in the replacement input do not replace or close Find", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.openFind({ replace: true });
  h.typeReplacement("pin");
  for (const ime of imeEvents) {
    for (const key of ["Enter", "Escape"]) {
      const event = h.key(h.elements.replaceQuery, key, ime);
      assert.equal(event.prevented, false);
    }
  }
  assert.equal(h.elements.replaceCurrent.clickCount, 0);
  assert.deepEqual(h.log.applied, []);
  assert.equal(h.find.state.open, true);
  assert.equal(h.state.tracks[0].title, "Needle one");
});

test("Enter in the replacement input presses Replace and next, and Escape closes Find", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.openFind({ replace: true });
  h.typeReplacement("pin");
  const enter = h.key(h.elements.replaceQuery, "Enter");
  assert.equal(enter.prevented && enter.stopped, true);
  assert.equal(h.elements.replaceCurrent.clickCount, 1);
  assert.equal(h.state.tracks[0].title, "pin one");
  const escape = h.key(h.elements.replaceQuery, "Escape");
  assert.equal(escape.prevented && escape.stopped, true);
  assert.equal(h.find.state.open, false);
});

test("Escape in the query input closes Find", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  const event = h.key(h.elements.findQuery, "Escape");
  assert.equal(event.prevented && event.stopped, true);
  assert.equal(h.find.state.open, false);
});

test("Escape on another Find control closes Find, but not when the event comes from an input", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  const other = h.key(h.elements.findBar, "Escape", { target: h.elements.findNext });
  assert.equal(other.prevented && other.stopped, true);
  assert.equal(h.find.state.open, false);

  h.openFind();
  for (const input of [h.elements.findQuery, h.elements.replaceQuery]) {
    const event = h.key(h.elements.findBar, "Escape", { target: input });
    assert.equal(event.prevented, false);
  }
  assert.equal(h.find.state.open, true);
  const tab = h.key(h.elements.findBar, "Tab", { target: h.elements.findNext });
  assert.equal(tab.prevented, false);
});

test("the document Escape handler closes Find unless a modal or another handler owns the key", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  assert.equal(h.documentKey("Enter").prevented, false);
  h.documentKey("Escape", { defaultPrevented: true });
  assert.equal(h.find.state.open, true, "an earlier handler already consumed Escape");
  h.dom.document.modalOpen = true;
  assert.equal(h.documentKey("Escape").prevented, false);
  assert.equal(h.find.state.open, true, "a modal owns Escape");
  h.dom.document.modalOpen = false;
  const event = h.documentKey("Escape");
  assert.equal(event.prevented, true);
  assert.equal(h.find.state.open, false);
  assert.equal(h.documentKey("Escape").prevented, false, "closed Find leaves Escape alone");
});

test("Replace and next replaces the current match as one patch and moves on", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.typeReplacement("pin");
  h.elements.replaceCurrent.onclick();
  assert.equal(h.state.tracks[0].title, "pin one");
  assert.equal(h.state.tracks[1].artist, "needle two");
  assert.equal(h.log.records.length, 1);
  assert.deepEqual(h.log.records[0].changes.map(change => change.id), [1]);
  assert.equal(h.find.currentMatchId(), "2:artist", "the current match advances after the replacement");
  assert.deepEqual(h.log.statuses, ["Replaced text in 1 field across 1 track."]);
  assert.equal(h.log.controls, 1);
});

test("Replace all applies every match as one undoable patch without moving the viewport", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.typeReplacement("pin");
  const centered = h.log.centered.length;
  h.elements.replaceAll.onclick();
  assert.equal(h.log.records.length, 1, "one undo entry for the whole replacement");
  assert.equal(h.state.undo.length, 1);
  assert.deepEqual(h.log.records[0].changes.map(change => change.id), [1, 2, 3]);
  assert.deepEqual(h.state.tracks.map(track => [track.title, track.artist, track.album]), [
    ["pin one", "Band", ""], ["other", "pin two", ""], ["pin three", "", "pin album"],
  ]);
  assert.deepEqual(h.log.statuses, ["Replaced text in 4 fields across 3 tracks."]);
  assert.equal(h.log.centered.length, centered);
  assert.deepEqual(h.log.order.filter(step => step !== "render"), ["applyAction", "record"]);
  assert.equal(h.log.cleared, 0);
  assert.equal(h.find.state.matches.length, 0, "the patched fields no longer match");
});

test("the replacement counts use the singular for one field on one track", () => {
  const h = openWithQuery(findHarness({ tracks: [makeTrack(1, { title: "Needle" })] }));
  h.typeReplacement("x");
  h.elements.replaceAll.onclick();
  assert.deepEqual(h.log.statuses, ["Replaced text in 1 field across 1 track."]);
});

test("a rejected patch records nothing, clears no history, and reports no replacement", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.typeReplacement("pin");
  h.env.applyResult = false;
  h.elements.replaceAll.onclick();
  assert.deepEqual([h.log.records, h.log.cleared, h.log.statuses, h.log.controls], [[], 0, [], 0]);
  assert.equal(h.state.tracks[0].title, "Needle one");
});

test("a replacement that changes nothing says so and still advances Replace and next", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind();
  h.elements.findMatchCase.onclick();
  h.typeQuery("Needle");
  h.typeReplacement("Needle");
  assert.equal(h.find.currentMatchId(), "1:title");
  h.elements.replaceCurrent.onclick();
  assert.deepEqual(h.log.statuses, ["No matching fields would change."]);
  assert.equal(h.find.currentMatchId(), "3:title");
  h.elements.replaceAll.onclick();
  assert.deepEqual(h.log.statuses, ["No matching fields would change.", "No matching fields would change."]);
  assert.equal(h.find.currentMatchId(), "3:title", "Replace all does not move the current match");
  assert.deepEqual([h.log.applied, h.log.records, h.log.controls], [[], [], 0]);
});

test("a replacement the planner rejects reports an error and applies nothing", () => {
  const h = findHarness({ tracks: [makeTrack(1, { filename: "a.mp3" })] });
  h.openFind();
  h.elements.findField.emit("change", { target: { value: "filename" } });
  h.typeQuery("a");
  assert.equal(h.find.state.matches.length, 1);
  h.elements.replaceAll.onclick();
  assert.deepEqual(h.log.errors, [["Could not replace text.", "Filename cannot be empty."]]);
  assert.deepEqual([h.log.applied, h.log.records, h.log.statuses], [[], [], []]);
  assert.equal(h.state.tracks[0].filename, "a.mp3");
});

// A plan whose before and after text exceeds the undo budget: 140 tracks of
// 64 KiB each. One match per title keeps the budget size without making the
// search find millions of matches.
function oversizedTracks() {
  return Array.from({ length: 140 }, (_, index) => makeTrack(index + 1, { title: `a${"x".repeat(65_535)}` }));
}

test("a replacement beyond the undo budget asks first and changes nothing until confirmed", () => {
  const h = openWithQuery(findHarness({ tracks: oversizedTracks() }), "a");
  h.typeReplacement("b");
  h.elements.replaceAll.onclick();
  assert.deepEqual(h.log.modals, ["show"]);
  assert.equal(h.elements.replaceUndoModal.classes.has("hidden"), false);
  assert.equal(h.elements.replaceUndoWarning.textContent,
    `Replacing text in ${(140).toLocaleString()} fields exceeds the undo limit. `
    + "Narrow your search, or continue without undo and clear the undo and redo history. "
    + "Files change only when you save.");
  assert.deepEqual([h.log.applied, h.log.records, h.log.cleared, h.log.statuses], [[], [], 0, []]);
  assert.equal(h.state.tracks[0].title[0], "a");
});

test("the oversized fixture really exceeds the undo budget", () => {
  const h = openWithQuery(findHarness({ tracks: oversizedTracks() }), "a");
  h.typeReplacement("b");
  h.elements.replaceAll.onclick();
  const action = {
    type: "patch",
    changes: h.state.tracks.map(track => ({ id: track.id, before: { title: track.title }, after: { title: track.title.replaceAll("a", "b") } })),
  };
  assert(findReplaceUndoBytes(action) > maxFindReplaceUndoBytes);
});

test("confirming an oversized replacement clears history, applies the patch, and records nothing", () => {
  const h = openWithQuery(findHarness({ tracks: oversizedTracks() }), "a");
  h.typeReplacement("b");
  h.state.undo.push({ type: "patch", changes: [] });
  h.elements.replaceAll.onclick();
  h.elements.confirmReplaceWithoutUndo.onclick();
  assert.deepEqual(h.log.modals, ["show", "hide"]);
  assert.equal(h.elements.replaceUndoModal.classes.has("hidden"), true);
  assert.deepEqual(h.log.order.filter(step => step !== "render"), ["applyAction", "clearHistory"]);
  assert.equal(h.log.records.length, 0);
  assert.equal(h.state.undo.length, 0);
  assert.equal(h.state.tracks[0].title[0], "b");
  assert.deepEqual(h.log.statuses, ["Replaced text in 140 fields across 140 tracks."]);
  h.elements.confirmReplaceWithoutUndo.onclick();
  assert.equal(h.log.applied.length, 1, "a second confirmation has nothing pending");
});

test("a rejected non-undoable replacement keeps the history stacks", () => {
  const h = openWithQuery(findHarness({ tracks: oversizedTracks() }), "a");
  h.typeReplacement("b");
  h.state.undo.push({ type: "patch", changes: [] });
  h.elements.replaceAll.onclick();
  h.env.applyResult = false;
  h.elements.confirmReplaceWithoutUndo.onclick();
  assert.equal(h.log.cleared, 0);
  assert.equal(h.state.undo.length, 1);
  assert.deepEqual(h.log.statuses, []);
});

test("cancelling, clicking the backdrop, or pressing Escape dismisses an oversized replacement", () => {
  const attempts = [
    h => h.elements.cancelReplaceWithoutUndo.onclick(),
    h => h.elements.replaceUndoModal.emit("pointerdown", { target: h.elements.replaceUndoModal }),
    h => {
      const event = h.documentKey("Escape");
      assert.equal(event.prevented, true);
    },
  ];
  for (const dismiss of attempts) {
    const h = openWithQuery(findHarness({ tracks: oversizedTracks() }), "a");
    h.typeReplacement("b");
    h.elements.replaceAll.onclick();
    dismiss(h);
    assert.deepEqual(h.log.modals, ["show", "hide"]);
    assert.equal(h.find.state.open, true, "Escape closes the dialog and leaves Find open");
    h.elements.confirmReplaceWithoutUndo.onclick();
    assert.deepEqual([h.log.applied, h.log.cleared], [[], 0], "a dismissed replacement cannot be confirmed later");
  }
});

test("a pointer press inside the dialog does not dismiss it, and Escape is ignored while it is hidden", () => {
  const h = openWithQuery(findHarness({ tracks: oversizedTracks() }), "a");
  h.typeReplacement("b");
  h.elements.replaceAll.onclick();
  h.elements.replaceUndoModal.emit("pointerdown", { target: h.elements.confirmReplaceWithoutUndo });
  assert.deepEqual(h.log.modals, ["show"]);
  h.elements.replaceUndoModal.classes.add("hidden");
  h.dom.document.modalOpen = false;
  const event = h.documentKey("Escape");
  assert.equal(h.find.state.open, false, "with the dialog hidden Escape closes Find instead");
  assert.equal(event.prevented, true);
});

test("an undoable replacement below the budget never shows the dialog", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.typeReplacement("x".repeat(256));
  h.elements.replaceAll.onclick();
  assert.deepEqual(h.log.modals, []);
  assert.equal(h.log.records.length, 1);
});

test("the Find menu opens, closes the Tools menu, and blocks while a modal is open", () => {
  const h = findHarness({ tracks: needleTracks() });
  const { findMenu, findMenuAction } = h.elements;
  const click = () => {
    const event = { stopped: false, stopPropagation() { this.stopped = true; } };
    findMenuAction.onclick(event);
    return event;
  };
  assert.equal(click().stopped, true);
  assert.equal(findMenu.classes.has("hidden"), false);
  assert.equal(findMenuAction.getAttribute("aria-expanded"), "true");
  assert.equal(h.log.closedTools, 1);
  click();
  assert.equal(findMenu.classes.has("hidden"), true);
  assert.equal(findMenuAction.getAttribute("aria-expanded"), "false");
  assert.equal(h.dom.document.activeElement, findMenuAction, "closing from the trigger returns focus to it");
  h.dom.document.modalOpen = true;
  click();
  assert.equal(findMenu.classes.has("hidden"), true);
});

test("the Find menu items open Find or Find and replace and return focus to the menu button", () => {
  for (const [mode, replace] of [["find", false], ["replace", true]]) {
    const h = openWithQuery(findHarness({ tracks: needleTracks() }));
    h.elements.closeButton.onclick();
    h.elements.findMenuAction.onclick({ stopPropagation() {} });
    h.elements.findMenu.querySelector(`[data-find-mode="${mode}"]`).onclick();
    assert.equal(h.find.state.open, true);
    assert.equal(h.find.state.replaceOpen, replace);
    assert.equal(h.elements.findMenu.classes.has("hidden"), true, "opening Find closes the menu");
    h.elements.closeButton.onclick();
    assert.equal(h.dom.document.activeElement, h.elements.findMenuAction);
  }
});

test("Arrow keys on the Find menu button open it and focus the first or last item", () => {
  const h = findHarness({ tracks: needleTracks() });
  const [first, last] = h.elements.findMenu.items;
  const down = { key: "ArrowDown", prevented: false, preventDefault() { this.prevented = true; } };
  h.elements.findMenuAction.emit("keydown", down);
  assert.equal(down.prevented, true);
  assert.equal(h.elements.findMenu.classes.has("hidden"), false);
  assert.equal(h.dom.document.activeElement, first);
  h.elements.findMenu.classes.add("hidden");
  h.elements.findMenuAction.emit("keydown", { key: "ArrowUp", preventDefault() {} });
  assert.equal(h.dom.document.activeElement, last);
});

test("the Find menu closes when focus leaves the toolbar or the pointer goes elsewhere", () => {
  const h = findHarness({ tracks: needleTracks() });
  const { findMenu, findMenuAction } = h.elements;
  const outside = fakeElement(h.dom, { name: "outside" });
  const open = () => findMenuAction.onclick({ stopPropagation() {} });

  open();
  h.dom.document.activeElement = findMenuAction;
  findMenu.emit("focusout", {});
  h.dom.runFrames();
  assert.equal(findMenu.classes.has("hidden"), false, "focus moving within the toolbar keeps the menu open");
  h.dom.document.activeElement = outside;
  findMenu.emit("focusout", {});
  h.dom.runFrames();
  assert.equal(findMenu.classes.has("hidden"), true);

  open();
  h.dom.fireDocument("pointerdown", { target: { closest: selector => (selector === ".find-toolbar" ? {} : null) } });
  assert.equal(findMenu.classes.has("hidden"), false, "a press inside the Find toolbar keeps the menu open");
  h.dom.fireDocument("pointerdown", { target: { closest: () => null } });
  assert.equal(findMenu.classes.has("hidden"), true);
});

test("Escape closes the Find menu first and returns focus to its button", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.elements.findMenuAction.onclick({ stopPropagation() {} });
  const event = h.documentKey("Escape");
  assert.equal(event.prevented, true);
  assert.equal(h.elements.findMenu.classes.has("hidden"), true);
  assert.equal(h.dom.document.activeElement, h.elements.findMenuAction);
  assert.equal(h.find.state.open, true, "the same Escape does not also close Find");
});

test("Find menu keyboard navigation moves through the enabled items", () => {
  const h = findHarness({ tracks: needleTracks() });
  const { findMenu } = h.elements;
  const [first, last] = findMenu.items;
  h.dom.document.activeElement = first;
  const down = { key: "ArrowDown", preventDefault() {} };
  findMenu.emit("keydown", down);
  assert.equal(h.dom.document.activeElement, last);
  findMenu.emit("keydown", down);
  assert.equal(h.dom.document.activeElement, first, "ArrowDown wraps");
});

test("the field selector lists the searchable fields and a layout change resets a hidden field", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.find.rebuildFieldOptions();
  assert.deepEqual(h.elements.findField.children.map(option => [option.value, option.textContent]), [
    ["all", "All fields"], ["title", "Title"], ["artist", "Artist"], ["album", "Album"], ["filename", "Filename"],
  ]);
  assert.equal(h.elements.findField.value, "all");

  h.openFind();
  h.elements.findField.emit("change", { target: { value: "artist" } });
  h.find.rebuildFieldOptions();
  assert.equal(h.elements.findField.value, "artist");
  assert.equal(h.find.state.field, "artist");

  h.env.searchable = ["title", "album", "filename"];
  h.find.state.anchor = { trackId: 2, key: "artist" };
  h.find.dropUnsearchableField();
  assert.equal(h.find.state.field, "all");
  assert.equal(h.find.state.anchor, null, "an anchor in a hidden field is dropped");
  h.find.rebuildFieldOptions();
  assert.deepEqual(h.elements.findField.children.map(option => option.value), ["all", "title", "album", "filename"]);

  h.find.state.anchor = { trackId: 2, key: "title" };
  h.find.dropUnsearchableField();
  assert.deepEqual(h.find.state.anchor, { trackId: 2, key: "title" }, "a visible field keeps its anchor");
});

test("a field that is still searchable survives a layout change", () => {
  const h = findHarness({ tracks: needleTracks() });
  h.openFind();
  h.elements.findField.emit("change", { target: { value: "title" } });
  h.find.state.anchor = { trackId: 1, key: "title" };
  h.find.dropUnsearchableField();
  assert.equal(h.find.state.field, "title");
  assert.deepEqual(h.find.state.anchor, { trackId: 1, key: "title" });
});

test("a field change is found only after its folded text is invalidated", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  assert.equal(h.find.state.matches.length, 4);
  h.state.tracks[0].title = "plain";
  h.find.refreshResults({ preserveViewport: true, reveal: false });
  assert.equal(h.find.state.matches.length, 4, "the cached folded text still matches until it is invalidated");
  h.find.invalidateSearchText(1);
  h.find.refreshResults({ preserveViewport: true, reveal: false });
  assert.equal(h.find.state.matches.length, 3);
});

test("case-sensitive queries bypass the folded text cache", () => {
  const h = openWithQuery(findHarness({ tracks: needleTracks() }));
  h.elements.findMatchCase.onclick();
  h.typeQuery("Needle");
  assert.deepEqual(matchIds(h), ["1:title", "3:title"]);
});

test("Find marks the matched text inside each matching cell, the same text Replace would change", () => {
  const h = findHarness({ tracks: [...needleTracks(), makeTrack(4, { title: "na NA na", album: "Ｎeedle wide" })] });
  h.openFind();
  h.typeQuery("needle");
  assert.equal(h.cellMarks(1, "title"), "[Needle] one");
  assert.equal(h.cellMarks(2, "artist"), "[needle] two");
  assert.equal(h.cellMarks(3, "album"), "[needle] album");
  assert.equal(h.cellMarks(1, "artist"), "Band", "a cell that does not match keeps plain text");
  // NFKC folding matches the full-width letter, and the mark covers the original character.
  assert.equal(h.cellMarks(4, "album"), "[Ｎeedle] wide");

  h.typeQuery("na");
  assert.equal(h.cellMarks(4, "title"), "[na] [NA] [na]", "every occurrence is marked");
  h.elements.findMatchCase.onclick();
  assert.equal(h.cellMarks(4, "title"), "[na] NA [na]", "Match case narrows the marks");

  // An unchanged cell is not rebuilt on the next highlight pass.
  const pieces = h.cells.get(4).get("title").children;
  h.find.refreshHighlights();
  assert.equal(h.cells.get(4).get("title").children, pieces);

  h.elements.closeButton.onclick();
  assert.equal(h.cellMarks(4, "title"), "na NA na", "closing Find restores plain text");
});

test("empty-field Find marks whole cells, not text", () => {
  const h = findHarness({ tracks: [makeTrack(1, { title: "", artist: "Set" })] });
  h.openFind();
  h.elements.findEmpty.onclick();
  assert.deepEqual(h.cellClasses(1, "title"), ["find-current", "find-match"]);
  assert.equal(h.cellMarks(1, "title"), "");
  assert.equal(h.dom.document.body.classes.has("find-empty-fields"), true);
  h.elements.findEmpty.onclick();
  assert.equal(h.dom.document.body.classes.has("find-empty-fields"), false);
});
