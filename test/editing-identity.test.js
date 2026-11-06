import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("in-flight edits resolve their target by persistent track ID", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(source, /state\.editing = \{ trackId: track\.id, key \}/);
  assert.match(source, /function editingTarget\(\) \{ return state\.editing \? targetForTrackId\(state\.editing\.trackId, state\.editing\.key\) : null; \}/);
  assert.doesNotMatch(source, /state\.editing\.row/);
  assert.match(source, /const targetId = state\.tracks\[row\]\?\.id;[\s\S]+?const coverTrackIds = \[\.\.\.new Set\(\[targetId, \.\.\.selectedCells\(\)[\s\S]+?await invoke\("select_cover_art"\)[\s\S]+?coverTrackIds\.map\(id => state\.tracksById\.get\(id\)\)/);
  assert.match(source, /const targetId = target \? state\.tracks\[\+target\.dataset\.row\]\?\.id : undefined;[\s\S]+?applyDroppedPaths\(paths, targetId\)/);
  assert.match(source, /async function applyDroppedPaths\(paths, targetId\)[\s\S]+?save_temp_image_from_path[\s\S]+?state\.tracksById\.get\(targetId\)/);
});
