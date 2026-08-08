export const editableTrackFields = ["coverPath", "title", "artist", "album", "filename"];
export const searchableTrackFields = ["title", "artist", "album", "filename"];
export const embeddedArtworkKey = "embedded-artwork";
export const maxClipboardTextBytes = 4 * 1024 * 1024;
export const maxClipboardCells = 250_000;
export const maxFindQueryLength = 256;
export const maxReplacementLength = 256;
export const maxFindReplaceUndoBytes = 32 * 1024 * 1024;
export const filenameSchemeFields = ["Artist", "Title", "Album"];
export const adjustableColumnNames = ["row", "title", "artist", "album"];
export const columnWidthDefaults = Object.freeze({ row: 42, cover_path: 62, title: 240, artist: 200, album: 200, filename: 255 });
export const columnWidthMinimums = Object.freeze({ row: 32, title: 110, artist: 110, album: 110, filename: 110 });

export function sanitizeAdjustableColumnWidths(saved) {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(adjustableColumnNames.flatMap(column => {
    const width = saved[column];
    return Number.isFinite(width) ? [[column, Math.max(columnWidthMinimums[column], width)]] : [];
  }));
}

export function columnLayout({ adjustableWidths = {}, availableWidth = 0 } = {}) {
  const widths = {
    cover_path: columnWidthDefaults.cover_path,
    filename: columnWidthDefaults.filename,
  };
  for (const column of adjustableColumnNames) {
    const requested = adjustableWidths[column];
    widths[column] = Number.isFinite(requested)
      ? Math.max(columnWidthMinimums[column], requested)
      : columnWidthDefaults[column];
  }
  const fixedWidth = widths.cover_path
    + adjustableColumnNames.reduce((total, column) => total + widths[column], 0);
  const fallbackWidth = fixedWidth + columnWidthDefaults.filename;
  const viewportWidth = Number.isFinite(availableWidth) && availableWidth > 0
    ? availableWidth
    : fallbackWidth;
  widths.filename = Math.max(columnWidthMinimums.filename, viewportWidth - fixedWidth);
  return { widths, tableWidth: fixedWidth + widths.filename };
}

export function insertFilenameSchemeField(scheme, selectionStart, selectionEnd, field) {
  const value = String(scheme ?? "");
  if (!filenameSchemeFields.includes(field)) return { value, selectionStart: Math.max(0, Number(selectionStart) || 0) };
  const start = Math.max(0, Math.min(value.length, Number(selectionStart) || 0));
  const end = Math.max(start, Math.min(value.length, Number(selectionEnd) || start));
  const token = `{${field}}`;
  return {
    value: `${value.slice(0, start)}${token}${value.slice(end)}`,
    selectionStart: start + token.length,
  };
}

export function nextSortState(current, column) {
  if (!column) return { column: null, direction: 0 };
  if (current?.column !== column || current.direction === 0) return { column, direction: 1 };
  if (current.direction === 1) return { column, direction: -1 };
  return { column: null, direction: 0 };
}

export function centeredRowScrollTop(totalRows, row, viewportHeight, rowHeight) {
  if (
    !Number.isFinite(totalRows)
    || !Number.isFinite(row)
    || !Number.isFinite(viewportHeight)
    || !Number.isFinite(rowHeight)
    || totalRows <= 0
    || rowHeight <= 0
  ) return 0;
  const boundedRow = Math.min(Math.max(Math.trunc(row), 0), Math.max(0, Math.trunc(totalRows) - 1));
  const visibleHeight = Math.max(rowHeight, viewportHeight);
  const centered = (boundedRow * rowHeight) - ((visibleHeight - rowHeight) / 2);
  return Math.max(0, Math.min(centered, Math.max(0, (totalRows * rowHeight) - visibleHeight)));
}

function normalizedFindText(value, caseSensitive = false) {
  const normalized = String(value ?? "").normalize("NFKC");
  return caseSensitive ? normalized : normalized.toLocaleLowerCase();
}

