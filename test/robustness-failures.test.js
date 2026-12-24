import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as trackState from "../track-state.js";
import { closeFlowHarness } from "./helpers/close-flow.js";
import { sourceSection } from "./helpers/source-section.js";
import { themeInitHarness } from "./helpers/theme-init.js";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const rust = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");

function listenHarness(listen) {
  const calls = [], waits = [];
  const context = vm.createContext({
    ...trackState, tauri: { event: { listen: async (...args) => { calls.push(args[0]); return listen(calls.length); } } },
    setTimeout: (callback, delay) => { waits.push(delay); callback(); return 0; },
  });
  vm.runInContext(sourceSection(source, "async function listenWithRetry(", "const {\n  queueTempCoverCleanup"), context);
  return { calls, waits, listenWithRetry: context.listenWithRetry };
}

test("native listener registration retries once and reports persistent failures", async () => {
  const flaky = listenHarness(attempt => { if (attempt === 1) throw new Error("not ready"); return "unlisten"; });
  assert.equal(await flaky.listenWithRetry("open-paths", () => {}), "unlisten");
  assert.deepEqual(flaky.calls, ["open-paths", "open-paths"]);
  assert.deepEqual(flaky.waits, [0], "the retry waits one task so the event bridge can finish starting");

  const steady = listenHarness(() => "unlisten");
  await steady.listenWithRetry("open-paths", () => {});
  assert.equal(steady.calls.length, 1, "a working registration is not repeated");

  const broken = listenHarness(() => { throw new Error("no event bridge"); });
  await assert.rejects(broken.listenWithRetry("track-load-progress", () => {}), /^Error: Could not receive import progress updates: .*no event bridge/);
  assert.equal(broken.calls.length, 2, "registration gives up after one retry");
});

test("the formatter is disabled and the failure is reported when its listeners cannot register", async () => {
  const h = closeFlowHarness({ listenError: new Error("no event bridge") });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.toolsItem.disabled, true);
  const reports = h.events.filter(event => event[0] === "statusError").map(event => event[1]);
  assert(reports.length >= 1 && reports.every(message => message === "Could not connect Automatic Filename Formatter to the editor."));
});

test("startup reveal retries once in the frontend", async () => {
  const flaky = themeInitHarness({ invoke: async (command, attempt) => { if (command === "reveal_window" && attempt === 1) throw new Error("window busy"); return { blocked: false, issues: [] }; } });
  await flaky.load();
  assert.deepEqual(flaky.calls, ["startup_recovery_status", "reveal_window", "reveal_window"]);
  assert.equal(flaky.errors.length, 0);
  assert(flaky.timers.length === 0);

  const broken = themeInitHarness({ invoke: async command => { if (command === "reveal_window") throw new Error("window gone"); return { blocked: false, issues: [] }; } });
  await broken.load();
  assert.equal(broken.calls.filter(command => command === "reveal_window").length, 2, "the reveal gives up after one retry");
  assert.equal(broken.errors.length, 1, "the final failure is logged");
});

test("a native watchdog shows the window if the frontend never reveals it", () => {
  // The watchdog needs a live window, so only the source can pin it.
  assert.match(rust, /fn schedule_window_reveal_watchdog[\s\S]+?Duration::from_secs\(2\)[\s\S]+?window\.is_visible\(\)[\s\S]+?window\.show\(\)/);
});

test("Undo and Redo wait while the cover they restore is being deleted", () => {
  for (const [name, stack, other] of [["undo", "undo", "Undo"], ["redo", "redo", "Redo"]]) {
    const action = { type: "edit" };
    const statuses = [], applied = [];
    const context = vm.createContext({
      state: { undo: [], redo: [], editing: null }, status: text => statuses.push(text),
      historyActionTouchesDeletingCover: () => deleting, applyAction: (...args) => { applied.push(args); return false; },
    });
    let deleting = true;
    context.state[stack].push(action);
    vm.runInContext(sourceSection(source, "function undo() {", "function selectedRows()"), context);

    context[name]();
    assert.deepEqual(statuses, [`Cover art cleanup is in progress. Try ${other} again when it finishes.`]);
    assert.deepEqual(applied, [], "the history action is not applied while its cover is deleting");
    assert.equal(context.state[stack].length, 1, "the action stays on its stack");

    deleting = false;
    context[name]();
    assert.equal(applied.length, 1, "the action applies once cleanup finishes");
  }
});

test("column-width persistence cannot interrupt resize teardown", () => {
  const stored = [], warnings = [];
  const make = setItem => vm.createContext({
    editable: ["title"], tagFieldDefinitions: { title: { column: "title" } }, adjustableColumnNames: ["title"],
    adjustableColumnWidths: { title: 240 }, savedColumnWidths: () => ({ album: 100 }),
    localStorage: { setItem }, console: { warn: (...args) => warnings.push(args[0]) },
  });
  const persistence = sourceSection(source, "function persistColumnWidths() {", "function resizeColumn(");
  const working = make((key, value) => stored.push([key, value]));
  vm.runInContext(persistence, working);
  working.persistColumnWidths();
  assert.equal(stored.length, 1);
  assert.equal(stored[0][0], "vauta-column-widths");
  assert.deepEqual(JSON.parse(stored[0][1]), { album: 100, title: 240 }, "saved widths merge with the active columns");

  const full = make(() => { throw new Error("quota exceeded"); });
  vm.runInContext(persistence, full);
  assert.doesNotThrow(() => full.persistColumnWidths(), "a storage failure must not stop the pointer listeners from being removed");
  assert.deepEqual(warnings, ["Could not save column widths"]);
});
