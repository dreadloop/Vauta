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
  assert.match(handler, /action === "clear"\) void clearCells\(selectedCells\(\)\)/);
  assert.match(handler, /action === "remove"\) requestTrackRemoval\(selectedRows\(\)/);
});

test("toolbar labels explain metadata clearing and non-file removal", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");

  assert.match(html, /id="save-all"[^>]*class="toolbar-save"[^>]*disabled/);
  assert.doesNotMatch(html, /id="save-all"[^>]*class="primary"/);
  assert.match(html, /id="clear-tag"[^>]*title="Clear selected metadata fields"[\s\S]+?>Clear</);
  assert.match(html, /id="remove-rows"[^>]*title="Remove selected tracks from the list; files are not deleted"[\s\S]+?>Remove</);
});

test("command icons stay decorative and shared commands use consistent symbols", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");

  for (const svg of html.matchAll(/<svg\b[^>]*>[\s\S]*?<\/svg>/g)) {
    assert.match(svg[0], /aria-hidden="true"/, "decorative icons must not change a command's accessible name");
    assert.doesNotMatch(svg[0], /<(?:script|image|use)\b/, "command icons must remain static and self-contained");
  }

  function iconContents(attribute, value) {
    const button = html.match(new RegExp(`<button\\b[^>]*${attribute}="${value}"[^>]*>[\\s\\S]*?<\\/button>`))?.[0];
    const icon = button?.match(/<svg\b[^>]*>([\s\S]*?)<\/svg>/)?.[1];
    assert(icon, `${value} must have a command icon`);
    return icon;
  }

  for (const [toolbar, context] of [
    ["remove-rows", "remove"], ["revert-selected", "revert"],
    ["copy-selected", "copy"], ["paste-selected", "paste"], ["clear-tag", "clear"],
  ]) {
    assert.equal(iconContents("id", toolbar), iconContents("data-action", context), `${context} must use the same symbol in the toolbar and context menu`);
  }
  assert.equal(iconContents("id", "open-directory"), iconContents("id", "open-music-empty"));
  assert.equal(iconContents("id", "extract-cover-preview"), iconContents("data-action", "extract-cover"));
  assert.notEqual(iconContents("id", "revert-selected"), iconContents("id", "undo-action"), "Revert to saved and Undo must remain visually distinct");
  assert.notEqual(iconContents("id", "clear-tag"), iconContents("id", "remove-rows"), "Clear metadata and Remove track must remain visually distinct");
});
