import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("toolbar and context menu expose shared clipboard commands", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(html, /id="copy-selected"/);
  assert.match(html, /id="paste-selected"/);
  assert.match(html, /data-action="copy"/);
  assert.match(html, /data-action="paste"/);
  assert.match(source, /\$\("#copy-selected"\)\.onclick = \(\) => \{ void copySelection\(\); \}/);
  assert.match(source, /\$\("#paste-selected"\)\.onclick = \(\) => \{ void pasteSelection\(\); \}/);
  assert.match(source, /action === "copy"\) void copySelection\(\)/);
  assert.match(source, /action === "paste"\) void pasteSelection\(\)/);
});

test("toolbar exposes state-aware undo and redo commands", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(html, /id="undo-action"[^>]*disabled/);
  assert.match(html, /id="redo-action"[^>]*disabled/);
  assert.match(source, /\$\("#undo-action"\)\.disabled = blocked \|\| state\.undo\.length === 0/);
  assert.match(source, /\$\("#redo-action"\)\.disabled = blocked \|\| state\.redo\.length === 0/);
  assert.match(source, /\$\("#undo-action"\)\.onclick = undo/);
  assert.match(source, /\$\("#redo-action"\)\.onclick = redo/);
  assert.match(source, /event\.shiftKey \? \$\("#redo-action"\)\.click\(\) : \$\("#undo-action"\)\.click\(\)/);
});

test("right-click preserves a selected range and stores a stable context target", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const handler = source.match(/body\.addEventListener\("contextmenu",[\s\S]+?\n\}\);/)?.[0];

  assert(handler, "cell context-menu handler was not found");
  assert.match(handler, /if \(!state\.selected\.has\(trackId\(target\.row, target\.key\)\)\) selectCell/);
  assert.match(handler, /contextCell = targetTrack \? \{ trackId: targetTrack\.id, key: target\.key \}/);
});
