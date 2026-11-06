import { sourceSection } from "./helpers/source-section.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";

const [html, source, styles] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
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
  assert.match(html, /id="replace-query"[^>]*maxlength="256"[^>]*aria-keyshortcuts="Control\+Shift\+F Meta\+Shift\+F"/);
  assert.match(html, /id="replace-current"[^>]*disabled[^>]*><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg><span>Replace and next<\/span><\/button>/);
  assert.match(html, /id="replace-all"[^>]*disabled[^>]*><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg><span>Replace all<\/span><\/button>/);
  assert.match(html, /id="find-results"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"><\/span>/);
  // An empty query shows no result text; the placeholder already says what to type.
  assert.match(source, /if \(!findState\.query\) findResults\.textContent = "";/);
  assert.doesNotMatch(html + source, /Type to search/);
  assert.match(source, /if \(key === "f"\) \{\s+event\.preventDefault\(\);\s+openFind\(\{ replace: event\.shiftKey \}\)/);
  assert.match(source, /event\.target\.closest\?\.\("input, textarea"\) && \["a", "c", "v", "x", "z"\]\.includes\(key\)/);
  assert.match(source, /data-find-mode="replace"] kbd'\)\.textContent = shortcutLabel\("F", navigator\.platform, \{ shift: true \}\)/);
  assert.match(source, /moveFindMatch\(event\.shiftKey \? -1 : 1\)/);
  assert.match(source, /replaceQuery\.addEventListener\("keydown"[\s\S]+?replaceCurrent\.click\(\)/);
  assert.match(source, /event\.key === "Escape"/);
});

test("find searches track state and highlights virtualized cells by stable identity", () => {
  assert.match(source, /findTrackMatches\(state\.tracks, findState\.query, \{\s+caseSensitive: findState\.caseSensitive,\s+field: findState\.field/);
  assert.match(source, /targetForTrackId\(match\.trackId, match\.key\)/);
  assert.match(source, /centeredRowScrollTop\(state\.tracks\.length, row, contentHeight, ROW_HEIGHT\)/);
  assert.match(source, /renderedRowsByTrackId\.forEach/);
  assert.match(source, /fieldMaskIncludes\(findState\.matchMasks, trackId, key, searchable\)/);
  assert.match(source, /findState\.matchMasks = createFieldMaskIndex\(findState\.matches, searchable\)/);
  assert.doesNotMatch(source, /new Set\(findState\.matches\.map\(findMatchId\)\)/);
  assert.match(styles, /td\.cell\.find-current::before/);
  assert.doesNotMatch(source, /querySelectorAll\([^)]*\)\.filter\([^)]*textContent/);
});

test("replacement text is cleared whenever Replace is hidden or Find is closed", () => {
  const replaceVisibility = sourceSection(source, "function setReplaceOpen", "function openFind");
  const closeFind = sourceSection(source, "function closeFind(", "function closeFindMenu");

  assert.match(replaceVisibility, /if \(!open\) \{\s+findState\.replacement = "";\s+replaceQuery\.value = "";/);
  assert.match(closeFind, /findState\.replaceOpen = false;\s+findState\.replacement = "";\s+replaceQuery\.value = "";/);
});

test("Replace expansion preserves its label and leading replacement icon", () => {
  const attributes = new Map();
  const toggle = {
    setAttribute: (key, value) => attributes.set(key, value),
    set textContent(_) { assert.fail("Expansion must preserve the label and SVG children"); },
  };
  const findState = { replacement: "temporary" };
  const replaceQuery = { value: "temporary", focus() {} };
  const context = {
    $: selector => selector === "#toggle-replace" ? toggle : { classList: { toggle() {} } },
    document: { body: { classList: { toggle() {} } } },
    findState, replaceQuery, findQuery: { focus() {} },
    findBar: { setAttribute() {} }, render() {},
  };
  vm.runInNewContext(sourceSection(source, "function setReplaceOpen", "function openFind"), context);
  for (const open of [true, false, true]) {
    context.setReplaceOpen(open);
    assert.equal(attributes.get("aria-expanded"), String(open));
    assert.equal(findState.replaceOpen, open);
  }
  assert.equal(replaceQuery.value, "");
  assert.match(html, /id="toggle-replace"[^>]*aria-label="Replace"[^>]*><svg[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/svg><span>Replace<\/span><\/button>/);
});

test("Find uses a field-independent placeholder and one divider before Replace", () => {
  assert.match(html, /id="find-query"[^>]*placeholder="Find text"/);
  const findBar = html.slice(html.indexOf('<section id="find-bar"'), html.indexOf('<button id="close-find"'));
  assert.equal((findBar.match(/class="find-divider"/g) || []).length, 1);
  assert.match(findBar, /id="find-match-case"[^>]*>Aa<\/button>\s+<span class="find-divider"[^>]*><\/span>\s+<button id="toggle-replace"/);
});

test("Replace all count updates preserve the action glyph", () => {
  const label = { textContent: "Replace all" };
  const replaceAll = {
    querySelector(selector) { assert.equal(selector, "span"); return label; },
    set textContent(_) { assert.fail("Count updates must preserve the icon"); },
  };
  const context = { findState: { matches: [], currentIndex: -1, query: "" },
    findPrevious: {}, findNext: {}, replaceCurrent: {}, replaceAll,
    findResults: {}, savingChanges: false, revertingSelection: false };
  vm.runInNewContext(sourceSection(source, "function updateFindControls", "function refreshFindHighlights"), context);
  for (const count of [0, 3, 1, 0]) {
    context.findState.matches = Array(count).fill({});
    context.updateFindControls();
    assert.equal(label.textContent, count ? `Replace all (${count})` : "Replace all");
    assert.equal(replaceAll.disabled, count === 0);
  }
});

test("opening and navigating find do not replace the user's cell selection", () => {
  const findFunctions = sourceSection(source, "function refreshFindResults", "function rebuildFindFieldOptions");
  assert.doesNotMatch(findFunctions, /clearSelection\(|state\.selected\s*=/);
});

test("track mutations detach a vanished current match without repositioning the viewport", () => {
  const applyAction = sourceSection(source, "function applyAction", "function stopEditing");
  assert.match(applyAction, /refreshFindResults\(\{ preserveViewport: true, reveal: false \}\)/);
  assert.match(source, /else if \(preserveViewport\) \{\s+findState\.currentIndex = -1/);
  assert.match(source, /findMatchIndexFromAnchor\(findState\.matches, findState\.anchor, state\.rowsByTrackId, offset, searchable\)/);
});

test("track mutations re-run find only when a searchable field or the track set changes", () => {
  const applyAction = sourceSection(source, "function applyAction", "function stopEditing");
  assert.match(applyAction, /tagFieldDefinitions\[key\]\?\.searchable/);
  assert.match(applyAction, /if \(touchesSearchableFields\) refreshFindResults\(\{ preserveViewport: true, reveal: false \}\)/);
});

test("replacement reuses atomic patch history and warns only beyond its undo budget", () => {
  assert.match(source, /findReplaceAction\(state\.tracks, matches, findState\.query, findState\.replacement/);
  assert.match(source, /plan\.undoBytes <= maxFindReplaceUndoBytes/);
  assert.match(source, /if \(!applyAction\(plan\.action, true\)\) return;\s+if \(!undoable\) clearHistory\(\);\s+if \(undoable\) record\(plan\.action\)/);
  assert.match(source, /if \(!undoable\) clearHistory\(\)/);
  assert.match(html, /id="replace-undo-modal"[^>]*aria-labelledby="replace-undo-title"[^>]*aria-describedby="replace-undo-warning"/);
  assert.match(html, /id="cancel-replace-without-undo"[^>]*class="primary"/);
  assert.match(html, /id="confirm-replace-without-undo"[^>]*>Replace without undo<\/button>/);
  assert.match(html, /continue without undo and clear the undo and redo history/);
  assert.match(source, /event\.target === replaceUndoModal[\s\S]+?cancel-replace-without-undo/);
  assert.match(source, /event\.key !== "Escape" \|\| replaceUndoModal\.classList\.contains\("hidden"\)/);
});

test("replacement preserves Find's selection and viewport contracts", () => {
  const replacementFunctions = sourceSection(source, "function replacementStatus", "function scheduleVirtualRender");
  assert.doesNotMatch(replacementFunctions, /clearSelection\(|state\.selected\s*=/);
  assert.match(replacementFunctions, /if \(mode === "current"\) moveFindMatch\(1\)/);
  assert.match(replacementFunctions, /replaceAll\.onclick = \(\) => requestReplacement\(\[\.\.\.findState\.matches\], "all"\)/);
});

test("Find button toggles the interface and respects modal ownership", () => {
  const calls = [];
  const button = {};
  const findState = { open: false };
  let modalOpen = false;
  vm.runInNewContext(sourceSection(source, '$("#find-action").onclick =', 'findMenuAction.onclick ='), {
    $: () => button,
    document: { querySelector: () => modalOpen },
    findState,
    closeFindMenu: () => calls.push("menu"),
    openFind: () => { findState.open = true; calls.push("open"); },
    closeFind: () => { findState.open = false; calls.push("close"); },
  });
  button.onclick();
  assert.equal(findState.open, true);
  button.onclick();
  assert.equal(findState.open, false);
  button.onclick();
  assert.equal(findState.open, true);
  modalOpen = true;
  button.onclick();
  assert.equal(findState.open, true);
  assert.deepEqual(calls, ["menu", "open", "menu", "close", "menu", "open"]);
});

function track(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}
function section(start, end, text = source) { const offset = text.indexOf(start); assert(offset >= 0); return text.slice(offset, text.indexOf(end, offset)); }

test("Replace shows confirmation before an oversized action or existing history changes", () => {
  const action = { type: "patch", changes: Array.from({ length: 50000 }, (_, id) => ({ id, before: { title: "a".repeat(300) }, after: { title: "b".repeat(300) } })) };
  const plan = { action, fieldCount: 50000, undoBytes: state.findReplaceUndoBytes(action) };
  let prompted = false;
  const context = { savingChanges: false, revertingSelection: false, findState: { query: "a", replacement: "b" }, state: { tracks: [] }, searchable: ["title"],
    findReplaceAction: () => plan, maxFindReplaceUndoBytes: state.maxFindReplaceUndoBytes, pendingReplacement: null,
    status() {}, $: () => ({}), replaceUndoModal: {}, showModal() { prompted = true; },
    applyReplacement() { throw new Error("Must not mutate before confirmation"); },
  };
  vm.createContext(context);
  vm.runInContext(section("function requestReplacement(", "replaceCurrent.onclick") + ';requestReplacement([{}], "all")', context);
  assert(prompted); assert.equal(context.pendingReplacement.plan, plan);
});

test("filename replacement preserves extension-like text already in the stem", () => {
  const item = track({ filename: "old.mp3.mp3" });
  const result = state.findReplaceAction([item], [{ trackId: item.id, key: "filename" }], "old", "new");
  assert.equal(result.action.changes[0].after.filename, "new.mp3.mp3");
  const unchanged = state.findReplaceAction([item], [{ trackId: item.id, key: "filename" }], "absent", "new");
  assert.equal(unchanged.action.changes.length, 0);
});