function findFields(field) {
  return searchableTrackFields.includes(field) ? [field] : searchableTrackFields;
}

const graphemeSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

export function findTrackMatches(tracks, query, { caseSensitive = false, field = "all" } = {}, searchIndex = null) {
  const normalizedQuery = normalizedFindText(query, caseSensitive).slice(0, maxFindQueryLength);
  if (!normalizedQuery) return [];
  const fields = findFields(field);
  // The search index caches the folded form of every searchable field, so
  // repeated Find/Replace scans only run the NFKC + case-fold pass once per
  // track. Case-sensitive matches must not reuse folded entries, so they
  // recompute per field instead. Entries are invalidated by the caller when a
  // searchable field mutates.
  const useIndex = searchIndex && !caseSensitive;
  const matches = [];
  for (const track of tracks) {
    let entry = useIndex ? searchIndex.get(track.id) : null;
    if (useIndex && !entry) {
      entry = {};
      searchIndex.set(track.id, entry);
    }
    for (const key of fields) {
      let normalized = entry ? entry[key] : undefined;
      if (normalized === undefined) {
        const value = key === "filename" ? filenameStem(track.filename || "") : track[key];
        normalized = normalizedFindText(value, caseSensitive);
        if (entry) entry[key] = normalized;
      }
      if (normalized.includes(normalizedQuery)) matches.push({ trackId: track.id, key });
    }
  }
  return matches;
}

function textSegments(value) {
  const source = String(value ?? "");
  if (!graphemeSegmenter) {
    const segments = [];
    for (let index = 0; index < source.length;) {
      const codePoint = source.codePointAt(index);
      const segment = String.fromCodePoint(codePoint);
      segments.push({ segment, index });
      index += segment.length;
    }
    return segments;
  }
  return [...graphemeSegmenter.segment(source)];
}

function normalizedTextRanges(value, caseSensitive) {
  const source = String(value ?? "");
  const normalized = normalizedFindText(source, caseSensitive);
  if (source.normalize("NFKC") === source && normalized.length === source.length) {
    return {
      normalized,
      ranges: Array.from({ length: normalized.length }, (_, index) => ({ start: index, end: index + 1 })),
    };
  }
  const segments = textSegments(source);
  const ranges = [];
  for (const { segment, index } of segments) {
    const length = normalizedFindText(segment, caseSensitive).length;
    for (let offset = 0; offset < length; offset += 1) {
      ranges.push({ start: index, end: index + segment.length });
    }
  }
  if (ranges.length === normalized.length) return { normalized, ranges };
  // Context-sensitive casing can change a segment's normalized length. Rebuild
  // the uncommon fallback from complete-prefix lengths so source boundaries
  // remain exact without penalizing the normal linear path.
  const prefixRanges = [];
  let previousLength = 0;
  for (const { segment, index } of segments) {
    const end = index + segment.length;
    const prefixLength = normalizedFindText(source.slice(0, end), caseSensitive).length;
    for (let offset = previousLength; offset < prefixLength; offset += 1) {
      prefixRanges.push({ start: index, end });
    }
    previousLength = prefixLength;
  }
  return { normalized, ranges: prefixRanges };
}

export function replaceLiteralText(value, query, replacement, { caseSensitive = false } = {}) {
  const source = String(value ?? "");
  const normalizedQuery = normalizedFindText(query, caseSensitive).slice(0, maxFindQueryLength);
  if (!normalizedQuery) return { value: source, replacements: 0 };
  const inserted = String(replacement ?? "").slice(0, maxReplacementLength);
  const { normalized, ranges } = normalizedTextRanges(source, caseSensitive);
  const spans = [];
  for (let index = normalized.indexOf(normalizedQuery); index >= 0;) {
    const first = ranges[index];
    const last = ranges[index + normalizedQuery.length - 1];
    if (!first || !last) break;
    const span = { start: first.start, end: last.end };
    const previous = spans.at(-1);
    if (!previous || span.start >= previous.end) spans.push(span);
    index = normalized.indexOf(normalizedQuery, index + normalizedQuery.length);
  }
  if (!spans.length) return { value: source, replacements: 0 };
  let result = "";
  let cursor = 0;
  for (const span of spans) {
    result += source.slice(cursor, span.start) + inserted;
    cursor = span.end;
  }
  return { value: result + source.slice(cursor), replacements: spans.length };
}

