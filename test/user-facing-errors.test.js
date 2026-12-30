import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { errorDetails, errorPresentation, filenameForTrack, filenameStemError, findReplaceAction, normalizeFieldValue, readablePath, recoveryWorkflowLabel, removalWarning, shortcutLabel, zoomMenuUnavailableMessage } from "../track-state.js";
import * as state from "../track-state.js";

test("error summaries keep the full native diagnostic without exposing Error coercion", () => {
  const native = "Could not read FLAC metadata: a metadata block is incomplete.";
  assert.deepEqual(errorPresentation(new Error(native)), { message: "Could not read FLAC metadata.", detail: native });
  const failure = new Error("Permission denied (os error 13)");
  assert.deepEqual(errorPresentation(failure, "Could not save this file."), { message: "Could not save this file.", detail: failure.message });
  assert.deepEqual(errorPresentation({}, "Could not save this file."), { message: "Could not save this file.", detail: "" });
  assert.equal(errorDetails("Error: Could not open the folder"), "Could not open the folder");
  assert.equal(errorDetails("x".repeat(20_000)).length, 16_384);
  assert.equal(errorDetails(String.raw`Error: Could not read \\?\C:\Music\a.mp3 or \\?\UNC\nas\music\b.mp3`), String.raw`Could not read C:\Music\a.mp3 or \\nas\music\b.mp3`);
  assert.equal(readablePath("/home/me/Music/a.mp3"), "/home/me/Music/a.mp3");
});

test("recovery summaries preserve uncertainty and concrete native guidance", () => {
  const raw = "Could not replace original; rollback was incomplete: backup missing";
  const presentation = errorPresentation(raw);
  assert.equal(presentation.message, "Some files could not be restored. Retry recovery in the main Vauta window.");
  assert.equal(presentation.detail, raw);
  const changed = "The file changed outside Vauta. Remove and reopen it to use its disk values, or choose Save Vauta values.";
  assert.equal(errorPresentation(changed).message, changed);
  assert.equal(recoveryWorkflowLabel("filenameRename"), "Filename rename");
  assert.equal(recoveryWorkflowLabel("save"), "Save");
  assert.equal(recoveryWorkflowLabel("startup"), "Startup");
});

test("a file that moved outside Vauta says how to recover and keeps the native diagnostic", () => {
  const native = "Could not find imported file: No such file or directory (os error 2)";
  assert.deepEqual(errorPresentation(native, "This file could not be saved."), {
    message: "This file was moved, renamed, or deleted outside Vauta. Put it back where it was, then try again.",
    detail: native,
  });
});

test("filename errors distinguish missing and whitespace or period-only names before mutation", () => {
  const track = { id: 1, filename: "A.mp3" };
  for (const [input, expected] of [["", "Filename cannot be empty."], ["   ", "Filename cannot contain only spaces or periods."], ["...", "Filename cannot contain only spaces or periods."]]) {
    assert.equal(filenameStemError(input), expected);
    assert.throws(() => filenameForTrack(track, input), { message: expected });
    const plan = findReplaceAction([track], [{trackId: 1, key: "filename"}], "A", input);
    assert.equal(plan.error, expected);
    assert.deepEqual(plan.action.changes, []);
    assert.equal(track.filename, "A.mp3");
  }
  assert.equal(filenameForTrack(track, "New.MP3"), "New.mp3");
});

test("track-number errors describe overflow separately from invalid numbers and retain zero clearing", () => {
  assert.equal(normalizeFieldValue("trackNumber", "0").value, "");
  assert.equal(normalizeFieldValue("trackNumber", "4294967295").value, "4294967295");
  assert.equal(normalizeFieldValue("trackNumber", "4294967296").error, "Track # must be 4,294,967,295 or less.");
  assert.equal(normalizeFieldValue("trackNumber", "x").error, "Track # must be blank or a positive whole number. Entering 0 clears it.");
});

test("shortcuts use macOS symbols and explicit Ctrl and Shift on other platforms", () => {
  assert.equal(shortcutLabel("F", "MacIntel", {shift: true}), "⇧⌘F");
  for (const platform of ["Win32", "Linux x86_64"]) {
    assert.equal(shortcutLabel("F", platform, {shift: true}), "Ctrl+Shift+F");
    assert.match(zoomMenuUnavailableMessage(platform), /Ctrl\+-.*Ctrl\+=.*Ctrl\+0/);
  }
  assert.match(zoomMenuUnavailableMessage("MacIntel"), /⌘−.*⌘=.*⌘0/);
  assert.doesNotMatch(zoomMenuUnavailableMessage("MacIntel"), /Settings/);
});

test("removal warnings describe the selection even when only one of several rows is dirty", () => {
  assert.equal(removalWarning(1, 1), "1 selected track has unsaved changes. Removing this track will discard those changes.");
  assert.equal(removalWarning(1, 3), "1 selected track has unsaved changes. Removing the selected tracks will discard those changes.");
  assert.equal(removalWarning(2, 3), "2 selected tracks have unsaved changes. Removing the selected tracks will discard those changes.");
});


