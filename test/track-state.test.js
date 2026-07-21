import assert from "node:assert/strict";
import test from "node:test";

import { applyTrackChange, createTrackChange, savedValues, shouldReplaceCellContent, trackPatch, trackTarget } from "../track-state.js";

function track(overrides = {}) {
  const value = {
    id: 1,
    title: "Original title",
    artist: "Original artist",
    album: "Original album",
    coverPath: "/tmp/original-cover",
    filename: "original.mp3",
    dirtyFields: {},
    dirty: false,
    coverChanged: false,
    ...overrides,
  };
  value.savedValues ??= savedValues(value);
  return value;
}

function markSaved(value) {
  value.savedValues = savedValues(value);
  value.dirtyFields = {};
  value.dirty = false;
  value.coverChanged = false;
}

test("persistent track targets follow a track when rows reorder", () => {
  const first = track({ id: 1 });
  const edited = track({ id: 2 });
  const tracks = [first, edited];

  const editing = { trackId: edited.id, key: "title" };
  tracks.reverse();

  assert.deepEqual(trackTarget(tracks, editing.trackId, editing.key), { row: 0, key: "title" });
});

test("rendering removes a finished editor even when its value is unchanged", () => {
  assert.equal(shouldReplaceCellContent("Title", "Title", true, false), true);
  assert.equal(shouldReplaceCellContent("Title", "Title", true, true), false);
  assert.equal(shouldReplaceCellContent("Title", "Title", false, false), false);
  assert.equal(shouldReplaceCellContent("Old", "New", false, false), true);
});

test("undo after save is dirty relative to the new disk state", () => {
  const value = track();
  const action = createTrackChange(value, { title: "Saved title", dirty: true });

  applyTrackChange(value, action, true);
  markSaved(value);
  applyTrackChange(value, action, false);

  assert.equal(value.title, "Original title");
  assert.equal(value.dirty, true);
  assert.deepEqual(value.dirtyFields, { title: true });

  applyTrackChange(value, action, true);
  assert.equal(value.title, "Saved title");
  assert.equal(value.dirty, false);
  assert.deepEqual(value.dirtyFields, {});
});

test("history excludes stale derived dirty-state snapshots", () => {
  const value = track();
  const action = createTrackChange(value, { title: "Edited title", dirty: true });

  assert.deepEqual(action.before, { title: "Original title" });
  assert.deepEqual(action.after, { title: "Edited title" });
});

test("replaying one field preserves dirtiness in unrelated fields", () => {
  const value = track();
  const titleAction = createTrackChange(value, { title: "Saved title" });
  applyTrackChange(value, titleAction, true);
  markSaved(value);
  applyTrackChange(value, titleAction, false);

  Object.assign(value, trackPatch(value, { artist: "Edited artist" }));
  applyTrackChange(value, titleAction, true);

  assert.equal(value.dirty, true);
  assert.deepEqual(value.dirtyFields, { artist: true });
});

test("undo derives state independently for successful and failed partial saves", () => {
  const savedTrack = track({ id: 1 });
  const failedTrack = track({ id: 2 });
  const savedChange = createTrackChange(savedTrack, { title: "Edited title" });
  const failedChange = createTrackChange(failedTrack, { title: "Edited title" });

  applyTrackChange(savedTrack, savedChange, true);
  applyTrackChange(failedTrack, failedChange, true);
  markSaved(savedTrack);

  applyTrackChange(savedTrack, savedChange, false);
  applyTrackChange(failedTrack, failedChange, false);

  assert.equal(savedTrack.dirty, true);
  assert.deepEqual(savedTrack.dirtyFields, { title: true });
  assert.equal(failedTrack.dirty, false);
  assert.deepEqual(failedTrack.dirtyFields, {});
});

test("cover undo after save recomputes coverChanged", () => {
  const value = track();
  const action = createTrackChange(value, { coverPath: "/tmp/new-cover", coverChanged: true, dirty: true });

  applyTrackChange(value, action, true);
  markSaved(value);
  applyTrackChange(value, action, false);
  assert.equal(value.coverChanged, true);
  assert.equal(value.dirty, true);

  applyTrackChange(value, action, true);
  assert.equal(value.coverChanged, false);
  assert.equal(value.dirty, false);
});
