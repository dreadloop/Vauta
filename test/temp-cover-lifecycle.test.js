import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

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
  assert.match(source, /path = await invoke\("select_cover_art"\)[\s\S]+?installCoverImage\(path, coverTracks/);
  assert.match(source, /async function installCoverImage\(path, coverTracks[\s\S]+?path = registerActiveTempCoverPath\(path\)/);
  assert.match(source, /const path = await invoke\("paste_cover_art_from_clipboard"\)/);
  assert.match(source, /registerActiveTempCoverPath\(await invoke\("save_temp_image_from_path"/);
});

test("copy and full preview retain artwork while asynchronous use is active", () => {
  assert.match(source, /if \(retainActiveTempCoverPath\(path\)\) activeCoverPreviewPath = path/);
  assert.match(source, /if \(retainActiveTempCoverPath\(path\)\) retainedPath = path/);
  assert.match(source, /finally \{ releaseActiveTempCoverPath\(retainedPath\); \}/);
});

function functionSource(start, end) { return sourceSection(source, start, end); }

test("temporary cover cleanup sends bounded batches and drains the pending paths", async () => {
  const paths = Array.from({length: 1025}, (_, i) => `/tmp/cover-${i}.jpg`);
  const batches = [];
  const context = { ...state, tempCoverCleanupScheduled: false, tempCoverCleanupRunning: false,
    failedTempCoverCleanup: new Map(), pendingTempCoverCleanup: new Set(paths), ownedTempCoverPaths: new Set(paths),
    activeTempCoverPaths: new Map(), inFlightTempCoverCleanup: new Set(),
    state: {tracks: [], undo: [], redo: []}, MAX_TEMP_COVER_CLEANUP_PATHS: 512, TEMP_COVER_CLEANUP_DELAY_MS: 100,
    setTimeout() {}, invoke: async (_command, args) => {batches.push([...args.paths]);}, console,
  };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("async function runTempCoverCleanup()", "function registerActiveTempCoverPath("), context);
  await context.runTempCoverCleanup();
  context.activeTempCoverPaths.set(paths[700], 1);
  await context.runTempCoverCleanup(); await context.runTempCoverCleanup();
  assert.deepEqual(batches.map(batch => batch.length), [512, 511, 1]);
  assert.equal(new Set(batches.flat()).size, 1024);
  assert.equal(batches.flat().includes(paths[700]), false);
  assert.equal(context.ownedTempCoverPaths.has(paths[700]), true);
  context.activeTempCoverPaths.delete(paths[700]); context.pendingTempCoverCleanup.add(paths[700]);
  await context.runTempCoverCleanup();
  assert.deepEqual(batches.at(-1), [paths[700]]);
  assert.equal(context.ownedTempCoverPaths.size, 0);
  assert.equal(context.pendingTempCoverCleanup.size, 0);
  assert.equal(context.inFlightTempCoverCleanup.size, 0);
});