export function findReplaceAction(tracks, matches, query, replacement, { caseSensitive = false, tracksById = null } = {}) {
  const trackIndex = tracksById ?? new Map(tracks.map(track => [track.id, track]));
  const pendingByTrackId = new Map();
  const seen = new Set();
  let replacements = 0;
  for (const match of matches) {
    const identity = `${match.trackId}:${match.key}`;
    if (seen.has(identity) || !searchableTrackFields.includes(match.key)) continue;
    seen.add(identity);
    const track = trackIndex.get(match.trackId);
    if (!track) continue;
    const source = match.key === "filename" ? filenameStem(track.filename || "") : track[match.key];
    const result = replaceLiteralText(source, query, replacement, { caseSensitive });
    const nextValue = match.key === "filename" ? filenameForTrack(track, result.value) : result.value;
    if (nextValue === track[match.key]) continue;
    const pending = pendingByTrackId.get(track.id) || { track, values: {} };
    pending.values[match.key] = nextValue;
    pendingByTrackId.set(track.id, pending);
    replacements += result.replacements;
  }
  const changes = [];
  let fieldCount = 0;
  for (const { track, values } of pendingByTrackId.values()) {
    const change = createTrackChange(track, values);
    if (!change) continue;
    changes.push(change);
    fieldCount += Object.keys(change.after).filter(key => searchableTrackFields.includes(key)).length;
  }
  const action = { type: "patch", changes };
  return {
    action,
    fieldCount,
    trackCount: changes.length,
    replacementCount: replacements,
    undoBytes: findReplaceUndoBytes(action),
  };
}

export function findReplaceUndoBytes(action) {
  if (action?.type !== "patch" || !Array.isArray(action.changes)) return 0;
  return action.changes.reduce((total, change) => {
    const values = [...Object.entries(change.before || {}), ...Object.entries(change.after || {})];
    return total + 32 + values.reduce(
      (bytes, [key, value]) => bytes
        + utf8ByteLength(key, Number.POSITIVE_INFINITY)
        + utf8ByteLength(String(value ?? ""), Number.POSITIVE_INFINITY)
        + 8,
      0,
    );
  }, 0);
}

export function findMatchIndexFromAnchor(matches, anchor, rowsByTrackId, direction) {
  if (!matches.length) return -1;
  const backwards = direction < 0;
  const fallback = backwards ? matches.length - 1 : 0;
  const anchorRow = rowsByTrackId.get(anchor?.trackId);
  const anchorColumn = searchableTrackFields.indexOf(anchor?.key);
  if (anchorRow === undefined || anchorColumn < 0) return fallback;
  const anchorPosition = anchorRow * searchableTrackFields.length + anchorColumn;
  if (backwards) {
    for (let index = matches.length - 1; index >= 0; index--) {
      const match = matches[index];
      const row = rowsByTrackId.get(match.trackId);
      const column = searchableTrackFields.indexOf(match.key);
      if (row !== undefined && column >= 0 && row * searchableTrackFields.length + column < anchorPosition) return index;
    }
    return matches.length - 1;
  }
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    const row = rowsByTrackId.get(match.trackId);
    const column = searchableTrackFields.indexOf(match.key);
    if (row !== undefined && column >= 0 && row * searchableTrackFields.length + column > anchorPosition) return index;
  }
  return 0;
}

function utf8ByteLength(value, limit = maxClipboardTextBytes) {
  let bytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes > limit) break;
  }
  return bytes;
}

