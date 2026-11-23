import assert from "node:assert/strict";
import test from "node:test";

import {
  applyTrackChange,
  centeredRowScrollTop,
  createBoundedSearchIndex,
  fillEmptyAction,
  findEmptyFieldMatches,
  findMatchIndexFromAnchor,
  findReplaceAction,
  findReplaceUndoBytes,
  historyValueBytes,
  findTrackMatches,
  isEmptyFieldValue,
  maxFindReplaceUndoBytes,
  maxFindQueryLength,
  maxReplacementLength,
  replaceLiteralText,
  searchableFieldsForTagLayout,
  searchableTrackFields,
} from "../track-state.js";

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

test("explicit Find navigation centers rows and clamps at short-list boundaries", () => {
  assert.equal(centeredRowScrollTop(100, 50, 220, 44), 2_112);
  assert.equal(centeredRowScrollTop(100, 0, 220, 44), 0);
  assert.equal(centeredRowScrollTop(100, 99, 220, 44), 4_180);
  assert.equal(centeredRowScrollTop(3, 1, 400, 44), 0);
  assert.equal(centeredRowScrollTop(0, 0, 220, 44), 0);
});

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

test("find search index caches folded text and stays correct across invalidations", () => {
  const tracks = [
    track(1, { title: "Needle title", artist: "NEEDLE act", filename: "Needle File.MP3" }),
    track(2, { album: "other" }),
  ];
  const index = new Map();
  const expected = [
    { trackId: 1, key: "title" },
    { trackId: 1, key: "artist" },
    { trackId: 1, key: "filename" },
  ];

  assert.deepEqual(findTrackMatches(tracks, "needle", {}, index), expected);
  assert.deepEqual(findTrackMatches(tracks, "needle", {}, index), expected);
  assert.ok(index.has(tracks[0].id));
  assert.equal(index.get(tracks[0].id).title, "needle title");
  assert.deepEqual(findTrackMatches(tracks, "needle", { field: "title" }, index), [
    { trackId: 1, key: "title" },
  ]);

  assert.deepEqual(findTrackMatches(tracks, "needle", { caseSensitive: true }, index), []);
  assert.deepEqual(findTrackMatches(tracks, "Needle", { caseSensitive: true }, index), [
    { trackId: 1, key: "title" },
    { trackId: 1, key: "filename" },
  ]);
  assert.deepEqual(findTrackMatches(tracks, "NEEDLE", { caseSensitive: true }, index), [
    { trackId: 1, key: "artist" },
  ]);

  tracks[0].artist = "changed";
  index.delete(tracks[0].id);
  assert.deepEqual(findTrackMatches(tracks, "changed", { field: "artist" }, index), [
    { trackId: 1, key: "artist" },
  ]);
});

