import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("context actions clearly distinguish field and list scope", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.doesNotMatch(html, /data-action="remove"[^>]*class="danger"/);
  assert.match(html, /data-action="clear"[\s\S]+?data-shortcut="clear"/);
  assert.match(html, /data-action="remove"[\s\S]+?Remove track from list/);
  assert.match(source, /allCovers \? "Remove cover art" : "Clear value"/);
  assert.match(source, /allCovers \? "Remove selected cover art" : "Clear selected values"/);
  assert.match(source, /`Remove \$\{rows\} tracks from list`/);
});

test("context clearing and removal act on the preserved selection", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const handler = source.match(/contextMenu\.addEventListener\("click",[\s\S]+?\n\}\);/)?.[0];

  assert(handler, "context-menu click handler was not found");
  assert.match(handler, /action === "clear"\) void clearCells\(\[\.\.\.state\.selected\]\)/);
  assert.match(handler, /action === "remove"\) requestTrackRemoval\(selectedRows\(\)/);
});

test("toolbar labels explain metadata clearing and non-file removal", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");

  assert.match(html, /id="save-all"[^>]*class="toolbar-save"[^>]*disabled/);
  assert.doesNotMatch(html, /id="save-all"[^>]*class="primary"/);
  assert.match(html, /id="clear-tag"[^>]*title="Clear selected metadata fields"[\s\S]+?Clear values/);
  assert.match(html, /id="remove-rows"[^>]*title="Remove selected tracks from the list; files are not deleted"[\s\S]+?Remove tracks/);
});
