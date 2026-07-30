import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const stylesheet = await readFile(new URL("../styles.css", import.meta.url), "utf8");

test("every sortable column uses a keyboard-operable button with a decorative direction indicator", () => {
  const sortableHeaders = [...html.matchAll(/<th data-column="([^"]+)">([\s\S]*?)<\/th>/g)];

  assert.deepEqual(sortableHeaders.map(match => match[1]), ["title", "artist", "album", "cover_path", "filename"]);
  for (const [, , contents] of sortableHeaders) {
    assert.match(contents, /<button class="column-sort" type="button">/);
    assert.match(contents, /<svg class="sort-indicator"[^>]*aria-hidden="true">/);
  }
});

test("sorting is activated by the header button and exposes only the active direction", () => {
  assert.match(source, /header\.querySelector\("\.column-sort"\)\.addEventListener\("click"/);
  assert.match(source, /header\.setAttribute\("aria-sort", state\.sort\.direction === 1 \? "ascending" : "descending"\)/);
  assert.match(source, /header\.removeAttribute\("aria-sort"\)/);
  assert.doesNotMatch(source, /header\.addEventListener\("click", \(\) => sortTracks/);
});

test("sort indicators reserve space without appearing on inactive columns", () => {
  assert.match(stylesheet, /\.sort-indicator \{[^}]*width:12px;[^}]*flex:none;[^}]*opacity:0;/);
  assert.match(stylesheet, /th\[data-column\]:hover \.sort-indicator, th\[data-column\]:focus-within \.sort-indicator \{ opacity:\.55; \}/);
  assert.match(stylesheet, /th\[aria-sort="ascending"\], th\[aria-sort="descending"\] \{ background:var\(--selected\); color:var\(--text\); box-shadow:inset 0 -2px 0 var\(--accent\); \}/);
  assert.match(stylesheet, /th\[data-column\]\[aria-sort="ascending"\] \.sort-indicator, th\[data-column\]\[aria-sort="descending"\] \.sort-indicator \{ opacity:1; \}/);
  assert.doesNotMatch(stylesheet, /aria-sort[^}]+\.sort-indicator[^}]+color:/);
  assert.match(stylesheet, /th\[aria-sort="descending"\] \.sort-indicator \{ transform:rotate\(180deg\); \}/);
  assert.match(stylesheet, /\.column-sort:focus-visible \{ outline:2px solid var\(--accent\);/);
});