export function parseClipboardText(text) {
  if (typeof text !== "string") throw new Error("The clipboard does not contain text.");
  if (text.length > maxClipboardTextBytes || utf8ByteLength(text) > maxClipboardTextBytes) {
    throw new Error("Clipboard text is larger than 4 MB.");
  }
  const matrix = text.split(/\r\n|\n|\r/).map(line => line.split("\t"));
  const cells = matrix.reduce((total, row) => total + row.length, 0);
  if (cells > maxClipboardCells) throw new Error("Clipboard text contains more than 250,000 cells.");
  return matrix;
}

export function filenameExtension(filename) {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(dot + 1) : "mp3";
}

export function filenameStem(filename) {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(0, dot) : filename;
}

export function filenameForTrack(track, stem) {
  const extension = filenameExtension(track.filename);
  const suffix = `.${extension}`;
  // A pasted or typed copy of the hidden extension is part of the UI value,
  // so it must not become a second extension when the track is saved.
  const base = stem.toLocaleLowerCase().endsWith(suffix.toLocaleLowerCase())
    ? stem.slice(0, -suffix.length)
    : stem;
  return `${base}${suffix}`;
}

export function pasteTrackUpdates(tracks, targets, fields, bounds, matrix) {
  if (!bounds || !matrix.length) return [];
  const scalar = matrix.length === 1 && matrix[0].length === 1;
  const updates = [];
  if (scalar) {
    for (const { row, key } of targets) {
      const track = tracks[row];
      if (!track || key === "coverPath") continue;
      const pasted = matrix[0][0];
      updates.push({
        track,
        values: { [key]: key === "filename" ? filenameForTrack(track, pasted) : pasted, dirty: true },
      });
    }
    return updates;
  }

  const targetRows = [...new Set(targets.map(({ row }) => row))].sort((left, right) => left - right);
  const pasteRows = matrix.length === 1
    ? targetRows.map(row => ({ row, values: matrix[0] }))
    : matrix.map((values, rowOffset) => ({ row: bounds.firstRow + rowOffset, values }));
  for (const { row, values } of pasteRows) {
    values.forEach((value, columnOffset) => {
      const column = bounds.firstColumn + columnOffset;
      const key = fields[column];
      const track = tracks[row];
      if (!track || !key || key === "coverPath") return;
      updates.push({
        track,
        values: { [key]: key === "filename" ? filenameForTrack(track, value) : value, dirty: true },
      });
    });
  }
  return updates;
}

export function currentCoverKey(track) {
  return track.coverKey ?? track.coverPath ?? "";
}

function addCoverPaths(paths, value) {
  if (!value || typeof value !== "object") return;
  for (const key of ["coverPath", "coverKey"]) {
    const path = value[key];
    if (typeof path === "string" && path && path !== embeddedArtworkKey) paths.add(path);
  }
}

const coverPathsCache = new WeakMap();

export function coverPathsInAction(action) {
  let paths = coverPathsCache.get(action);
  if (paths) return paths;
  paths = new Set();
  if (action?.type === "patch") {
    for (const change of action.changes || []) {
      addCoverPaths(paths, change.before);
      addCoverPaths(paths, change.after);
    }
  } else if (action?.type === "remove") {
    for (const removed of action.removed || []) addCoverPaths(paths, removed.track);
  }
  coverPathsCache.set(action, paths);
  return paths;
}

function discardCoverPaths(paths, value) {
  if (!value || typeof value !== "object") return;
  paths.delete(value.coverPath);
  paths.delete(value.coverKey);
}

export function unreferencedCoverPaths(candidates, tracks, undo, redo, activePaths = []) {
  const unused = new Set(candidates);
  if (!unused.size) return unused;
  for (const track of tracks) {
    discardCoverPaths(unused, track);
    if (!unused.size) return unused;
  }
  for (const action of [...undo, ...redo]) {
    for (const path of coverPathsInAction(action)) unused.delete(path);
    if (!unused.size) return unused;
  }
  for (const path of activePaths) unused.delete(path);
  return unused;
}

