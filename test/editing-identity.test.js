import assert from "node:assert/strict";
import test from "node:test";
import { countText, trackTarget } from "../track-state.js";
import { mainSource, plain, runMainSlices } from "./helpers/main-slices.js";

function track(id) { return { id, title: `Title ${id}`, filename: `${id}.mp3` }; }

function rowIndexes(tracks) { return new Map(tracks.map((item, row) => [item.id, row])); }

function editingHarness(tracks, editing) {
  const context = { state: { tracks, rowsByTrackId: rowIndexes(tracks), editing }, trackTarget };
  runMainSlices(context,
    ["function targetForTrackId(", "function selectedCells()"],
    ["function editingTarget()", "function record("]);
  return context;
}

test("in-flight edits resolve their target by persistent track ID", () => {
  const tracks = [track(1), track(2), track(3)];
  const context = editingHarness(tracks, { trackId: 2, key: "title" });
  assert.deepEqual(plain(context.editingTarget()), { row: 1, key: "title" });

  // Sorting moves the track to another row. The edit follows it.
  tracks.reverse();
  context.state.rowsByTrackId = rowIndexes(tracks);
  assert.deepEqual(plain(context.editingTarget()), { row: 1, key: "title" });
  tracks.unshift(track(9));
  context.state.rowsByTrackId = rowIndexes(tracks);
  assert.deepEqual(plain(context.editingTarget()), { row: 2, key: "title" });

  // Removing the track leaves no target to write to.
  tracks.splice(2, 1);
  context.state.rowsByTrackId = rowIndexes(tracks);
  assert.equal(context.editingTarget(), null);
  context.state.editing = null;
  assert.equal(context.editingTarget(), null);
});

test("starting an edit records the track ID, not the row", () => {
  const tracks = [track(5), track(6)];
  const input = { value: "", listeners: {}, focus() {}, select() {}, addEventListener(type, callback) { this.listeners[type] = callback; } };
  const cell = { replaceChildren() {}, classList: { toggle() {} } };
  const context = {
    savingChanges: false, revertingSelection: false, activeCell: null, selectionAnchor: null,
    state: { tracks, editing: null, selected: { clear() {}, addCell() {} } },
    clearSelectionClasses() {}, invalidateSelectionBounds() {}, revealRow() {}, revealColumn() {}, render() {}, editable: ["title"],
    cellAt: () => cell, setCellSelected() {}, displayValue: (item, key) => item[key], tagFieldDefinitions: {},
    document: { createElement: () => input }, stopEditing() { throw new Error("must not stop"); },
    isImeKey: () => false, pickCover() { throw new Error("must not pick a cover"); },
  };
  runMainSlices(context, ["function editCell(", "function pickCover("]);
  context.editCell(1, "title");
  assert.deepEqual(plain(context.state.editing), { trackId: 6, key: "title" });
  assert.equal(input.value, "Title 6");
  assert.equal(Object.hasOwn(context.state.editing, "row"), false);
});

function multilineHarness(tracks) {
  const created = [];
  const committed = [];
  let message = "";
  const context = {
    savingChanges: false, revertingSelection: false, activeCell: null, selectionAnchor: null,
    state: { tracks, editing: null, selected: { clear() {}, addCell() {} } },
    clearSelectionClasses() {}, invalidateSelectionBounds() {}, revealRow() {}, revealColumn() {}, render() {}, editable: ["title", "comment"],
    cellAt: () => ({ replaceChildren() {}, classList: { toggle() {} } }), setCellSelected() {}, displayValue: (item, key) => item[key],
    document: {
      createElement(tag) {
        const element = { tag, value: "", rows: 0, attributes: {}, listeners: {}, focus() {}, select() {},
          setAttribute(name, value) { this.attributes[name] = value; },
          toggleAttribute(name, on) { if (on) this.attributes[name] = ""; else delete this.attributes[name]; },
          addEventListener(type, callback) { this.listeners[type] = callback; } };
        created.push(element);
        return element;
      },
    },
    stopEditing() {}, status: value => { message = value; }, commitEdit: value => { committed.push(value); return true; },
    tagFieldDefinitions: { title: { label: "Title" }, comment: { label: "Comment", multiline: 8 } },
    isImeKey: () => false, pickCover() { throw new Error("must not pick a cover"); },
  };
  runMainSlices(context, ["function editCell(", "function pickCover("]);
  return { context, created, committed, message: () => message };
}

test("a multi-line value in a single-line field opens no editor, so its lines are not joined", () => {
  const tracks = [track(1)];
  tracks[0].title = "Line one\nLine two";
  const { context, created, message } = multilineHarness(tracks);
  context.editCell(0, "title");
  assert.equal(context.state.editing, null);
  assert.equal(created.length, 0);
  assert.equal(message(), "This Title has line breaks, which Vauta cannot edit yet. Paste, Clear, and Replace still work.");
  // Typing replaces the whole value, so it may start an editor.
  context.editCell(0, "title", false, { replacing: true });
  assert.deepEqual(plain(context.state.editing), { trackId: 1, key: "title" });
  assert.equal(created.at(-1).tag, "input");
});