test("find search index batches missing folded fields and preserves byte accounting across mixed cache states", () => {
  const fields = searchableFieldsForTagLayout("appleMusic");
  const tracks = [
    track(1, { title: "Needle One", artist: "Artist A", albumArtist: "Band A", album: "Album A", genre: "Rock", trackNumber: "1", filename: "one.mp3" }),
    track(2, { title: "Song Two", artist: "Needle Artist", albumArtist: "Band B", album: "Album B", genre: "Pop", trackNumber: "2", filename: "two.mp3" }),
    track(3, { title: "Song Three", artist: "Artist C", albumArtist: "Band C", album: "Needle Album", genre: "Jazz", trackNumber: "3", filename: "three.mp3" }),
    track(4, { title: "Song Four", artist: "Artist D", albumArtist: "Needle Band", album: "Album D", genre: "Classical", trackNumber: "4", filename: "four.mp3" }),
    track(5, { title: "Song Five", artist: "Artist E", albumArtist: "Band E", album: "Album E", genre: "Electronic", trackNumber: "5", filename: "needle-file.mp3" }),
  ];

  const referenceIndex = createBoundedSearchIndex();
  const expectedMatches = findTrackMatches(tracks, "needle", { searchableFields: fields }, referenceIndex);
  const unindexedMatches = findTrackMatches(tracks, "needle", { searchableFields: fields });
  assert.deepEqual(expectedMatches, unindexedMatches);

  const mixedIndex = createBoundedSearchIndex();
  findTrackMatches([tracks[0]], "needle", { searchableFields: ["title", "genre"] }, mixedIndex);
  findTrackMatches([tracks[1]], "needle", { searchableFields: fields }, mixedIndex);
  findTrackMatches([tracks[3]], "needle", { searchableFields: ["artist", "albumArtist"] }, mixedIndex);
  findTrackMatches([tracks[4]], "needle", { searchableFields: ["filename"] }, mixedIndex);

  let setCalls = 0;
  const originalSet = mixedIndex.set.bind(mixedIndex);
  mixedIndex.set = (id, value) => {
    setCalls++;
    return originalSet(id, value);
  };

  const mixedMatches = findTrackMatches(tracks, "needle", { searchableFields: fields }, mixedIndex);

  assert.deepEqual(mixedMatches, expectedMatches);
  assert.equal(setCalls, 4);

  for (const t of tracks) {
    assert.deepEqual(mixedIndex.get(t.id), referenceIndex.get(t.id));
  }

  assert.equal(mixedIndex.size, referenceIndex.size);
  assert.equal(mixedIndex.retainedBytes, referenceIndex.retainedBytes);
});

test("find supports explicit case and field scopes without changing its default", () => {
  const tracks = [
    track(1, { title: "Live Mix", artist: "live act", album: "LIVE", filename: "Live File.mp3" }),
  ];

  assert.deepEqual(findTrackMatches(tracks, "Live", { caseSensitive: true }), [
    { trackId: 1, key: "title" },
    { trackId: 1, key: "filename" },
  ]);
  assert.deepEqual(findTrackMatches(tracks, "live", { field: "artist" }), [
    { trackId: 1, key: "artist" },
  ]);
  assert.deepEqual(findTrackMatches(tracks, "live", { field: "coverPath" }), [
    { trackId: 1, key: "title" },
    { trackId: 1, key: "artist" },
    { trackId: 1, key: "album" },
    { trackId: 1, key: "filename" },
  ]);
});

test("literal replacement inserts exact text and replaces every non-overlapping occurrence", () => {
  assert.deepEqual(replaceLiteralText("Live live LIVE", "live", "Studio"), {
    value: "Studio Studio Studio",
    replacements: 3,
  });
  assert.deepEqual(replaceLiteralText("Live live LIVE", "Live", "Studio", { caseSensitive: true }), {
    value: "Studio live LIVE",
    replacements: 1,
  });
  assert.deepEqual(replaceLiteralText("aaaa", "aa", "b"), {
    value: "bb",
    replacements: 2,
  });
  assert.deepEqual(replaceLiteralText("unchanged", "", "ignored"), {
    value: "unchanged",
    replacements: 0,
  });
});

test("literal replacement follows Find's Unicode normalization while preserving unmatched text", () => {
  assert.deepEqual(replaceLiteralText("Ｆｕｌｌｗｉｄｔｈ Straße", "fullwidth", "Narrow"), {
    value: "Narrow Straße",
    replacements: 1,
  });
  assert.deepEqual(replaceLiteralText("Cafe\u0301 mix", "CAFÉ", "Tea"), {
    value: "Tea mix",
    replacements: 1,
  });
});

test("replacement text work is bounded", () => {
  const replacement = "x".repeat(maxReplacementLength);
  assert.equal(maxReplacementLength, 256);
  assert.deepEqual(replaceLiteralText("needle", "needle", `${replacement}ignored`), {
    value: replacement,
    replacements: 1,
  });
});

test("replacement Undo estimates are byte-bounded and account for Unicode", () => {
  const action = {
    type: "patch",
    changes: [{ id: 1, before: { title: "😀" }, after: { title: "é" } }],
  };

  assert.equal(maxFindReplaceUndoBytes, 32 * 1024 * 1024);
  assert.equal(findReplaceUndoBytes(action), historyValueBytes(action));
  assert.equal(historyValueBytes("😀") - historyValueBytes("é"), 2);
});

