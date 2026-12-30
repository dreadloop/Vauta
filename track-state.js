// Columns in grid order. Tag fields match `TagField::ALL` in
// `src-tauri/src/tag_fields.rs`, which checks the keys, labels, and kinds here.
// `group` places a field in the Custom layout dialog; Art, Title, and Filename
// are always shown. Widths are the column's default and minimum. A `multiline`
// field edits in a text area where Shift+Enter adds a line break; the number is
// the most lines it shows before scrolling.
export const tagFieldDefinitions = Object.freeze({
  coverPath: Object.freeze({ label: "Art", column: "cover_path", searchable: false }),
  title: Object.freeze({ label: "Title", column: "title", searchable: true, kind: "text", width: 240, minWidth: 110 }),
  artist: Object.freeze({ label: "Artist", column: "artist", searchable: true, kind: "text", group: "General", width: 200, minWidth: 110 }),
  albumArtist: Object.freeze({ label: "Album Artist", column: "album_artist", searchable: true, kind: "text", group: "General", width: 200, minWidth: 110 }),
  album: Object.freeze({ label: "Album", column: "album", searchable: true, kind: "text", group: "General", width: 200, minWidth: 110 }),
  genre: Object.freeze({ label: "Genre", column: "genre", searchable: true, kind: "text", group: "General", width: 180, minWidth: 110 }),
  year: Object.freeze({ label: "Year", column: "year", searchable: true, kind: "date", group: "General", width: 100, minWidth: 70 }),
  trackNumber: Object.freeze({ label: "Track #", column: "track_number", searchable: true, kind: "number", group: "Numbering", width: 100, minWidth: 70 }),
  trackTotal: Object.freeze({ label: "Track Total", column: "track_total", searchable: true, kind: "number", group: "Numbering", width: 120, minWidth: 70 }),
  discNumber: Object.freeze({ label: "Disc #", column: "disc_number", searchable: true, kind: "number", group: "Numbering", width: 90, minWidth: 70 }),
  discTotal: Object.freeze({ label: "Disc Total", column: "disc_total", searchable: true, kind: "number", group: "Numbering", width: 110, minWidth: 70 }),
  composer: Object.freeze({ label: "Composer", column: "composer", searchable: true, kind: "text", group: "Credits", width: 200, minWidth: 110 }),
  conductor: Object.freeze({ label: "Conductor", column: "conductor", searchable: true, kind: "text", group: "Credits", width: 200, minWidth: 110 }),
  lyricist: Object.freeze({ label: "Lyricist", column: "lyricist", searchable: true, kind: "text", group: "Credits", width: 200, minWidth: 110 }),
  grouping: Object.freeze({ label: "Grouping", column: "grouping", searchable: true, kind: "text", group: "General", width: 180, minWidth: 110 }),
  comment: Object.freeze({ label: "Comment", column: "comment", searchable: true, kind: "text", group: "General", width: 240, minWidth: 110, multiline: 8 }),
  lyrics: Object.freeze({ label: "Lyrics", column: "lyrics", searchable: true, kind: "text", group: "General", width: 240, minWidth: 110, multiline: 15 }),
  compilation: Object.freeze({ label: "Compilation", column: "compilation", searchable: true, kind: "flag", group: "General", width: 120, minWidth: 90 }),
  bpm: Object.freeze({ label: "BPM", column: "bpm", searchable: true, kind: "number", group: "Numbering", width: 80, minWidth: 60 }),
  originalYear: Object.freeze({ label: "Original Year", column: "original_year", searchable: true, kind: "date", group: "Release", width: 130, minWidth: 90 }),
  label: Object.freeze({ label: "Label", column: "label", searchable: true, kind: "text", group: "Release", width: 180, minWidth: 110 }),
  copyright: Object.freeze({ label: "Copyright", column: "copyright", searchable: true, kind: "text", group: "Release", width: 200, minWidth: 110 }),
  isrc: Object.freeze({ label: "ISRC", column: "isrc", searchable: true, kind: "text", group: "Release", width: 140, minWidth: 90 }),
  titleSort: Object.freeze({ label: "Title Sort", column: "title_sort", searchable: true, kind: "text", group: "Sorting", width: 200, minWidth: 110 }),
  artistSort: Object.freeze({ label: "Artist Sort", column: "artist_sort", searchable: true, kind: "text", group: "Sorting", width: 200, minWidth: 110 }),
  albumSort: Object.freeze({ label: "Album Sort", column: "album_sort", searchable: true, kind: "text", group: "Sorting", width: 200, minWidth: 110 }),
  albumArtistSort: Object.freeze({ label: "Album Artist Sort", column: "album_artist_sort", searchable: true, kind: "text", group: "Sorting", width: 200, minWidth: 110 }),
  filename: Object.freeze({ label: "Filename", column: "filename", searchable: true }),
});
export const tagLayoutPresets = Object.freeze({
  spotify: Object.freeze(["coverPath", "title", "artist", "album", "filename"]),
  appleMusic: Object.freeze(["coverPath", "title", "artist", "albumArtist", "album", "genre", "trackNumber", "filename"]),
});
export const tagLayouts = Object.freeze([...Object.keys(tagLayoutPresets), "custom"]);
export const customLayoutGroups = Object.freeze(["General", "Numbering", "Credits", "Release", "Sorting"]);
// Fields the Custom layout can show or hide, in grid order.
export const customLayoutFields = Object.freeze(Object.keys(tagFieldDefinitions).filter(field => tagFieldDefinitions[field].group));
// Custom starts from the Apple Music columns.
export const defaultCustomLayoutFields = Object.freeze(tagLayoutPresets.appleMusic.filter(field => customLayoutFields.includes(field)));
export const supportedEditableTrackFields = Object.freeze(Object.keys(tagFieldDefinitions));
// Tag text fields, excluding Art and Filename.
export const tagTextFields = Object.freeze(supportedEditableTrackFields.filter(field => tagFieldDefinitions[field].kind));
export const editableTrackFields = tagLayoutPresets.spotify;
export const searchableTrackFields = Object.freeze(editableTrackFields.filter(field => tagFieldDefinitions[field].searchable));
// Cell selection and Find keep one bit per column in a 32-bit mask.
if (supportedEditableTrackFields.length > 31) throw new Error("Too many grid columns for a field mask.");
export const embeddedArtworkKey = "embedded-artwork";
export const maxClipboardTextBytes = 4 * 1024 * 1024;
export const maxClipboardCells = 250_000;
export const maxFindQueryLength = 256;
export const maxReplacementLength = 256;
export const maxFindReplaceUndoBytes = 32 * 1024 * 1024;
export const maxSessionTextBytes = 128 * 1024 * 1024;
export const maxTrackFieldLength = 65_536;
// Comment and Lyrics often hold a whole lyric sheet, cue sheet, or rip log.
export const maxMultilineFieldLength = 262_144;
export const maxSearchIndexBytes = 32 * 1024 * 1024;
export const maxDeferredOpenPathBytes = 4 * 1024 * 1024;

// The longest value a field accepts, in UTF-16 code units. The native
// `TagField::max_code_units` uses the same limits.
export function fieldLengthLimit(key) {
  return tagFieldDefinitions[key]?.multiline ? maxMultilineFieldLength : maxTrackFieldLength;
}

// Windows resolves files to paths such as \\?\C:\Music, and \\?\UNC\server\share
// for network folders. Vauta keeps those internally; people see the usual form.
export function readablePath(text) {
  return text.replaceAll("\\\\?\\UNC\\", "\\\\").replaceAll("\\\\?\\", "");
}

export function errorDetails(error) {
  const value = typeof error === "string" ? error : typeof error?.message === "string" ? error.message : String(error ?? "");
  return readablePath(value.replace(/^Error:\s*/, "").trim().slice(0, 16_384));
}

export function errorPresentation(error, fallback = "An unexpected error occurred.") {
  const detail = errorDetails(error);
  if (!detail || detail === "[object Object]") return { message: fallback, detail: "" };
  if (/rollback was incomplete|Some files could not be restored/.test(detail)) {
    return { message: "Some files could not be restored. Retry recovery in the main Vauta window.", detail };
  }
  // The native message names the failure but not the way out.
  if (/^Could not find imported file\b/.test(detail)) {
    return { message: "This file was moved, renamed, or deleted outside Vauta. Put it back where it was, then try again.", detail };
  }
  // Native validation and recovery messages are already written for the user.
  // Fall back only for raw dependency/OS output or JavaScript engine failures.
  const engineError = typeof error?.name === "string" && error.name !== "Error"
    || /^(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError):|^Cannot (?:read|set) properties of |^.* is not (?:a function|defined)$/.test(detail);
  const rawDiagnostic = /^[a-z]/.test(detail)
    || /^(?:Permission denied|Operation not permitted|No such file or directory|Not a directory|Access is denied|ENOENT|EACCES|EPERM)\b/.test(detail);
  const firstLine = detail.split("\n", 1)[0];
  const headline = /^(?:Could not .*?|Zoom changed, but .*?): /.test(firstLine) ? firstLine.split(": ", 1)[0] : firstLine;
  let message = fallback;
  if (!engineError && !rawDiagnostic) {
    if (headline.length > 240) {
      const boundary = headline.lastIndexOf(" ", 239);
      const prefix = headline.slice(0, boundary > 0 ? boundary : 239).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
      message = `${prefix}…`;
    } else message = /[.!?…]$/.test(headline) ? headline : `${headline}.`;
  }
  return { message, detail };
}

