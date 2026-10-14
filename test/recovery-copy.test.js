import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { errorPresentation } from "../track-state.js";

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

function recoveryUi() {
  const children = [];
  const context = {
    errorPresentation,
    startupRecovery: { dataset: { details: "Recovery folder: fixture\nSave: original failure" } },
    startupRecoverySummary: { textContent: "", title: "stale diagnostic" },
    startupRecoveryIssues: {
      append(item) { children.push(item); },
      querySelector() { return children.length ? { remove() { children.pop(); } } : null; },
    },
    document: { createElement: () => ({ dataset: {}, textContent: "" }) },
    retryStartupRecovery: { setAttribute() {}, removeAttribute() {} },
    showStartupRecoveryFiles: { setAttribute() {}, removeAttribute() {} }, copyStartupRecoveryDetails: {},
    presentStartupRecovery() {}, invoke: async () => { throw new Error("dependency failed"); },
  };
  vm.createContext(context);
  vm.runInContext(section("function setRecoverySummary(", "function presentStartupRecovery(")
    + section("retryStartupRecovery.onclick =", "quitStartupRecovery.onclick ="), context);
  return { context, children };
}

test("recovery action failures remain accessible and appear in copied details", async () => {
  const { context, children } = recoveryUi();
  await context.retryStartupRecovery.onclick();
  assert.equal(context.startupRecoverySummary.textContent, "Could not retry recovery.");
  assert.equal(context.startupRecoverySummary.title, "");
  assert.equal(children[0].textContent, "dependency failed");
  assert.equal(context.retryStartupRecovery.disabled, false);
  context.invoke = async () => { throw new Error("latest failure"); };
  await context.showStartupRecoveryFiles.onclick();
  assert.equal(children.length, 1, "Retain only the latest action diagnostic");
  assert.equal(children[0].textContent, "latest failure");
  let copied;
  context.invoke = async (_command, args) => { copied = args.text; };
  await context.copyStartupRecoveryDetails.onclick();
  assert.equal(copied, "Recovery folder: fixture\nSave: original failure\nLast recovery action: latest failure");
  assert.equal(context.startupRecoverySummary.textContent, "Copied recovery details.");
  assert.equal(context.startupRecoverySummary.title, "");
});

test("recovery progress clears stale hover text and bounds action diagnostics", async () => {
  const { context, children } = recoveryUi();
  context.invoke = async () => {
    assert.equal(context.startupRecoverySummary.textContent, "Retrying recovery…");
    assert.equal(context.startupRecoverySummary.title, "");
    throw new Error("x".repeat(20_000));
  };
  await context.retryStartupRecovery.onclick();
  assert.equal(children[0].textContent.length, 16_384);
  assert.equal(context.startupRecovery.dataset.actionError.length, 16_384);
});


test("opening recovery files reports a pending request and clears its busy state", async () => {
  const { context } = recoveryUi();
  let finish;
  context.invoke = () => new Promise(resolve => { finish = resolve; });
  const pending = context.showStartupRecoveryFiles.onclick();
  assert.equal(context.showStartupRecoveryFiles.disabled, true);
  assert.equal(context.startupRecoverySummary.textContent, "Opening the recovery folder…");
  finish();
  await pending;
  assert.equal(context.showStartupRecoveryFiles.disabled, false);
  assert.equal(context.startupRecoverySummary.textContent, "Opening the recovery folder…");
});

function startupUi() {
  const context = {
    trackLoadProgressListenerReady: Promise.resolve(),
    openPathsListenerReady: Promise.resolve(),
    openPathRejectionsListenerReady: Promise.resolve(),
    startupRecoveryBlocked: true,
    editorStartupActivated: false,
    statusEl: { textContent: "" },
    invoke: async () => [],
    enqueueDeferredOpenPaths() {},
    drainDeferredOpenPaths: async () => {},
    console: { error() {} },
    status(message) { context.statusEl.textContent = message; },
    statusError(message) { context.statusEl.textContent = message; },
  };
  vm.createContext(context);
  vm.runInContext(section("async function activateEditorStartup(", "function startupRecoveryDetails("), context);
  return context;
}

test("startup announces readiness only after recovery and pending file opening finish", async () => {
  const context = startupUi();
  await context.activateEditorStartup();
  assert.equal(context.statusEl.textContent, "");
  assert.equal(context.editorStartupActivated, false);

  context.startupRecoveryBlocked = false;
  let finish;
  context.invoke = () => new Promise(resolve => { finish = resolve; });
  const pending = context.activateEditorStartup();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.statusEl.textContent, "");
  finish([]);
  await pending;
  assert.equal(context.statusEl.textContent, "Ready.");
});

test("startup readiness preserves operation messages and never replaces a failure", async () => {
  const context = startupUi();
  context.startupRecoveryBlocked = false;
  context.drainDeferredOpenPaths = async () => context.status("Scanning folders and reading tags…");
  await context.activateEditorStartup();
  assert.equal(context.statusEl.textContent, "Scanning folders and reading tags…");

  context.editorStartupActivated = false;
  context.invoke = async () => { throw new Error("unavailable"); };
  await context.activateEditorStartup();
  assert.equal(context.statusEl.textContent, "Could not receive files opened from the system.");
});

test("recovery becoming blocked during startup prevents a ready announcement", async () => {
  const context = startupUi();
  context.startupRecoveryBlocked = false;
  context.drainDeferredOpenPaths = async () => { context.startupRecoveryBlocked = true; };
  await context.activateEditorStartup();
  assert.equal(context.statusEl.textContent, "");
});
