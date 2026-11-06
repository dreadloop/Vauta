import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { settle, startupOpenHarness } from "./helpers/startup-open.js";
import { themeInitHarness } from "./helpers/theme-init.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const rust = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const saveTransaction = await readFile(new URL("../src-tauri/src/save_transaction.rs", import.meta.url), "utf8");
const importer = await readFile(new URL("../src-tauri/src/import.rs", import.meta.url), "utf8");
const formatter = await readFile(new URL("../src-tauri/src/filename_formatter.rs", import.meta.url), "utf8");

test("startup recovery chooses the visible surface before revealing the window", async () => {
  for (const [recovery, mode] of [[{ blocked: true, issues: [{ workflow: "save", message: "x" }] }, "recovery"], [{ blocked: false, issues: [] }, "editor"]]) {
    const h = themeInitHarness({ invoke: async () => recovery });
    await h.load();
    assert.deepEqual(h.calls, ["startup_recovery_status", "reveal_window"], "the surface is chosen before the window is shown");
    assert.equal(h.documentElement.dataset.startupMode, mode);
    assert.equal(h.dispatched.length, 1);
    assert.equal(h.dispatched[0].type, "vauta-startup-ready");
    assert.equal(h.dispatched[0].detail, recovery);
  }
});

test("an unreadable recovery status blocks the editor but still reveals the window", async () => {
  const h = themeInitHarness({ invoke: async command => { if (command === "startup_recovery_status") throw new Error("status unavailable"); } });
  await h.load();
  assert.equal(h.documentElement.dataset.startupMode, "recovery");
  assert.equal(h.dispatched[0].detail.blocked, true);
  assert.match(h.dispatched[0].detail.issues[0].message, /status unavailable/);
  assert.deepEqual(h.calls, ["startup_recovery_status", "reveal_window"], "the user can see the recovery screen");
  assert.equal(h.errors.length, 1);
});

test("the recovery screen offers safe resolution actions without an override", async () => {
  assert.match(html, /id="startup-recovery"[\s\S]+?Retry recovery[\s\S]+?Show recovery files[\s\S]+?Copy details[\s\S]+?Quit Vauta/);
  assert.doesNotMatch(html, /continue anyway|ignore recovery|discard journal/i);
  const h = startupOpenHarness({ invoke: async command => ({ retry_startup_recovery: { blocked: false, issues: [] }, take_pending_open_paths: [] })[command] });
  h.fire("recovery-required", { blocked: true, recoveryDirectory: "fixture", issues: [] });
  assert.equal(h.elements.quit.onclick, h.requestClose, "Quit Vauta goes through the unsaved-change flow");
  await h.elements.retry.onclick();
  await settle();
  await h.elements.showFiles.onclick();
  await h.elements.copyDetails.onclick();
  assert.deepEqual(h.invokes, [
    ["retry_startup_recovery", undefined],
    ["take_pending_open_paths", undefined],
    ["show_startup_recovery_files", undefined],
    ["write_text_to_clipboard", { text: "Recovery folder: fixture" }],
  ]);
  assert.equal(h.flags.blocked, false, "A successful retry unlocks the editor");
  assert.equal(h.documentMode(), "editor");
});

test("queued launch paths drain once only after recovery unlocks", async () => {
  const h = startupOpenHarness({ invoke: async command => (command === "take_pending_open_paths" ? ["/isolated/launch.mp3"] : undefined) });
  h.fire("open-paths", ["/isolated/event.mp3"]);
  await settle();
  assert.deepEqual(h.commands(), [], "Native launch paths stay queued while recovery is blocked");
  assert.equal(h.imports.length, 0);
  h.fire("recovery-required", { blocked: false, issues: [] });
  await settle();
  h.fire("recovery-required", { blocked: false, issues: [] });
  await settle();
  assert.deepEqual(h.commands(), ["take_pending_open_paths"]);
  assert.deepEqual(h.imports, [["/isolated/event.mp3", "/isolated/launch.mp3"]]);
});

test("startup announces readiness only after recovery and pending file opening finish", async () => {
  const h = startupOpenHarness();
  h.fire("open-paths", []);
  await settle();
  assert.equal(h.status(), "");
  assert.deepEqual(h.commands(), []);

  h.flags.blocked = false;
  let finish;
  h.setInvoke(() => new Promise(resolve => { finish = resolve; }));
  h.fire("open-paths", []);
  await settle();
  assert.equal(h.status(), "");
  finish([]);
  await settle();
  assert.equal(h.status(), "Ready.");
});

test("startup readiness preserves operation messages and never replaces a failure", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const h = startupOpenHarness({
    addPaths: async () => { h.deps.status("Scanning folders and reading tags…"); return true; },
    invoke: async command => (command === "take_pending_open_paths" ? ["/isolated/a.mp3"] : undefined),
  });
  h.flags.blocked = false;
  h.fire("open-paths", []);
  await settle();
  assert.equal(h.status(), "Scanning folders and reading tags…");

  const failing = startupOpenHarness({ invoke: async () => { throw new Error("unavailable"); } });
  failing.flags.blocked = false;
  failing.fire("open-paths", []);
  await settle();
  assert.equal(failing.status(), "Could not receive files opened from the system.");
  assert.equal(logged.mock.callCount(), 1);
  failing.setInvoke(async () => []);
  failing.fire("open-paths", []);
  await settle();
  assert.deepEqual(failing.commands(), ["take_pending_open_paths", "take_pending_open_paths"], "A failed activation retries taking native paths");
});