export function shortcutLabel(key, platform, { shift = false } = {}) {
  return /Mac|iPhone|iPad/.test(platform)
    ? `${shift ? "⇧" : ""}⌘${key === "-" ? "−" : key}`
    : `Ctrl+${shift ? "Shift+" : ""}${key}`;
}

export function zoomMenuUnavailableMessage(platform, { settingsAvailable = false } = {}) {
  return `The zoom menu is unavailable. Use ${shortcutLabel("-", platform)} to zoom out, ${shortcutLabel("=", platform)} to zoom in, or ${shortcutLabel("0", platform)} to reset zoom.${settingsAvailable ? " You can also change Zoom in Settings." : ""}`;
}

export function filenameStemError(value) {
  const text = String(value ?? "");
  if (!text) return "Filename cannot be empty.";
  return text.replace(/[.\s]/g, "") ? null : "Filename cannot contain only spaces or periods.";
}

export function recoveryWorkflowLabel(workflow) {
  return workflow === "filenameRename" ? "Filename rename" : workflow === "save" ? "Save" : "Startup";
}

// A count with its noun, such as "1 track" or "12,000 tracks".
export function countText(count, noun) {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

export function removalWarning(changed, selected) {
  const subject = selected === 1 ? "Removing this track" : "Removing the selected tracks";
  return `${countText(changed, "selected track")} ${changed === 1 ? "has" : "have"} unsaved changes. ${subject} will discard those changes.`;
}

// Reserve both current and saved strings at each field's largest admitted
// length. Save acknowledgments and older submitted baselines then need no new
// reservation. Removal releases it; replay must pass admission again.
export function createSessionTextBudget(limit = maxSessionTextBytes) {
  const entries = new Map();
  let retainedBytes = 0;
  return {
    get retainedBytes() { return retainedBytes; },
    admit(tracks, removedIds = []) {
      const pending = new Map();
      const removed = new Set(removedIds);
      let nextBytes = retainedBytes;
      for (const id of removed) nextBytes -= entries.get(id)?.bytes || 0;
      for (const track of tracks) {
        const previous = removed.has(track.id) ? null : (pending.get(track.id) || entries.get(track.id));
        const lengths = {};
        for (const key of supportedEditableTrackFields.filter(key => key !== "coverPath")) {
          const current = String(track[key] ?? "").length;
          const saved = String(track.savedValues?.[key] ?? "").length;
          const limit = fieldLengthLimit(key);
          if (Math.max(current, saved) > limit) return `A tag field is too long. This change was not applied.\nLimit: ${limit.toLocaleString("en-US")} UTF-16 code units.`;
          lengths[key] = Math.max(previous?.lengths[key] || 0, current, saved, key === "filename" ? 255 : 0);
        }
        let bytes = Object.values(lengths).reduce((total, length) => total + length * 4, 0);
        for (const key of ["path", "canonicalPath"]) {
          const path = String(track[key] ?? "");
          if (path.length > 32_768) return "The audio file path is too long. Use a shorter folder path.";
          // Native saves and formatter operations only rename within a parent,
          // with filenames capped at 255 bytes/code units.
          bytes += 2 * (path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1).length + 255);
        }
        bytes += 2 * String(track.tagError ?? "").length;
        const entry = { lengths, bytes: Math.max(previous?.bytes || 0, bytes) };
        nextBytes += entry.bytes - (previous?.bytes || 0);
        pending.set(track.id, entry);
      }
      if (nextBytes > limit) return "Too much tag text is open in Vauta. Remove tracks, then try again.";
      for (const id of removed) entries.delete(id);
      for (const [id, entry] of pending) entries.set(id, entry);
      retainedBytes = nextBytes;
      return null;
    },
  };
}

export function createBoundedSearchIndex(limit = maxSearchIndexBytes) {
  const entries = new Map();
  let retainedBytes = 0;
  const cache = {
    get retainedBytes() { return retainedBytes; },
    get size() { return entries.size; },
    get(id) { return entries.get(id)?.value; },
    delete(id) {
      const old = entries.get(id);
      if (!old) return false;
      retainedBytes -= old.bytes;
      return entries.delete(id);
    },
    clear() { entries.clear(); retainedBytes = 0; },
    set(id, value) {
      const bytes = Object.values(value).reduce((total, text) => total + String(text).length * 2, 64);
      cache.delete(id);
      // A full cache keeps what it holds instead of evicting. Find scans tracks
      // in the same order every time, so evicting the oldest entry would drop
      // exactly the one the next scan needs first, and every scan would refold
      // and discard entries without a single hit.
      if (retainedBytes + bytes > limit) return cache;
      entries.set(id, { value: Object.freeze({ ...value }), bytes });
      retainedBytes += bytes;
      return cache;
    },
  };
  return cache;
}
export const filenameSchemeFields = ["Artist", "Title", "Album", "AlbumArtist", "Genre", "TrackNumber", "DiscNumber", "Year"];
const filenameSchemeFieldList = "Artist, Title, Album, AlbumArtist, Genre, TrackNumber, DiscNumber, or Year";
const tagColumnDefinitions = tagTextFields.map(field => tagFieldDefinitions[field]);
export const adjustableColumnNames = ["row", ...tagColumnDefinitions.map(definition => definition.column)];
export const columnWidthDefaults = Object.freeze({
  row: 42, cover_path: 45,
  ...Object.fromEntries(tagColumnDefinitions.map(definition => [definition.column, definition.width])),
  filename: 255,
});
export const columnWidthMinimums = Object.freeze({
  row: 32,
  ...Object.fromEntries(tagColumnDefinitions.map(definition => [definition.column, definition.minWidth])),
  filename: 110,
});
export const columnWidthMaximums = Object.freeze({ filename: 2000 });

export const themeValues = Object.freeze(["auto", "light", "dark"]);

// Grid row heights and the cover tile inside each, in CSS pixels. styles.css
// declares the same pairs as --row-height and --cover-size for each
// html[data-row-size] value; virtual scrolling reads the height from here.
export const rowSizes = Object.freeze({
  compact: Object.freeze({ rowHeight: 32, coverSize: 24 }),
  comfortable: Object.freeze({ rowHeight: 44, coverSize: 36 }),
});

export function sanitizeRowSize(value) {
  return Object.hasOwn(rowSizes, value) ? value : "compact";
}

// Canonical theme resolution for the app. `theme-init.js` intentionally keeps a
// minimal inline copy so the theme class is applied synchronously before the
// first paint (before `styles.css`). See `index.html` ordering and
// `test/startup-paint.test.js`. Keep the two implementations aligned.
export function resolveTheme(stored, legacy) {
  if (stored === "auto" || stored === "light" || stored === "dark") return stored;
  if (legacy === "true") return "dark";
  if (legacy === "false") return "light";
  return "auto";
}

export function isDarkTheme(theme, prefersDark) {
  return theme === "dark" || (theme === "auto" && Boolean(prefersDark));
}

export function formatSchemeExample(scheme) {
  const examples = {
    Artist: "Example Artist", Title: "Example Title", Album: "Example Album",
    AlbumArtist: "Example Album Artist", Genre: "Rock", TrackNumber: "01",
    DiscNumber: "1", Year: "1997",
  };
  // Scan once so escaped braces cannot hide a field inside {{{Title}}}.
  const example = String(scheme ?? "").replace(/{{|}}|\{([^{}]*)\}/g, (token, field) => {
    if (token === "{{") return "{";
    if (token === "}}") return "}";
    return Object.hasOwn(examples, field) ? examples[field] : token;
  });
  return `${example || "Example filename"}.mp3`;
}

// Mirrors `parse_scheme` in `src-tauri/src/filename_formatter.rs` so the window
// can explain a bad pattern at the field instead of on every file. Native
// validation stays authoritative; `filename-schemes.json` holds both to the same
// verdicts.
export const MAX_FILENAME_SCHEME_LENGTH = 256;
export function filenameSchemeError(scheme) {
  const value = String(scheme ?? "");
  if (!value.trim()) return "Enter a filename pattern.";
  // String length counts UTF-16 code units, matching the native limit.
  if (value.length > MAX_FILENAME_SCHEME_LENGTH) return `Shorten the pattern to ${MAX_FILENAME_SCHEME_LENGTH} characters or fewer.`;
  let fields = 0;
  for (let index = 0; index < value.length;) {
    const pair = value.slice(index, index + 2);
    if (pair === "{{" || pair === "}}") { index += 2; continue; }
    if (value[index] === "}") return "Remove the extra }, or type }} for a literal brace.";
    if (value[index] !== "{") { index++; continue; }
    const end = value.indexOf("}", index + 1);
    if (end === -1) return "Close the field with }, or type {{ for a literal brace.";
    const token = value.slice(index + 1, end);
    // A second { before the } means the first field was never closed.
    if (token.includes("{")) return "Close the field with }, or type {{ for a literal brace.";
    if (!token) return `Enter ${filenameSchemeFieldList} inside the braces.`;
    if (!filenameSchemeFields.includes(token)) return `Unknown field {${token}}. Use ${filenameSchemeFieldList}.`;
    fields++;
    index = end + 1;
  }
  return fields ? "" : `Include at least one field: ${filenameSchemeFieldList}.`;
}

