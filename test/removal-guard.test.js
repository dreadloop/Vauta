import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as state from "../track-state.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function track(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}

test("context-menu removal uses the guarded removal workflow", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const contextHandler = source.match(/contextMenu\.addEventListener\("click",[\s\S]+?\n\}\);/)?.[0];

  assert(contextHandler, "context-menu click handler was not found");
  assert.match(contextHandler, /action === "remove"\) requestTrackRemoval\(/);
  assert.match(contextHandler, /selectedRows\(\)\.map\(row => state\.tracks\[row\]\)/);
  assert.doesNotMatch(contextHandler, /action === "remove"\) remove(?:Rows|Tracks)/);
});

test("removal restoration preserves a reopened row and its edits across aliases", () => {
  const removed = [{ index: 0, track: track() }];
  const reopened = track({ id: 2, path: "/alias/A.mp3", title: "Keep this" });
  const eligible = state.restorableRemovalEntries([reopened], removed);
  assert.deepEqual(eligible, []);
  const restored = state.restoreTracksForAction([reopened], removed);
  assert.deepEqual(restored, [reopened]);
  assert.equal(restored[0], reopened);
  assert.deepEqual(state.removeTracksForAction(restored, eligible), [reopened]);
});
