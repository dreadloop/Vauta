import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const [html, source] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
]);

test("the virtualized track table exposes multiselectable grid semantics", () => {
  assert.match(html, /id="track-grid"[^>]*role="grid"[^>]*aria-multiselectable="true"/);
  assert.match(source, /cell\.setAttribute\("role", "gridcell"\)/);
  assert.match(source, /rowHeader\.setAttribute\("role", "rowheader"\)/);
  assert.match(source, /cell\.setAttribute\("aria-selected", String\(selected\)\)/);
  assert.match(source, /table\.setAttribute\("aria-rowcount", String\(state\.tracks\.length \+ 1\)\)/);
  assert.match(source, /table\.setAttribute\("aria-colcount", String\(editable\.length \+ 1\)\)/);
});

test("keyboard navigation extends ranges and traverses both directions", () => {
  assert.match(source, /function previousCellInRowOrder[\s\S]+?editable\.at\(-1\)/);
  assert.match(source, /e\.shiftKey \? previousCellInRowOrder\(current\.row,[\s\S]+?: nextCellInRowOrder\(current\.row/);
  assert.match(source, /const next = e\.shiftKey \? previousCellInRowOrder\(r, col\) : nextCellInRowOrder\(r, col\)/);
  assert.match(source, /if \(e\.shiftKey\) \{\s+selectRange\(selectionAnchor \|\| \{ row: r, key \}, target, false, true\);\s+activeCell = target/);
});
