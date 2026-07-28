import assert from "node:assert/strict";
import test from "node:test";

import { findMatchIndexFromAnchor, findTrackMatches, maxFindQueryLength, searchableTrackFields } from "../track-state.js";

function track(id, overrides = {}) {
  return {
    id,
    title: "",
    artist: "",
    album: "",
    filename: "",
    coverPath: "",
    ...overrides,
  };
}

test("find searches displayed text fields in grid order and returns stable identities", () => {
  const tracks = [
    track(7, {
      title: "Needle title",
      artist: "Needle artist",
      album: "Needle album",
      filename: "Needle filename.MP3",
      coverPath: "/tmp/needle-cover.jpg",
    }),
    track(12, { artist: "another NEEDLE" }),
  ];

  assert.deepEqual(searchableTrackFields, ["title", "artist", "album", "filename"]);
  assert.deepEqual(findTrackMatches(tracks, "needle"), [
    { trackId: 7, key: "title" },
    { trackId: 7, key: "artist" },
    { trackId: 7, key: "album" },
    { trackId: 7, key: "filename" },
    { trackId: 12, key: "artist" },
  ]);
});

test("find uses Unicode-compatible case-insensitive literal matching", () => {
  const tracks = [
    track(1, { title: "Ｆｕｌｌｗｉｄｔｈ Mix" }),
    track(2, { album: "Straße (Live)" }),
    track(3, { title: ".* is text, not a pattern" }),
  ];

  assert.deepEqual(findTrackMatches(tracks, "fullwidth"), [{ trackId: 1, key: "title" }]);
  assert.deepEqual(findTrackMatches(tracks, "STRAẞE"), [{ trackId: 2, key: "album" }]);
  assert.deepEqual(findTrackMatches(tracks, ".*"), [{ trackId: 3, key: "title" }]);
});

test("find searches the displayed filename stem and excludes artwork paths", () => {
  const tracks = [
    track(1, { filename: "Visible Name.MP3", coverPath: "/tmp/hidden needle.jpg" }),
  ];

  assert.deepEqual(findTrackMatches(tracks, "visible name"), [{ trackId: 1, key: "filename" }]);
  assert.deepEqual(findTrackMatches(tracks, ".mp3"), []);
  assert.deepEqual(findTrackMatches(tracks, "hidden needle"), []);
});

test("find handles empty, missing, and non-string values without mutating tracks", () => {
  const tracks = [
    track(1, { title: null, artist: 2026, album: undefined, filename: null }),
  ];
  const before = structuredClone(tracks);

  assert.deepEqual(findTrackMatches(tracks, ""), []);
  assert.deepEqual(findTrackMatches(tracks, null), []);
  assert.deepEqual(findTrackMatches(tracks, "2026"), [{ trackId: 1, key: "artist" }]);
  assert.deepEqual(tracks, before);
});

test("find scans the complete maximum-sized session rather than mounted DOM rows", () => {
  const tracks = Array.from({ length: 50_000 }, (_, index) => (
    track(index, { title: index === 49_999 ? "Last track needle" : `Track ${index}` })
  ));

  assert.deepEqual(findTrackMatches(tracks, "last track needle"), [
    { trackId: 49_999, key: "title" },
  ]);
});

test("find query work is explicitly bounded", () => {
  const matchingPrefix = "a".repeat(maxFindQueryLength);
  const tracks = [track(1, { title: `${matchingPrefix} trailing text` })];

  assert.equal(maxFindQueryLength, 256);
  assert.deepEqual(findTrackMatches(tracks, `${matchingPrefix} ignored suffix`), [
    { trackId: 1, key: "title" },
  ]);
});

test("detached find navigation resumes after the edited stable cell and wraps", () => {
  const matches = [
    { trackId: 1, key: "title" },
    { trackId: 3, key: "title" },
    { trackId: 3, key: "album" },
  ];
  const rowsByTrackId = new Map([[1, 0], [2, 1], [3, 2]]);
  const editedAnchor = { trackId: 2, key: "title" };

  assert.equal(findMatchIndexFromAnchor(matches, editedAnchor, rowsByTrackId, 1), 1);
  assert.equal(findMatchIndexFromAnchor(matches, editedAnchor, rowsByTrackId, -1), 0);
  assert.equal(
    findMatchIndexFromAnchor(matches, { trackId: 3, key: "album" }, rowsByTrackId, 1),
    0,
  );
  assert.equal(
    findMatchIndexFromAnchor(matches, { trackId: 1, key: "title" }, rowsByTrackId, -1),
    matches.length - 1,
  );
});

test("detached find navigation has deterministic fallbacks for removed anchors", () => {
  const matches = [
    { trackId: 1, key: "title" },
    { trackId: 3, key: "title" },
  ];
  const rowsByTrackId = new Map([[1, 0], [3, 1]]);

  assert.equal(findMatchIndexFromAnchor(matches, { trackId: 2, key: "title" }, rowsByTrackId, 1), 0);
  assert.equal(findMatchIndexFromAnchor(matches, { trackId: 2, key: "title" }, rowsByTrackId, -1), 1);
  assert.equal(findMatchIndexFromAnchor([], { trackId: 2, key: "title" }, rowsByTrackId, 1), -1);
});