export function visibleRowRange(totalRows, scrollTop, viewportHeight, rowHeight, headerHeight, overscan) {
  if (totalRows <= 0) return { start: 0, end: 0 };
  const contentHeight = Math.max(rowHeight, viewportHeight - headerHeight);
  const maxScrollTop = Math.max(0, totalRows * rowHeight - contentHeight);
  const effectiveScrollTop = Math.max(0, Math.min(scrollTop, maxScrollTop));
  const firstVisible = Math.floor(effectiveScrollTop / rowHeight);
  const lastVisible = Math.ceil((effectiveScrollTop + contentHeight) / rowHeight);
  return {
    start: Math.max(0, firstVisible - overscan),
    end: Math.min(totalRows, lastVisible + overscan),
  };
}

export function shouldRefreshVisibleRange(renderedRange, viewportRange, totalRows, guardRows) {
  if (viewportRange.start < renderedRange.start || viewportRange.end > renderedRange.end) return true;
  const nearingStart = renderedRange.start > 0 && viewportRange.start - renderedRange.start <= guardRows;
  const nearingEnd = renderedRange.end < totalRows && renderedRange.end - viewportRange.end <= guardRows;
  return nearingStart || nearingEnd;
}

export function invalidateTrackCells(invalidatedCells, trackId, fields = null) {
  if (fields === null) {
    invalidatedCells.set(trackId, null);
    return;
  }
  if (!fields.length || (invalidatedCells.has(trackId) && invalidatedCells.get(trackId) === null)) return;
  const invalidatedFields = invalidatedCells.get(trackId) || new Set();
  fields.forEach(field => invalidatedFields.add(field));
  invalidatedCells.set(trackId, invalidatedFields);
}

export function rebuildTrackIndexes(tracks, tracksById, rowsByTrackId) {
  tracksById.clear();
  rowsByTrackId.clear();
  tracks.forEach((track, row) => {
    tracksById.set(track.id, track);
    rowsByTrackId.set(track.id, row);
  });
}

export function trackTarget(tracks, id, key, rowsByTrackId) {
  const row = rowsByTrackId ? rowsByTrackId.get(id) ?? -1 : tracks.findIndex(track => track.id === id);
  return row < 0 ? null : { row, key };
}

export function selectionBounds(selected, rowsByTrackId, fields) {
  let firstRow = Infinity;
  let lastRow = -1;
  let firstColumn = Infinity;
  let lastColumn = -1;

  for (const cellId of selected) {
    const separator = cellId.indexOf(":");
    if (separator < 0) continue;
    const row = rowsByTrackId.get(Number(cellId.slice(0, separator)));
    const column = fields.indexOf(cellId.slice(separator + 1));
    if (row === undefined || column < 0) continue;
    firstRow = Math.min(firstRow, row);
    lastRow = Math.max(lastRow, row);
    firstColumn = Math.min(firstColumn, column);
    lastColumn = Math.max(lastColumn, column);
  }

  return lastRow < 0 ? null : { firstRow, lastRow, firstColumn, lastColumn };
}

export function isFullRectangleSelection(selected, bounds, fields) {
  if (!bounds || !selected.size) return false;
  const rowCount = bounds.lastRow - bounds.firstRow + 1;
  const colCount = bounds.lastColumn - bounds.firstColumn + 1;
  return selected.size === rowCount * colCount;
}

function selectedTrackField(cellId, tracksById) {
  if (typeof cellId !== "string") return null;
  const separator = cellId.indexOf(":");
  if (separator < 1) return null;
  const key = cellId.slice(separator + 1);
  if (!editableTrackFields.includes(key)) return null;
  const track = tracksById.get(Number(cellId.slice(0, separator)));
  return track ? { track, key } : null;
}

function trackFieldValue(track, key) {
  return key === "coverPath" ? currentCoverKey(track) : track[key] || "";
}

export function revertableSelectionCount(selected, tracksById) {
  let count = 0;
  for (const cellId of selected) {
    const target = selectedTrackField(cellId, tracksById);
    if (target && trackFieldValue(target.track, target.key) !== (target.track.savedValues?.[target.key] || "")) count += 1;
  }
  return count;
}

