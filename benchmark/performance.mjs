import { performance } from "node:perf_hooks";

import {
  createBoundedSearchIndex,
  createCellSelection,
  createFilenameContentWidthCache,
  createFieldMaskIndex,
  customLayoutFields,
  editableTrackFields,
  findTrackMatches,
  mergeSortedTracks,
  rebuildTrackIndexes,
  removeTracksForAction,
  searchableFieldsForTagLayout,
  selectionBounds,
} from "../track-state.js";

const trackCount = 50_000;
const tracks = Array.from({ length: trackCount }, (_, id) => ({
  id,
  originalIndex: id,
  title: `Track ${id}`,
  artist: "Artist",
  album: "Album",
  filename: `${id}.mp3`,
}));

function measure(label, operation) {
  global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  const result = operation();
  const elapsed = performance.now() - started;
  const heapDelta = (process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024;
  console.log(`${label}: ${elapsed.toFixed(1)} ms, heap delta ${heapDelta.toFixed(1)} MiB`);
  return result;
}

const removed = tracks
  .filter((_, index) => index % 2 === 0)
  .map((track, index) => ({ index: index * 2, track }));
measure("linear removal of 25,000/50,000 tracks", () => removeTracksForAction(tracks, removed));

const selection = measure("compact Select All", () => {
  const value = createCellSelection();
  value.selectAll(tracks.map(track => track.id));
  return value;
});
const rowsByTrackId = new Map(tracks.map((track, row) => [track.id, row]));
measure("compact selection bounds", () => selectionBounds(selection, rowsByTrackId, editableTrackFields));

const searchTracks = tracks.map(track => ({ ...track, title: "a", artist: "a", album: "a", filename: "a.mp3" }));
const matches = measure("maximum Find match scan", () => findTrackMatches(searchTracks, "a"));
measure("compact Find membership", () => createFieldMaskIndex(matches));

const appleMusicSearchableFields = searchableFieldsForTagLayout("appleMusic");
measure("cold Find first scan", () => {
  const index = createBoundedSearchIndex();
  return findTrackMatches(tracks, "track", { searchableFields: appleMusicSearchableFields }, index);
});

// A Custom layout showing every field searches 27 fields per track, the most
// any layout can. Realistic values include lyrics on one track in ten, so the
// folded search index reaches its 32 MiB bound and some fields are refolded.
const everyFieldSearchable = searchableFieldsForTagLayout("custom", customLayoutFields);
const lyrics = Array.from({ length: 40 }, (_, line) => `Lyric line ${line} with a few more words`).join("\n");
const taggedTracks = tracks.map(track => ({
  ...track,
  ...Object.fromEntries(customLayoutFields.map(field => [field, `${field} value ${track.id % 997}`])),
  year: "1997", trackNumber: String(track.id % 20 + 1), compilation: "", bpm: "120",
  lyrics: track.id % 10 === 0 ? lyrics : "",
}));
// Built before measuring, like searchTracks, so the timing covers only the scan.
const fullSearchTracks = taggedTracks.map(track => Object.fromEntries(Object.entries(track).map(([key, value]) => [key, key === "id" ? value : "a"])));
const fullMatches = measure(`maximum Find match scan, all ${everyFieldSearchable.length} Custom fields`, () => (
  findTrackMatches(fullSearchTracks, "a", { searchableFields: everyFieldSearchable })
));
measure("compact Find membership, all Custom fields", () => createFieldMaskIndex(fullMatches, everyFieldSearchable));
for (const [label, fields] of [["Apple Music", appleMusicSearchableFields], [`all ${everyFieldSearchable.length} Custom fields`, everyFieldSearchable]]) {
  const index = createBoundedSearchIndex();
  measure(`cold Find first scan of tagged tracks, ${label}`, () => findTrackMatches(taggedTracks, "value 5", { searchableFields: fields }, index));
  measure(`warm Find repeat scan of tagged tracks, ${label}`, () => findTrackMatches(taggedTracks, "value 6", { searchableFields: fields }, index));
}

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const compare = (left, right) => collator.compare(left.title, right.title) || left.originalIndex - right.originalIndex;
for (const batchSize of [128, 512]) {
  measure(`sorted incremental merge and indexes, batch ${batchSize}`, () => {
    let accumulated = [];
    const tracksById = new Map();
    const rowIndex = new Map();
    for (let start = 0; start < tracks.length; start += batchSize) {
      const batch = tracks.slice(start, start + batchSize).sort(compare);
      accumulated = mergeSortedTracks(accumulated, batch, compare);
      rebuildTrackIndexes(accumulated, tracksById, rowIndex);
    }
    return accumulated;
  });
}

measure("append-only filename width cache, batch 512", () => {
  let measurements = 0;
  const cache = createFilenameContentWidthCache(value => { measurements++; return value.length; });
  const imported = [];
  cache.widthOf(imported);
  for (let index = 0; index < tracks.length; index += 512) {
    const batch = tracks.slice(index, index + 512);
    imported.push(...batch);
    cache.append(batch);
    cache.widthOf(imported);
  }
  console.log(`Filename measurements: ${measurements} for ${tracks.length} tracks`);
});
