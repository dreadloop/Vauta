import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { countText, createDirtyCounter } from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const syncSource = source.slice(source.indexOf("let desiredDocumentEdited"), source.indexOf("const undoAction"));

function harness() {
  const requests = [];
  const errors = [];
  const context = vm.createContext({
    console: { error: (...args) => errors.push(args) },
    invoke: (command, args) => new Promise((resolve, reject) => {
      requests.push({ command, edited: args.edited, resolve, reject });
    }),
  });
  vm.runInContext(syncSource, context);
  return { sync: edited => context.syncDocumentEdited(edited), requests, errors };
}

test("native indicator initializes clean, deduplicates, and coalesces in-flight changes", async () => {
  const { sync, requests } = harness();
  const initial = sync(false);
  assert.equal(requests[0].command, "set_document_edited");
  assert.equal(requests[0].edited, false);
  requests[0].resolve();
  await initial;
  await sync(false);
  assert.equal(requests.length, 1);

  const editing = sync(true);
  await sync(false);
  await sync(true);
  await sync(false);
  assert.equal(requests.length, 2, "only one update may be in flight");
  requests[1].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  assert.equal(requests[2].edited, false, "the latest clean state follows the older dirty update");
  requests[2].resolve();
  await editing;
  await sync(false);
  assert.equal(requests.length, 3);
});

test("failed updates remain retryable without an automatic retry loop", async () => {
  const { sync, requests, errors } = harness();
  const failed = sync(true);
  requests[0].reject(new Error("Native failure"));
  await failed;
  assert.equal(errors.length, 1);
  assert.equal(requests.length, 1);
  const retry = sync(true);
  assert.equal(requests.length, 2);
  requests[1].resolve();
  await retry;
  await sync(true);
  assert.equal(requests.length, 2);
});

test("a newer state is synchronized even when the in-flight update fails", async () => {
  const { sync, requests } = harness();
  const pending = sync(true);
  await sync(false);
  requests[0].reject(new Error("Native failure"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].edited, false);
  requests[1].resolve();
  await pending;
});

test("Windows and Linux mark unsaved changes in the title and hold off the end of the session", async () => {
  const native = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const command = sourceSection(native, "fn set_document_edited(", "fn set_window_theme(");
  assert.match(command, /let title = if edited \{ "\\u\{25cf\} Vauta" \} else \{ "Vauta" \};[\s\S]*\.set_title\(title\)/);
  assert.match(command, /set_wayland_title\(&window, title\)/);
  assert.match(command, /quit_windows::set_edited\(&window, edited\)/);
  assert.match(command, /quit_linux::set_edited\(&window, edited\)/);
});

test("the indicator and the Save controls read the same cached dirty count", () => {
  const syncs = [];
  const classes = new Set();
  const element = () => ({ disabled: null, textContent: "", classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) }, setAttribute() {}, querySelectorAll: () => [] });
  const tracks = [{ dirty: true }, { dirty: false }, { dirty: true }];
  const dirtyCounter = createDirtyCounter();
  const dirtyCount = element();
  const context = { countText,
    artworkDropPreview: { refresh() {} }, state: { tracks }, saveWaiting: false, savingChanges: false, revertingSelection: false,
    filenameRenameInProgress: false, startupRecoveryBlocked: false,
    saveButton: element(), saveErrorModal: element(), cleanList: element(), openDirectory: element(), openMusicEmpty: element(),
    pickFilesEmpty: element(), pickFoldersEmpty: element(), saveLabel: element(), dirtyCount, trackCount: element(),
    updateHistoryControls() {}, updateSelectionControls() {}, find: { updateControls() {} }, dirtyCounter,
    syncDocumentEdited: edited => syncs.push(edited),
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "function updateControls()", "function createSpacerRow()"), context);

  context.updateControls();
  assert.deepEqual(syncs, [true]);
  assert.equal(dirtyCount.textContent, "2 unsaved tracks");
  assert.equal(context.saveButton.disabled, false);

  tracks.forEach(track => { track.dirty = false; });
  context.updateControls();
  assert.deepEqual(syncs, [true, true], "the cached count is reused until the counter is bumped");
  dirtyCounter.bump();
  context.updateControls();
  assert.deepEqual(syncs, [true, true, false]);
  assert.equal(dirtyCount.textContent, "0 unsaved tracks");

  tracks[0].dirty = true;
  dirtyCounter.bump();
  context.updateControls();
  assert.deepEqual(syncs, [true, true, false, true]);
  assert.equal(dirtyCount.textContent, "1 unsaved track");
});
