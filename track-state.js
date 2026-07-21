export const editableTrackFields = ["title", "artist", "album", "coverPath", "filename"];

export function trackTarget(tracks, id, key) {
  const row = tracks.findIndex(track => track.id === id);
  return row < 0 ? null : { row, key };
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