export function formatterStatusLabel(status) {
  return ({ ready: "Ready", renamed: "Renamed", unchanged: "Unchanged", failed: "Problem", pending: "Updating", waiting: "No preview" })[status] || status;
}

export function formatterEntryMatchesFilter(entry, filter) {
  if (filter === "all") return true;
  if (filter === "ready") return entry.status === "ready" || entry.status === "renamed";
  return entry.status === filter;
}

export function formatterCounts(entries) {
  const result = { ready: 0, renamed: 0, unchanged: 0, failed: 0 };
  for (const entry of entries || []) result[entry.status] = (result[entry.status] || 0) + 1;
  return result;
}

export function sanitizeTagLayout(value) {
  return tagLayouts.includes(value) ? value : "spotify";
}

// The Custom layout's chosen fields in grid order, or null when nothing valid
// was stored, so the caller can tell a first use from an empty choice.
export function sanitizeCustomLayoutFields(value) {
  if (!Array.isArray(value)) return null;
  return customLayoutFields.filter(field => value.includes(field));
}

export function fieldsForTagLayout(layout, customFields = defaultCustomLayoutFields) {
  const sanitized = sanitizeTagLayout(layout);
  if (sanitized !== "custom") return tagLayoutPresets[sanitized];
  const chosen = sanitizeCustomLayoutFields(customFields) ?? defaultCustomLayoutFields;
  return ["coverPath", "title", ...chosen, "filename"];
}

export function searchableFieldsForTagLayout(layout, customFields) {
  return fieldsForTagLayout(layout, customFields).filter(field => tagFieldDefinitions[field].searchable);
}

const flagValues = new Map([
  ...["yes", "y", "true", "1", "x"].map(value => [value, "Yes"]),
  ...["", "no", "n", "false", "0"].map(value => [value, ""]),
]);

// Matches `is_valid_date` in `src-tauri/src/tag_fields.rs`.
export function isValidTagDate(value) {
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  if (year === 0) return false;
  if (match[2] === undefined) return true;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return false;
  if (match[3] === undefined) return true;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  const day = Number(match[3]);
  return day >= 1 && day <= days;
}

// The value a field saves as, or why it cannot be saved. Native saves apply
// the same rules (`canonical_value` in `tag_fields.rs`) and read the result
// back, so the saved baseline always matches the file.
export function normalizeFieldValue(field, value) {
  const definition = tagFieldDefinitions[field];
  const text = String(value ?? "");
  switch (definition?.kind) {
    case "number": {
      const trimmed = text.trim();
      if (!trimmed) return { valid: true, value: "" };
      if (!/^[0-9]+$/.test(trimmed)) return { valid: false, error: `${definition.label} must be blank or a positive whole number. Entering 0 clears it.` };
      const significant = trimmed.replace(/^0+/, "");
      if (significant.length > 10 || BigInt(significant || "0") > 4_294_967_295n) {
        return { valid: false, error: `${definition.label} must be 4,294,967,295 or less.` };
      }
      return { valid: true, value: significant };
    }
    case "date": {
      const trimmed = text.trim();
      return !trimmed || isValidTagDate(trimmed)
        ? { valid: true, value: trimmed }
        : { valid: false, error: `${definition.label} must be blank, a year such as 1997, or a date such as 1997-05-12.` };
    }
    case "flag": {
      const flag = flagValues.get(text.trim().toLowerCase());
      return flag === undefined
        ? { valid: false, error: `${definition.label} must be Yes, No, or blank.` }
        : { valid: true, value: flag };
    }
    default:
      return { valid: true, value: text };
  }
}

const numberTotals = Object.freeze([["trackNumber", "trackTotal"], ["discNumber", "discTotal"]]);

// A value error from one of several tracks, with that track's filename, so
// the user can find the track that blocked the whole action.
function manyTrackValuesError(track, error, trackCount) {
  if (!error || trackCount < 2 || error.includes("\n")) return error;
  return `${error.replace(/\.$/, "")} (${track.filename}).`;
}

// Combines the updates for each track. A number and its total are checked
// against each other, so one action's cells must be judged together, not one
// at a time against the track's current values.
export function mergeTrackUpdates(updates) {
  const merged = new Map();
  for (const { track, values } of updates) {
    const existing = merged.get(track);
    if (existing) Object.assign(existing, values);
    else merged.set(track, { ...values });
  }
  return [...merged].map(([track, values]) => ({ track, values }));
}

// Normalizes the tag values an edit applies to one track. A value equal to the
// saved one is kept as read, even when it does not follow the field's rules,
// so reverting or reapplying a file's own value always works. A total needs
// its number: clearing a number also clears its total, and a total cannot be
// entered while the number is blank.
export function normalizeTrackValues(track, values) {
  const normalized = { ...values };
  for (const key of Object.keys(values)) {
    if (!tagTextFields.includes(key)) continue;
    if (values[key] === (track.savedValues?.[key] ?? "")) continue;
    const result = normalizeFieldValue(key, values[key]);
    if (!result.valid) return { error: result.error };
    normalized[key] = result.value;
  }
  for (const [number, total] of numberTotals) {
    if (!Object.hasOwn(normalized, number) && !Object.hasOwn(normalized, total)) continue;
    const nextNumber = Object.hasOwn(normalized, number) ? normalized[number] : track[number] || "";
    const nextTotal = Object.hasOwn(normalized, total) ? normalized[total] : track[total] || "";
    if (nextNumber || !nextTotal) continue;
    if (Object.hasOwn(normalized, number) && !Object.hasOwn(normalized, total)) normalized[total] = "";
    else if (nextTotal !== (track.savedValues?.[total] ?? "") || nextNumber !== (track.savedValues?.[number] ?? "")) {
      return { error: `Enter a ${tagFieldDefinitions[number].label} before a ${tagFieldDefinitions[total].label}.` };
    }
  }
  return { values: normalized };
}

function parsedCellId(cellId) {
  if (typeof cellId !== "string") return null;
  const separator = cellId.indexOf(":");
  if (separator < 1) return null;
  const trackId = Number(cellId.slice(0, separator));
  return Number.isFinite(trackId) ? { trackId, key: cellId.slice(separator + 1) } : null;
}

export function createCellSelection(fields = editableTrackFields) {
  const fieldIndexes = new Map(fields.map((field, index) => [field, index]));
  const masks = new Map();
  let cellCount = 0;
  const bitFor = key => {
    const index = fieldIndexes.get(key);
    return index === undefined ? 0 : 1 << index;
  };
  const setCell = (trackId, key, selected) => {
    const bit = bitFor(key);
    if (!bit || !Number.isFinite(trackId)) return false;
    const previous = masks.get(trackId) || 0;
    const next = selected ? previous | bit : previous & ~bit;
    if (next === previous) return false;
    if (next) masks.set(trackId, next); else masks.delete(trackId);
    cellCount += selected ? 1 : -1;
    return true;
  };
  const selection = {
    get size() { return cellCount; },
    get trackCount() { return masks.size; },
    clear() { masks.clear(); cellCount = 0; },
    hasCell(trackId, key) { return Boolean((masks.get(trackId) || 0) & bitFor(key)); },
    addCell(trackId, key) { setCell(trackId, key, true); return selection; },
    deleteCell(trackId, key) { return setCell(trackId, key, false); },
    has(cellId) {
      const parsed = parsedCellId(cellId);
      return parsed ? selection.hasCell(parsed.trackId, parsed.key) : false;
    },
    add(cellId) {
      const parsed = parsedCellId(cellId);
      if (parsed) selection.addCell(parsed.trackId, parsed.key);
      return selection;
    },
    delete(cellId) {
      const parsed = parsedCellId(cellId);
      return parsed ? selection.deleteCell(parsed.trackId, parsed.key) : false;
    },
    selectAll(trackIds) {
      masks.clear();
      const fullMask = (1 << fields.length) - 1;
      for (const trackId of trackIds) masks.set(trackId, fullMask);
      cellCount = masks.size * fields.length;
    },
    clone() {
      const copy = createCellSelection(fields);
      for (const [trackId, mask] of masks) copy.setTrackMask(trackId, mask);
      return copy;
    },
    setTrackMask(trackId, mask) {
      const bounded = Number(mask) & ((1 << fields.length) - 1);
      const previous = masks.get(trackId) || 0;
      if (bounded) masks.set(trackId, bounded); else masks.delete(trackId);
      cellCount += popcount(bounded) - popcount(previous);
    },
    *trackMasks() { yield* masks; },
    *cellEntries() {
      for (const [trackId, mask] of masks) {
        for (let index = 0; index < fields.length; index++) {
          if (mask & (1 << index)) yield { trackId, key: fields[index] };
        }
      }
    },
    *[Symbol.iterator]() {
      for (const { trackId, key } of selection.cellEntries()) yield `${trackId}:${key}`;
    },
  };
  return selection;
}

