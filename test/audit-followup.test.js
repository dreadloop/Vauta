import { createFormatterHarness } from "./helpers/formatter.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as model from "../track-state.js";

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
function section(start, end, text = source) { const offset = text.indexOf(start); assert(offset >= 0); return text.slice(offset, text.indexOf(end, offset)); }

test("replacement admission measures the same retained bytes as history", () => {
  const action = { type: "patch", changes: Array.from({ length: 50000 }, (_, id) => ({ id, before: { title: "a".repeat(300) }, after: { title: "b".repeat(300) } })) };
  assert.equal(model.findReplaceUndoBytes(action), model.historyValueBytes(action));
  assert(model.findReplaceUndoBytes(action) > model.maxFindReplaceUndoBytes);
});

test("history accounts for removal Undo's restored IDs", () => {
  assert(model.historyValueBytes(new Set(Array.from({ length: 1000 }, (_, i) => i))) > 16000);
});

test("history caches unchanged actions and remeasures mapped removal snapshots", () => {
  let reads = 0;
  const action = { type: "patch", changes: [{ before: { get title() { reads++; return "before"; } }, after: { title: "after" } }] };
  const undo = [action];
  model.historyActionBytes(action);
  for (let i = 0; i < 20; i++) model.trimHistory(undo, []);
  assert.equal(reads, 1, "existing actions must not be recursively scanned on every edit");
  const removed = { type: "remove", removed: [{ index: 0, track: { id: 1, path: "/a.mp3", filename: "a.mp3", savedValues: { filename: "a.mp3" } } }] };
  const before = model.historyActionBytes(removed);
  const redo = [removed];
  model.renameRemovalHistory([], redo, [{ oldPath: "/a.mp3", newPath: `/${"b".repeat(500)}.mp3`, filename: `${"b".repeat(500)}.mp3` }]);
  assert(model.historyActionBytes(removed) > before);
  assert.deepEqual(model.trimHistory([], redo, before), [removed]);
  assert.equal(redo.length, 0);
});

test("Undo and Redo share one byte budget, including restored IDs", () => {
  const action = { type: "remove", removed: [] };
  const limit = model.historyActionBytes(action) + 64;
  action.restoredIds = new Set(Array.from({ length: 100 }, (_, i) => i));
  model.invalidateHistoryAction(action);
  const redo = [action];
  assert.deepEqual(model.trimHistory([], redo, limit), [action]);
  const left = { value: "left" }, right = { value: "right" };
  const undo = [left], next = [right];
  model.trimHistory(undo, next, model.historyActionBytes(right));
  assert.equal(undo.length, 0); assert.deepEqual(next, [right]);
});

test("Replace shows confirmation before an oversized action or existing history changes", () => {
  const action = { type: "patch", changes: Array.from({ length: 50000 }, (_, id) => ({ id, before: { title: "a".repeat(300) }, after: { title: "b".repeat(300) } })) };
  const plan = { action, fieldCount: 50000, undoBytes: model.findReplaceUndoBytes(action) };
  let prompted = false;
  const context = { savingChanges: false, revertingSelection: false, findState: { query: "a", replacement: "b" }, state: { tracks: [] }, searchable: ["title"],
    findReplaceAction: () => plan, maxFindReplaceUndoBytes: model.maxFindReplaceUndoBytes, pendingReplacement: null,
    status() {}, $: () => ({}), replaceUndoModal: {}, showModal() { prompted = true; },
    applyReplacement() { throw new Error("Must not mutate before confirmation"); },
  };
  vm.createContext(context);
  vm.runInContext(section("function requestReplacement(", "replaceCurrent.onclick") + ';requestReplacement([{}], "all")', context);
  assert(prompted); assert.equal(context.pendingReplacement.plan, plan);
});

function openHarness() {
  const calls = [];
  let failures = 1;
  const context = { state: { loadingJobs: new Map() }, startupRecoveryBlocked: false, filenameRenameInProgress: false, editorStartupActivated: false,
    MAX_SESSION_TRACKS: 50000, maxDeferredOpenPathBytes: model.maxDeferredOpenPathBytes, crypto: { randomUUID: () => String(calls.length) }, emptyImportIssueCounts: () => ({}),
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

test("formatter preview and confirmed apply stay exclusive across asynchronous responses", async () => {
  const entry = { sourcePath: "/fixture/source.mp3", currentFilename: "source.mp3", proposedFilename: "Title.mp3", status: "ready", reason: "" };
  let finishPlan, finishApply;
  const ui = createFormatterHarness(command => {
    if (command === "collect_filename_sources") return { entries: [{ ...entry, status: "pending" }], limitReached: false };
    return new Promise(resolve => { if (command === "plan_filename_renames") finishPlan = resolve; else finishApply = resolve; });
  });
  ui.add([entry.sourcePath]);
  await ui.advance(0);
  ui.$("#rename-files").onclick();
  assert.deepEqual(ui.calls.map(call => call.command), ["collect_filename_sources", "plan_filename_renames"]);
  assert.equal(ui.$("#rename-files").disabled, true);
  finishPlan({ planId: "new", readyCount: 1, entries: [entry] });
  await ui.flush();
  ui.$("#rename-files").onclick();
  assert.equal(ui.state.confirming, true);
  const applying = ui.$("#accept-warning").onclick();
  await ui.flush();
  ui.add(["/fixture/later.mp3"]);
  ui.$("#rename-files").onclick();
  assert.deepEqual(ui.calls.map(call => call.command), ["collect_filename_sources", "plan_filename_renames", "apply_filename_rename_plan"]);
  assert.equal(ui.calls.at(-1).args.planId, "new");
  assert.equal(ui.state.entries.length, 1);
  assert.equal(ui.state.pendingInputs.length, 0);
  finishApply({ renamed: [{ oldPath: entry.sourcePath, newPath: "/fixture/Title.mp3" }], failed: [] });
  await applying;
  assert.equal(ui.state.preview, null, "A confirmed plan remains single-use");
  assert.equal(ui.state.entries[0].status, "renamed");
  assert.equal(ui.state.entries[0].sourcePath, "/fixture/Title.mp3");
});