export function selectionControlState(selected, tracksById, rowsByTrackId, fields, bounds, tracks) {
  if (!bounds || !selected.size) return { clearable: false, revertable: false, removable: false };
  if (isFullRectangleSelection(selected, bounds, fields)) {
    const filenameCol = fields.indexOf("filename");
    const clearable = !(bounds.firstColumn === bounds.lastColumn && bounds.firstColumn === filenameCol);
    let revertable = false;
    for (let row = bounds.firstRow; row <= bounds.lastRow; row++) {
      const track = tracks[row];
      if (!track || !track.dirty) continue;
      const dirtyFields = track.dirtyFields || {};
      for (let col = bounds.firstColumn; col <= bounds.lastColumn; col++) {
        if (dirtyFields[fields[col]]) { revertable = true; break; }
      }
    }
    return { clearable, revertable, removable: true };
  }
  let clearable = false, revertable = false, removable = false;
  for (const cellId of selected) {
    if (!clearable && !cellId.endsWith(":filename")) clearable = true;
    const target = selectedTrackField(cellId, tracksById);
    if (target) {
      removable = true;
      if (!revertable && trackFieldValue(target.track, target.key) !== (target.track.savedValues?.[target.key] || "")) {
        revertable = true;
      }
    }
    if (clearable && revertable && removable) break;
  }
  return { clearable, revertable, removable };
}

export function revertTrackUpdates(selected, tracksById, savedCoverPaths = new Map()) {
  const valuesByTrack = new Map();
  for (const cellId of selected) {
    const target = selectedTrackField(cellId, tracksById);
    if (!target) continue;
    const { track, key } = target;
    const saved = track.savedValues?.[key] || "";
    if (trackFieldValue(track, key) === saved) continue;
    const values = valuesByTrack.get(track) || {};
    if (key === "coverPath") {
      if (saved && saved !== embeddedArtworkKey && !savedCoverPaths.has(track.id)) continue;
      values.coverPath = savedCoverPaths.get(track.id) || "";
      values.coverKey = saved;
    } else values[key] = saved;
    valuesByTrack.set(track, values);
  }
  return [...valuesByTrack].map(([track, values]) => ({ track, values }));
}

function selectionRectangleIntersection(left, right) {
  if (!left || !right) return null;
  const intersection = {
    firstRow: Math.max(left.firstRow, right.firstRow),
    lastRow: Math.min(left.lastRow, right.lastRow),
    firstColumn: Math.max(left.firstColumn, right.firstColumn),
    lastColumn: Math.min(left.lastColumn, right.lastColumn),
  };
  return intersection.firstRow <= intersection.lastRow && intersection.firstColumn <= intersection.lastColumn ? intersection : null;
}

function subtractSelectionRectangle(source, excluded) {
  if (!source) return [];
  const overlap = selectionRectangleIntersection(source, excluded);
  if (!overlap) return [source];
  const rectangles = [];
  if (source.firstRow < overlap.firstRow) rectangles.push({ ...source, lastRow: overlap.firstRow - 1 });
  if (overlap.lastRow < source.lastRow) rectangles.push({ ...source, firstRow: overlap.lastRow + 1 });
  if (source.firstColumn < overlap.firstColumn) rectangles.push({
    firstRow: overlap.firstRow,
    lastRow: overlap.lastRow,
    firstColumn: source.firstColumn,
    lastColumn: overlap.firstColumn - 1,
  });
  if (overlap.lastColumn < source.lastColumn) rectangles.push({
    firstRow: overlap.firstRow,
    lastRow: overlap.lastRow,
    firstColumn: overlap.lastColumn + 1,
    lastColumn: source.lastColumn,
  });
  return rectangles;
}

export function selectionRectangleDelta(previous, next) {
  return {
    added: subtractSelectionRectangle(next, previous),
    removed: subtractSelectionRectangle(previous, next),
  };
}