function popcount(value) {
  let count = 0;
  for (let remaining = value >>> 0; remaining; remaining &= remaining - 1) count += 1;
  return count;
}

export function createFieldMaskIndex(matches, fields = searchableTrackFields) {
  const indexes = new Map(fields.map((field, index) => [field, index]));
  const masks = new Map();
  for (const match of matches || []) {
    const index = indexes.get(match?.key);
    if (index === undefined || !Number.isFinite(match?.trackId)) continue;
    masks.set(match.trackId, (masks.get(match.trackId) || 0) | (1 << index));
  }
  return masks;
}

export function fieldMaskIncludes(masks, trackId, key, fields = searchableTrackFields) {
  const index = fields.indexOf(key);
  return index >= 0 && Boolean((masks?.get(trackId) || 0) & (1 << index));
}

// Fitting a column to its content stops here, so one very long value cannot
// push every other column off-screen. Dragging can still go wider.
export const columnFitMaximum = 600;

// The width that shows every value in full: the widest measured value plus the
// cell's padding and grid line, at least the header's own width, clamped to the
// column's minimum and the fit maximum. Repeated values are measured once.
export function fittedColumnWidth(values, measureText, { minimum = 0, maximum = columnFitMaximum, headerWidth = 0, padding = 26 } = {}) {
  let widest = Number(headerWidth) || 0;
  for (const value of new Set(values)) {
    const text = String(value ?? "");
    if (text) widest = Math.max(widest, measureText(text) + padding);
  }
  return Math.min(maximum, Math.max(minimum, Math.ceil(widest)));
}

export function sanitizeAdjustableColumnWidths(saved) {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(adjustableColumnNames.flatMap(column => {
    const width = saved[column];
    return Number.isFinite(width) ? [[column, Math.max(columnWidthMinimums[column], width)]] : [];
  }));
}

// Room for the widest row number: tabular 11px digits are 7px wide, plus the
// gutter's 6px padding on each side and its grid line.
export function rowNumberWidth(rowCount) {
  return String(Math.max(0, Math.trunc(Number(rowCount) || 0))).length * 7 + 13;
}