test("recovery becoming blocked during startup prevents a ready announcement", async () => {
  const h = startupOpenHarness({
    addPaths: async () => { h.flags.blocked = true; return true; },
    invoke: async command => (command === "take_pending_open_paths" ? ["/isolated/a.mp3"] : undefined),
  });
  h.flags.blocked = false;
  h.fire("open-paths", []);
  await settle();
  assert.equal(h.status(), "");
});

test("blocked recovery cancels editor work, hides open dialogs, and lists the problems", () => {
  const h = startupOpenHarness({ flags: { blocked: false, renameInProgress: false } });
  h.fire("recovery-required", {
    blocked: true, recoveryDirectory: "/recovery", omittedIssueCount: 1,
    issues: [{ workflow: "save", message: "Permission denied (os error 13)" }],
  });
  assert.equal(h.flags.blocked, true);
  assert.deepEqual(h.events, [["blocked", true], ["cancelArtworkDrag"], ["releaseEditorPrompts", [false, false]]],
    "Prompts are released while their dialogs are still open, then the dialogs close");
  assert.deepEqual(h.modals.map(modal => modal.classList.contains("hidden")), [true, true]);
  assert.equal(h.elements.closeSave.disabled, true);
  assert.equal(h.documentMode(), "recovery");
  assert.equal(h.elements.summary.textContent, "2 unresolved recovery problems.");
  assert.equal(h.elements.directory.textContent, "Recovery folder: /recovery");
  assert.equal(h.elements.issues.children.length, 1);
  assert.equal(h.elements.issues.children[0].textContent, "Save: Recovery could not finish. Retry recovery.");
  assert.equal(h.elements.issues.children[0].title, "Permission denied (os error 13)", "The raw diagnostic stays available");
  assert.equal(h.elements.recovery.dataset.actionError, "");
  assert.equal(h.elements.recovery.dataset.details, "Recovery folder: /recovery\nSave: Permission denied (os error 13)\n1 more recovery problem was omitted.");
  assert.equal(h.elements.retry.focused, 0);
  h.scheduled.forEach(callback => callback());
  assert.equal(h.elements.retry.focused, 1, "Retry recovery receives focus");

  h.fire("recovery-required", { blocked: true, recoveryDirectory: "/recovery", issues: [{ workflow: "save", message: "x" }] });
  assert.equal(h.elements.summary.textContent, "1 unresolved recovery problem.");
});

test("clearing recovery restores the editor and returns focus only after a recovery screen was shown", () => {
  const first = startupOpenHarness();
  first.fire("recovery-required", { blocked: false, issues: [] });
  assert.equal(first.flags.blocked, false);
  assert.equal(first.documentMode(), "editor");
  assert.equal(first.elements.closeSave.disabled, false);
  assert.deepEqual(first.events, [["blocked", false]]);
  assert.equal(first.scheduled.length, 0, "A clean startup does not steal focus");

  const recovered = startupOpenHarness();
  recovered.fire("recovery-required", { blocked: true, recoveryDirectory: "/recovery", issues: [] });
  recovered.scheduled.length = 0;
  recovered.fire("recovery-required", { blocked: false, issues: [] });
  assert.equal(recovered.documentMode(), "editor");
  assert.equal(recovered.scheduled.length, 1);
  recovered.scheduled[0]();
  assert.equal(recovered.elements.openDirectory.focused, 1, "Open receives focus after recovery");
  assert.equal(recovered.elements.closeSave.disabled, false);
});

test("the pre-paint recovery status is presented once and later updates are subscribed", async () => {
  const bootstrapped = startupOpenHarness({ bootstrapRecovery: { blocked: true, recoveryDirectory: "/early", issues: [] } });
  assert.equal(bootstrapped.flags.blocked, true);
  assert.equal(bootstrapped.documentMode(), "recovery");
  assert.equal(bootstrapped.elements.directory.textContent, "Recovery folder: /early");

  const h = startupOpenHarness();
  assert.equal(h.documentMode(), undefined, "Nothing is presented before native status arrives");
  const ready = h.windowHandler("vauta-startup-ready");
  assert.deepEqual(ready.options, { once: true });
  ready.handler({ detail: { blocked: false, issues: [] } });
  assert.equal(h.flags.blocked, false);
  assert.equal(h.documentMode(), "editor");

  const failing = startupOpenHarness({ listenReady: { "recovery-required": Promise.reject(new Error("no events")) } });
  await settle();
  assert.match(failing.status(), /^Could not receive recovery updates\./);
});

// These commands take a live AppHandle and managed State, so no Rust unit test can
// call them while recovery is blocked, and no desktop journey tries a blocked command.
test("native import and mutation entry points enforce startup recovery", () => {
  for (const [file, signature] of [
    [importer, "fn load_tracks_incrementally("],
    [saveTransaction, "async fn save_tracks("],
    [rust, "async fn open_filename_formatter("],
  ]) {
    const start = file.indexOf(signature);
    assert.notEqual(start, -1, `${signature} was not found`);
    assert.match(file.slice(start, start + 700), /recovery\.ensure_ready\(\)\?/);
  }
  for (const signature of ["async fn plan_filename_renames(", "async fn apply_filename_rename_plan("]) {
    const start = formatter.indexOf(signature);
    assert.notEqual(start, -1, `${signature} was not found`);
    assert.match(formatter.slice(start, start + 800), /recovery\.ensure_ready\(\)\?/);
  }
});

test("desktop journeys use isolated transaction data", () => {
  assert.match(rust, /cfg\(feature = "e2e"\)[\s\S]+?VAUTA_E2E_APP_DATA_DIR/);
  assert.match(saveTransaction, /transaction_data_dir\(&app\)[\s\S]+?create_save_journal/);
  assert.match(formatter, /transaction_data_dir\(&?app\)[\s\S]+?create_rename_journal/);
});
