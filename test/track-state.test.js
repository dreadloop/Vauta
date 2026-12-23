import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as state from "../track-state.js";

import { clipboardCell, clipboardMatrix, countText, customLayoutFields, customLayoutGroups, defaultCustomLayoutFields, normalizeTrackValues, sanitizeCustomLayoutFields, tagFieldDefinitions, artworkImagePath, applyFilenameRenameMappings, applyTrackChange, canonicalPathAfterSiblingRename, columnLayout, columnWidthMaximums, coverPathsInAction, createCellSelection, createDirtyCounter, createFieldMaskIndex, createFilenameContentWidthCache, createTrackChange, editableTrackFields, editedText, embeddedArtworkKey, fieldMaskIncludes, fieldsForTagLayout, filenameForTrack, filenameSchemeError, filenameStem, formatterCounts, formatterEntryMatchesFilter, formatterStatusLabel, formatSchemeExample, insertFilenameSchemeField, invalidateTrackCells, isDarkTheme, isFullRectangleSelection, maxClipboardCells, maxClipboardTextBytes, mergeSortedTracks, nextSortState, normalizeFieldValue, parseClipboardText, pasteTrackUpdates, rebuildTrackIndexes, removeTracksForAction, resolveTheme, restoreTracksForAction, revertableSelectionCount, revertTrackUpdates, sanitizeAdjustableColumnWidths, sanitizeTagLayout, savedValues, searchableFieldsForTagLayout, selectionBounds, selectionControlState, selectionRectangleDelta, selectionRowAtPoint, serializeSelectedText, shouldRefreshVisibleRange, shouldReplaceCellContent, supportedEditableTrackFields, themeValues, trackPatch, trackTarget, unreferencedCoverPaths, visibleRowRange, horizontalRevealScrollLeft, menuFocusIndex, pinCoversColumns, pinPlacement, pinnableColumns, pinnedRevealScrollLeft, sanitizePinnedColumn, togglePinnedColumn } from "../track-state.js";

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

test("column layout fixes artwork and gives residual viewport width to filename", () => {
  const layout = columnLayout({ availableWidth: 1240 });

  assert.deepEqual(layout.widths, {
    row: 42,
    cover_path: 45,
    title: 240,
    artist: 200,
    album: 200,
    filename: 513,
  });
  assert.equal(layout.tableWidth, 1240);
});

test("tag layout presets keep Spotify stable and expose the ordered Apple Music fields", () => {
  assert.equal(sanitizeTagLayout(null), "spotify");
  assert.equal(sanitizeTagLayout("classic"), "spotify");
  assert.equal(sanitizeTagLayout("appleMusic"), "appleMusic");
  assert.equal(sanitizeTagLayout("custom"), "custom");
  assert.deepEqual(fieldsForTagLayout("spotify"), ["coverPath", "title", "artist", "album", "filename"]);
  assert.deepEqual(fieldsForTagLayout("appleMusic"), ["coverPath", "title", "artist", "albumArtist", "album", "genre", "trackNumber", "filename"]);
  assert.deepEqual(searchableFieldsForTagLayout("appleMusic"), ["title", "artist", "albumArtist", "album", "genre", "trackNumber", "filename"]);
  assert.deepEqual(supportedEditableTrackFields, [
    "coverPath", "title", "artist", "albumArtist", "album", "genre", "year", "trackNumber", "trackTotal", "discNumber", "discTotal",
    "composer", "conductor", "lyricist", "grouping", "comment", "lyrics", "compilation", "bpm", "originalYear", "label", "copyright", "isrc",
    "titleSort", "artistSort", "albumSort", "albumArtistSort", "filename",
  ]);
});

test("the Custom layout keeps Art, Title, and Filename and shows chosen fields in grid order", () => {
  assert.deepEqual(defaultCustomLayoutFields, ["artist", "albumArtist", "album", "genre", "trackNumber"]);
  assert.deepEqual(fieldsForTagLayout("custom", null), fieldsForTagLayout("appleMusic"));
  assert.deepEqual(fieldsForTagLayout("custom", ["isrc", "year", "title", "filename", "unknown", "year"]), ["coverPath", "title", "year", "isrc", "filename"]);
  assert.deepEqual(fieldsForTagLayout("custom", []), ["coverPath", "title", "filename"]);
  assert.deepEqual(searchableFieldsForTagLayout("custom", ["comment"]), ["title", "comment", "filename"]);
  assert.equal(sanitizeCustomLayoutFields("artist"), null);
  assert.deepEqual(sanitizeCustomLayoutFields(["bpm", "coverPath", "discNumber"]), ["discNumber", "bpm"]);
  assert(customLayoutFields.every(field => customLayoutGroups.includes(tagFieldDefinitions[field].group)));
  assert(!customLayoutFields.includes("title") && !customLayoutFields.includes("filename") && !customLayoutFields.includes("coverPath"));
});

test("field values follow their kind, and a value read from the file is kept as read", () => {
  // Text is saved exactly as typed, as one value, because Spotify and Apple
  // Music show only the first of several.
  assert.deepEqual(normalizeFieldValue("artist", " A, B; C "), { valid: true, value: " A, B; C " });
  assert.deepEqual(normalizeFieldValue("title", " A; B "), { valid: true, value: " A; B " });
  assert.deepEqual(normalizeFieldValue("discNumber", "002"), { valid: true, value: "2" });
  assert.equal(normalizeFieldValue("bpm", "120.5").error, "BPM must be blank or a positive whole number. Entering 0 clears it.");
  for (const date of ["1997", "1997-05", "1997-05-12", "2000-02-29"]) assert.deepEqual(normalizeFieldValue("year", ` ${date} `), { valid: true, value: date });
  for (const date of ["97", "1997-13", "1900-02-29", "1997-04-31", "0000", "May 1997"]) {
    assert.equal(normalizeFieldValue("originalYear", date).error, "Original Year must be blank, a year such as 1997, or a date such as 1997-05-12.");
  }
  for (const yes of ["Yes", "y", "TRUE", "1", "x"]) assert.deepEqual(normalizeFieldValue("compilation", yes), { valid: true, value: "Yes" });
  for (const no of ["", "No", "false", "0"]) assert.deepEqual(normalizeFieldValue("compilation", no), { valid: true, value: "" });
  assert.equal(normalizeFieldValue("compilation", "maybe").error, "Compilation must be Yes, No, or blank.");

  const track = { bpm: "120.5", year: "2001-05-12T07:00:00Z", savedValues: { bpm: "120.5", year: "2001-05-12T07:00:00Z" } };
  assert.deepEqual(normalizeTrackValues(track, { bpm: "120.5", year: "2001-05-12T07:00:00Z" }).values, { bpm: "120.5", year: "2001-05-12T07:00:00Z" });
  assert.equal(normalizeTrackValues(track, { bpm: "121.5" }).error, "BPM must be blank or a positive whole number. Entering 0 clears it.");
});

test("a total needs its number, and clearing a number clears its total", () => {
  const track = { trackNumber: "3", trackTotal: "12", discNumber: "", discTotal: "", savedValues: { trackNumber: "3", trackTotal: "12", discNumber: "", discTotal: "" } };
  assert.deepEqual(normalizeTrackValues(track, { trackNumber: "0" }).values, { trackNumber: "", trackTotal: "" });
  assert.deepEqual(normalizeTrackValues(track, { trackNumber: "4" }).values, { trackNumber: "4" });
  assert.equal(normalizeTrackValues(track, { discTotal: "2" }).error, "Enter a Disc # before a Disc Total.");
  assert.equal(normalizeTrackValues(track, { trackNumber: "", trackTotal: "12" }).error, "Enter a Track # before a Track Total.");
  assert.deepEqual(normalizeTrackValues(track, { discNumber: "1", discTotal: "2" }).values, { discNumber: "1", discTotal: "2" });
  // A file can store a total without a number. Keeping it as read is allowed.
  const totalOnly = { trackNumber: "", trackTotal: "12", savedValues: { trackNumber: "", trackTotal: "12" } };
  assert.deepEqual(normalizeTrackValues(totalOnly, { trackTotal: "12" }).values, { trackTotal: "12" });
  assert.equal(normalizeTrackValues(totalOnly, { trackTotal: "13" }).error, "Enter a Track # before a Track Total.");
});

test("Apple Music column layout sizes new fields and keeps filename as the residual column", () => {
  const fields = fieldsForTagLayout("appleMusic");
  const layout = columnLayout({ fields, availableWidth: 1200 });

  assert.equal(layout.widths.album_artist, 200);
  assert.equal(layout.widths.genre, 180);
  assert.equal(layout.widths.track_number, 100);
  assert.equal(layout.widths.filename, 110);
  assert(layout.tableWidth > 1200);
});

test("track numbers normalize safely without accepting partial or overflowing values", () => {
  assert.deepEqual(normalizeFieldValue("trackNumber", ""), { valid: true, value: "" });
  assert.deepEqual(normalizeFieldValue("trackNumber", " 0003 "), { valid: true, value: "3" });
  assert.deepEqual(normalizeFieldValue("trackNumber", "0"), { valid: true, value: "" });
  assert.equal(normalizeFieldValue("trackNumber", "3/12").valid, false);
  assert.equal(normalizeFieldValue("trackNumber", "4294967296").valid, false);
});

test("column layout changes only the adjusted column and filename while room remains", () => {
  const before = columnLayout({ availableWidth: 1240 });
  const after = columnLayout({ adjustableWidths: { title: 300 }, availableWidth: 1240 });

  assert.equal(after.widths.title, 300);
  assert.equal(after.widths.filename, before.widths.filename - 60);
  for (const column of ["row", "cover_path", "artist", "album"]) {
    assert.equal(after.widths[column], before.widths[column]);
  }
  assert.equal(after.tableWidth, 1240);
});

test("column layout holds filename at its minimum and grows the scrollable table", () => {
  const exact = columnLayout({ availableWidth: 837 });
  const overflow = columnLayout({ adjustableWidths: { album: 250 }, availableWidth: 837 });

  assert.equal(exact.widths.filename, 110);
  assert.equal(exact.tableWidth, 837);
  assert.equal(overflow.widths.filename, 110);
  assert.equal(overflow.widths.album, 250);
  assert.equal(overflow.tableWidth, 887);
});

