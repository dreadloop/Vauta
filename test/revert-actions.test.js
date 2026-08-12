import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("toolbar and context menu expose one state-aware revert command", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(html, /id="revert-selected"[^>]*disabled[^>]*title="Revert selected cells to their last saved values"/);
  assert.match(html, /data-action="revert"[^>]*disabled[\s\S]+?data-shortcut="revert"/);
  assert.match(source, /const controls = selectionControls\(\);\s+const revertEnabled = controls\.revertable && !blocked;\s+const clearEnabled = controls\.clearable && !blocked;\s+const removeEnabled = controls\.removable && !blocked;/);
  assert.match(source, /\$\("#revert-selected"\)\.disabled = !revertEnabled/);
  assert.match(source, /revertContextAction\.disabled = !revertEnabled/);
  assert.match(source, /\$\("#revert-selected"\)\.onclick = \(\) => \{ void revertSelection\(\); \}/);
  assert.match(source, /action === "revert"\) void revertSelection\(\)/);
});

test("revert snapshots stable targets and restores saved artwork through the bounded cover queue", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const revertFunction = source.match(/async function revertSelection\(\) \{[\s\S]+?\n\}/)?.[0];
  const coverLoader = source.match(/async function loadSavedCoverPaths\(tracks\) \{[\s\S]+?\n\}/)?.[0];

  assert(revertFunction, "revertSelection was not found");
  assert(coverLoader, "loadSavedCoverPaths was not found");
  assert.match(revertFunction, /const selected = state\.selected\.clone\(\)/);
  assert.match(revertFunction, /selected\.hasCell\(track\.id, "coverPath"\)/);
  assert.match(revertFunction, /state\.tracksById\.get\(id\) === track/);
  assert.match(revertFunction, /revertTrackUpdates\(selected, liveTracksById, savedCoverPaths\)/);
  assert.match(revertFunction, /revertingSelection = false;\s+updateControls\(\)/);
  assert.match(coverLoader, /Math\.min\(MAX_CONCURRENT_ORIGINAL_COVER_REQUESTS, tracks\.length\)/);
  assert.match(coverLoader, /queueCoverLoad\("load_track_cover", track\.path, \{ priority: true \}\)/);
  assert.match(coverLoader, /Promise\.allSettled\(workers\)/);
});

test("Cmd/Ctrl+R is reserved from WebView reload and invokes revert only when safe", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const shortcutHandler = [...source.matchAll(/document\.addEventListener\("keydown", event => \{[\s\S]+?\n\}\);/g)]
    .map(match => match[0])
    .find(handler => /key === "r"/.test(handler));

  assert(shortcutHandler, "global revert shortcut handler was not found");
  assert.match(shortcutHandler, /if \(key === "r"\) \{\s+event\.preventDefault\(\)/);
  assert.match(shortcutHandler, /!state\.editing && !savingChanges && !revertingSelection/);
  assert.match(shortcutHandler, /\$\("#revert-selected"\)\.click\(\)/);
});