test("find and replace plans stable, deduplicated, filename-safe patches without mutating tracks", () => {
  const tracks = [
    track(7, { title: "Live Live", album: "Live", filename: "Live Set.MP3" }),
    track(12, { artist: "Live" }),
  ];
  const before = structuredClone(tracks);
  const matches = findTrackMatches(tracks, "live");
  const plan = findReplaceAction(tracks, [...matches, matches[0]], "live", "Studio");

  assert.equal(plan.fieldCount, 4);
  assert.equal(plan.trackCount, 2);
  assert.equal(plan.replacementCount, 5);
  assert.deepEqual(plan.action.changes, [
    {
      id: 7,
      before: { title: "Live Live", album: "Live", filename: "Live Set.MP3" },
      after: { title: "Studio Studio", album: "Studio", filename: "Studio Set.MP3" },
    },
    { id: 12, before: { artist: "Live" }, after: { artist: "Studio" } },
  ]);
  assert(plan.undoBytes > 0);
  assert.equal(findReplaceUndoBytes(plan.action), plan.undoBytes);
  assert.deepEqual(tracks, before);
});

test("find and replace caller-supplied tracksById is equivalent to the derived index", () => {
  const tracks = [
    track(7, { title: "Live Live", album: "Live", filename: "Live Set.MP3" }),
    track(12, { artist: "Live" }),
  ];
  const matches = findTrackMatches(tracks, "live");
  const tracksById = new Map(tracks.map(item => [item.id, item]));
  const derived = findReplaceAction(tracks, [...matches], "live", "Studio");
  const supplied = findReplaceAction(tracks, [...matches], "live", "Studio", { tracksById });

  assert.deepEqual(supplied, derived);
  assert.equal(supplied.action.changes.length, 2);
  assert.equal(supplied.replacementCount, 5);
});

test("find and replace omits vanished targets and no-op changes", () => {
  const tracks = [track(1, { title: "Live" })];
  const plan = findReplaceAction(
    tracks,
    [{ trackId: 99, key: "title" }, { trackId: 1, key: "coverPath" }],
    "live",
    "Studio",
  );

  assert.deepEqual(plan, {
    action: { type: "patch", changes: [] },
    fieldCount: 0,
    trackCount: 0,
    replacementCount: 0,
    undoBytes: 0,
  });
});

test("find and replace patches remain correct through undo against the saved baseline", () => {
  const item = track(1, {
    title: "Live",
    savedValues: { title: "Live", artist: "", album: "", coverPath: "", filename: "" },
    dirtyFields: {},
    dirty: false,
  });
  const plan = findReplaceAction(
    [item],
    findTrackMatches([item], "live"),
    "live",
    "Studio",
  );

  applyTrackChange(item, plan.action.changes[0], true);
  assert.equal(item.title, "Studio");
  assert.deepEqual(item.dirtyFields, { title: true });
  assert.equal(item.dirty, true);

  applyTrackChange(item, plan.action.changes[0], false);
  assert.equal(item.title, "Live");
  assert.deepEqual(item.dirtyFields, {});
  assert.equal(item.dirty, false);
});

test("empty-field Find treats missing, blank, and whitespace-only values as empty", () => {
  const tracks = [
    track(1, { title: "", artist: "   ", album: null }),
    track(2, { title: "Filled", artist: "\t\n", album: undefined }),
  ];

  assert.equal(isEmptyFieldValue(undefined), true);
  assert.equal(isEmptyFieldValue(null), true);
  assert.equal(isEmptyFieldValue(""), true);
  assert.equal(isEmptyFieldValue(" \t\n "), true);
  assert.equal(isEmptyFieldValue(" text "), false);
  assert.equal(isEmptyFieldValue(0), false);

  assert.deepEqual(findEmptyFieldMatches(tracks, { searchableFields: ["title", "artist", "album", "filename"] }), [
    { trackId: 1, key: "title" },
    { trackId: 1, key: "artist" },
    { trackId: 1, key: "album" },
    { trackId: 2, key: "artist" },
    { trackId: 2, key: "album" },
  ]);
});

