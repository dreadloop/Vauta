import assert from "node:assert/strict";
import test from "node:test";
import { startupOpenHarness } from "./helpers/startup-open.js";

// Recovery is shown the way the app shows it: native status arrives while the
// editor is blocked, then the user acts on the recovery screen.
function recoveryUi(invoke) {
  const h = startupOpenHarness({ invoke });
  h.fire("recovery-required", { blocked: true, recoveryDirectory: "fixture", issues: [{ workflow: "save", message: "original failure" }] });
  return h;
}

test("recovery action failures remain accessible and appear in copied details", async () => {
  const h = recoveryUi(async () => { throw new Error("dependency failed"); });
  const { summary, issues, retry, showFiles, copyDetails } = h.elements;
  await retry.onclick();
  assert.equal(summary.textContent, "Could not retry recovery.");
  assert.equal(summary.title, "");
  assert.equal(issues.children.at(-1).textContent, "dependency failed");
  assert.equal(retry.disabled, false);

  h.setInvoke(async () => { throw new Error("latest failure"); });
  const staleCount = issues.children.length;
  await showFiles.onclick();
  assert.equal(issues.children.length, staleCount, "Retain only the latest action diagnostic");
  assert.equal(issues.children.at(-1).textContent, "latest failure");
  let copied;
  h.setInvoke(async (command, args) => { assert.equal(command, "write_text_to_clipboard"); copied = args.text; });
  await copyDetails.onclick();
  assert.equal(copied, "Recovery folder: fixture\nSave: original failure\nLast recovery action: latest failure");
  assert.equal(summary.textContent, "Copied recovery details.");
  assert.equal(summary.title, "");
});

test("recovery progress clears stale hover text and bounds action diagnostics", async () => {
  const h = recoveryUi(async () => {});
  const { summary, issues, retry, recovery } = h.elements;
  summary.title = "stale diagnostic";
  h.setInvoke(async () => {
    assert.equal(summary.textContent, "Retrying recovery…");
    assert.equal(summary.title, "");
    throw new Error("x".repeat(20_000));
  });
  await retry.onclick();
  assert.equal(issues.children.at(-1).textContent.length, 16_384);
  assert.equal(recovery.dataset.actionError.length, 16_384);
});

test("opening recovery files reports a pending request and clears its busy state", async () => {
  const h = recoveryUi(async () => {});
  const { summary, showFiles } = h.elements;
  let finish;
  h.setInvoke(() => new Promise(resolve => { finish = resolve; }));
  const pending = showFiles.onclick();
  assert.equal(showFiles.disabled, true);
  assert.equal(showFiles.attributes.get("aria-busy"), "true");
  assert.equal(summary.textContent, "Opening the recovery folder…");
  finish();
  await pending;
  assert.equal(showFiles.disabled, false);
  assert.equal(showFiles.attributes.has("aria-busy"), false);
  assert.equal(summary.textContent, "Opening the recovery folder…");
});

test("Retry recovery keeps its busy state until the native retry finishes and counts each attempt", async () => {
  const h = recoveryUi(async () => {});
  const { retry, recovery } = h.elements;
  let finish;
  h.setInvoke(() => new Promise(resolve => { finish = resolve; }));
  const pending = retry.onclick();
  assert.equal(retry.disabled, true);
  assert.equal(retry.attributes.get("aria-busy"), "true");
  finish({ blocked: true, recoveryDirectory: "fixture", issues: [] });
  await pending;
  assert.equal(retry.disabled, false);
  assert.equal(retry.attributes.has("aria-busy"), false);
  assert.equal(recovery.dataset.retryCount, "1");
  h.setInvoke(async () => ({ blocked: true, recoveryDirectory: "fixture", issues: [] }));
  await retry.onclick();
  assert.equal(recovery.dataset.retryCount, "2");
});

test("copied details list every recovery problem and report omitted ones", async () => {
  const h = recoveryUi(async () => {});
  h.fire("recovery-required", {
    blocked: true, recoveryDirectory: "fixture", omittedIssueCount: 1,
    issues: [{ workflow: "save", message: "first" }, { workflow: "filenameRename", message: "second" }],
  });
  assert.equal(h.elements.summary.textContent, "3 unresolved recovery problems.");
  let copied;
  h.setInvoke(async (_command, args) => { copied = args.text; });
  await h.elements.copyDetails.onclick();
  assert.equal(copied, "Recovery folder: fixture\nSave: first\nFilename rename: second\n1 more recovery problem was omitted.");
});
