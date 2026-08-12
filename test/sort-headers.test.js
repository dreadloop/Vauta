import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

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
