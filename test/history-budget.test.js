import assert from "node:assert/strict";
import test from "node:test";
import * as state from "../track-state.js";

function track(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}

test("Undo retention evicts oldest actions by byte and action budgets", () => {
  const first = { changes: [{ before: { title: "x".repeat(100) } }] };
  const latest = { changes: [{ before: { title: "new" } }] };
  const actions = [first, latest];
  assert.deepEqual(state.trimUndoHistory(actions, state.historyValueBytes(latest)), [first]);
  assert.deepEqual(actions, [latest]);
  assert.deepEqual(state.trimUndoHistory(actions, 0), [latest]);
  const counts = [1, 2, 3];
  assert.deepEqual(state.trimUndoHistory(counts, 1000, 2), [1]);
});

test("formatter mappings update removal history without discarding pending filename edits", () => {
  const clean = track();
  const dirty = track({ id: 2 });
  Object.assign(dirty, state.trackPatch(dirty, { filename: "Pending.mp3" }));
  const undo = [{ type: "remove", removed: [{ index: 0, track: clean }] }];
  const redo = [{ type: "remove", removed: [{ index: 0, track: dirty }] }];
  state.renameRemovalHistory(undo, redo, [{ oldPath: "/music/A.mp3", newPath: "/music/B.mp3", filename: "B.mp3" }]);
  assert.equal(clean.path, "/music/B.mp3");
  assert.equal(clean.filename, "B.mp3");
  assert.equal(clean.dirty, false);
  assert.equal(dirty.path, "/music/B.mp3");
  assert.equal(dirty.filename, "Pending.mp3");
  assert.equal(dirty.savedValues.filename, "B.mp3");
  assert.equal(dirty.dirty, true);
});

test("replacement admission measures the same retained bytes as history", () => {
  const action = { type: "patch", changes: Array.from({ length: 50000 }, (_, id) => ({ id, before: { title: "a".repeat(300) }, after: { title: "b".repeat(300) } })) };
  assert.equal(state.findReplaceUndoBytes(action), state.historyValueBytes(action));
  assert(state.findReplaceUndoBytes(action) > state.maxFindReplaceUndoBytes);
});

test("history accounts for removal Undo's restored IDs", () => {
  assert(state.historyValueBytes(new Set(Array.from({ length: 1000 }, (_, i) => i))) > 16000);
});

test("history caches unchanged actions and remeasures mapped removal snapshots", () => {
  let reads = 0;
  const action = { type: "patch", changes: [{ before: { get title() { reads++; return "before"; } }, after: { title: "after" } }] };
  const undo = [action];
  state.historyActionBytes(action);
  for (let i = 0; i < 20; i++) state.trimHistory(undo, []);
  assert.equal(reads, 1, "existing actions must not be recursively scanned on every edit");
  const removed = { type: "remove", removed: [{ index: 0, track: { id: 1, path: "/a.mp3", filename: "a.mp3", savedValues: { filename: "a.mp3" } } }] };
  const before = state.historyActionBytes(removed);
  const redo = [removed];
  state.renameRemovalHistory([], redo, [{ oldPath: "/a.mp3", newPath: `/${"b".repeat(500)}.mp3`, filename: `${"b".repeat(500)}.mp3` }]);
  assert(state.historyActionBytes(removed) > before);
  assert.deepEqual(state.trimHistory([], redo, before), [removed]);
  assert.equal(redo.length, 0);
});

test("Undo and Redo share one byte budget, including restored IDs", () => {
  const action = { type: "remove", removed: [] };
  const limit = state.historyActionBytes(action) + 64;
  action.restoredIds = new Set(Array.from({ length: 100 }, (_, i) => i));
  state.invalidateHistoryAction(action);
  const redo = [action];
  assert.deepEqual(state.trimHistory([], redo, limit), [action]);
  const left = { value: "left" }, right = { value: "right" };
  const undo = [left], next = [right];
  state.trimHistory(undo, next, state.historyActionBytes(right));
  assert.equal(undo.length, 0); assert.deepEqual(next, [right]);
});