test("column layout uses defaults when hidden and clamps adjustable minima", () => {
  const layout = columnLayout({
    adjustableWidths: { row: 1, title: 90, artist: Number.NaN, album: 80 },
    availableWidth: 0,
  });

  assert.deepEqual(layout.widths, {
    row: 32,
    cover_path: 45,
    title: 110,
    artist: 200,
    album: 110,
    filename: 255,
  });
  assert.equal(layout.tableWidth, 752);
});

test("column layout accommodates filename content width over residual", () => {
  const layout = columnLayout({ availableWidth: 1240, filenameContentWidth: 800 });

  assert.equal(layout.widths.filename, 800);
  assert.equal(layout.tableWidth, 42 + 45 + 240 + 200 + 200 + 800);
});

test("column layout caps filename content width at maximum", () => {
  const layout = columnLayout({ availableWidth: 1240, filenameContentWidth: 5000 });

  assert.equal(layout.widths.filename, columnWidthMaximums.filename);
});

test("column layout uses residual when it exceeds content width", () => {
  const layout = columnLayout({ availableWidth: 1240, filenameContentWidth: 300 });

  assert.equal(layout.widths.filename, 513);
  assert.equal(layout.tableWidth, 1240);
});

test("filename content width is measured once until a relevant mutation invalidates it", () => {
  const measured = [];
  const cache = createFilenameContentWidthCache(value => {
    measured.push(value);
    return value.length * 10;
  });
  const tracks = [track({ filename: "short.mp3" }), track({ id: 2, filename: "longer.flac" })];

  assert.equal(cache.widthOf(tracks), 84);
  assert.deepEqual(measured, ["short", "longer"]);
  assert.equal(cache.widthOf([...tracks].reverse()), 84);
  assert.deepEqual(measured, ["short", "longer"], "sorting must reuse the cached maximum");

  tracks[0].filename = "longest-name.m4a";
  cache.invalidate();
  assert.equal(cache.widthOf(tracks), 144);
  assert.deepEqual(measured, ["short", "longer", "longest-name", "longer"]);
});

test("saved column widths ignore derived and malformed legacy values", () => {
  assert.deepEqual(sanitizeAdjustableColumnWidths({
    row: 12,
    cover_path: 900,
    title: 280,
    artist: "240",
    album: Number.NaN,
    filename: 900,
    unknown: 300,
  }), { row: 32, title: 280 });
  assert.deepEqual(sanitizeAdjustableColumnWidths(null), {});
  assert.deepEqual(sanitizeAdjustableColumnWidths([]), {});
});

test("column sorting cycles ascending, descending, and original order", () => {
  const ascending = nextSortState({ column: null, direction: 0 }, "title");
  const descending = nextSortState(ascending, "title");
  const originalOrder = nextSortState(descending, "title");

  assert.deepEqual(ascending, { column: "title", direction: 1 });
  assert.deepEqual(descending, { column: "title", direction: -1 });
  assert.deepEqual(originalOrder, { column: null, direction: 0 });
  assert.deepEqual(nextSortState(descending, "artist"), { column: "artist", direction: 1 });
});

test("filename scheme fields replace the selected range and leave the caret after the token", () => {
  assert.deepEqual(insertFilenameSchemeField("Artist - Title", 0, 6, "Artist"), {
    value: "{Artist} - Title",
    selectionStart: 8,
  });
  for (const field of ["AlbumArtist", "Genre", "TrackNumber"]) {
    assert.deepEqual(insertFilenameSchemeField("{Title}", 0, 7, field), {
      value: `{${field}}`,
      selectionStart: field.length + 2,
    });
  }
  assert.deepEqual(insertFilenameSchemeField("Name", 4, 4, "Title"), {
    value: "Name{Title}",
    selectionStart: 11,
  });
});

test("canonical sibling paths retain filesystem aliases across editor renames", () => {
  assert.equal(
    canonicalPathAfterSiblingRename(
      "/private/var/folders/session/Old.m4a",
      "/var/folders/session/New.m4a",
    ),
    "/private/var/folders/session/New.m4a",
  );
  assert.equal(
    canonicalPathAfterSiblingRename("C:\\Music\\Old.M4A", "C:\\Music\\New.M4A"),
    "C:\\Music\\New.M4A",
  );
});

test("external filename renames update clean open tracks and preserve unsaved filename edits", () => {
  const clean = track({
    id: 1,
    path: "/music/Old.mp3",
    canonicalPath: "/music/Old.mp3",
    filename: "Old.mp3",
  });
  const edited = track({
    id: 2,
    path: "/music/Second.mp3",
    canonicalPath: "/music/Second.mp3",
    filename: "My pending name.mp3",
    savedValues: {
      title: "Original title",
      artist: "Original artist",
      album: "Original album",
      coverPath: "/tmp/original-cover",
      filename: "Second.mp3",
    },
    dirtyFields: { filename: true },
    dirty: true,
  });

  assert.deepEqual(applyFilenameRenameMappings([clean, edited], [
    { oldPath: "/music/Old.mp3", newPath: "/music/Artist - Title.mp3", filename: "Artist - Title.mp3" },
    { oldPath: "/music/Second.mp3", newPath: "/music/Artist - Second.mp3", filename: "Artist - Second.mp3" },
  ]), [1, 2]);
  assert.equal(clean.path, "/music/Artist - Title.mp3");
  assert.equal(clean.filename, "Artist - Title.mp3");
  assert.equal(clean.dirty, false);
  assert.equal(edited.path, "/music/Artist - Second.mp3");
  assert.equal(edited.filename, "My pending name.mp3");
  assert.equal(edited.savedValues.filename, "Artist - Second.mp3");
  assert.deepEqual(edited.dirtyFields, { filename: true });
});

test("external rename clears an unsaved filename that now matches the disk name", () => {
  const pending = track({
    id: 1,
    path: "/music/Old.mp3",
    canonicalPath: "/music/Old.mp3",
    filename: "New disk name.mp3",
    savedValues: {
      title: "Original title",
      artist: "Original artist",
      album: "Original album",
      coverPath: "/tmp/original-cover",
      filename: "Old.mp3",
    },
    dirtyFields: { filename: true },
    dirty: true,
  });

  assert.deepEqual(applyFilenameRenameMappings([pending], [
    { oldPath: "/music/Old.mp3", newPath: "/music/New disk name.mp3", filename: "New disk name.mp3" },
  ]), [1]);
  assert.equal(pending.dirty, false);
  assert.deepEqual(pending.dirtyFields, {});
});

test("persistent track targets follow a track when rows reorder", () => {
  const first = track({ id: 1 });
  const edited = track({ id: 2 });
  const tracks = [first, edited];

  const editing = { trackId: edited.id, key: "title" };
  tracks.reverse();

  assert.deepEqual(trackTarget(tracks, editing.trackId, editing.key), { row: 0, key: "title" });
});

test("persistent row indexes resolve targets without scanning the track array", () => {
  const tracks = new Proxy([track({ id: 1 }), track({ id: 2 })], {
    get(target, property, receiver) {
      assert.notEqual(property, "findIndex", "indexed lookup must not scan tracks");
      return Reflect.get(target, property, receiver);
    },
  });
  const rowsByTrackId = new Map([[2, 1]]);

  assert.deepEqual(trackTarget(tracks, 2, "artist", rowsByTrackId), { row: 1, key: "artist" });
  assert.equal(trackTarget(tracks, 3, "artist", rowsByTrackId), null);
});

test("selected changed fields revert to their latest saved values once per track", () => {
  const first = track({
    id: 1,
    title: "Edited title",
    artist: "Edited artist",
    savedValues: {
      title: "Saved title",
      artist: "Saved artist",
      album: "Original album",
      coverPath: "/tmp/original-cover",
      filename: "original.mp3",
    },
    dirtyFields: { title: true, artist: true },
    dirty: true,
  });
  const second = track({
    id: 2,
    album: "Edited album",
    filename: "renamed.mp3",
    savedValues: {
      title: "Original title",
      artist: "Original artist",
      album: "Saved album",
      coverPath: "/tmp/original-cover",
      filename: "saved-name.mp3",
    },
    dirtyFields: { album: true, filename: true },
    dirty: true,
  });
  const tracksById = new Map([[1, first], [2, second]]);
  const selected = new Set(["1:title", "1:artist", "1:filename", "2:album", "2:filename", "missing:title"]);

  assert.equal(revertableSelectionCount(selected, tracksById), 4);
  assert.deepEqual(revertTrackUpdates(selected, tracksById), [
    { track: first, values: { title: "Saved title", artist: "Saved artist" } },
    { track: second, values: { album: "Saved album", filename: "saved-name.mp3" } },
  ]);
});

test("cover revert uses a fresh on-disk path while retaining the saved artwork identity", () => {
  const value = track({
    coverPath: "/tmp/replacement-cover",
    coverKey: "/tmp/replacement-cover",
    hasArtwork: true,
    savedValues: {
      title: "Original title",
      artist: "Original artist",
      album: "Original album",
      coverPath: embeddedArtworkKey,
      filename: "original.mp3",
    },
    dirtyFields: { coverPath: true },
    dirty: true,
    coverChanged: true,
  });
  const tracksById = new Map([[value.id, value]]);
  const selected = new Set([`${value.id}:coverPath`]);
  const restoredPaths = new Map([[value.id, "/tmp/freshly-extracted-saved-cover"]]);
  const [update] = revertTrackUpdates(selected, tracksById, restoredPaths);
  const change = createTrackChange(update.track, update.values);

  assert.deepEqual(update.values, {
    coverPath: "/tmp/freshly-extracted-saved-cover",
    coverKey: embeddedArtworkKey,
  });
  applyTrackChange(value, change, true);
  assert.equal(value.dirty, false);
  assert.equal(value.coverChanged, false);

  applyTrackChange(value, change, false);
  assert.equal(value.coverPath, "/tmp/replacement-cover");
  assert.equal(value.dirty, true);
  assert.equal(value.coverChanged, true);
});

