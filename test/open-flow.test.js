import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";
import { settle, startupOpenHarness } from "./helpers/startup-open.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const styles = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const root = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const backend = await readFile(new URL("../src-tauri/src/import.rs", import.meta.url), "utf8");
const cargo = await readFile(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8");

// The shipped Open picker code from main.js, with fakes for the elements and native calls.
function pickerHarness({ platform = "MacIntel", blocked = false, renameInProgress = false, invoke = async () => ["/isolated/a.mp3"] } = {}) {
  const elements = new Map();
  const events = [];
  const dismissals = new Map();
  const element = selector => {
    if (!elements.has(selector)) {
      const classes = new Set();
      elements.set(selector, { selector, classList: { toggle: (name, force) => { force ? classes.add(name) : classes.delete(name); }, contains: name => classes.has(name) } });
    }
    return elements.get(selector);
  };
  const context = {
    isMacOS: platform.startsWith("Mac"), document: {}, $: element, startupRecoveryBlocked: blocked, filenameRenameInProgress: renameInProgress,
    openDirectory: element("#open-directory"), openMusicEmpty: element("#open-music-empty"),
    pickFilesEmpty: element("#pick-files-empty"), pickFoldersEmpty: element("#pick-folders-empty"),
    invoke: async command => { events.push(["invoke", command]); return invoke(command); },
    addPaths: paths => { events.push(["addPaths", [...paths]]); }, statusError: () => events.push(["statusError"]),
    installDialogDismissal: ({ modal, dismiss, backdrop = true }) => { dismissals.set(modal.selector, { dismiss, backdrop }); },
    showModal: modal => events.push(["showModal", modal.selector]), hideModal: modal => events.push(["hideModal", modal.selector]),
  };
  vm.createContext(context);
  vm.runInContext(functionSource('const openModal = $("#open-modal");', "function updateDragSelection("), context);
  return { elements, events, element, context, dismissals };
}

test("macOS Open uses one native picker for supported audio files and folders", async () => {
  const mac = pickerHarness();
  assert.equal(mac.element("#macos-empty-actions").classList.contains("hidden"), false);
  assert.equal(mac.element("#other-platform-empty-actions").classList.contains("hidden"), true);
  for (const control of ["openDirectory", "openMusicEmpty"]) {
    mac.events.length = 0;
    await mac.context[control].onclick();
    assert.deepEqual(mac.events, [["invoke", "select_music_paths"], ["addPaths", ["/isolated/a.mp3"]]], `${control} opens the combined picker without a dialog`);
  }

  const other = pickerHarness({ platform: "Win32" });
  assert.equal(other.element("#macos-empty-actions").classList.contains("hidden"), true);
  assert.equal(other.element("#other-platform-empty-actions").classList.contains("hidden"), false);

  // The Cmd/Ctrl+O handler is part of main.js's key handling, which no desktop
  // journey presses, so only its text can be checked.
  assert.match(source, /if \(key === "o"\) \{ event\.preventDefault\(\); void openMusic\(\); \}/);

  assert.match(backend, /fn select_music_paths_on_macos\(\)[\s\S]+?setCanChooseFiles\(true\)[\s\S]+?setCanChooseDirectories\(true\)[\s\S]+?setAllowsMultipleSelection\(true\)/);
  assert.doesNotMatch(root, /setAllowedFileTypes|setAllowedContentTypes/);
  assert.doesNotMatch(backend, /setAllowedFileTypes|setAllowedContentTypes/);
  assert.match(cargo, /features = \[[^\]]*"NSOpenPanel"/);
});

test("other platforms keep a simplified chooser and direct empty-state actions", async () => {
  const modal = html.match(/<div id="open-modal"[\s\S]+?<\/div><\/div>/)?.[0] || "";

  assert.match(modal, /aria-label="Open music"/);
  assert.match(modal, /id="pick-files">Open files…<\/button>/);
  assert.match(modal, /id="pick-folders">Open folders…<\/button>/);
  assert.doesNotMatch(modal, /<h2|<p|class="primary"|MP3 file/);

  assert.match(html, /id="other-platform-empty-actions" class="empty-actions hidden"[\s\S]+?id="pick-files-empty"[\s\S]+?id="pick-folders-empty"/);

  const h = pickerHarness({ platform: "Win32" });
  h.context.openDirectory.onclick();
  assert.deepEqual(h.events, [["showModal", "#open-modal"]], "Open shows the chooser instead of a native combined picker");

  for (const [control, command] of [["pickFilesEmpty", "select_audio_files"], ["pickFoldersEmpty", "select_directories"],
    [() => h.element("#pick-files"), "select_audio_files"], [() => h.element("#pick-folders"), "select_directories"]]) {
    h.events.length = 0;
    const button = typeof control === "string" ? h.context[control] : control();
    await button.onclick();
    await new Promise(resolve => setImmediate(resolve));
    const modalButton = typeof control !== "string";
    assert.deepEqual(h.events, [...(modalButton ? [["hideModal", "#open-modal"]] : []), ["invoke", command], ["addPaths", ["/isolated/a.mp3"]]]);
  }
});

test("Escape or a backdrop press cancels the Open chooser", () => {
  const h = pickerHarness({ platform: "Win32" });
  const { dismiss, backdrop } = h.dismissals.get("#open-modal");
  assert.equal(backdrop, true);
  dismiss();
  assert.deepEqual(h.events, [["hideModal", "#open-modal"]], "nothing is opened");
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
  assert.match(styles, /#other-platform-empty-actions \.empty-picker-button \{[^}]*border-color:\s*var\(--accent\);/);
  assert.match(styles, /\.drop-active \.empty-state \{[^}]*border-color:\s*var\(--accent\);/);
});

function functionSource(start, end) { return sourceSection(source, start, end); }
// The shipped addPaths from main.js, so the queue is exercised against the real
// acceptance rules: a started or queued import accepts and a thrown error rejects.
function mainAddPaths(flags, invoke) {
  const context = {
    state: { loadingJobs: new Map() }, crypto: { randomUUID: () => "id" }, emptyImportIssueCounts: () => ({}),
    invoke, status() {}, statusError() {},
  };
  Object.defineProperty(context, "startupRecoveryBlocked", { get: () => flags.blocked });
  vm.createContext(context);
  vm.runInContext(functionSource("async function addPaths(", "const pendingLoadProgress"), context);
  return context.addPaths;
}

function openHarness({ pending = ["/isolated/a.mp3"], failures = 1 } = {}) {
  const calls = [];
  const flags = { blocked: false, renameInProgress: false };
  const invoke = async (command, args) => {
    if (command === "take_pending_open_paths") return pending;
    assert.equal(command, "load_tracks_incrementally");
    calls.push([...args.paths]);
    if (failures-- > 0) throw new Error("Import queue full");
    return false; // admitted to the native queue, not started immediately
  };
  const h = startupOpenHarness({ flags, invoke, addPaths: mainAddPaths(flags, invoke) });
  return { h, calls, flags };
}

test("native picker requests are guarded against overlapping dialogs", async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  let calls = 0;
  const h = pickerHarness({ platform: "Win32", invoke: () => (++calls === 1 ? pending : []) });
  const first = h.context.pickFilesEmpty.onclick();
  await h.context.pickFoldersEmpty.onclick();
  assert.equal(calls, 1, "a second picker does not open over the first");
  finish(["/isolated/a.mp3"]);
  await first;
  assert.deepEqual(h.events.filter(event => event[0] === "addPaths"), [["addPaths", ["/isolated/a.mp3"]]]);
  await h.context.pickFoldersEmpty.onclick();
  assert.equal(calls, 2, "a finished picker releases the guard");

  const failing = pickerHarness({ platform: "Win32", invoke: async () => { throw new Error("picker failed"); } });
  await failing.context.pickFilesEmpty.onclick();
  failing.events.length = 0;
  await failing.context.pickFilesEmpty.onclick();
  assert.deepEqual(failing.events, [["invoke", "select_audio_files"], ["statusError"]], "a failed picker releases the guard");

  for (const blocked of [{ blocked: true }, { renameInProgress: true }]) {
    const stopped = pickerHarness({ platform: "Win32", ...blocked });
    await stopped.context.pickFilesEmpty.onclick();
    assert.deepEqual(stopped.events, [], "recovery and filename renames block the picker");
  }
});

test("OS-open events during recovery drain once even after editor startup", async () => {
  const h = startupOpenHarness({ flags: { blocked: true, renameInProgress: false } });
  h.fire("open-paths", ["/isolated/A.mp3"]);
  h.fire("open-paths", ["/isolated/A.mp3", "/isolated/B.flac"]);
  await settle();
  assert.equal(h.imports.length, 0);
  assert.deepEqual(h.commands(), [], "A blocked startup must not take or drain launch paths");
  h.fire("recovery-required", { blocked: false, issues: [] });
  await settle();
  h.fire("recovery-required", { blocked: false, issues: [] });
  h.fire("open-paths", []);
  await settle();
  assert.deepEqual(h.imports, [["/isolated/A.mp3", "/isolated/B.flac"]]);
  assert.deepEqual(h.commands(), ["take_pending_open_paths"], "Launch paths are taken from native once");
});

test("native admission rejection preserves drained launch paths until a successful queued handoff", async () => {
  const { h, calls } = openHarness();
  h.fire("recovery-required", { blocked: false, issues: [] });
  await settle();
  assert.equal(calls.length, 1);
  h.fire("open-paths", []);
  await settle();
  assert.equal(calls.length, 2, "The rejected batch is retried on the next open event");
  h.fire("open-paths", []);
  await settle();
  assert.equal(calls.length, 2, "A queued handoff releases the batch");
  assert.deepEqual(calls[0], ["/isolated/a.mp3"]);
  assert.deepEqual(calls[0], calls[1]);
});

test("renewed recovery and overlapping drain attempts neither lose nor duplicate OS-open paths", async () => {
  const flags = { blocked: true, renameInProgress: false };
  const calls = [];
  let finish;
  const invoke = async (_command, args) => { calls.push([...args.paths]); return new Promise(resolve => { finish = resolve; }); };
  const h = startupOpenHarness({ flags, addPaths: mainAddPaths(flags, invoke) });
  h.fire("open-paths", ["/isolated/b.mp3"]);
  await settle();
  flags.blocked = false;
  const draining = h.api.drainDeferredOpenPaths();
  await h.api.drainDeferredOpenPaths();
  assert.equal(calls.length, 1, "An overlapping drain does not start a second import");
  flags.blocked = true;
  finish(false); await draining; // false is an admitted queued import
  h.fire("open-paths", ["/isolated/c.mp3"]);
  await h.api.drainDeferredOpenPaths();
  assert.equal(calls.length, 1, "A blocked drain keeps the new path queued");
  flags.blocked = false;
  const retry = h.api.drainDeferredOpenPaths(); await settle(); finish(true); await retry;
  assert.deepEqual(calls, [["/isolated/b.mp3"], ["/isolated/c.mp3"]]);
  await h.api.drainDeferredOpenPaths();
  assert.equal(calls.length, 2, "Admitted paths leave the queue");
});

test("renewed native recovery rejection retains the in-flight open batch", async () => {
  const flags = { blocked: false, renameInProgress: false };
  const calls = [];
  let mode = "block";
  const invoke = async (_command, args) => {
    calls.push([...args.paths]);
    if (mode === "block") {
      flags.blocked = true;
      throw new Error("Resolve the interrupted file operation before using Vauta.");
    }
    return true;
  };
  const h = startupOpenHarness({ flags, addPaths: mainAddPaths(flags, invoke) });
  h.fire("open-paths", ["/isolated/retry.mp3"]);
  await settle();
  assert.equal(calls.length, 1);
  await h.api.drainDeferredOpenPaths();
  assert.equal(calls.length, 1, "A blocked drain does not retry");
  flags.blocked = false;
  mode = "accept";
  await h.api.drainDeferredOpenPaths();
  assert.deepEqual(calls, [["/isolated/retry.mp3"], ["/isolated/retry.mp3"]]);
  await h.api.drainDeferredOpenPaths();
  assert.equal(calls.length, 2, "The accepted batch leaves the queue");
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
