import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");

test("temporary artwork cleanup accounts for live state, history, and active operations", () => {
  assert.match(
    source,
    /unreferencedCoverPaths\(ownedCandidates\.slice\(0, MAX_TEMP_COVER_CLEANUP_PATHS\), state\.tracks, state\.undo, state\.redo, activeTempCoverPaths\.keys\(\)\)/,
  );
  assert.match(source, /expired\.flatMap\(action => \[\.\.\.coverPathsInAction\(action\)\]\)/);
  assert.match(source, /for \(const discarded of discardedRedo\)/);
  assert.match(source, /for \(const path of coverPathsInAction\(discarded\)\) cleanupCandidates\.add\(path\)/);
  assert.match(source, /activeTempCoverPaths\.set\(path, \(activeTempCoverPaths\.get\(path\) \|\| 0\) \+ 1\)/);
});

test("every full-quality artwork source enters the managed lifecycle", () => {
  assert.match(source, /registerActiveTempCoverPath\(loadedPath\)/);
  assert.match(source, /registerActiveTempCoverPath\(await invoke\("select_cover_art"\)\)/);
  assert.match(source, /path = registerActiveTempCoverPath\(path\)/);
  assert.match(source, /const path = await invoke\("paste_cover_art_from_clipboard"\)/);
  assert.match(source, /registerActiveTempCoverPath\(await invoke\("save_temp_image_from_path"/);
});

test("copy and full preview retain artwork while asynchronous use is active", () => {
  assert.match(source, /if \(retainActiveTempCoverPath\(path\)\) activeCoverPreviewPath = path/);
  assert.match(source, /if \(retainActiveTempCoverPath\(path\)\) retainedPath = path/);
  assert.match(source, /finally \{ releaseActiveTempCoverPath\(retainedPath\); \}/);
});