test("cover revert can restore a saved replacement after its original temp path expired", () => {
  const value = track({
    coverPath: "/tmp/current-cover",
    coverKey: "/tmp/current-cover",
    hasArtwork: true,
    savedValues: {
      title: "Original title",
      artist: "Original artist",
      album: "Original album",
      coverPath: "/tmp/expired-saved-cover",
      filename: "original.mp3",
    },
    dirtyFields: { coverPath: true },
    dirty: true,
    coverChanged: true,
  });
  const [update] = revertTrackUpdates(
    new Set([`${value.id}:coverPath`]),
    new Map([[value.id, value]]),
    new Map([[value.id, "/tmp/re-extracted-saved-cover"]]),
  );
  const change = createTrackChange(value, update.values);

  applyTrackChange(value, change, true);
  assert.equal(value.coverPath, "/tmp/re-extracted-saved-cover");
  assert.equal(value.coverKey, "/tmp/expired-saved-cover");
  assert.equal(value.dirty, false);
  assert.equal(value.coverChanged, false);
});

test("revert ignores clean, invalid, and unselected dirty fields", () => {
  const value = track({
    title: "Edited title",
    savedValues: {
      title: "Original title",
      artist: "Original artist",
      album: "Original album",
      coverPath: "/tmp/original-cover",
      filename: "original.mp3",
    },
    dirtyFields: { title: true },
    dirty: true,
  });
  const tracksById = new Map([[value.id, value]]);
  const selected = new Set([`${value.id}:artist`, `${value.id}:unknown`, "invalid"]);

  assert.equal(revertableSelectionCount(selected, tracksById), 0);
  assert.deepEqual(revertTrackUpdates(selected, tracksById), []);
});

test("track indexes rebuild after reorder and removal", () => {
  const first = track({ id: 1 });
  const second = track({ id: 2 });
  const tracks = [first, second];
  const tracksById = new Map();
  const rowsByTrackId = new Map();

  rebuildTrackIndexes(tracks, tracksById, rowsByTrackId);
  assert.equal(tracksById.get(2), second);
  assert.equal(rowsByTrackId.get(2), 1);

  tracks.reverse();
  tracks.pop();
  rebuildTrackIndexes(tracks, tracksById, rowsByTrackId);
  assert.equal(rowsByTrackId.get(2), 0);
  assert.equal(tracksById.has(1), false);
  assert.equal(rowsByTrackId.has(1), false);
});

test("bulk track removal and restoration preserve ordering in linear passes", () => {
  const tracks = Array.from({ length: 8 }, (_, id) => ({ id, title: `Track ${id}` }));
  const removed = [0, 3, 6].map(index => ({ index, track: structuredClone(tracks[index]) }));

  const remaining = removeTracksForAction(tracks, removed);
  assert.deepEqual(remaining.map(value => value.id), [1, 2, 4, 5, 7]);
  assert.deepEqual(restoreTracksForAction(remaining, removed).map(value => value.id), tracks.map(value => value.id));
  assert.deepEqual(removeTracksForAction(tracks, []), tracks);
  assert.notEqual(removeTracksForAction(tracks, []), tracks);
});

test("bulk track restoration appends snapshots whose old indexes exceed the current list", () => {
  const remaining = [{ id: 1 }];
  const restored = restoreTracksForAction(remaining, [
    { index: 4, track: { id: 4 } },
    { index: 7, track: { id: 7 } },
  ]);

  assert.deepEqual(restored.map(value => value.id), [1, 4, 7]);
});

test("sorted track merging is stable and does not mutate either input", () => {
  const existing = [{ id: 1, value: "A" }, { id: 3, value: "C" }];
  const incoming = [{ id: 2, value: "B" }, { id: 4, value: "C" }];
  const merged = mergeSortedTracks(existing, incoming, (left, right) => left.value.localeCompare(right.value));

  assert.deepEqual(merged.map(value => value.id), [1, 2, 3, 4]);
  assert.deepEqual(existing.map(value => value.id), [1, 3]);
  assert.deepEqual(incoming.map(value => value.id), [2, 4]);
});

test("compact selection stores one mask per track and iterates cells in field order", () => {
  const selected = createCellSelection();
  selected.addCell(7, "album").addCell(7, "title").addCell(9, "filename");

  assert.equal(selected.size, 3);
  assert.equal(selected.trackCount, 2);
  assert.equal(selected.hasCell(7, "title"), true);
  assert.equal(selected.hasCell(7, "artist"), false);
  assert.deepEqual([...selected.cellEntries()], [
    { trackId: 7, key: "title" },
    { trackId: 7, key: "album" },
    { trackId: 9, key: "filename" },
  ]);
  assert.equal(selected.deleteCell(7, "album"), true);
  assert.equal(selected.deleteCell(7, "album"), false);
  assert.equal(selected.size, 2);
});

test("compact selection clones snapshots and Select All retains only existing stable IDs", () => {
  const selected = createCellSelection();
  selected.selectAll([4, 8, 12]);
  const snapshot = selected.clone();
  selected.deleteCell(8, "artist");
  selected.addCell(16, "title");

  assert.equal(snapshot.size, 15);
  assert.equal(snapshot.trackCount, 3);
  assert.equal(snapshot.hasCell(8, "artist"), true);
  assert.equal(snapshot.hasCell(16, "title"), false);
  assert.deepEqual(selectionBounds(snapshot, new Map([[12, 0], [4, 1], [8, 2]]), editableTrackFields), {
    firstRow: 0,
    lastRow: 2,
    firstColumn: 0,
    lastColumn: 4,
  });
});

test("Find membership masks compact duplicate field identities by stable track", () => {
  const masks = createFieldMaskIndex([
    { trackId: 1, key: "title" },
    { trackId: 1, key: "album" },
    { trackId: 1, key: "album" },
    { trackId: 2, key: "filename" },
    { trackId: 2, key: "coverPath" },
  ]);

  assert.equal(masks.size, 2);
  assert.equal(fieldMaskIncludes(masks, 1, "title"), true);
  assert.equal(fieldMaskIncludes(masks, 1, "artist"), false);
  assert.equal(fieldMaskIncludes(masks, 1, "album"), true);
  assert.equal(fieldMaskIncludes(masks, 2, "filename"), true);
  assert.equal(fieldMaskIncludes(masks, 2, "coverPath"), false);
});

test("selection bounds use persistent rows after tracks reorder", () => {
  const selected = new Set(["1:title", "2:album", "2:filename", "missing:title"]);
  const rowsByTrackId = new Map([[2, 0], [1, 3]]);

  assert.deepEqual(selectionBounds(selected, rowsByTrackId, editableTrackFields), {
    firstRow: 0,
    lastRow: 3,
    firstColumn: 1,
    lastColumn: 4,
  });
  assert.equal(selectionBounds(new Set(), rowsByTrackId, editableTrackFields), null);
});

test("selection rectangle deltas contain only cells entering and leaving the rectangle", () => {
  const previous = { firstRow: 10, lastRow: 20, firstColumn: 1, lastColumn: 3 };
  assert.deepEqual(selectionRectangleDelta(previous, { ...previous, lastRow: 21 }), {
    added: [{ firstRow: 21, lastRow: 21, firstColumn: 1, lastColumn: 3 }],
    removed: [],
  });
  assert.deepEqual(selectionRectangleDelta(previous, { firstRow: 12, lastRow: 18, firstColumn: 2, lastColumn: 3 }), {
    added: [],
    removed: [
      { firstRow: 10, lastRow: 11, firstColumn: 1, lastColumn: 3 },
      { firstRow: 19, lastRow: 20, firstColumn: 1, lastColumn: 3 },
      { firstRow: 12, lastRow: 18, firstColumn: 1, lastColumn: 1 },
    ],
  });
});

test("selection rectangle deltas handle disjoint and unchanged selections", () => {
  const previous = { firstRow: 1, lastRow: 2, firstColumn: 0, lastColumn: 1 };
  const next = { firstRow: 8, lastRow: 9, firstColumn: 3, lastColumn: 4 };
  assert.deepEqual(selectionRectangleDelta(previous, next), { added: [next], removed: [previous] });
  assert.deepEqual(selectionRectangleDelta(previous, previous), { added: [], removed: [] });
  assert.deepEqual(selectionRectangleDelta(null, next), { added: [next], removed: [] });
});

test("selection rectangle deltas handle changes at both column edges", () => {
  const previous = { firstRow: 4, lastRow: 8, firstColumn: 1, lastColumn: 3 };
  const next = { firstRow: 4, lastRow: 8, firstColumn: 0, lastColumn: 4 };

  assert.deepEqual(selectionRectangleDelta(previous, next), {
    added: [
      { firstRow: 4, lastRow: 8, firstColumn: 0, lastColumn: 0 },
      { firstRow: 4, lastRow: 8, firstColumn: 4, lastColumn: 4 },
    ],
    removed: [],
  });
});

test("isFullRectangleSelection detects complete rectangles vs sparse sets", () => {
  const fields = editableTrackFields;
  const rowsByTrackId = new Map([[1, 0], [2, 1]]);
  const fullRect = new Set(["1:coverPath", "1:title", "1:artist", "1:album", "1:filename", "2:coverPath", "2:title", "2:artist", "2:album", "2:filename"]);
  const bounds = selectionBounds(fullRect, rowsByTrackId, fields);
  assert.equal(isFullRectangleSelection(fullRect, bounds, fields), true);

  const sparse = new Set(["1:title", "2:album"]);
  const sparseBounds = selectionBounds(sparse, rowsByTrackId, fields);
  assert.equal(isFullRectangleSelection(sparse, sparseBounds, fields), false);

  assert.equal(isFullRectangleSelection(new Set(), null, fields), false);
  assert.equal(isFullRectangleSelection(new Set(), bounds, fields), false);
});