export function columnLayout({ adjustableWidths = {}, availableWidth = 0, fields = editableTrackFields, filenameContentWidth = 0, rowCount = 0 } = {}) {
  const columns = fields.map(field => tagFieldDefinitions[field]?.column).filter(Boolean);
  const widths = { row: Math.max(rowNumberWidth(rowCount), Number.isFinite(adjustableWidths.row)
    ? Math.max(columnWidthMinimums.row, adjustableWidths.row)
    : columnWidthDefaults.row) };
  if (columns.includes("cover_path")) widths.cover_path = columnWidthDefaults.cover_path;
  for (const column of adjustableColumnNames.filter(column => column !== "row" && columns.includes(column))) {
    const requested = adjustableWidths[column];
    widths[column] = Number.isFinite(requested)
      ? Math.max(columnWidthMinimums[column], requested)
      : columnWidthDefaults[column];
  }
  const fixedWidth = Object.values(widths).reduce((total, width) => total + width, 0);
  const fallbackWidth = fixedWidth + columnWidthDefaults.filename;
  const viewportWidth = Number.isFinite(availableWidth) && availableWidth > 0
    ? availableWidth
    : fallbackWidth;
  if (columns.includes("filename")) {
    const contentWidth = Math.min(Number(filenameContentWidth) || 0, columnWidthMaximums.filename);
    widths.filename = Math.max(columnWidthMinimums.filename, viewportWidth - fixedWidth, contentWidth);
  }
  return { widths, tableWidth: Object.values(widths).reduce((total, width) => total + width, 0) };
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

// Returns the scrollLeft that makes a column fully visible between any pinned
// leading and trailing columns. It returns the current scrollLeft when the column
// is already fully visible, and aligns the column's left edge when it is wider
// than the space available.
export function horizontalRevealScrollLeft(columnLeft, columnWidth, viewportLeft, viewportWidth, frozenWidth = 0, trailingWidth = 0) {
  if (![columnLeft, columnWidth, viewportLeft, viewportWidth, frozenWidth, trailingWidth].every(Number.isFinite)) {
    return Number.isFinite(viewportLeft) ? viewportLeft : 0;
  }
  const visibleLeft = viewportLeft + Math.max(0, frozenWidth);
  const visibleRight = viewportLeft + viewportWidth - Math.max(0, trailingWidth);
  const columnRight = columnLeft + columnWidth;
  let next = viewportLeft;
  if (columnLeft < visibleLeft || columnRight - columnLeft > visibleRight - visibleLeft) next = columnLeft - Math.max(0, frozenWidth);
  else if (columnRight > visibleRight) next = columnRight - viewportWidth + Math.max(0, trailingWidth);
  return Math.max(0, next);
}

// Only these columns can be pinned, and only one at a time. Title sticks to the
// grid's left edge and Filename, the last column, to its right edge.
const pinSides = Object.freeze({ title: "left", filename: "right" });
export const pinnableColumns = Object.freeze(Object.keys(pinSides));

// Grid width that must stay free for scrolling columns beside the pinned column.
export const pinnedColumnScrollRoom = 110;

export function sanitizePinnedColumn(value) {
  return pinnableColumns.includes(value) ? value : null;
}

// Pinning the pinned column again unpins it; pinning another column replaces it.
export function togglePinnedColumn(current, field) {
  if (!pinnableColumns.includes(field)) return sanitizePinnedColumn(current);
  return current === field ? null : field;
}

// Where the pinned column sticks, or null when nothing is pinned, the column is
// not in this layout, or it is too wide to leave room for the other columns.
// left is the column's natural offset in the table. widths comes from columnLayout.
export function pinPlacement({ pinned, fields, widths, gridWidth }) {
  if (!pinnableColumns.includes(pinned)) return null;
  const index = fields.indexOf(pinned);
  if (index < 0) return null;
  const width = widths[tagFieldDefinitions[pinned].column];
  if (!Number.isFinite(width) || !Number.isFinite(gridWidth) || width <= 0 || width > gridWidth - pinnedColumnScrollRoom) return null;
  const left = fields.slice(0, index).reduce((total, field) => total + widths[tagFieldDefinitions[field].column], widths.row);
  return { field: pinned, side: pinSides[pinned], left, width };
}

// Whether the pinned column currently sits over columns that scroll beneath it.
// The right-hand test allows one pixel for fractional scroll positions.
export function pinCoversColumns(pin, scrollLeft, viewportWidth) {
  if (!pin || !Number.isFinite(scrollLeft) || !Number.isFinite(viewportWidth)) return false;
  return pin.side === "left" ? scrollLeft > pin.left : scrollLeft + viewportWidth < pin.left + pin.width - 1;
}

// Like horizontalRevealScrollLeft, for a grid with a pinned column. A left pin
// hides the columns after it as they scroll beneath, and columns before it
// scroll away to its left. A right pin hides the columns before it, and the
// pinned column itself is always visible. columnLeft must be the pinned column's
// natural offset (pin.left), because a stuck header reports its stuck offset.
export function pinnedRevealScrollLeft(columnLeft, columnWidth, viewportLeft, viewportWidth, pin) {
  if (!pin) return horizontalRevealScrollLeft(columnLeft, columnWidth, viewportLeft, viewportWidth);
  if (pin.side === "right") {
    if (columnLeft >= pin.left) return Number.isFinite(viewportLeft) ? viewportLeft : 0;
    return horizontalRevealScrollLeft(columnLeft, columnWidth, viewportLeft, viewportWidth, 0, pin.width);
  }
  if (columnLeft < pin.left) return horizontalRevealScrollLeft(columnLeft, columnWidth, viewportLeft, viewportWidth);
  if (columnLeft < pin.left + pin.width) {
    return viewportLeft >= pin.left
      ? viewportLeft
      : horizontalRevealScrollLeft(columnLeft, columnWidth, viewportLeft, viewportWidth);
  }
  return horizontalRevealScrollLeft(columnLeft, columnWidth, viewportLeft, viewportWidth, pin.width);
}

// Maps a menu navigation key to the index that should receive focus, or null
// when the key does not navigate. Arrow keys wrap around.
export function menuFocusIndex(key, currentIndex, itemCount) {
  if (itemCount <= 0) return null;
  if (key === "Home") return 0;
  if (key === "End") return itemCount - 1;
  if (key === "ArrowDown") return currentIndex < 0 ? 0 : (currentIndex + 1) % itemCount;
  if (key === "ArrowUp") return currentIndex < 0 ? itemCount - 1 : (currentIndex - 1 + itemCount) % itemCount;
  return null;
}

// Places a drop-down's menu against its field, in viewport pixels. The menu goes
// below the field, above when only that side fits, and otherwise fills the
// roomier side and scrolls.
export function selectMenuPlacement(field, menu, viewport, { gap = 4, margin = 6 } = {}) {
  const below = viewport.height - field.bottom - gap - margin;
  const above = field.top - gap - margin;
  const opensBelow = menu.height <= below || (menu.height > above && below >= above);
  const height = Math.max(0, Math.min(menu.height, opensBelow ? below : above));
  return {
    left: Math.max(margin, Math.min(field.left, viewport.width - menu.width - margin)),
    top: opensBelow ? field.bottom + gap : field.top - gap - height,
    maxHeight: height,
  };
}

// The option that typed text jumps to, or -1. One letter, or the same letter
// again, moves on to the next option starting with it; more text narrows the
// match from the current option.
export function typeaheadIndex(labels, currentIndex, typed) {
  const text = typed.toLocaleLowerCase();
  const query = [...text].every(letter => letter === text[0]) ? text.slice(0, 1) : text;
  if (!query) return -1;
  const start = Math.max(0, currentIndex + (query.length === 1 ? 1 : 0));
  for (let offset = 0; offset < labels.length; offset += 1) {
    const index = (start + offset) % labels.length;
    if (labels[index].trim().toLocaleLowerCase().startsWith(query)) return index;
  }
  return -1;
}

function normalizedFindText(value, caseSensitive = false) {
  const normalized = String(value ?? "").normalize("NFKC");
  return caseSensitive ? normalized : normalized.toLocaleLowerCase();
}

function findFields(field, searchableFields) {
  return searchableFields.includes(field) ? [field] : searchableFields;
}

const graphemeSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

export function findTrackMatches(tracks, query, { caseSensitive = false, field = "all", searchableFields = searchableTrackFields } = {}, searchIndex = null) {
  const normalizedQuery = normalizedFindText(query, caseSensitive).slice(0, maxFindQueryLength);
  if (!normalizedQuery) return [];
  const fields = findFields(field, searchableFields);
  // The search index caches the folded form of every searchable field, so
  // repeated Find/Replace scans only run the NFKC + case-fold pass once per
  // track. Case-sensitive matches must not reuse folded entries, so they
  // recompute per field instead. Entries are invalidated by the caller when a
  // searchable field mutates.
  const useIndex = searchIndex && !caseSensitive;
  const matches = [];
  for (const track of tracks) {
    const entry = useIndex ? searchIndex.get(track.id) : null;
    let nextEntry = null;
    for (const key of fields) {
      let normalized = entry ? entry[key] : undefined;
      if (normalized === undefined) {
        const value = key === "filename" ? filenameStem(track.filename || "") : track[key];
        normalized = normalizedFindText(value, caseSensitive);
        if (useIndex) {
          if (!nextEntry) {
            nextEntry = entry ? { ...entry } : {};
          }
          nextEntry[key] = normalized;
        }
      }
      if (normalized.includes(normalizedQuery)) matches.push({ trackId: track.id, key });
    }
    if (nextEntry) {
      searchIndex.set(track.id, nextEntry);
    }
  }
  return matches;
}

export function isEmptyFieldValue(value) {
  return String(value ?? "").trim() === "";
}

// Empty-field Find excludes Filename because a track always has a displayed
// stem, even when the name itself needs correction.
export function findEmptyFieldMatches(tracks, { field = "all", searchableFields = searchableTrackFields } = {}) {
  const fields = findFields(field, searchableFields).filter(key => key !== "filename");
  const matches = [];
  for (const track of tracks) {
    for (const key of fields) {
      if (isEmptyFieldValue(track[key])) matches.push({ trackId: track.id, key });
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

// The source ranges of every non-overlapping occurrence of query, matched the way
// Find matches (NFKC, and case-folded unless caseSensitive). Find marks exactly
// these ranges, and Replace replaces exactly these ranges. `limit` stops early
// for callers that only draw the first few.
export function findTextSpans(value, query, { caseSensitive = false, limit = Infinity } = {}) {
  const source = String(value ?? "");
  const normalizedQuery = normalizedFindText(query, caseSensitive).slice(0, maxFindQueryLength);
  if (!normalizedQuery || !source) return [];
  const { normalized, ranges } = normalizedTextRanges(source, caseSensitive);
  const spans = [];
  for (let index = normalized.indexOf(normalizedQuery); index >= 0 && spans.length < limit;) {
    const first = ranges[index];
    const last = ranges[index + normalizedQuery.length - 1];
    if (!first || !last) break;
    const span = { start: first.start, end: last.end };
    const previous = spans.at(-1);
    if (!previous || span.start >= previous.end) spans.push(span);
    index = normalized.indexOf(normalizedQuery, index + normalizedQuery.length);
  }
  return spans;
}

export function replaceLiteralText(value, query, replacement, { caseSensitive = false, maxLength = maxTrackFieldLength } = {}) {
  const source = String(value ?? "");
  if (!normalizedFindText(query, caseSensitive).slice(0, maxFindQueryLength)) return { value: source, replacements: 0 };
  const inserted = String(replacement ?? "").slice(0, maxReplacementLength);
  const spans = findTextSpans(source, query, { caseSensitive });
  const projectedLength = spans.reduce((length, span) => length + inserted.length - (span.end - span.start), source.length);
  if (projectedLength > maxLength) return { value: source, replacements: 0, error: `The replacement would make a tag field too long. Use shorter text. No changes were applied.\nLimit: ${maxLength.toLocaleString("en-US")} UTF-16 code units.` };
  if (!spans.length) return { value: source, replacements: 0 };
  let result = "";
  let cursor = 0;
  for (const span of spans) {
    result += source.slice(cursor, span.start) + inserted;
    cursor = span.end;
  }
  return { value: result + source.slice(cursor), replacements: spans.length };
}

export function findReplaceAction(tracks, matches, query, replacement, { caseSensitive = false, tracksById = null, searchableFields = searchableTrackFields, maxPlanBytes = maxSessionTextBytes } = {}) {
  const trackIndex = tracksById ?? new Map(tracks.map(track => [track.id, track]));
  const pendingByTrackId = new Map();
  const seen = new Set();
  let replacements = 0;
  let plannedBytes = 0;
  for (const match of matches) {
    const identity = `${match.trackId}:${match.key}`;
    if (seen.has(identity) || !searchableFields.includes(match.key)) continue;
    seen.add(identity);
    const track = trackIndex.get(match.trackId);
    if (!track) continue;
    const source = match.key === "filename" ? filenameStem(track.filename || "") : track[match.key];
    const result = replaceLiteralText(source, query, replacement, { caseSensitive, maxLength: fieldLengthLimit(match.key) });
    if (result.error) return { action: { type: "patch", changes: [] }, fieldCount: 0, trackCount: 0, replacementCount: 0, undoBytes: 0, error: result.error };
    const filenameError = match.key === "filename" ? filenameStemError(result.value) : null;
    if (filenameError) {
      return { action: { type: "patch", changes: [] }, fieldCount: 0, trackCount: 0, replacementCount: 0, undoBytes: 0, error: filenameError };
    }
    let nextValue = match.key === "filename" ? `${result.value}.${filenameExtension(track.filename)}` : result.value;
    const normalized = normalizeTrackValues(track, { [match.key]: nextValue });
    if (normalized.error) return { action: { type: "patch", changes: [] }, fieldCount: 0, trackCount: 0, replacementCount: 0, undoBytes: 0, error: normalized.error };
    nextValue = normalized.values[match.key];
    if (nextValue === track[match.key]) continue;
    plannedBytes += nextValue.length * 2;
    if (plannedBytes > maxPlanBytes) return { action: { type: "patch", changes: [] }, fieldCount: 0, trackCount: 0, replacementCount: 0, undoBytes: 0, error: "The replacement is too large. Narrow the search and try again. No changes were applied." };
    const pending = pendingByTrackId.get(track.id) || { track, values: {} };
    pending.values[match.key] = nextValue;
    pendingByTrackId.set(track.id, pending);
    replacements += result.replacements;
  }
  const changes = [];
  let fieldCount = 0;
  for (const { track, values } of pendingByTrackId.values()) {
    const normalized = normalizeTrackValues(track, values);
    if (normalized.error) return { action: { type: "patch", changes: [] }, fieldCount: 0, trackCount: 0, replacementCount: 0, undoBytes: 0, error: manyTrackValuesError(track, normalized.error, pendingByTrackId.size) };
    const change = createTrackChange(track, normalized.values);
    if (!change) continue;
    changes.push(change);
    fieldCount += Object.keys(change.after).filter(key => searchableFields.includes(key)).length;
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

function emptyFillError(field) {
  const { label, kind } = tagFieldDefinitions[field];
  if (kind === "number") return `${label} must be a positive whole number. 0 would leave it empty.`;
  if (kind === "flag") return `Enter Yes to fill ${label}.`;
  return `This text would leave ${label} empty.`;
}

function emptyFillPlan(error) {
  return {
    action: { type: "patch", changes: [] },
    fieldCount: 0,
    trackCount: 0,
    replacementCount: 0,
    undoBytes: 0,
    ...(error ? { error } : {}),
  };
}

// Fills previously matched empty fields. Every target is rechecked against the
// current session so a stale match can never overwrite a value that arrived
// after the scan; the whole visible set is still planned as one patch.
export function fillEmptyAction(tracks, matches, value, { tracksById = null, searchableFields = searchableTrackFields, maxPlanBytes = maxSessionTextBytes } = {}) {
  const inserted = String(value ?? "");
  if (!inserted.trim()) return emptyFillPlan();
  const trackIndex = tracksById ?? new Map(tracks.map(track => [track.id, track]));
  const pendingByTrackId = new Map();
  const seen = new Set();
  let fields = 0;
  let plannedBytes = 0;
  for (const match of matches) {
    const identity = `${match.trackId}:${match.key}`;
    if (seen.has(identity) || match.key === "filename" || !searchableFields.includes(match.key)) continue;
    seen.add(identity);
    const track = trackIndex.get(match.trackId);
    if (!track || !isEmptyFieldValue(track[match.key])) continue;
    const normalized = normalizeFieldValue(match.key, inserted);
    if (!normalized.valid) return emptyFillPlan(normalized.error);
    if (!normalized.value) return emptyFillPlan(emptyFillError(match.key));
    const nextValue = normalized.value;
    if (nextValue.length > fieldLengthLimit(match.key)) {
      return emptyFillPlan(`The fill text is too long. Use shorter text. No changes were applied.\nLimit: ${fieldLengthLimit(match.key).toLocaleString("en-US")} UTF-16 code units.`);
    }
    plannedBytes += nextValue.length * 2;
    if (plannedBytes > maxPlanBytes) {
      return emptyFillPlan("The fill is too large. Choose one field and try again. No changes were applied.");
    }
    const pending = pendingByTrackId.get(track.id) || { track, values: {} };
    pending.values[match.key] = nextValue;
    pendingByTrackId.set(track.id, pending);
    fields += 1;
  }
  const changes = [];
  for (const { track, values } of pendingByTrackId.values()) {
    const normalized = normalizeTrackValues(track, values);
    if (normalized.error) return emptyFillPlan(manyTrackValuesError(track, normalized.error, pendingByTrackId.size));
    const change = createTrackChange(track, normalized.values);
    if (change) changes.push(change);
  }
  return {
    action: { type: "patch", changes },
    fieldCount: fields,
    trackCount: changes.length,
    replacementCount: fields,
    undoBytes: findReplaceUndoBytes({ type: "patch", changes }),
  };
}

export function findReplaceUndoBytes(action) {
  return action?.type === "patch" && Array.isArray(action.changes) && action.changes.length ? historyActionBytes(action) : 0;
}

export function findMatchIndexFromAnchor(matches, anchor, rowsByTrackId, direction, searchableFields = searchableTrackFields) {
  if (!matches.length) return -1;
  const backwards = direction < 0;
  const fallback = backwards ? matches.length - 1 : 0;
  const anchorRow = rowsByTrackId.get(anchor?.trackId);
  const anchorColumn = searchableFields.indexOf(anchor?.key);
  if (anchorRow === undefined || anchorColumn < 0) return fallback;
  const anchorPosition = anchorRow * searchableFields.length + anchorColumn;
  if (backwards) {
    for (let index = matches.length - 1; index >= 0; index--) {
      const match = matches[index];
      const row = rowsByTrackId.get(match.trackId);
      const column = searchableFields.indexOf(match.key);
      if (row !== undefined && column >= 0 && row * searchableFields.length + column < anchorPosition) return index;
    }
    return matches.length - 1;
  }
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    const row = rowsByTrackId.get(match.trackId);
    const column = searchableFields.indexOf(match.key);
    if (row !== undefined && column >= 0 && row * searchableFields.length + column > anchorPosition) return index;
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

function withoutFinalLineBreak(text) {
  // Spreadsheet and text-editor copies end with one line terminator. It marks
  // the end of the copied cell or row, not an extra empty row.
  return text.endsWith("\r\n") ? text.slice(0, -2)
    : text.endsWith("\n") || text.endsWith("\r") ? text.slice(0, -1)
    : text;
}

// Copies quote a cell that holds a tab, a line break, or a leading quote, and
// double its quotes, as spreadsheets do, so the cell survives a paste.
export function clipboardCell(value) {
  const text = String(value ?? "");
  return /[\t\r\n]/.test(text) || text.startsWith('"') ? `"${text.replaceAll('"', '""')}"` : text;
}

export function parseClipboardText(text) {
  return readClipboardCells(text).rows;
}

// The parsed rows, and whether any cell was quoted: only a copy of cells, from
// Vauta or a spreadsheet, quotes a cell.
function readClipboardCells(text) {
  if (typeof text !== "string") throw new Error("The clipboard does not contain text.");
  if (text.length > maxClipboardTextBytes || utf8ByteLength(text) > maxClipboardTextBytes) {
    throw new Error("Clipboard text exceeds 4 MiB. Copy less text and try again.");
  }
  const content = withoutFinalLineBreak(text);
  // Reject delimiter-heavy input before allocating a row/cell array for it.
  let cells = 1;
  for (let index = 0; index < content.length; index++) {
    const character = content[index];
    if (character === "\t" || character === "\n" || character === "\r") {
      if (++cells > maxClipboardCells) throw new Error("Clipboard text exceeds 250,000 cells. Copy fewer cells and try again.");
      if (character === "\r" && content[index + 1] === "\n") index++;
    }
  }
  const atFieldEnd = index => index >= content.length || content[index] === "\t" || content[index] === "\n" || content[index] === "\r";
  // A quoted cell counts only when it needed quoting: it holds a tab, a line
  // break, or a doubled quote. Plain text such as "Heroes" keeps its quotes.
  // Text that only looks quoted is read again as plain text, and this budget
  // keeps that rereading linear in the clipboard's length.
  let quoteBudget = 4 * content.length;
  const quotedCell = start => {
    let value = "";
    let cursor = start + 1;
    let needed = false;
    while (quoteBudget > 0) {
      const quote = content.indexOf('"', cursor);
      if (quote < 0) { quoteBudget -= content.length - cursor; return null; }
      quoteBudget -= quote + 1 - cursor;
      const segment = content.slice(cursor, quote);
      if (/[\t\r\n]/.test(segment)) needed = true;
      if (content[quote + 1] === '"') {
        value += `${segment}"`;
        needed = true;
        cursor = quote + 2;
        continue;
      }
      return atFieldEnd(quote + 1) && needed ? { value: value + segment, end: quote + 1 } : null;
    }
    return null;
  };
  const rows = [[]];
  let anyQuoted = false;
  for (let index = 0; ;) {
    const quoted = content[index] === '"' ? quotedCell(index) : null;
    let end = quoted?.end ?? index;
    if (!quoted) while (!atFieldEnd(end)) end++;
    rows.at(-1).push(quoted ? quoted.value : content.slice(index, end));
    if (quoted) anyQuoted = true;
    if (end >= content.length) return { rows, quoted: anyQuoted };
    const separator = content[end];
    index = end + (separator === "\r" && content[end + 1] === "\n" ? 2 : 1);
    if (separator !== "\t") rows.push([]);
  }
}

// Text pasted only into multi-line cells, such as lyrics copied from a web
// page, is one value: its line breaks belong to the value, not to new rows.
// Tabs still separate cells, and quoted cells copied from a spreadsheet still
// parse into their rows. Vauta copies one row, so its own copy is one row.
export function clipboardMatrix(text, targetKeys) {
  const { rows, quoted } = readClipboardCells(text);
  const multilineOnly = targetKeys.length > 0 && targetKeys.every(key => tagFieldDefinitions[key]?.multiline);
  if (!multilineOnly || text.includes("\t") || quoted || rows.length === 1) return rows;
  return [[withoutFinalLineBreak(text)]];
}

export function serializeSelectedText(tracks, selection, fields, bounds) {
  if (!bounds) return { ok: true, text: "" };
  const fragments = [];
  let bytes = 0;
  const append = value => {
    const text = String(value ?? "");
    const remaining = maxClipboardTextBytes - bytes;
    const addedBytes = utf8ByteLength(text, remaining);
    if (addedBytes > remaining) return false;
    fragments.push(text);
    bytes += addedBytes;
    return true;
  };

  for (let row = bounds.firstRow; row <= bounds.lastRow; row++) {
    if (row > bounds.firstRow && !append("\n")) return { ok: false, error: "Selected text exceeds 4 MiB. Copy fewer cells." };
    for (let column = bounds.firstColumn; column <= bounds.lastColumn; column++) {
      if (column > bounds.firstColumn && !append("\t")) return { ok: false, error: "Selected text exceeds 4 MiB. Copy fewer cells." };
      const track = tracks[row];
      const key = fields[column];
      const selected = track && key && selection.hasCell(track.id, key);
      const value = selected && key !== "coverPath"
        ? (key === "filename" ? filenameStem(track.filename || "") : track[key] || "")
        : "";
      if (!append(clipboardCell(value))) return { ok: false, error: "Selected text exceeds 4 MiB. Copy fewer cells." };
    }
  }
  return { ok: true, text: fragments.join("") };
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
  const error = filenameStemError(base);
  if (error) throw new Error(error);
  return `${base}${suffix}`;
}

function* pasteUpdateEntries(tracks, targets, fields, bounds, matrix) {
  const scalar = matrix.length === 1 && matrix[0].length === 1;
  if (scalar) {
    for (const { row, key } of targets) {
      const track = tracks[row];
      if (!track || key === "coverPath") continue;
      yield { track, key, value: matrix[0][0] };
    }
    return;
  }

  const targetRows = [...new Set(targets.map(({ row }) => row))].sort((left, right) => left - right);
  const pasteRows = matrix.length === 1
    ? targetRows.map(row => ({ row, values: matrix[0] }))
    : matrix.map((values, rowOffset) => ({ row: bounds.firstRow + rowOffset, values }));
  for (const { row, values } of pasteRows) {
    for (let columnOffset = 0; columnOffset < values.length; columnOffset++) {
      const column = bounds.firstColumn + columnOffset;
      const key = fields[column];
      const track = tracks[row];
      if (!track || !key || key === "coverPath") continue;
      yield { track, key, value: values[columnOffset] };
    }
  }
}

export function pasteTrackUpdates(tracks, targets, fields, bounds, matrix) {
  if (!bounds || !matrix.length) return [];
  let updateCount = 0;
  for (const _entry of pasteUpdateEntries(tracks, targets, fields, bounds, matrix)) {
    updateCount += 1;
    if (updateCount > maxClipboardCells) throw new Error("Paste would update more than 250,000 cells. Paste into fewer cells.");
  }
  const updates = [];
  for (const { track, key, value } of pasteUpdateEntries(tracks, targets, fields, bounds, matrix)) {
    updates.push({
      track,
      values: { [key]: key === "filename" ? filenameForTrack(track, value) : value, dirty: true },
    });
  }
  return updates;
}

// The first invalid value in a paste, found before any original cover is
// extracted or any confirmation is shown. updateTracks rejects the same values.
export function pasteValueError(updates) {
  const merged = mergeTrackUpdates(updates);
  for (const { track, values } of merged) {
    const normalized = normalizeTrackValues(track, values);
    if (normalized.error) return manyTrackValuesError(track, normalized.error, merged.length);
  }
  return "";
}

// A single-row copy that includes the Art cell remembers its cover. The cover
// is pasted only while the system clipboard still holds exactly what Vauta
// wrote for that copy: the same change count and the same text.
export function rowCopyMatchesClipboard(rowCopy, changeCount, text) {
  return Boolean(rowCopy) && Number.isInteger(changeCount)
    && rowCopy.changeCount === changeCount && rowCopy.text === text;
}

// Destination tracks that receive a copied cover. The cover travels with its
// Art column of the copied text, so it lands only on a selected Art cell that
// the one-row paste fills from that column. Unselected Art cells stay as they are.
export function rowCopyCoverTracks(tracks, targets, fields, bounds, matrix, coverOffset) {
  if (!bounds || matrix.length !== 1 || coverOffset >= matrix[0].length) return [];
  const artColumn = fields.indexOf("coverPath");
  if (artColumn < 0 || artColumn !== bounds.firstColumn + coverOffset) return [];
  const coverTracks = new Set();
  for (const { row, key } of targets) {
    if (key === "coverPath" && tracks[row]) coverTracks.add(tracks[row]);
  }
  return [...coverTracks];
}

export function currentCoverKey(track) {
  return track.coverKey ?? track.coverPath ?? "";
}

// Undo of a cover change needs each original extracted to a temporary file of
// up to 32 MiB. One Clear or Paste may preserve this many; a larger one runs
// without undo after the user confirms.
export const maxUndoableCoverChanges = 200;

// Tracks whose embedded artwork has not been extracted yet. Only these cost
// disk space to preserve; tracks with no artwork or an extracted original do not.
export function originalCoversToPreserve(tracks) {
  return [...new Set(tracks)].filter(track => currentCoverKey(track) === embeddedArtworkKey && !track.coverPath);
}

// `affected` counts every track whose current artwork the change clears or
// replaces, which is what the confirmation reports. The limit itself applies
// only to originals that still need extracting.
export function planOriginalCoverPreservation(tracks) {
  const originals = originalCoversToPreserve(tracks);
  const affected = [...new Set(tracks)].filter(track => currentCoverKey(track) !== "").length;
  return { originals, affected, requiresConfirmation: originals.length > maxUndoableCoverChanges };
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

export function mergeSortedTracks(existing, incoming, compare) {
  const merged = [];
  let existingIndex = 0;
  let incomingIndex = 0;
  while (existingIndex < existing.length && incomingIndex < incoming.length) {
    if (compare(existing[existingIndex], incoming[incomingIndex]) <= 0) {
      merged.push(existing[existingIndex++]);
    } else {
      merged.push(incoming[incomingIndex++]);
    }
  }
  return merged.concat(existing.slice(existingIndex), incoming.slice(incomingIndex));
}

export function removeTracksForAction(tracks, removed) {
  if (!removed?.length) return [...tracks];
  const removedIds = new Set(removed.map(item => item.track.id));
  return tracks.filter(track => !removedIds.has(track.id));
}

export function restoreTracksForAction(tracks, removed) {
  if (!removed?.length) return [...tracks];
  const ordered = restorableRemovalEntries(tracks, removed).sort((left, right) => left.index - right.index);
  const restored = [];
  let trackIndex = 0;
  let removedIndex = 0;
  const finalLength = tracks.length + ordered.length;
  for (let index = 0; index < finalLength; index++) {
    const item = ordered[removedIndex];
    if (item && item.index <= index) {
      restored.push(structuredClone(item.track));
      removedIndex += 1;
    } else if (trackIndex < tracks.length) {
      restored.push(tracks[trackIndex++]);
    }
  }
  while (removedIndex < ordered.length) restored.push(structuredClone(ordered[removedIndex++].track));
  while (trackIndex < tracks.length) restored.push(tracks[trackIndex++]);
  return restored;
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

  for (const { trackId, key } of selectedCellEntries(selected, fields)) {
    const row = rowsByTrackId.get(trackId);
    const column = fields.indexOf(key);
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

function* selectedCellEntries(selected, fields = supportedEditableTrackFields) {
  if (typeof selected?.cellEntries === "function") {
    yield* selected.cellEntries();
    return;
  }
  for (const cellId of selected || []) {
    const parsed = parsedCellId(cellId);
    if (parsed && fields.includes(parsed.key)) yield parsed;
  }
}

function selectedTrackField(trackId, key, tracksById) {
  if (!supportedEditableTrackFields.includes(key)) return null;
  const track = tracksById.get(trackId);
  return track ? { track, key } : null;
}

function trackFieldValue(track, key) {
  return key === "coverPath" ? currentCoverKey(track) : track[key] || "";
}

export function revertableSelectionCount(selected, tracksById) {
  let count = 0;
  for (const { trackId, key } of selectedCellEntries(selected)) {
    const target = selectedTrackField(trackId, key, tracksById);
    if (target && trackFieldValue(target.track, target.key) !== (target.track.savedValues?.[target.key] || "")) count += 1;
  }
  return count;
}

export function selectionControlState(selected, tracksById, rowsByTrackId, fields, bounds, tracks) {
  if (!bounds || !selected.size) return { clearable: false, revertable: false, removable: false };
  if (isFullRectangleSelection(selected, bounds, fields)) {
    const filenameCol = fields.indexOf("filename");
    const onlyColumn = bounds.firstColumn === bounds.lastColumn ? bounds.firstColumn : -1;
    let clearable = onlyColumn === -1 || onlyColumn !== filenameCol;
    if (onlyColumn !== -1 && fields[onlyColumn] === "coverPath") {
      clearable = false;
      for (let row = bounds.firstRow; row <= bounds.lastRow && !clearable; row++) clearable = Boolean(tracks[row]?.hasArtwork);
    }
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
  for (const { trackId, key } of selectedCellEntries(selected, fields)) {
    if (!clearable && key !== "filename") clearable = key !== "coverPath" || Boolean(tracksById.get(trackId)?.hasArtwork);
    const target = selectedTrackField(trackId, key, tracksById);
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
  for (const { trackId, key } of selectedCellEntries(selected)) {
    const target = selectedTrackField(trackId, key, tracksById);
    if (!target) continue;
    const { track } = target;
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
  return Object.fromEntries(supportedEditableTrackFields.map(key => [
    key,
    key === "coverPath" ? currentCoverKey(track) : track[key] || "",
  ]));
}

export function acknowledgeTrackSave(track, submitted, path, sourceRevision = submitted.sourceRevision, hasArtwork) {
  const refreshArtwork = Boolean(submitted.overwriteSourceRevision) && !submitted.coverChanged && typeof hasArtwork === "boolean";
  const previousCoverKey = currentCoverKey(track);
  track.path = path;
  track.sourceRevision = sourceRevision;
  track.canonicalPath = canonicalPathAfterSiblingRename(submitted.canonicalPath || path, path);
  track.originalFilename = submitted.filename;
  track.savedValues = savedValues(submitted);
  if (refreshArtwork) {
    track.savedValues.coverPath = hasArtwork ? embeddedArtworkKey : "";
    if (previousCoverKey === currentCoverKey(submitted)) {
      track.coverPath = "";
      track.coverKey = track.savedValues.coverPath;
      track.hasArtwork = hasArtwork;
      track.coverPreviewPath = "";
    }
  }
  Object.assign(track, trackPatch(track, { ...Object.fromEntries(supportedEditableTrackFields.map(key => [key, track[key]])), coverKey: currentCoverKey(track) }));
}

export function mergeSaveFailures(previous, submitted, successful, failed) {
  const records = new Map(previous.map(record => [record.trackId, record]));
  for (const success of successful) records.delete(submitted[success.index]?.id);
  for (const failure of failed) {
    const track = submitted[failure.index];
    if (!track) continue;
    const { index: _submissionIndex, ...details } = failure;
    records.set(track.id, { ...details, trackId: track.id, sourceIdentity: trackFileIdentity(track), baselineRevision: track.sourceRevision });
  }
  return [...records.values()];
}

export function authoritativeRetryTargets(tracksById, records, ids = null) {
  const targets = [];
  for (const record of records) {
    if (ids && !ids.has(record.trackId)) continue;
    const track = tracksById.get(record.trackId);
    if (record.kind !== "sourceChanged" || !/^[0-9a-f]{64}$/.test(record.observedSourceRevision || "")) continue;
    if (!track?.dirty || trackFileIdentity(track) !== record.sourceIdentity || track.sourceRevision !== record.baselineRevision) continue;
    targets.push({ track, overwriteSourceRevision: record.observedSourceRevision });
  }
  return targets;
}

export function trackFileIdentity(track) {
  return track.canonicalPath || track.path;
}

export function restorableRemovalEntries(tracks, removed) {
  const identities = new Set(tracks.map(trackFileIdentity).filter(Boolean));
  const ids = new Set(tracks.map(track => track.id));
  return removed.filter(({ track }) => {
    const identity = trackFileIdentity(track);
    if (ids.has(track.id) || (identity && identities.has(identity))) return false;
    ids.add(track.id);
    if (identity) identities.add(identity);
    return true;
  });
}

export function renameRemovalHistory(undo, redo, mappings) {
  for (const action of [...undo, ...redo]) {
    if (action.type === "remove") {
      const updated = applyFilenameRenameMappings(action.removed.map(item => item.track), mappings);
      if (updated.length) invalidateHistoryAction(action);
    }
  }
}

export function canonicalPathAfterSiblingRename(canonicalPath, newPath) {
  const newSeparator = Math.max(newPath.lastIndexOf("/"), newPath.lastIndexOf("\\"));
  const canonicalSeparator = Math.max(canonicalPath.lastIndexOf("/"), canonicalPath.lastIndexOf("\\"));
  if (newSeparator < 0 || canonicalSeparator < 0) return newPath;
  return `${canonicalPath.slice(0, canonicalSeparator + 1)}${newPath.slice(newSeparator + 1)}`;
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
  const changedFields = Object.keys(values).filter(key => supportedEditableTrackFields.includes(key));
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
  const after = Object.fromEntries(supportedEditableTrackFields.filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]]));
  const before = Object.fromEntries(Object.keys(after).map(key => [key, track[key]]));
  if (Object.hasOwn(after, "coverPath")) {
    before.coverKey = currentCoverKey(track);
    after.coverKey = values.coverKey ?? values.coverPath ?? "";
  }
  return Object.keys(after).some(key => before[key] !== after[key]) ? { id: track.id, before, after } : null;
}

export function changedCellCount({ before, after }) {
  const changed = key => before[key] !== after[key] || (key === "coverPath" && before.coverKey !== after.coverKey);
  return supportedEditableTrackFields.filter(key => Object.hasOwn(after, key) && changed(key)).length;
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

export function createFilenameContentWidthCache(measureText) {
  let valid = false;
  let cachedWidth = 0;
  return {
    invalidate() {
      valid = false;
    },
    append(tracks) {
      if (!valid) return;
      for (const track of tracks) cachedWidth = Math.max(cachedWidth, measureText(filenameStem(track.filename || "")) + 24);
    },
    widthOf(tracks) {
      if (valid) return cachedWidth;
      let maximum = 0;
      for (const track of tracks) maximum = Math.max(maximum, measureText(filenameStem(track.filename || "")));
      cachedWidth = tracks.length ? maximum + 24 : 0;
      valid = true;
      return cachedWidth;
    },
  };
}

// One conservative accounting model for admission and the lifetime of history.
// Count shared values repeatedly: this is an estimate, not a JS heap measurement.
export const maxHistoryBytes = 64 * 1024 * 1024;
const historySizes = new WeakMap();
export function historyValueBytes(value) {
  if (typeof value === "string") return 32 + value.length * 2;
  if (value === null || typeof value !== "object") return 16;
  let bytes = 64;
  if (value instanceof Set) {
    for (const item of value) bytes += 32 + historyValueBytes(item);
  } else if (value instanceof Map) {
    for (const [key, item] of value) bytes += 32 + historyValueBytes(key) + historyValueBytes(item);
  } else {
    for (const [key, item] of Object.entries(value)) bytes += key.length * 2 + historyValueBytes(item);
  }
  return bytes;
}
export function invalidateHistoryAction(action) { historySizes.delete(action); }
export function historyActionBytes(action) {
  if (action === null || typeof action !== "object") return historyValueBytes(action);
  if (!historySizes.has(action)) historySizes.set(action, historyValueBytes(action));
  return historySizes.get(action);
}
export function trimHistory(undo, redo, maxBytes = maxHistoryBytes, maxActions = 50) {
  let bytes = 0;
  for (const action of undo) bytes += historyActionBytes(action);
  for (const action of redo) bytes += historyActionBytes(action);
  const expired = [];
  while (undo.length + redo.length > maxActions || bytes > maxBytes) {
    // Keep the nearest available Undo/Redo steps; never retain a gap in a stack.
    const action = undo.length ? undo.shift() : redo.shift();
    expired.push(action);
    bytes -= historyActionBytes(action);
  }
  return expired;
}
export function trimUndoHistory(actions, maxBytes = maxHistoryBytes, maxActions = 50) {
  return trimHistory(actions, [], maxBytes, maxActions);
}

// A text area reads CRLF and CR line breaks back as LF. When that is the only
// difference, the edit keeps the stored value, so opening and leaving a
// Comment saved with CRLF line breaks does not mark its track as changed.
export function editedText(original, edited) {
  const stored = String(original ?? "");
  return edited === stored.replace(/\r\n?/g, "\n") ? stored : edited;
}

// WebKit may deliver the composition-confirming keydown after compositionend,
// so check both the composing flag and the legacy IME key code.
export function isImeKey(event) {
  return event.isComposing || event.keyCode === 229;
}

// Native macOS menu accelerators own unshifted zoom shortcuts. AppKit may pass
// shifted '+' to the WebView, so only that alias uses the frontend on macOS.
export function zoomShortcutAction(event, isMac, nativeShortcuts = true) {
  if (event.defaultPrevented || isImeKey(event) || event.altKey) return null;
  if (isMac) {
    if (!event.metaKey || event.ctrlKey) return null;
    if (nativeShortcuts) return event.key === "+" ? "in" : null;
  } else if (!event.ctrlKey || event.metaKey) return null;
  return event.key === "-" ? "out" : event.key === "=" || event.key === "+" ? "in" : event.key === "0" ? "reset" : null;
}

export function isSupportedZoomPercent(percent) {
  return Number.isInteger(percent) && percent >= 80 && percent <= 150 && percent % 10 === 0;
}

export function newerZoomSnapshot(current, incoming) {
  if (!incoming || !isSupportedZoomPercent(incoming.percent) || !Number.isSafeInteger(incoming.revision) || incoming.revision < 0
    || current && incoming.revision <= current.revision) return current;
  return incoming;
}

export function artworkDropScale(platform, devicePixelRatio, zoomPercent) {
  // WebView2's DPR already includes page zoom. GTK positions are view points.
  return platform.startsWith("Win") ? devicePixelRatio || 1 : zoomPercent / 100;
}

// Keep file-drop classification shared between the advisory preview and release.
export function artworkImagePath(path) {
  return typeof path === "string" && /\.(bmp|png|jpe?g|webp)$/i.test(path);
}
