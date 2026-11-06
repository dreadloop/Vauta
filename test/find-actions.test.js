import { sourceSection } from "./helpers/source-section.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as state from "../track-state.js";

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
  assert.match(html, /id="replace-query"[^>]*maxlength="256"[^>]*aria-keyshortcuts="Control\+Shift\+F Meta\+Shift\+F"/);
  assert.match(html, /id="replace-current"[^>]*disabled[^>]*><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg><span>Replace and next<\/span><\/button>/);
  assert.match(html, /id="replace-all"[^>]*disabled[^>]*><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg><span>Replace all<\/span><\/button>/);
  assert.match(html, /id="find-results"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"><\/span>/);
  // The empty-query result text is covered in find-replace.test.js.
  assert.doesNotMatch(html + source + findSource, /Type to search/);
  assert.match(source, /if \(key === "f"\) \{\s+event\.preventDefault\(\);\s+find\.open\(\{ replace: event\.shiftKey \}\)/);
  assert.match(source, /event\.target\.closest\?\.\("input, textarea"\) && \["a", "c", "v", "x", "z"\]\.includes\(key\)/);
  assert.match(source, /data-find-mode="replace"] kbd'\)\.textContent = shortcutLabel\("F", navigator\.platform, \{ shift: true \}\)/);
});

test("find highlights virtualized cells by stable identity", () => {
  assert.match(source, /centeredRowScrollTop\(state\.tracks\.length, row, contentHeight, ROW_HEIGHT\)/);
  assert.match(source, /renderedRowsByTrackId\.forEach/);
  assert.match(source, /fieldMaskIncludes\(find\.state\.matchMasks, track\.id, key, searchable\)/);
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
  assert.match(findBar, /id="find-match-case"[^>]*>Aa<\/button>\s+<span class="find-divider"[^>]*><\/span>\s+<button id="toggle-replace"/);
});

test("main.js wires Find to the editor state and installs it before the Tools menu", () => {
  assert.match(source, /isBusy: \(\) => savingChanges \|\| revertingSelection,\s+searchableFields: \(\) => searchable,/);
  assert.match(source, /revealField: key => revealColumn\(editable\.indexOf\(key\)\),/);
  assert.match(source, /closeToolsMenu: \(\) => closeToolsMenu\(\),/);
  // The Find menu's document pointerdown listener must register before the Tools menu's.
  assert(source.indexOf("installFindReplace({") < source.indexOf("installToolsMenu({"));
  assert.match(source, /updateHistoryControls\(\);\s+updateSelectionControls\(\);\s+find\.updateControls\(\);/);
  assert.match(source, /if \(find\.state\.findHighlightsDirty\) find\.refreshHighlights\(\);/);
});

test("Find never touches the cell selection", () => {
  assert.doesNotMatch(findSource, /clearSelection\(|state\.selected\s*=/);
});

test("track mutations ask Find for a non-navigating refresh", () => {
  const applyAction = sourceSection(source, "function applyAction", "function stopEditing");
  assert.match(applyAction, /find\.refreshResults\(\{ preserveViewport: true, reveal: false \}\)/);
});

test("track mutations re-run find only when a searchable field or the track set changes", () => {
  const applyAction = sourceSection(source, "function applyAction", "function stopEditing");
  assert.match(applyAction, /tagFieldDefinitions\[key\]\?\.searchable/);
  assert.match(applyAction, /if \(touchesSearchableFields\) find\.refreshResults\(\{ preserveViewport: true, reveal: false \}\)/);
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
