export const editableTrackFields = ["title", "artist", "album", "coverPath", "filename"];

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

export function shouldReplaceCellContent(cachedValue, value, hasEditor, isActiveEditor) {
  if (hasEditor && isActiveEditor) return false;
  return hasEditor || cachedValue !== value;
}

export function savedValues(track) {
  return Object.fromEntries(editableTrackFields.map(key => [key, track[key] || ""]));
}

export function trackPatch(track, values) {
  const next = { ...values };
  const changedFields = Object.keys(values).filter(key => editableTrackFields.includes(key));
  if (changedFields.length) {
    const dirtyFields = { ...(track.dirtyFields || {}) };
    changedFields.forEach(key => {
      if ((values[key] || "") === (track.savedValues?.[key] || "")) delete dirtyFields[key];
      else dirtyFields[key] = true;
    });
    next.dirtyFields = dirtyFields;
    next.dirty = Object.keys(dirtyFields).length > 0;
    if (changedFields.includes("coverPath")) next.coverChanged = (values.coverPath || "") !== (track.savedValues?.coverPath || "");
  }
  return next;
}

export function createTrackChange(track, values) {
  const after = Object.fromEntries(editableTrackFields.filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]]));
  const before = Object.fromEntries(Object.keys(after).map(key => [key, track[key]]));
  return Object.keys(after).some(key => before[key] !== after[key]) ? { id: track.id, before, after } : null;
}

export function applyTrackChange(track, change, forward) {
  Object.assign(track, trackPatch(track, forward ? change.after : change.before));
}