test("a blank Comment opens at the cell's height", () => {
  const tracks = [track(1)];
  tracks[0].comment = "";
  const { context, created } = multilineHarness(tracks);
  context.editCell(0, "comment");
  assert.equal(created.at(-1).tag, "textarea");
  assert.equal(created.at(-1).rows, 1);
  assert.equal("data-expanded" in created.at(-1).attributes, false);
});

test("Comment edits in a text area where Shift+Enter adds a line and Enter saves", () => {
  const tracks = [track(1)];
  tracks[0].comment = "Line one\nLine two";
  const { context, created, committed } = multilineHarness(tracks);
  context.editCell(0, "comment");
  const editor = created.at(-1);
  assert.equal(editor.tag, "textarea");
  assert.equal(editor.value, "Line one\nLine two", "line breaks reach the editor intact");
  assert.equal(editor.rows, 2, "the editor is as tall as the comment's lines");
  assert.equal("data-expanded" in editor.attributes, true);
  assert.equal(editor.attributes["aria-label"], "Comment. Shift+Enter adds a line.");
  const press = init => {
    const event = { key: "Enter", shiftKey: false, prevented: false, stopped: false, ...init,
      preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
    editor.listeners.keydown(event);
    return event;
  };
  const newline = press({ shiftKey: true });
  assert.equal(newline.prevented, false, "the text area inserts the line break itself");
  assert.equal(newline.stopped, true, "the grid does not see the key");
  assert.deepEqual(committed, []);
  editor.value = "One\nTwo\nThree\nFour";
  editor.listeners.input();
  assert.equal(editor.rows, 4, "the editor grows with its lines");
  editor.value = "One line";
  editor.listeners.input();
  assert.equal(editor.rows, 1, "a one-line comment edits at the cell's height");
  assert.equal("data-expanded" in editor.attributes, false);
  editor.value = "One\nTwo\nThree\nFour";
  const save = press({});
  assert.equal(save.prevented, true);
  assert.deepEqual(committed, ["One\nTwo\nThree\nFour"]);
});

test("choosing cover art resolves its targets by track ID after the native dialog closes", async () => {
  const tracks = [track(1), track(2), track(3)];
  const installed = [];
  let finishDialog;
  const context = {
    savingChanges: false, revertingSelection: false,
    state: { tracks, tracksById: new Map(tracks.map(item => [item.id, item])) },
    selectedCells: () => [{ trackId: 3, key: "coverPath" }, { trackId: 2, key: "title" }, { trackId: 1, key: "coverPath" }],
    invoke: command => {
      assert.equal(command, "select_cover_art");
      return new Promise(resolve => { finishDialog = resolve; });
    },
    installCoverImage: async (path, coverTracks, options) => { installed.push([path, coverTracks.map(item => item.id), plain(options)]); },
    statusError: () => { throw new Error("no failure expected"); },
  };
  runMainSlices(context, ["async function pickCoverImpl(", "function appendTracks("]);
  const picking = context.pickCoverImpl(0);
  // The selection and the list change while the dialog is open.
  context.selectedCells = () => [{ trackId: 2, key: "coverPath" }];
  tracks.reverse();
  context.state.tracksById.delete(3);
  finishDialog("/tmp/new.png");
  await picking;
  assert.deepEqual(plain(installed), [["/tmp/new.png", [1], { reportProgress: false, successStatus: "" }]]);
});

test("choosing cover art for several tracks reports progress and a summary", async () => {
  const tracks = [track(1), track(2)];
  const installed = [];
  const context = { countText,
    savingChanges: false, revertingSelection: false,
    state: { tracks, tracksById: new Map(tracks.map(item => [item.id, item])) },
    selectedCells: () => [{ trackId: 2, key: "coverPath" }],
    invoke: async command => { assert.equal(command, "select_cover_art"); return "/tmp/new.png"; },
    installCoverImage: async (path, coverTracks, options) => { installed.push([coverTracks.map(item => item.id), plain(options)]); },
    statusError() {},
  };
  runMainSlices(context, ["async function pickCoverImpl(", "function appendTracks("]);
  await context.pickCoverImpl(0);
  assert.deepEqual(plain(installed), [[[1, 2], { reportProgress: true, successStatus: "Changed cover art on 2 tracks." }]]);

  installed.length = 0;
  context.invoke = async () => null;
  await context.pickCoverImpl(0);
  assert.deepEqual(plain(installed), [], "cancelling the dialog installs nothing");
});

test("no editing code reads a row from the editing state", () => {
  assert.doesNotMatch(mainSource, /state\.editing\.row/);
});