test("native validation, import, and recovery guidance survives error presentation", () => {
  const messages = [
    "Another selected file generates the same filename",
    "For M4A files, Track # must be blank or between 1 and 65,535.",
    "Already open in Vauta.", "Already included in this import.",
    "Symbolic link skipped. Open the file directly to import its target.",
    "Unknown field '{Year}'. Use Artist, Title, Album, AlbumArtist, Genre, or TrackNumber",
    "Add files or folders before reviewing filenames",
    "Review at most 50,000 files at once.", "Add at most 50,000 files or folders at once.",
    "Another file operation is already in progress",
    "Resolve the interrupted file operation before using Vauta.",
    "Changing a file extension is not supported",
    "Wait for renaming to finish before closing this window.",
    "Track # must be 4,294,967,295 or less.",
    "The filename contains a forbidden character: /",
  ];
  for (const raw of messages) {
    const { message, detail } = errorPresentation(raw, "Operation failed.");
    assert.equal(message.replace(/\.$/, ""), raw.replace(/\.$/, ""));
    assert.equal(detail, raw);
  }
});

test("JavaScript engine failures use an actionable fallback and retain their diagnostic", () => {
  for (const error of [new TypeError("Cannot read properties of undefined (reading 'path')"),
    new ReferenceError("path is not defined"), new SyntaxError("Unexpected token '<'"),
    "TypeError: Cannot read properties of undefined", "Cannot read properties of undefined (reading 'path')"]) {
    const presentation = errorPresentation(error, "Could not save this file.");
    assert.equal(presentation.message, "Could not save this file.");
    assert.equal(presentation.detail, errorDetails(error));
  }
});


test("zoom persistence warnings retain the successful change and isolate the diagnostic", () => {
  const warning = "Zoom changed, but Vauta could not save the setting: Could not write zoom preference: permission denied";
  assert.deepEqual(errorPresentation(warning, "Could not change zoom."), {
    message: "Zoom changed, but Vauta could not save the setting.", detail: warning,
  });
});


test("long user-facing headlines keep their cause and truncate at word boundaries", () => {
  const detail = ("The file could not be saved because its metadata changed. " + "Review the file before saving again. ".repeat(12)).trimEnd();
  const result = errorPresentation(detail, "Could not save this file.");
  assert(result.message.length <= 240);
  assert(result.message.startsWith("The file could not be saved because its metadata changed."));
  assert(result.message.endsWith("…"));
  assert(detail.startsWith(result.message.slice(0, -1)));
  assert.equal(detail[result.message.length - 1], " ", "Truncate between whole words");
  assert.equal(result.detail, detail);
  const unicode = errorPresentation("😀".repeat(200));
  assert.doesNotMatch(unicode.message.slice(0, -1), /[\uD800-\uDBFF]$/);
});

test("numeric diagnostic lines stay available without lengthening the headline", () => {
  const detail = "A tag field is too long. This change was not applied.\nLimit: 65,536 UTF-16 code units.";
  assert.deepEqual(errorPresentation(detail), {
    message: "A tag field is too long. This change was not applied.", detail,
  });
});


test("presented zoom errors reach accessible details without a second normalization", () => {
  const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
  let normalizations = 0;
  const classes = new Set(["hidden"]);
  const context = {
    errorDetails, errorPresentation: (...args) => { normalizations++; return errorPresentation(...args); },
    statusEl: { textContent: "", title: "", dataset: {} }, importIssueReport: null, statusErrorReport: null,
    importDetailsButton: { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf("const status = (text, tone = \"\")"), source.indexOf("function appendErrorDetail("))
    + "\nthis.setNormalStatus = status;", context);
  context.presentStatusError("Could not change zoom.", "native dependency rejected the change");
  assert.equal(normalizations, 0);
  assert.equal(context.statusEl.textContent, "Could not change zoom.");
  assert.equal(context.statusErrorReport.detail, "native dependency rejected the change");
  assert.equal(classes.has("hidden"), false, "The diagnostic is reachable through Show details");
  context.setNormalStatus("Ready.");
  assert.equal(context.statusEl.title, "Ready.");
  assert.equal(context.statusErrorReport, null);
  assert.equal(classes.has("hidden"), true);
  context.statusError("Could not save this file.", "Permission denied (os error 13)");
  assert.equal(normalizations, 1);
  assert.equal(context.statusErrorReport.detail, "Permission denied (os error 13)");
});


test("clearing only filename cells reports that they cannot be cleared without changing the track", async () => {
  const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
  const track = { id: 1, filename: "Song.mp3" };
  let message;
  const context = { targetForTrackId: () => track, status: text => { message = text; } };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf("async function clearCellsImpl("), source.indexOf("function toggleCell(")), context);
  await context.clearCellsImpl([{ trackId: 1, key: "filename" }]);
  assert.equal(message, "Filename cells cannot be cleared.");
  assert.equal(track.filename, "Song.mp3");
});

function track(values = {}) {
  const track = { id: 1, path: "/music/A.mp3", canonicalPath: "/music/A.mp3", filename: "A.mp3", title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = state.savedValues(track);
  return track;
}

test("empty typed or pasted filename is rejected before creating edits", () => {
  const item = track();
  for (const text of ["", "   ", ".mp3", " .MP3", ".", "...", " ... ", ". ."]) {
    const expected = ["", ".mp3"].includes(text) ? "Filename cannot be empty." : "Filename cannot contain only spaces or periods.";
    assert.throws(() => state.filenameForTrack(item, text), { message: expected });
    assert.throws(() => state.pasteTrackUpdates([item], [{row: 0, key: "filename"}], ["filename"], {firstRow: 0, firstColumn: 0}, [[text]]), { message: expected });
  }
  assert.equal(item.filename, "A.mp3");
  const replacement = state.findReplaceAction([item], [{trackId: item.id, key: "filename"}], "A", "");
  assert.equal(replacement.error, "Filename cannot be empty.");
  assert.equal(replacement.action.changes.length, 0);
});