test("selectionControlState computes booleans via the rectangular fast path", () => {
  const fields = editableTrackFields;
  const cleanTrack = track({ id: 1, title: "A", artist: "B", album: "C", coverPath: "/tmp/a", filename: "a.mp3" });
  const dirtyTrack = track({ id: 2, title: "X", savedValues: { title: "Old", artist: "B", album: "C", coverPath: "/tmp/a", filename: "a.mp3" }, dirtyFields: { title: true }, dirty: true });
  const tracks = [cleanTrack, dirtyTrack];
  const rowsByTrackId = new Map([[1, 0], [2, 1]]);
  const tracksById = new Map([[1, cleanTrack], [2, dirtyTrack]]);

  const boundsAll = { firstRow: 0, lastRow: 1, firstColumn: 0, lastColumn: 4 };
  const fullAll = new Set(tracks.flatMap(t => fields.map(k => `${t.id}:${k}`)));
  assert.deepEqual(selectionControlState(fullAll, tracksById, rowsByTrackId, fields, boundsAll, tracks), {
    clearable: true, revertable: true, removable: true,
  });

  const boundsTextOnly = { firstRow: 0, lastRow: 1, firstColumn: 1, lastColumn: 3 };
  const fullTextOnly = new Set([
    "1:title", "1:artist", "1:album",
    "2:title", "2:artist", "2:album",
  ]);
  assert.deepEqual(selectionControlState(fullTextOnly, tracksById, rowsByTrackId, fields, boundsTextOnly, tracks), {
    clearable: true, revertable: true, removable: true,
  });

  const boundsFilenameOnly = { firstRow: 0, lastRow: 1, firstColumn: 4, lastColumn: 4 };
  const fullFilenameOnly = new Set(["1:filename", "2:filename"]);
  assert.deepEqual(selectionControlState(fullFilenameOnly, tracksById, rowsByTrackId, fields, boundsFilenameOnly, tracks), {
    clearable: false, revertable: false, removable: true,
  });

  const boundsCleanOnly = { firstRow: 0, lastRow: 0, firstColumn: 0, lastColumn: 4 };
  const fullClean = new Set(["1:coverPath", "1:title", "1:artist", "1:album", "1:filename"]);
  assert.deepEqual(selectionControlState(fullClean, tracksById, rowsByTrackId, fields, boundsCleanOnly, tracks), {
    clearable: true, revertable: false, removable: true,
  });
});

test("selectionControlState matches revertableSelectionCount for sparse selections", () => {
  const fields = editableTrackFields;
  const cleanTrack = track({ id: 1, title: "A", artist: "B", album: "C", coverPath: "/tmp/a", filename: "a.mp3" });
  const dirtyTrack = track({ id: 2, title: "X", savedValues: { title: "Old", artist: "B", album: "C", coverPath: "/tmp/a", filename: "a.mp3" }, dirtyFields: { title: true }, dirty: true });
  const tracks = [cleanTrack, dirtyTrack];
  const rowsByTrackId = new Map([[1, 0], [2, 1]]);
  const tracksById = new Map([[1, cleanTrack], [2, dirtyTrack]]);

  const sparse = new Set(["1:title", "2:album", "2:filename"]);
  const bounds = selectionBounds(sparse, rowsByTrackId, fields);
  const controls = selectionControlState(sparse, tracksById, rowsByTrackId, fields, bounds, tracks);

  const expectedRevertable = revertableSelectionCount(sparse, tracksById) > 0;
  assert.equal(controls.revertable, expectedRevertable);
  assert.equal(controls.clearable, true);
  assert.equal(controls.removable, true);
});

test("selectionControlState returns all-false for empty selection and orphaned IDs", () => {
  const fields = editableTrackFields;
  const tracks = [track({ id: 1 })];
  const rowsByTrackId = new Map([[1, 0]]);
  const tracksById = new Map([[1, tracks[0]]]);

  assert.deepEqual(selectionControlState(new Set(), tracksById, rowsByTrackId, fields, null, tracks), {
    clearable: false, revertable: false, removable: false,
  });

  const orphaned = new Set(["99:title", "99:filename"]);
  const bounds = selectionBounds(orphaned, rowsByTrackId, fields);
  assert.equal(bounds, null);
  assert.deepEqual(selectionControlState(orphaned, tracksById, rowsByTrackId, fields, bounds, tracks), {
    clearable: false, revertable: false, removable: false,
  });
});

test("selectionControlState reflects dirty state transitions so the caller must re-invalidate on mutation", () => {
  const fields = editableTrackFields;
  const dirtyTrack = track({
    id: 1,
    title: "Edited",
    savedValues: { title: "Saved", artist: "B", album: "C", coverPath: "/tmp/a", filename: "a.mp3" },
    dirtyFields: { title: true }, dirty: true,
  });
  const tracksById = new Map([[1, dirtyTrack]]);
  const bounds = { firstRow: 0, lastRow: 0, firstColumn: 0, lastColumn: 4 };
  const selected = new Set(["1:coverPath", "1:title", "1:artist", "1:album", "1:filename"]);

  assert.equal(selectionControlState(selected, tracksById, null, fields, bounds, [dirtyTrack]).revertable, true);

  applyTrackChange(dirtyTrack, createTrackChange(dirtyTrack, { title: "Saved" }), true);
  assert.equal(dirtyTrack.dirty, false);
  assert.equal(selectionControlState(selected, tracksById, null, fields, bounds, [dirtyTrack]).revertable, false);
});

test("filename editing preserves the original extension without duplicating it", () => {
  const value = track({ filename: "Original.MP3" });

  assert.equal(filenameStem(value.filename), "Original");
  assert.equal(filenameForTrack(value, "Renamed"), "Renamed.MP3");
  assert.equal(filenameForTrack(value, "Renamed.mp3"), "Renamed.MP3");
  assert.equal(filenameForTrack(value, "Renamed.MP3"), "Renamed.MP3");
  assert.equal(filenameForTrack(track({ filename: "tagless" }), "Renamed"), "Renamed.mp3");
  const m4a = track({ filename: "Original.M4A" });
  assert.equal(filenameStem(m4a.filename), "Original");
  assert.equal(filenameForTrack(m4a, "Renamed"), "Renamed.M4A");
  assert.equal(filenameForTrack(m4a, "Renamed.m4a"), "Renamed.M4A");
});

test("scalar paste applies to every selected editable cell and preserves filename extensions", () => {
  const tracks = [
    track({ id: 1, filename: "First.MP3" }),
    track({ id: 2, filename: "Second.mp3" }),
  ];
  const targets = [
    { row: 0, key: "title" },
    { row: 0, key: "coverPath" },
    { row: 1, key: "filename" },
  ];

  const updates = pasteTrackUpdates(
    tracks,
    targets,
    editableTrackFields,
    { firstRow: 0, lastRow: 1, firstColumn: 0, lastColumn: 4 },
    [["Replacement"]],
  );

  assert.deepEqual(updates, [
    { track: tracks[0], values: { title: "Replacement", dirty: true } },
    { track: tracks[1], values: { filename: "Replacement.mp3", dirty: true } },
  ]);
});

test("horizontal paste repeats across selected rows in the artwork-first field order", () => {
  const tracks = [
    track({ id: 1 }),
    track({ id: 2 }),
    track({ id: 3 }),
  ];
  const targets = [
    { row: 0, key: "artist" },
    { row: 2, key: "artist" },
  ];

  const updates = pasteTrackUpdates(
    tracks,
    targets,
    editableTrackFields,
    { firstRow: 0, lastRow: 2, firstColumn: 2, lastColumn: 4 },
    [["Artist", "Album", "Renamed.mp3"]],
  );

  assert.deepEqual(updates, [
    { track: tracks[0], values: { artist: "Artist", dirty: true } },
    { track: tracks[0], values: { album: "Album", dirty: true } },
    { track: tracks[0], values: { filename: "Renamed.mp3", dirty: true } },
    { track: tracks[2], values: { artist: "Artist", dirty: true } },
    { track: tracks[2], values: { album: "Album", dirty: true } },
    { track: tracks[2], values: { filename: "Renamed.mp3", dirty: true } },
  ]);
});

test("matrix paste consumes but never writes the leading artwork value", () => {
  const tracks = [track({ id: 1 })];
  const updates = pasteTrackUpdates(
    tracks,
    [{ row: 0, key: "coverPath" }],
    editableTrackFields,
    { firstRow: 0, lastRow: 0, firstColumn: 0, lastColumn: 2 },
    [["ignored artwork", "Title", "Artist"]],
  );

  assert.deepEqual(updates, [
    { track: tracks[0], values: { title: "Title", dirty: true } },
    { track: tracks[0], values: { artist: "Artist", dirty: true } },
  ]);
});

test("multi-row paste starts at the selection and stops at track and field boundaries", () => {
  const tracks = [
    track({ id: 1 }),
    track({ id: 2, filename: "Second.MP3" }),
  ];

  const updates = pasteTrackUpdates(
    tracks,
    [{ row: 1, key: "album" }],
    editableTrackFields,
    { firstRow: 1, lastRow: 1, firstColumn: 3, lastColumn: 3 },
    [
      ["Album", "Renamed.mp3", "past field boundary"],
      ["past track boundary"],
    ],
  );

  assert.deepEqual(updates, [
    { track: tracks[1], values: { album: "Album", dirty: true } },
    { track: tracks[1], values: { filename: "Renamed.MP3", dirty: true } },
  ]);
});

test("clipboard text parsing preserves TSV structure and bounds bytes and cells", () => {
  assert.deepEqual(parseClipboardText("Title\tArtist\r\nSecond\tPerformer"), [
    ["Title", "Artist"],
    ["Second", "Performer"],
  ]);
  assert.throws(
    () => parseClipboardText("é".repeat(Math.floor(maxClipboardTextBytes / 2) + 1)),
    /exceeds 4 MiB/,
  );
  assert.throws(
    () => parseClipboardText(`${"\t".repeat(maxClipboardCells)}`),
    /exceeds 250,000 cells/,
  );
});

test("clipboard text drops one trailing line terminator without losing interior blank rows", () => {
  for (const text of ["Value\n", "Value\r\n", "Value\r"]) {
    assert.deepEqual(parseClipboardText(text), [["Value"]], `${JSON.stringify(text)} must parse as one value`);
  }
  assert.deepEqual(parseClipboardText("X\tY\nZ\tW\n"), [["X", "Y"], ["Z", "W"]]);
  assert.deepEqual(parseClipboardText("a\n\nb"), [["a"], [""], ["b"]]);
  assert.deepEqual(parseClipboardText("a\n\n"), [["a"], [""]]);
  assert.deepEqual(parseClipboardText("\n"), [[""]]);
  assert.deepEqual(parseClipboardText("\r\n"), [[""]]);
  assert.deepEqual(parseClipboardText("Value"), [["Value"]]);
});

