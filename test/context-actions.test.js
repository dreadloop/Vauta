import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runMainSlices } from "./helpers/main-slices.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function labelHarness(targets) {
  const labels = {};
  const hiddenState = {};
  const action = name => ({
    classList: { toggle: (_class, hidden) => { hiddenState[name] = hidden; } },
    querySelector: () => ({ set textContent(value) { labels[name] = value; } }),
  });
  const context = {
    selectedTargets: () => targets,
    revertContextAction: action("revert"), clearContextAction: action("clear"),
    clearContextSeparator: action("separator"), removeContextAction: action("remove"),
  };
  runMainSlices(context, ["function updateContextMenuActions()", "function clipboardSelectionSnapshot()"]);
  context.updateContextMenuActions();
  return { labels, hiddenState };
}

test("context actions clearly distinguish field and list scope", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");

  assert.doesNotMatch(html, /data-action="remove"[^>]*class="danger"/);
  assert.match(html, /data-action="clear"[\s\S]+?data-shortcut="clear"/);
  assert.match(html, /data-action="remove"[\s\S]+?Remove track from list/);

  const title = { row: 0, key: "title" };
  const cover = { row: 0, key: "coverPath" };
  const cases = [
    [[title], "Clear value", "Remove track from list"],
    [[cover], "Remove cover art", "Remove track from list"],
    [[title, { row: 0, key: "artist" }], "Clear selected values", "Remove track from list"],
    [[cover, { row: 1, key: "coverPath" }], "Remove selected cover art", "Remove 2 tracks from list"],
    [[cover, { row: 2, key: "title" }, { row: 3, key: "title" }], "Clear selected values", "Remove 3 tracks from list"],
    [[title, { row: 0, key: "artist" }, { row: 1, key: "title" }, { row: 1, key: "artist" }], "Clear selected values", "Remove 2 tracks from list"],
  ];
  for (const [targets, clearLabel, removeLabel] of cases) {
    const { labels, hiddenState } = labelHarness(targets);
    assert.equal(labels.clear, clearLabel, JSON.stringify(targets));
    assert.equal(labels.remove, removeLabel, JSON.stringify(targets));
    assert.equal(labels.revert, "Revert to saved");
    assert.deepEqual([hiddenState.clear, hiddenState.separator], [false, false]);
  }
});

test("filename cells offer Remove from list but no Clear item", () => {
  const { hiddenState, labels } = labelHarness([{ row: 0, key: "filename" }, { row: 1, key: "filename" }]);
  assert.deepEqual([hiddenState.clear, hiddenState.separator], [true, true]);
  assert.equal(labels.remove, "Remove 2 tracks from list");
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