test("empty-field Find follows the field scope and never matches Filename", () => {
  const tracks = [track(1, { title: "", artist: "", album: "" })];
  const searchableFields = ["title", "artist", "album", "filename"];

  assert.deepEqual(findEmptyFieldMatches(tracks, { field: "artist", searchableFields }), [
    { trackId: 1, key: "artist" },
  ]);
  assert.deepEqual(findEmptyFieldMatches(tracks, { field: "filename", searchableFields }), []);
  assert.deepEqual(findEmptyFieldMatches(tracks, { field: "all", searchableFields }), [
    { trackId: 1, key: "title" },
    { trackId: 1, key: "artist" },
    { trackId: 1, key: "album" },
  ]);
  assert.deepEqual(findEmptyFieldMatches([track(2, { genre: " ", trackNumber: "" })], {
    searchableFields: searchableFieldsForTagLayout("appleMusic"),
  }), [
    { trackId: 2, key: "title" },
    { trackId: 2, key: "artist" },
    { trackId: 2, key: "albumArtist" },
    { trackId: 2, key: "album" },
    { trackId: 2, key: "genre" },
    { trackId: 2, key: "trackNumber" },
  ]);
});

test("fill plans one deduplicated patch and rechecks each target before applying", () => {
  const tracks = [
    track(1, { title: "", artist: "", album: "Kept" }),
    track(2, { title: "   ", artist: "Set meanwhile" }),
  ];
  const matches = [
    ...findEmptyFieldMatches(tracks, { field: "title" }),
    ...findEmptyFieldMatches(tracks, { field: "artist" }),
  ];
  tracks[1].title = "Filled meanwhile";
  const unchanged = structuredClone(tracks);

  const plan = fillEmptyAction(tracks, [...matches, matches[0]], "  New value  ");

  assert.equal(plan.fieldCount, 2, "the stale artist and title targets are skipped");
  assert.equal(plan.trackCount, 1);
  assert.equal(plan.replacementCount, 2);
  assert.deepEqual(plan.action, {
    type: "patch",
    changes: [{
      id: 1,
      before: { title: "", artist: "" },
      after: { title: "  New value  ", artist: "  New value  " },
    }],
  });
  assert(plan.undoBytes > 0);
  assert.equal(findReplaceUndoBytes(plan.action), plan.undoBytes);
  assert.deepEqual(tracks, unchanged);
});

test("fill rejects Track # 0 without applying any part of the plan", () => {
  const tracks = [track(1, { title: "", trackNumber: "" })];

  const plan = fillEmptyAction(tracks, [
    { trackId: 1, key: "title" },
    { trackId: 1, key: "trackNumber" },
  ], "0", { searchableFields: ["title", "trackNumber"] });

  assert.match(plan.error, /positive whole number/);
  assert.deepEqual(plan.action, { type: "patch", changes: [] });
  assert.equal(plan.fieldCount, 0);
  assert.equal(tracks[0].title, "");
  assert.equal(tracks[0].trackNumber, "");
});

test("fill normalizes a Track # but inserts other values exactly as typed", () => {
  const tracks = [track(1, { title: "", trackNumber: "" })];
  const plan = fillEmptyAction(tracks, [
    { trackId: 1, key: "title" },
    { trackId: 1, key: "trackNumber" },
  ], "007", { searchableFields: ["title", "trackNumber"] });

  assert.deepEqual(plan.action.changes[0].after, { title: "007", trackNumber: "7" });
});

test("fill ignores whitespace-only text and Filename matches", () => {
  const tracks = [track(1, { title: "", filename: "A.mp3" })];
  const matches = [{ trackId: 1, key: "title" }, { trackId: 1, key: "filename" }];

  assert.deepEqual(fillEmptyAction(tracks, matches, "   "), {
    action: { type: "patch", changes: [] },
    fieldCount: 0,
    trackCount: 0,
    replacementCount: 0,
    undoBytes: 0,
  });
  assert.deepEqual(fillEmptyAction(tracks, matches, "Filled").action.changes[0].after, { title: "Filled" });
});