test("a pasted value with a trailing newline fills every selected row", () => {
  const tracks = [track({ id: 1 }), track({ id: 2 }), track({ id: 3 })];
  const targets = tracks.map((_, row) => ({ row, key: "title" }));
  const updates = pasteTrackUpdates(
    tracks,
    targets,
    editableTrackFields,
    { firstRow: 0, lastRow: 2, firstColumn: 1, lastColumn: 1 },
    parseClipboardText("Pasted value\n"),
  );

  assert.deepEqual(updates, tracks.map(value => ({
    track: value,
    values: { title: "Pasted value", dirty: true },
  })));
});

test("clipboard cell limits are enforced before allocating a split matrix", () => {
  const text = "\r\n".repeat(maxClipboardCells + 1);
  const originalSplit = String.prototype.split;
  let splitCalls = 0;
  try {
    String.prototype.split = function (...args) {
      splitCalls += 1;
      return originalSplit.apply(this, args);
    };
    assert.throws(() => parseClipboardText(text), /exceeds 250,000 cells/);
  } finally {
    String.prototype.split = originalSplit;
  }
  assert.equal(splitCalls, 0, "oversized matrices must be rejected before splitting");
  assert.equal(parseClipboardText("\r\n".repeat(maxClipboardCells)).length, maxClipboardCells);
  assert.deepEqual(parseClipboardText("a\rb\nc\r\nd\t"), [["a"], ["b"], ["c"], ["d", ""]]);
});

test("selected text serialization stops before allocating an oversized clipboard result", () => {
  const selection = createCellSelection(["title"]);
  selection.addCell(1, "title");
  const bounds = { firstRow: 0, lastRow: 0, firstColumn: 0, lastColumn: 0 };

  const exactAscii = serializeSelectedText(
    [{ id: 1, title: "x".repeat(maxClipboardTextBytes) }], selection, ["title"], bounds,
  );
  assert.equal(exactAscii.ok, true);
  assert.equal(exactAscii.text.length, maxClipboardTextBytes);

  const exactUnicode = serializeSelectedText(
    [{ id: 1, title: "é".repeat(maxClipboardTextBytes / 2) }], selection, ["title"], bounds,
  );
  assert.equal(exactUnicode.ok, true);
  assert.equal(Buffer.byteLength(exactUnicode.text), maxClipboardTextBytes);

  assert.deepEqual(
    serializeSelectedText(
      [{ id: 1, title: `${"é".repeat(maxClipboardTextBytes / 2)}x` }], selection, ["title"], bounds,
    ),
    { ok: false, error: "Selected text exceeds 4 MiB. Copy fewer cells." },
  );
});

test("paste planning bounds resulting updates before constructing them", () => {
  const tracks = Array.from({ length: 50_000 }, (_, id) => ({ id }));
  const targets = tracks.map((_, row) => ({ row, key: "one" }));
  const fields = ["one", "two", "three", "four", "five", "six"];
  const bounds = { firstRow: 0, lastRow: 49_999, firstColumn: 0, lastColumn: 5 };
  const exact = pasteTrackUpdates(tracks, targets, fields, bounds, [["1", "2", "3", "4", "5"]]);
  assert.equal(exact.length, maxClipboardCells);

  assert.throws(
    () => pasteTrackUpdates(tracks, targets, fields, bounds, [["1", "2", "3", "4", "5", "6"]]),
    /Paste would update more than 250,000 cells/,
  );
});

test("selection rows are derived from scroll position and clamp beyond viewport edges", () => {
  assert.equal(selectionRowAtPoint(100, 440, 100, 100, 320, 44, false), 10);
  assert.equal(selectionRowAtPoint(100, 440, 143.9, 100, 320, 44, false), 10);
  assert.equal(selectionRowAtPoint(100, 440, 144, 100, 320, 44, false), 11);
  assert.equal(selectionRowAtPoint(100, 440, 319, 100, 320, 44, false), 14);
  assert.equal(selectionRowAtPoint(100, 440, -500, 100, 320, 44, true), 10);
  assert.equal(selectionRowAtPoint(100, 440, 900, 100, 320, 44, true), 14);
  assert.equal(selectionRowAtPoint(100, 440, 99, 100, 320, 44, false), -1);
  assert.equal(selectionRowAtPoint(0, 0, 100, 100, 320, 44, true), -1);
  assert.equal(selectionRowAtPoint(100, 2200, 200, 100, 320, 44, true), 52);
});

test("visible row ranges include overscan and clamp at both ends", () => {
  assert.deepEqual(visibleRowRange(100, 0, 220, 44, 44, 2), { start: 0, end: 6 });
  assert.deepEqual(visibleRowRange(100, 440, 220, 44, 44, 2), { start: 8, end: 16 });
  assert.deepEqual(visibleRowRange(100, 100_000, 220, 44, 44, 2), { start: 94, end: 100 });
  assert.deepEqual(visibleRowRange(0, 0, 220, 44, 44, 2), { start: 0, end: 0 });
});

test("virtual ranges refresh near their guard band without churning at list edges", () => {
  assert.equal(shouldRefreshVisibleRange({ start: 0, end: 50 }, { start: 0, end: 10 }, 100, 10), false);
  assert.equal(shouldRefreshVisibleRange({ start: 20, end: 80 }, { start: 40, end: 54 }, 100, 10), false);
  assert.equal(shouldRefreshVisibleRange({ start: 20, end: 80 }, { start: 30, end: 44 }, 100, 10), true);
  assert.equal(shouldRefreshVisibleRange({ start: 20, end: 80 }, { start: 56, end: 70 }, 100, 10), true);
  assert.equal(shouldRefreshVisibleRange({ start: 50, end: 100 }, { start: 90, end: 100 }, 100, 10), false);
  assert.equal(shouldRefreshVisibleRange({ start: 20, end: 80 }, { start: 81, end: 95 }, 100, 10), true);
});

