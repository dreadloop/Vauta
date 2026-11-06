import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const styles = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const root = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const backend = await readFile(new URL("../src-tauri/src/import.rs", import.meta.url), "utf8");
const cargo = await readFile(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8");

test("macOS Open uses one native picker for supported audio files and folders", () => {
  assert.match(source, /const isMacOS = navigator\.platform\.startsWith\("Mac"\)/);
  assert.match(source, /if \(isMacOS\) return selectImportPaths\("select_music_paths"/);
  assert.match(source, /if \(key === "o"\) \{ event\.preventDefault\(\); void openMusic\(\); \}/);

  assert.match(backend, /fn select_music_paths_on_macos\(\)[\s\S]+?setCanChooseFiles\(true\)[\s\S]+?setCanChooseDirectories\(true\)[\s\S]+?setAllowsMultipleSelection\(true\)/);
  assert.doesNotMatch(root, /setAllowedFileTypes|setAllowedContentTypes/);
  assert.doesNotMatch(backend, /setAllowedFileTypes|setAllowedContentTypes/);
  assert.match(backend, /fn select_music_paths\(\) -> Result<Option<Vec<String>>, String>/);
  assert.match(cargo, /features = \[[^\]]*"NSOpenPanel"/);
});

test("other platforms keep a simplified chooser and direct empty-state actions", () => {
  const modal = html.match(/<div id="open-modal"[\s\S]+?<\/div><\/div>/)?.[0] || "";

  assert.match(modal, /aria-label="Open music"/);
  assert.match(modal, /id="pick-files">Open files…<\/button>/);
  assert.match(modal, /id="pick-folders">Open folders…<\/button>/);
  assert.doesNotMatch(modal, /<h2|<p|class="primary"|MP3 file/);

  assert.match(html, /id="other-platform-empty-actions" class="empty-actions hidden"[\s\S]+?id="pick-files-empty"[\s\S]+?id="pick-folders-empty"/);
  assert.match(source, /openModal[\s\S]+?if \(isMacOS\)[\s\S]+?showModal\(openModal\)/);
  assert.match(source, /pickFilesEmpty\.onclick = selectFiles/);
  assert.match(source, /pickFoldersEmpty\.onclick = selectFolders/);
  assert.match(source, /selectImportPaths\("select_audio_files"/);
  assert.match(backend, /fn select_audio_files\(\)[\s\S]+?\["mp3", "m4a", "flac"\]/);
});

test("empty state uses Vauta's identity, a clear instruction, and direct local pickers", () => {
  const emptyState = html.match(/<section id="drop-zone"[\s\S]+?<\/section>/)?.[0] || "";

  assert.match(emptyState, /class="empty-mark"><svg viewBox="0 0 100 100" aria-hidden="true">/);
  assert.match(emptyState, /<h1>Drop audio files or folders here<\/h1>/);
  // The supported formats are the only supporting copy on the empty screen.
  assert.deepEqual([...emptyState.matchAll(/<p\b[^>]*>([^<]*)<\/p>/g)].map(match => match[1]), ["Vauta supports MP3, M4A, and FLAC files."]);
  assert.doesNotMatch(emptyState, /empty-privacy|local workspace|Nothing is uploaded/);
  assert.match(emptyState, /id="open-music-empty" class="primary empty-picker-button"/);
  assert.match(emptyState, /id="pick-files-empty" class="empty-picker-button">Open files…</);
  assert.match(emptyState, /id="pick-folders-empty" class="empty-picker-button">Open folders…</);
  assert.doesNotMatch(emptyState, /id="pick-(?:files|folders)-empty" class="primary/);
  assert.match(styles, /\.empty-picker-button \{[^}]*min-width:\s*116px;[^}]*padding:\s*7px 16px;[^}]*font-weight:\s*600;/);
  assert.match(styles, /#other-platform-empty-actions \.empty-picker-button \{[^}]*border-color:\s*var\(--accent\);/);
  assert.match(styles, /\.drop-active \.empty-state \{[^}]*border-color:\s*var\(--accent\);/);
  assert.match(source, /document\.body\.classList\.toggle\("drop-active", \(type === "enter" \|\| type === "over"\) && !blocked\)/);
});

test("native picker requests are guarded against overlapping dialogs", () => {
  assert.match(source, /let nativePickerOpen = false/);
  assert.match(source, /if \(startupRecoveryBlocked \|\| nativePickerOpen\) return/);
  assert.match(source, /finally \{\s+nativePickerOpen = false/);
});

function functionSource(start, end) { return sourceSection(source, start, end); }
function section(start, end, text = source) { const offset = text.indexOf(start); assert(offset >= 0); return text.slice(offset, text.indexOf(end, offset)); }

function openHarness() {
  const calls = [];
  let failures = 1;
  const context = { state: { loadingJobs: new Map() }, startupRecoveryBlocked: false, filenameRenameInProgress: false, editorStartupActivated: false,
    MAX_SESSION_TRACKS: 50000, maxDeferredOpenPathBytes: state.maxDeferredOpenPathBytes, crypto: { randomUUID: () => String(calls.length) }, emptyImportIssueCounts: () => ({}),
    trackLoadProgressListenerReady: Promise.resolve(), listenWithRetry: () => Promise.resolve(),
    statusEl: { textContent: "" },
    status(message) { context.statusEl.textContent = message; },
    statusError(message) { context.statusEl.textContent = message; }, console,
    async invoke(command, args) {
      if (command === "take_pending_open_paths") return ["/isolated/a.mp3"];
      calls.push([...args.paths]);
      if (failures-- > 0) throw new Error("Import queue full");
      return false; // admitted to the native queue, not started immediately
    },
  };
  vm.createContext(context);
  vm.runInContext(section("async function addPaths(", "const pendingLoadProgress") + section("const deferredOpenPaths =", "function startupRecoveryDetails(")
    + ';this.activate=activateEditorStartup;this.drain=drainDeferredOpenPaths;this.queued=deferredOpenPaths;this.enqueue=enqueueDeferredOpenPaths', context);
  return { context, calls };
}

test("OS-open events during recovery drain once even after editor startup", async () => {
  let listener;
  const imports = [];
  const context = {
    startupRecoveryBlocked: true, editorStartupActivated: true, filenameRenameInProgress: false,
    MAX_SESSION_TRACKS: 50000, maxDeferredOpenPathBytes: state.maxDeferredOpenPathBytes,
    statusEl: { textContent: "" },
    status(message) { context.statusEl.textContent = message; }, console, trackLoadProgressListenerReady: Promise.resolve(),
    listenWithRetry(name, callback) { if (name === "open-paths") listener = callback; return Promise.resolve(); },
    addPaths: async paths => { imports.push(paths); return true; },
  };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("const deferredOpenPaths =", "function startupRecoveryDetails(") + ";this.activate=activateEditorStartup", context);
  listener({ payload: ["/isolated/A.mp3"] });
  listener({ payload: ["/isolated/A.mp3", "/isolated/B.flac"] });
  assert.equal(imports.length, 0);
  context.startupRecoveryBlocked = false;
  await context.activate(); await context.activate();
  assert.equal(imports.length, 1);
  assert.deepEqual(Array.from(imports[0]), ["/isolated/A.mp3", "/isolated/B.flac"]);
});

test("native admission rejection preserves drained launch paths until a successful queued handoff", async () => {
  const { context, calls } = openHarness();
  await context.activate();
  assert.equal(context.queued.size, 1);
  await context.activate();
  assert.equal(context.queued.size, 0);
  await context.activate();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
});

test("renewed recovery and overlapping drain attempts neither lose nor duplicate OS-open paths", async () => {
  const { context } = openHarness();
  context.enqueue(["/isolated/b.mp3"]);
  let finish; let calls = 0;
  context.invoke = async () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  const draining = context.drain();
  await context.drain();
  assert.equal(calls, 1);
  context.startupRecoveryBlocked = true;
  finish(false); await draining; // false is an admitted queued import
  assert.equal(context.queued.size, 0);
  context.enqueue(["/isolated/c.mp3"]);
  await context.drain();
  assert.equal(context.queued.size, 1);
  context.startupRecoveryBlocked = false;
  const retry = context.drain(); finish(true); await retry;
  assert.equal(context.queued.size, 0); assert.equal(calls, 2);
});

test("renewed native recovery rejection retains the in-flight open batch", async () => {
  const { context, calls } = openHarness();
  context.enqueue(["/isolated/retry.mp3"]);
  context.invoke = async () => {
    context.startupRecoveryBlocked = true;
    throw new Error("Resolve the interrupted file operation before using Vauta.");
  };
  await context.drain();
  assert.equal(context.queued.size, 1);
  await context.drain();
  assert.equal(context.queued.size, 1);
  context.startupRecoveryBlocked = false;
  context.invoke = async (_command, args) => { calls.push([...args.paths]); return true; };
  await context.drain();
  assert.equal(context.queued.size, 0);
  assert.deepEqual(calls, [["/isolated/retry.mp3"]]);
});

test("picker rejection explains unsupported paths and releases picker state", async () => {
  let message;
  const context = {startupRecoveryBlocked: false, nativePickerOpen: false, filenameRenameInProgress: false,
    invoke: async () => {throw "1 selected path(s) cannot be represented as Unicode. No files were added";},
    status: text => {message=text;}, addPaths() {throw new Error("Rejected selection must not be imported");}};
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("async function selectImportPaths(", "function selectFiles()"), context);
  await context.selectImportPaths("select_audio_files", "Could not open file picker");
  assert.match(message, /1 selected path.*Unicode/); assert.equal(context.nativePickerOpen, false);
});