export function selectionRowAtPoint(totalRows, scrollTop, clientY, viewportTop, viewportBottom, rowHeight, clampToViewport) {
  if (totalRows <= 0 || viewportBottom <= viewportTop) return -1;
  if (!clampToViewport && (clientY < viewportTop || clientY >= viewportBottom)) return -1;
  const y = clampToViewport
    ? viewportTop + Math.max(0, Math.min(clientY - viewportTop, viewportBottom - viewportTop - 1e-6))
    : clientY;
  return Math.max(0, Math.min(totalRows - 1, Math.floor((scrollTop + y - viewportTop) / rowHeight)));
}

export function shouldReplaceCellContent(cachedValue, value, hasEditor, isActiveEditor) {
  if (hasEditor && isActiveEditor) return false;
  return hasEditor || cachedValue !== value;
}

export function savedValues(track) {
  return Object.fromEntries(editableTrackFields.map(key => [
    key,
    key === "coverPath" ? currentCoverKey(track) : track[key] || "",
  ]));
}

export function applyFilenameRenameMappings(tracks, mappings) {
  const byPath = new Map((mappings || []).flatMap(mapping => (
    mapping?.oldPath && mapping?.newPath && mapping?.filename ? [[mapping.oldPath, mapping]] : []
  )));
  const updatedTrackIds = [];
  for (const track of tracks || []) {
    const mapping = byPath.get(track.canonicalPath || track.path) || byPath.get(track.path);
    if (!mapping) continue;
    const savedFilename = track.savedValues?.filename ?? track.filename ?? "";
    const hasUnsavedFilename = (track.filename || "") !== savedFilename;
    track.path = mapping.newPath;
    track.canonicalPath = mapping.newPath;
    track.originalFilename = mapping.filename;
    track.savedValues = { ...(track.savedValues || savedValues(track)), filename: mapping.filename };
    if (!hasUnsavedFilename) track.filename = mapping.filename;
    Object.assign(track, trackPatch(track, { filename: track.filename }));
    updatedTrackIds.push(track.id);
  }
  return updatedTrackIds;
}

export function trackPatch(track, values) {
  const next = { ...values };
  const changedFields = Object.keys(values).filter(key => editableTrackFields.includes(key));
  if (changedFields.includes("coverPath")) {
    next.coverKey = values.coverKey ?? values.coverPath ?? "";
    next.hasArtwork = Boolean(next.coverKey);
    next.coverPreviewState = next.coverKey === embeddedArtworkKey
      ? (track.coverPreviewPath ? "loaded" : "idle")
      : "none";
  }
  if (changedFields.length) {
    const dirtyFields = { ...(track.dirtyFields || {}) };
    changedFields.forEach(key => {
      const value = key === "coverPath" ? next.coverKey : values[key] || "";
      if (value === (track.savedValues?.[key] || "")) delete dirtyFields[key];
      else dirtyFields[key] = true;
    });
    next.dirtyFields = dirtyFields;
    next.dirty = Object.keys(dirtyFields).length > 0;
    if (changedFields.includes("coverPath")) next.coverChanged = next.coverKey !== (track.savedValues?.coverPath || "");
  }
  return next;
}

export function createTrackChange(track, values) {
  const after = Object.fromEntries(editableTrackFields.filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]]));
  const before = Object.fromEntries(Object.keys(after).map(key => [key, track[key]]));
  if (Object.hasOwn(after, "coverPath")) {
    before.coverKey = currentCoverKey(track);
    after.coverKey = values.coverKey ?? values.coverPath ?? "";
  }
  return Object.keys(after).some(key => before[key] !== after[key]) ? { id: track.id, before, after } : null;
}

export function applyTrackChange(track, change, forward) {
  Object.assign(track, trackPatch(track, forward ? change.after : change.before));
}

export function createDirtyCounter() {
  let version = 0;
  let cachedVersion = -1;
  let cachedCount = 0;
  return {
    bump() {
      version += 1;
    },
    countOf(tracks) {
      if (version === cachedVersion) return cachedCount;
      cachedCount = tracks.filter(track => track.dirty).length;
      cachedVersion = version;
      return cachedCount;
    },
  };
}