test("cell invalidations merge fields and full-row invalidation wins", () => {
  const invalidated = new Map();
  invalidateTrackCells(invalidated, 7, ["title"]);
  invalidateTrackCells(invalidated, 7, ["artist", "title"]);
  assert.deepEqual([...invalidated.get(7)], ["title", "artist"]);

  invalidateTrackCells(invalidated, 7);
  invalidateTrackCells(invalidated, 7, ["album"]);
  assert.equal(invalidated.get(7), null);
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

test("cover path references include both sides of patch history", () => {
  const action = {
    type: "patch",
    changes: [{
      id: 1,
      before: { coverPath: "/tmp/old-cover", coverKey: "/tmp/old-cover" },
      after: { coverPath: "/tmp/new-cover", coverKey: "/tmp/new-cover" },
    }],
  };

  assert.deepEqual([...coverPathsInAction(action)], ["/tmp/old-cover", "/tmp/new-cover"]);
});

test("cover path references include removed tracks but ignore embedded identity", () => {
  const action = {
    type: "remove",
    removed: [
      { index: 0, track: { coverPath: "/tmp/removed-cover", coverKey: "/tmp/removed-cover" } },
      { index: 1, track: { coverPath: "", coverKey: embeddedArtworkKey } },
    ],
  };

  assert.deepEqual([...coverPathsInAction(action)], ["/tmp/removed-cover"]);
});

test("only artwork absent from live tracks, both history stacks, and active operations is released", () => {
  const live = track({ coverPath: "/tmp/live-cover", coverKey: "/tmp/live-cover" });
  const undo = [{
    type: "patch",
    changes: [{ id: 1, before: { coverPath: "/tmp/shared-cover" }, after: { coverPath: "" } }],
  }];
  const redo = [{
    type: "remove",
    removed: [{ index: 0, track: { coverPath: "/tmp/redo-cover" } }],
  }];

  assert.deepEqual(
    [...unreferencedCoverPaths(
      ["/tmp/live-cover", "/tmp/shared-cover", "/tmp/redo-cover", "/tmp/active-cover", "/tmp/orphan-cover"],
      [live],
      undo,
      redo,
      ["/tmp/shared-cover", "/tmp/active-cover"],
    )],
    ["/tmp/orphan-cover"],
  );
});

test("an unloaded embedded cover can be cleared and restored without losing its identity", () => {
  const value = track({
    coverPath: "",
    coverKey: embeddedArtworkKey,
    hasArtwork: true,
    coverPreviewPath: "",
    coverPreviewState: "idle",
  });
  const action = createTrackChange(value, { coverPath: "" });

  assert(action, "clearing an unloaded embedded cover must create an undo record");
  assert.equal(action.before.coverKey, embeddedArtworkKey);
  applyTrackChange(value, action, true);
  assert.equal(value.hasArtwork, false);
  assert.equal(value.coverChanged, true);
  assert.equal(value.dirty, true);

  applyTrackChange(value, action, false);
  assert.equal(value.hasArtwork, true);
  assert.equal(value.coverPreviewState, "idle");
  assert.equal(value.coverChanged, false);
  assert.equal(value.dirty, false);
});

test("loading a cached preview for embedded artwork does not change saved identity", () => {
  const value = track({
    coverPath: "",
    coverKey: embeddedArtworkKey,
    hasArtwork: true,
    coverPreviewPath: "",
    coverPreviewState: "idle",
  });

  value.coverPreviewPath = "/tmp/lazy-preview";
  value.coverPreviewState = "loaded";

  assert.equal(savedValues(value).coverPath, embeddedArtworkKey);
  assert.equal(value.dirty, false);
  assert.equal(value.coverChanged, false);
});

test("dirty counter caches the count until bumped", () => {
  const counter = createDirtyCounter();
  const clean = track({ id: 1 });
  const edited = track({ id: 2, title: "Edited title", dirtyFields: { title: true }, dirty: true });

  assert.equal(counter.countOf([clean, edited]), 1);
  edited.dirty = false;
  edited.dirtyFields = {};
  assert.equal(counter.countOf([clean, edited]), 1, "unchanged count is served from cache");

  counter.bump();
  assert.equal(counter.countOf([clean, edited]), 0, "bump forces a recompute from current values");

  clean.dirty = true;
  assert.equal(counter.countOf([clean, edited]), 0, "no bump means the cache is still authoritative");
});

test("dirty counter matches a recompute across the full editing lifecycle", () => {
  const counter = createDirtyCounter();
  const one = track({ id: 1 });
  const two = track({ id: 2 });
  const three = track({ id: 3 });
  let tracks = [one, two, three];
  const assertMatchesRecompute = () => {
    assert.equal(counter.countOf(tracks), tracks.filter(t => t.dirty).length, "counter must equal a recompute of current dirty tracks");
  };

  counter.bump();
  assertMatchesRecompute();
  assert.equal(counter.countOf(tracks), 0);

  const editOne = createTrackChange(one, { title: "Edited title" });
  const editTwo = createTrackChange(two, { artist: "Edited artist" });
  const editThree = createTrackChange(three, { album: "Edited album" });

  applyTrackChange(one, editOne, true);
  counter.bump();
  assertMatchesRecompute();
  assert.equal(counter.countOf(tracks), 1);

  applyTrackChange(two, editTwo, true);
  applyTrackChange(three, editThree, true);
  counter.bump();
  assertMatchesRecompute();
  assert.equal(counter.countOf(tracks), 3);

  applyTrackChange(one, editOne, false);
  counter.bump();
  assertMatchesRecompute();
  assert.equal(counter.countOf(tracks), 2);

  applyTrackChange(one, editOne, true);
  counter.bump();
  assertMatchesRecompute();

  tracks.forEach(t => { if (t.dirty) markSaved(t); });
  counter.bump();
  assertMatchesRecompute();
  assert.equal(counter.countOf(tracks), 0);

  applyTrackChange(two, createTrackChange(two, { artist: "Edited again" }), true);
  counter.bump();
  assertMatchesRecompute();
  assert.equal(counter.countOf(tracks), 1);

  tracks = tracks.filter(t => !t.dirty);
  counter.bump();
  assertMatchesRecompute();
  assert.equal(counter.countOf(tracks), 0);

  applyFilenameRenameMappings(tracks, []);
  counter.bump();
  assertMatchesRecompute();
});

test("theme resolution prefers stored value, falls back to legacy boolean, then auto", () => {
  assert.deepEqual(themeValues, ["auto", "light", "dark"]);
  assert.equal(resolveTheme("auto", null), "auto");
  assert.equal(resolveTheme("light", "true"), "light");
  assert.equal(resolveTheme("dark", "false"), "dark");
  assert.equal(resolveTheme("dark", null), "dark");
  // Stored wins over legacy.
  assert.equal(resolveTheme("light", "true"), "light");
  assert.equal(resolveTheme("auto", "true"), "auto");
  // Legacy fallback when stored is missing or invalid.
  assert.equal(resolveTheme(null, "true"), "dark");
  assert.equal(resolveTheme(undefined, "false"), "light");
  assert.equal(resolveTheme("", "true"), "dark");
  assert.equal(resolveTheme("custom", "true"), "dark");
  assert.equal(resolveTheme("custom", "false"), "light");
  // Unrecognized legacy stays automatic.
  assert.equal(resolveTheme(null, null), "auto");
  assert.equal(resolveTheme(null, ""), "auto");
  assert.equal(resolveTheme("invalid", "yes"), "auto");
  assert.equal(resolveTheme("invalid", undefined), "auto");
  // Case-sensitive stored check.
  assert.equal(resolveTheme("Dark", "false"), "light");
  assert.equal(resolveTheme("AUTO", null), "auto");
});

test("dark-mode resolution respects explicit dark/light and auto with system preference", () => {
  assert.equal(isDarkTheme("dark", false), true);
  assert.equal(isDarkTheme("dark", true), true);
  assert.equal(isDarkTheme("light", true), false);
  assert.equal(isDarkTheme("light", false), false);
  assert.equal(isDarkTheme("auto", true), true);
  assert.equal(isDarkTheme("auto", false), false);
  // Falsy/truthy coercion for prefersDark.
  assert.equal(isDarkTheme("auto", 1), true);
  assert.equal(isDarkTheme("auto", 0), false);
  assert.equal(isDarkTheme("auto", null), false);
  // Invalid theme is not dark even with prefersDark.
  assert.equal(isDarkTheme("custom", true), false);
  assert.equal(isDarkTheme("", true), false);
});

test("scheme example renders tokens and escaped braces as a complete example filename", () => {
  assert.equal(formatSchemeExample(""), "Example filename.mp3");
  assert.equal(formatSchemeExample(null), "Example filename.mp3");
  assert.equal(formatSchemeExample(undefined), "Example filename.mp3");
  assert.equal(formatSchemeExample("{Artist} - {Title}"), "Example Artist - Example Title.mp3");
  assert.equal(formatSchemeExample("{Album}"), "Example Album.mp3");
  assert.equal(formatSchemeExample("{AlbumArtist} - {TrackNumber} - {Title} - {Genre}"), "Example Album Artist - 01 - Example Title - Rock.mp3");
  assert.equal(formatSchemeExample("{Album} ({Year})/{DiscNumber}-{TrackNumber} {Title}"), "Example Album (1997)/1-01 Example Title.mp3");
  assert.equal(formatSchemeExample("{{{AlbumArtist}}} {{TrackNumber}} {TrackNumber}"), "{Example Album Artist} {TrackNumber} 01.mp3");
  assert.equal(formatSchemeExample("My {Title}"), "My Example Title.mp3");
  assert.equal(formatSchemeExample("Prefix {{Artist}}"), "Prefix {Artist}.mp3");
  assert.equal(formatSchemeExample("Suffix {{"), "Suffix {.mp3");
  assert.equal(formatSchemeExample("Suffix }}"), "Suffix }.mp3");
  assert.equal(formatSchemeExample("{{}}"), "{}.mp3");
  assert.equal(formatSchemeExample("{{ {Title} }}"), "{ Example Title }.mp3");
  assert.equal(formatSchemeExample("{Unknown}"), "{Unknown}.mp3");
  assert.equal(formatSchemeExample("{Artist}{Title}{Album}"), "Example ArtistExample TitleExample Album.mp3");
});

test("formatter status labels map known statuses and pass through unknown", () => {
  assert.equal(formatterStatusLabel("pending"), "Updating");
  assert.equal(formatterStatusLabel("ready"), "Ready");
  assert.equal(formatterStatusLabel("renamed"), "Renamed");
  assert.equal(formatterStatusLabel("unchanged"), "Unchanged");
  assert.equal(formatterStatusLabel("failed"), "Problem");
  assert.equal(formatterStatusLabel("waiting"), "No preview");
  assert.equal(formatterStatusLabel("custom"), "custom");
  assert.equal(formatterStatusLabel(""), "");
  assert.equal(formatterStatusLabel(null), null);
});

test("formatter filter predicates handle all, ready group, and exact statuses", () => {
  const ready = { status: "ready" };
  const renamed = { status: "renamed" };
  const unchanged = { status: "unchanged" };
  const failed = { status: "failed" };
  assert.equal(formatterEntryMatchesFilter(ready, "all"), true);
  assert.equal(formatterEntryMatchesFilter(failed, "all"), true);
  assert.equal(formatterEntryMatchesFilter(ready, "ready"), true);
  assert.equal(formatterEntryMatchesFilter(renamed, "ready"), true);
  assert.equal(formatterEntryMatchesFilter(unchanged, "ready"), false);
  assert.equal(formatterEntryMatchesFilter(failed, "ready"), false);
  assert.equal(formatterEntryMatchesFilter(failed, "failed"), true);
  assert.equal(formatterEntryMatchesFilter(ready, "failed"), false);
  assert.equal(formatterEntryMatchesFilter(unchanged, "unchanged"), true);
  assert.equal(formatterEntryMatchesFilter(renamed, "renamed"), true);
  assert.equal(formatterEntryMatchesFilter({ status: "unknown" }, "unknown"), true);
  assert.equal(formatterEntryMatchesFilter({ status: "ready" }, "unknown"), false);
});

test("formatter counts tally entries by status and handle missing input", () => {
  assert.deepEqual(formatterCounts([]), { ready: 0, renamed: 0, unchanged: 0, failed: 0 });
  assert.deepEqual(formatterCounts(null), { ready: 0, renamed: 0, unchanged: 0, failed: 0 });
  assert.deepEqual(formatterCounts(undefined), { ready: 0, renamed: 0, unchanged: 0, failed: 0 });
  assert.deepEqual(formatterCounts([{ status: "ready" }, { status: "ready" }, { status: "failed" }]), { ready: 2, renamed: 0, unchanged: 0, failed: 1 });
  assert.deepEqual(formatterCounts([{ status: "ready" }, { status: "renamed" }, { status: "unchanged" }, { status: "failed" }]), { ready: 1, renamed: 1, unchanged: 1, failed: 1 });
  // Unknown statuses accumulate as their own key (matches prior inline logic).
  assert.deepEqual(formatterCounts([{ status: "custom" }]), { ready: 0, renamed: 0, unchanged: 0, failed: 0, custom: 1 });
});

test("artwork drop filenames classify supported suffixes including dotfiles", () => {
  for (const extension of ["bmp", "PNG", "JpG", "jpeg", "WebP"]) {
    assert(artworkImagePath(`/tmp/Café #%.${extension}`));
    assert(artworkImagePath(`/tmp/.${extension}`));
  }
  for (const path of [null, undefined, 42, "", "/tmp/a.mp3", "/tmp/a.gif", "/tmp/a.png.txt", "/tmp/art.png/"]) assert.equal(artworkImagePath(path), false);
});

test("filename pattern validation matches native verdicts from the shared fixture", () => {
  const cases = JSON.parse(readFileSync(new URL("../src-tauri/test-fixtures/filename-schemes.json", import.meta.url), "utf8"));
  assert.ok(cases.some(item => item.valid) && cases.some(item => !item.valid));
  for (const { scheme, valid } of cases) assert.equal(filenameSchemeError(scheme) === "", valid, JSON.stringify(scheme));
});

test("filename pattern errors say how to fix each pattern", () => {
  for (const [scheme, message] of [
    ["", "Enter a filename pattern."],
    ["{Artist", "Close the field with }, or type {{ for a literal brace."],
    // A field left open before the next one is a missing brace, not an unknown field.
    ["{Artist - {Title}", "Close the field with }, or type {{ for a literal brace."],
    ["Artist}", "Remove the extra }, or type }} for a literal brace."],
    ["{}", "Enter Artist, Title, Album, AlbumArtist, Genre, TrackNumber, DiscNumber, or Year inside the braces."],
    ["{Artist} - {Composer}", "Unknown field {Composer}. Use Artist, Title, Album, AlbumArtist, Genre, TrackNumber, DiscNumber, or Year."],
    ["{{literal}}", "Include at least one field: Artist, Title, Album, AlbumArtist, Genre, TrackNumber, DiscNumber, or Year."],
    [`{Title}${"x".repeat(250)}`, "Shorten the pattern to 256 characters or fewer."],
  ]) assert.equal(filenameSchemeError(scheme), message);
  assert.equal(filenameSchemeError(null), "Enter a filename pattern.");
});

test("horizontal reveal leaves a fully visible column alone and scrolls the minimum otherwise", () => {
  assert.equal(horizontalRevealScrollLeft(200, 100, 100, 400), 100);
  assert.equal(horizontalRevealScrollLeft(100, 100, 100, 400), 100);
  assert.equal(horizontalRevealScrollLeft(400, 100, 100, 400), 100);
  assert.equal(horizontalRevealScrollLeft(450, 100, 100, 400), 150);
  assert.equal(horizontalRevealScrollLeft(50, 100, 100, 400), 50);
  assert.equal(horizontalRevealScrollLeft(0, 100, 30, 400), 0);
});

test("horizontal reveal aligns a column wider than the viewport to its left edge", () => {
  assert.equal(horizontalRevealScrollLeft(300, 600, 0, 400), 300);
  assert.equal(horizontalRevealScrollLeft(300, 600, 300, 400), 300);
  assert.equal(horizontalRevealScrollLeft(300, 600, 800, 400), 300);
});

test("horizontal reveal keeps the target clear of a frozen leading column", () => {
  assert.equal(horizontalRevealScrollLeft(150, 100, 100, 400, 120), 30);
  assert.equal(horizontalRevealScrollLeft(300, 100, 100, 400, 120), 100);
  assert.equal(horizontalRevealScrollLeft(480, 100, 100, 400, 120), 180);
  assert.equal(horizontalRevealScrollLeft(100, 450, 100, 400, 120), 0);
});

test("horizontal reveal keeps the target clear of a trailing pinned column", () => {
  assert.equal(horizontalRevealScrollLeft(300, 100, 0, 400, 0, 120), 120);
  assert.equal(horizontalRevealScrollLeft(200, 100, 0, 400, 0, 120), 20);
  assert.equal(horizontalRevealScrollLeft(150, 100, 0, 400, 0, 120), 0);
  assert.equal(horizontalRevealScrollLeft(150, 100, 200, 400, 0, 120), 150);
  assert.equal(horizontalRevealScrollLeft(100, 400, 0, 400, 0, 120), 100);
});

test("only Title and Filename can be pinned, and only one at a time", () => {
  assert.deepEqual([...pinnableColumns], ["title", "filename"]);
  assert.equal(togglePinnedColumn(null, "title"), "title");
  assert.equal(togglePinnedColumn("title", "title"), null);
  assert.equal(togglePinnedColumn("title", "filename"), "filename");
  assert.equal(togglePinnedColumn("filename", "title"), "title");
  assert.equal(togglePinnedColumn("filename", "filename"), null);
  assert.equal(togglePinnedColumn("title", "artist"), "title");
  assert.equal(togglePinnedColumn(null, "artist"), null);
  assert.equal(togglePinnedColumn("artist", "album"), null);
});

test("a stored pinned column outside the pinnable set is ignored", () => {
  assert.equal(sanitizePinnedColumn("title"), "title");
  assert.equal(sanitizePinnedColumn("filename"), "filename");
  for (const value of ["artist", "Title", "", null, undefined, 3, {}, "__proto__", "toString"]) assert.equal(sanitizePinnedColumn(value), null);
});

const pinWidths = { row: 42, cover_path: 45, title: 240, artist: 200, album: 200, filename: 255 };
const pinFields = ["coverPath", "title", "artist", "album", "filename"];

test("Title pins to the left at its natural offset and Filename to the right", () => {
  assert.deepEqual(pinPlacement({ pinned: "title", fields: pinFields, widths: pinWidths, gridWidth: 760 }), { field: "title", side: "left", left: 87, width: 240 });
  assert.deepEqual(pinPlacement({ pinned: "filename", fields: pinFields, widths: pinWidths, gridWidth: 760 }), { field: "filename", side: "right", left: 727, width: 255 });
});

test("nothing is pinned by default, for an unpinnable value, or when the column is not in the layout", () => {
  assert.equal(pinPlacement({ pinned: null, fields: pinFields, widths: pinWidths, gridWidth: 760 }), null);
  assert.equal(pinPlacement({ pinned: "artist", fields: pinFields, widths: pinWidths, gridWidth: 760 }), null);
  assert.equal(pinPlacement({ pinned: "title", fields: ["coverPath", "artist", "filename"], widths: pinWidths, gridWidth: 760 }), null);
});

test("a pin pauses while the column leaves under 110 pixels for the others", () => {
  const place = (width, gridWidth) => pinPlacement({ pinned: "title", fields: pinFields, widths: { ...pinWidths, title: width }, gridWidth });
  assert.notEqual(place(650, 760), null);
  assert.equal(place(651, 760), null);
  assert.equal(place(300, 400), null);
  assert.equal(place(300, 0), null);
  assert.equal(place(Number.NaN, 760), null);
  assert.equal(place(0, 760), null);
});

test("a left pin covers columns once the grid scrolls past its offset", () => {
  const pin = { side: "left", left: 100, width: 200 };
  assert.equal(pinCoversColumns(pin, 0, 400), false);
  assert.equal(pinCoversColumns(pin, 100, 400), false);
  assert.equal(pinCoversColumns(pin, 101, 400), true);
});

test("a right pin covers columns until the grid scrolls to its right end", () => {
  const pin = { side: "right", left: 700, width: 300 };
  assert.equal(pinCoversColumns(pin, 0, 400), true);
  assert.equal(pinCoversColumns(pin, 598, 400), true);
  assert.equal(pinCoversColumns(pin, 600, 400), false);
  assert.equal(pinCoversColumns(pin, 599.5, 400), false);
  assert.equal(pinCoversColumns(null, 50, 400), false);
  assert.equal(pinCoversColumns(pin, Number.NaN, 400), false);
});

// A pinned Title spans 100..300 in the table, so it sticks once the grid scrolls past 100.
const leftPin = { side: "left", left: 100, width: 200 };

test("a left pin keeps a later column clear of the pinned column", () => {
  assert.equal(pinnedRevealScrollLeft(500, 100, 150, 400, leftPin), 200);
  assert.equal(pinnedRevealScrollLeft(500, 100, 300, 400, leftPin), 300);
  assert.equal(pinnedRevealScrollLeft(300, 100, 300, 400, leftPin), 100);
  assert.equal(pinnedRevealScrollLeft(650, 100, 150, 400, leftPin), 350);
});

test("a left pin does not scroll for columns it cannot cover", () => {
  assert.equal(pinnedRevealScrollLeft(300, 100, 0, 400, leftPin), 0);
  assert.equal(pinnedRevealScrollLeft(300, 150, 0, 400, leftPin), 50);
});

test("a left pin leaves the pinned column alone once it is stuck", () => {
  assert.equal(pinnedRevealScrollLeft(100, 200, 100, 400, leftPin), 100);
  assert.equal(pinnedRevealScrollLeft(100, 200, 500, 400, leftPin), 500);
  assert.equal(pinnedRevealScrollLeft(100, 200, 0, 400, leftPin), 0);
  assert.equal(pinnedRevealScrollLeft(300, 200, 0, 250, { side: "left", left: 300, width: 200 }), 250);
});

test("a left pin scrolls back to a column before it", () => {
  assert.equal(pinnedRevealScrollLeft(40, 60, 500, 400, leftPin), 40);
});

// A pinned Filename spans 700..1000 in the table and sticks to the right edge.
const rightPin = { side: "right", left: 700, width: 300 };

test("a right pin keeps an earlier column clear of the pinned column", () => {
  assert.equal(pinnedRevealScrollLeft(400, 200, 0, 600, rightPin), 300);
  assert.equal(pinnedRevealScrollLeft(400, 200, 300, 600, rightPin), 300);
  assert.equal(pinnedRevealScrollLeft(100, 200, 0, 600, rightPin), 0);
});

test("a right pin scrolls back to a column that scrolled off the left", () => {
  assert.equal(pinnedRevealScrollLeft(200, 200, 400, 600, rightPin), 200);
});

test("a right pin leaves the pinned column alone because it is always visible", () => {
  assert.equal(pinnedRevealScrollLeft(700, 300, 0, 600, rightPin), 0);
  assert.equal(pinnedRevealScrollLeft(700, 300, 400, 600, rightPin), 400);
  assert.equal(pinnedRevealScrollLeft(700, 300, Number.NaN, 600, rightPin), 0);
});

test("reveal without a pin matches the plain helper", () => {
  assert.equal(pinnedRevealScrollLeft(450, 100, 100, 400, null), horizontalRevealScrollLeft(450, 100, 100, 400));
});

test("horizontal reveal ignores non-finite measurements", () => {
  assert.equal(horizontalRevealScrollLeft(Number.NaN, 100, 40, 400), 40);
  assert.equal(horizontalRevealScrollLeft(10, 100, Number.NaN, 400), 0);
});

test("menu focus wraps with the arrow keys and jumps with Home and End", () => {
  assert.equal(menuFocusIndex("ArrowDown", 0, 3), 1);
  assert.equal(menuFocusIndex("ArrowDown", 2, 3), 0);
  assert.equal(menuFocusIndex("ArrowUp", 0, 3), 2);
  assert.equal(menuFocusIndex("ArrowUp", 2, 3), 1);
  assert.equal(menuFocusIndex("ArrowDown", -1, 3), 0);
  assert.equal(menuFocusIndex("ArrowUp", -1, 3), 2);
  assert.equal(menuFocusIndex("Home", 2, 3), 0);
  assert.equal(menuFocusIndex("End", 0, 3), 2);
  assert.equal(menuFocusIndex("a", 0, 3), null);
  assert.equal(menuFocusIndex("ArrowDown", 0, 0), null);
});

test("append-only width measurement is linear and invalidation can shrink the maximum", () => {
  let calls = 0;
  const cache = state.createFilenameContentWidthCache(value => { calls++; return value.length; });
  const tracks = [];
  assert.equal(cache.widthOf(tracks), 0);
  for (let i = 0; i < 50_000; i += 512) {
    const incoming = Array.from({ length: Math.min(512, 50_000 - i) }, (_, j) => ({ filename: `Track ${i + j}.mp3` }));
    tracks.push(...incoming);
    cache.append(incoming);
    cache.widthOf(tracks);
  }
  assert.equal(calls, 50_000);
  cache.append([{ filename: "A much longer filename.mp3" }]);
  assert.equal(cache.widthOf(tracks), 46);
  cache.invalidate();
  assert.equal(cache.widthOf([{ filename: "A.mp3" }]), 25);
});

test("the row-number column widens so the largest row number is never cut off", () => {
  assert.equal(columnLayout({ availableWidth: 1240, rowCount: 999 }).widths.row, 42, "the default width holds three digits");
  const wide = columnLayout({ availableWidth: 1240, rowCount: 50_000 });
  assert.equal(wide.widths.row, 5 * 7 + 13);
  assert.equal(wide.tableWidth, 1240, "the filename column gives up the extra room");
  assert.equal(columnLayout({ availableWidth: 1240, rowCount: 50_000, adjustableWidths: { row: 80 } }).widths.row, 80, "a wider saved width still wins");
});

test("a fitted column shows its widest value, measures repeats once, and stays within its bounds", () => {
  const measured = [];
  const measure = text => { measured.push(text); return text.length * 7; };
  assert.equal(state.fittedColumnWidth(["Abba", "Queen", "Abba", "", null], measure, { minimum: 110 }), 110, "short values keep the column minimum");
  assert.deepEqual(measured, ["Abba", "Queen"], "each distinct value is measured once and blanks are skipped");
  assert.equal(state.fittedColumnWidth(["x".repeat(20)], measure, { minimum: 110 }), 166, "the widest value plus the cell padding");
  assert.equal(state.fittedColumnWidth(["Hi"], measure, { minimum: 70, headerWidth: 95.2 }), 96, "the header label is never cut off");
  assert.equal(state.fittedColumnWidth(["x".repeat(500)], measure, { minimum: 110 }), state.columnFitMaximum, "one huge value cannot take the whole window");
  assert.equal(state.fittedColumnWidth([], measure, { minimum: 110 }), 110);
});

test("copied cells with line breaks, tabs, or a leading quote paste back unchanged", () => {
  const values = [["Line one\nLine two", "a\tb"], ['"Heroes"', 'He said "hi"'], ["", "plain"], ["CR\r\nLF", '"']];
  const text = values.map(row => row.map(clipboardCell).join("\t")).join("\n");
  assert.deepEqual(parseClipboardText(text), values);
  assert.deepEqual(parseClipboardText(`${clipboardCell("x\ny")}\n`), [["x\ny"]], "a copy's final line break is not an extra row");
});

test("text that only looks quoted is pasted as written", () => {
  // Quotes around plain text are part of the value, as in a title like "Heroes".
  assert.deepEqual(parseClipboardText('"Heroes"\tBowie'), [['"Heroes"', "Bowie"]]);
  // An unclosed or misplaced quote leaves the cells and rows as typed.
  assert.deepEqual(parseClipboardText('"open\tcell\nnext'), [['"open', "cell"], ["next"]]);
  assert.deepEqual(parseClipboardText('"a\nb" tail\tz'), [['"a'], ['b" tail', "z"]]);
});

test("worst-case quotes parse in linear time", () => {
  // Quote-heavy text whose quoted cells mostly fail to close. Rereading each
  // as plain text must not grow quadratically with the clipboard's length.
  for (const unit of ['"""\t', '""x\t', '"\t""', '"a""\n']) {
    const text = unit.repeat(Math.floor(240_000 / (unit.match(/[\t\n]/g) || [1]).length));
    const started = performance.now();
    const rows = parseClipboardText(text);
    assert(performance.now() - started < 2000, `quote scanning must stay bounded for ${JSON.stringify(unit)}`);
    assert(rows.length > 0);
  }
});

test("multi-line text pasted only into multi-line cells stays one value", () => {
  const lyrics = "Verse one\nVerse two\n\nChorus\n";
  assert.deepEqual(clipboardMatrix(lyrics, ["lyrics"]), [["Verse one\nVerse two\n\nChorus"]]);
  assert.deepEqual(clipboardMatrix(lyrics, ["lyrics", "comment"]), [["Verse one\nVerse two\n\nChorus"]]);
  // Other fields, or text with tabs, keep spreadsheet rows and columns.
  assert.deepEqual(clipboardMatrix("A\nB", ["title"]), [["A"], ["B"]]);
  assert.deepEqual(clipboardMatrix("A\nB", ["lyrics", "title"]), [["A"], ["B"]]);
  assert.deepEqual(clipboardMatrix("A\tB\nC\tD", ["lyrics"]), [["A", "B"], ["C", "D"]]);
  assert.deepEqual(clipboardMatrix(clipboardCell("x\ny"), ["lyrics"]), [["x\ny"]], "a cell copied from Vauta loses its quotes");

  // A column of cells copied from a spreadsheet pastes back one cell per row.
  const column = [clipboardCell("a\nb"), clipboardCell("c\nd"), "plain"].join("\n");
  assert.deepEqual(clipboardMatrix(column, ["comment", "comment", "comment"]), [["a\nb"], ["c\nd"], ["plain"]]);
});

test("an unchanged multi-line value keeps its stored line breaks", () => {
  assert.equal(editedText("a\r\nb\rc", "a\nb\nc"), "a\r\nb\rc");
  assert.equal(editedText("a\r\nb", "a\nb!"), "a\nb!", "an edited value is saved as typed");
  assert.equal(editedText("a\nb", "a\nb"), "a\nb");
  assert.equal(editedText(undefined, ""), "");
});

test("counts are grouped and agree with their noun", () => {
  assert.equal(countText(1, "track"), "1 track");
  assert.equal(countText(0, "track"), "0 tracks");
  assert.equal(countText(12000, "unsaved track"), `${(12000).toLocaleString()} unsaved tracks`);
});

test("a drop-down's menu opens below its field, above when only that fits, and always inside the window", () => {
  const viewport = { width: 640, height: 320 };
  const field = (left, top) => ({ left, top, bottom: top + 30 });
  const menu = height => ({ width: 124, height });
  assert.deepEqual(state.selectMenuPlacement(field(100, 50), menu(160), viewport), { left: 100, top: 84, maxHeight: 160 });
  assert.deepEqual(state.selectMenuPlacement(field(100, 250), menu(160), viewport), { left: 100, top: 86, maxHeight: 160 });
  // Neither side fits: use the roomier one and scroll.
  assert.deepEqual(state.selectMenuPlacement(field(100, 100), menu(400), viewport), { left: 100, top: 134, maxHeight: 180 });
  assert.deepEqual(state.selectMenuPlacement(field(100, 200), menu(400), viewport), { left: 100, top: 6, maxHeight: 190 });
  assert.equal(state.selectMenuPlacement(field(600, 50), menu(160), viewport).left, 510);
  assert.equal(state.selectMenuPlacement(field(-20, 50), menu(160), viewport).left, 6);
});

test("typing in a drop-down's menu cycles on one letter and narrows on more", () => {
  const labels = ["All fields", "Title", "Artist", "Album", "Album Artist"];
  assert.equal(state.typeaheadIndex(labels, 0, "a"), 2);
  assert.equal(state.typeaheadIndex(labels, 2, "aa"), 3);
  assert.equal(state.typeaheadIndex(labels, 4, "a"), 0, "wraps to the start");
  assert.equal(state.typeaheadIndex(labels, 2, "AL"), 3);
  assert.equal(state.typeaheadIndex(labels, 3, "alb"), 3, "keeps an option that still matches");
  assert.equal(state.typeaheadIndex(labels, 3, "album a"), 4);
  assert.equal(state.typeaheadIndex(labels, 0, "x"), -1);
  assert.equal(state.typeaheadIndex(labels, -1, "t"), 1);
  assert.equal(state.typeaheadIndex([], -1, "a"), -1);
});

test("selectionControlState offers to clear covers only when a selected track has one", () => {
  const fields = editableTrackFields;
  const tracks = [track({ id: 1, hasArtwork: false }), track({ id: 2, hasArtwork: false }), track({ id: 3, hasArtwork: true })];
  const tracksById = new Map(tracks.map(each => [each.id, each]));
  const rowsByTrackId = new Map(tracks.map((each, row) => [each.id, row]));
  const clearable = (cells, firstRow, lastRow, lastColumn = 0) => selectionControlState(new Set(cells), tracksById, rowsByTrackId, fields, { firstRow, lastRow, firstColumn: 0, lastColumn }, tracks).clearable;
  assert.equal(clearable(["1:coverPath"], 0, 0), false);
  assert.equal(clearable(["1:coverPath", "2:coverPath"], 0, 1), false);
  assert.equal(clearable(["2:coverPath", "3:coverPath"], 1, 2), true);
  // A sparse selection takes the slower path.
  assert.equal(clearable(["1:coverPath", "3:coverPath"], 0, 2), true);
  assert.equal(clearable(["1:coverPath", "2:filename"], 0, 1, 4), false);
  assert.equal(clearable(["1:coverPath", "1:title"], 0, 0, 1), true, "text cells still clear");
});
