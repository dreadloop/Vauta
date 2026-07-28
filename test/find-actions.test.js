import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const [html, source, styles] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
  readFile(new URL("../styles.css", import.meta.url), "utf8"),
]);

test("find exposes an accessible keyboard-operated search surface", () => {
  assert.match(html, /id="find-action"[^>]*aria-controls="find-bar"[^>]*aria-expanded="false"/);
  assert.match(html, /id="find-bar"[^>]*role="search"[^>]*aria-label="Find tracks"/);
  assert.match(html, /id="find-query"[^>]*maxlength="256"[^>]*aria-controls="track-grid"/);
  assert.match(html, /id="find-results"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(source, /if \(key === "f"\) \{\s+event\.preventDefault\(\);\s+openFind\(\)/);
  assert.match(source, /moveFindMatch\(event\.shiftKey \? -1 : 1\)/);
  assert.match(source, /event\.key === "Escape"/);
});

test("find searches track state and highlights virtualized cells by stable identity", () => {
  assert.match(source, /findTrackMatches\(state\.tracks, findState\.query\)/);
  assert.match(source, /targetForTrackId\(match\.trackId, match\.key\)/);
  assert.match(source, /renderedRowsByTrackId\.forEach/);
  assert.match(source, /findState\.matchIds\.has\(id\)/);
  assert.match(styles, /td\.cell\.find-current::before/);
  assert.doesNotMatch(source, /querySelectorAll\([^)]*\)\.filter\([^)]*textContent/);
});

test("opening and navigating find do not replace the user's cell selection", () => {
  const findFunctions = source.slice(source.indexOf("function refreshFindResults"), source.indexOf("function scheduleVirtualRender"));
  assert.doesNotMatch(findFunctions, /clearSelection\(|state\.selected\s*=/);
});

test("track mutations detach a vanished current match without repositioning the viewport", () => {
  const applyAction = source.slice(source.indexOf("function applyAction"), source.indexOf("function stopEditing"));
  assert.match(applyAction, /refreshFindResults\(\{ preserveViewport: true, reveal: false \}\)/);
  assert.match(source, /else if \(preserveViewport\) \{\s+findState\.currentIndex = -1/);
  assert.match(source, /findMatchIndexFromAnchor\(findState\.matches, findState\.anchor, state\.rowsByTrackId, offset\)/);
});