test("fill undo restores the clean saved baseline", () => {
  const item = track(1, {
    title: "",
    savedValues: { title: "", artist: "", album: "", coverPath: "", filename: "" },
    dirtyFields: {},
    dirty: false,
  });
  const plan = fillEmptyAction([item], [{ trackId: 1, key: "title" }], "Filled");

  applyTrackChange(item, plan.action.changes[0], true);
  assert.equal(item.title, "Filled");
  assert.deepEqual(item.dirtyFields, { title: true });
  assert.equal(item.dirty, true);

  applyTrackChange(item, plan.action.changes[0], false);
  assert.equal(item.title, "");
  assert.deepEqual(item.dirtyFields, {});
  assert.equal(item.dirty, false);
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

test("replace all plans the complete maximum-sized session without mounting rows", () => {
  const tracks = Array.from({ length: 50_000 }, (_, index) => (
    track(index, { title: `Live track ${index}` })
  ));
  const matches = findTrackMatches(tracks, "live", { field: "title" });
  const plan = findReplaceAction(tracks, matches, "live", "Studio");

  assert.equal(plan.fieldCount, 50_000);
  assert.equal(plan.trackCount, 50_000);
  assert.equal(plan.action.changes.length, 50_000);
  assert.deepEqual(plan.action.changes[0], {
    id: 0,
    before: { title: "Live track 0" },
    after: { title: "Studio track 0" },
  });
  assert.deepEqual(plan.action.changes.at(-1), {
    id: 49_999,
    before: { title: "Live track 49999" },
    after: { title: "Studio track 49999" },
  });
});

test("find query work is explicitly bounded", () => {
  const matchingPrefix = "a".repeat(maxFindQueryLength);
  const tracks = [track(1, { title: `${matchingPrefix} trailing text` })];

  assert.equal(maxFindQueryLength, 256);
  assert.deepEqual(findTrackMatches(tracks, `${matchingPrefix} ignored suffix`), [
    { trackId: 1, key: "title" },
  ]);
});

test("Apple Music Find uses visible extra fields and rejects invalid Track # replacement atomically", () => {
  const searchableFields = searchableFieldsForTagLayout("appleMusic");
  const tracks = [track(1, { albumArtist: "Various Artists", genre: "Rock", trackNumber: "3" })];
  const matches = findTrackMatches(tracks, "artists", { searchableFields });

  assert.deepEqual(matches, [{ trackId: 1, key: "albumArtist" }]);
  const trackMatch = findTrackMatches(tracks, "3", { field: "trackNumber", searchableFields });
  const invalid = findReplaceAction(tracks, trackMatch, "3", "3/12", { searchableFields });
  assert.match(invalid.error, /positive whole number/);
  assert.equal(invalid.action.changes.length, 0);
  assert.equal(tracks[0].trackNumber, "3");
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

test("a fill blocked by one of several tracks names that track's file", () => {
  const tracks = [
    track(1, { trackNumber: "1", trackTotal: "", filename: "Numbered.mp3" }),
    track(2, { trackNumber: "", trackTotal: "", filename: "Unnumbered.mp3" }),
  ];
  const plan = fillEmptyAction(tracks, [
    { trackId: 1, key: "trackTotal" },
    { trackId: 2, key: "trackTotal" },
  ], "12", { searchableFields: ["trackTotal"] });
  assert.equal(plan.error, "Enter a Track # before a Track Total (Unnumbered.mp3).");
  assert.deepEqual(plan.action, { type: "patch", changes: [] });

  // One track needs no filename to find it.
  const single = fillEmptyAction(tracks.slice(1), [{ trackId: 2, key: "trackTotal" }], "12", { searchableFields: ["trackTotal"] });
  assert.equal(single.error, "Enter a Track # before a Track Total.");
});
