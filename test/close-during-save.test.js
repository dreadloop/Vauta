import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { closeFlowHarness } from "./helpers/close-flow.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// saveAll calls continueQueuedClose after it clears savingChanges. The desktop
// journey "Vauta deferred a native close request until an in-flight save
// committed" (runCloseDuringSave) covers that call.

test("a close request made during a save waits, then closes once the save finishes", () => {
  const h = closeFlowHarness();
  h.context.savingChanges = true;
  h.requestClose();
  assert.deepEqual(h.statuses(), ["Finishing the save before closing…"]);
  assert.equal(h.closeQueued(), true);
  assert.equal(h.quits(), 0);
  assert.equal(h.promptShown(), false);

  h.continueQueuedClose();
  assert.equal(h.quits(), 0, "a close that is still waiting on the save does not run");
  assert.equal(h.closeQueued(), true);

  h.context.savingChanges = false;
  h.continueQueuedClose();
  assert.equal(h.closeQueued(), false, "the queued close is consumed");
  assert.equal(h.quits(), 1, "a clean editor quits");
});

test("a queued close asks about unsaved changes after the save finishes", () => {
  const h = closeFlowHarness({ tracks: [{ dirty: true }] });
  h.context.savingChanges = true;
  h.requestClose();
  h.context.savingChanges = false;
  h.continueQueuedClose();
  assert.equal(h.promptShown(), true);
  assert.equal(h.quits(), 0);
});

test("a queued close waits while save errors are showing and resumes when they are dismissed", () => {
  const h = closeFlowHarness({ saveErrorsOpen: true });
  h.context.savingChanges = true;
  h.requestClose();
  h.context.savingChanges = false;
  h.continueQueuedClose();
  assert.equal(h.quits(), 0);
  assert.equal(h.closeQueued(), true);
  assert.equal(h.statuses().at(-1), "Save finished with errors. Review them before closing.");

  h.dismissSaveErrors();
  assert.equal(h.context.saveFailureRecords.length, 0);
  assert.equal(h.closeQueued(), false);
  assert.equal(h.quits(), 1);
});

test("Escape closes the save errors as Close does, and a prompt above them takes Escape first", () => {
  const h = closeFlowHarness({ saveErrorsOpen: true });
  h.context.saveErrorModal.press({ target: h.context.saveErrorModal });
  assert.equal(h.context.saveFailureRecords.length, 1, "a backdrop press keeps the retry choices");

  h.$("#close-modal").classes.delete("hidden");
  assert.equal(h.press("Escape").defaultPrevented, false, "the dialog on top owns Escape");
  assert.equal(h.context.saveFailureRecords.length, 1);

  h.$("#close-modal").classes.add("hidden");
  assert.equal(h.press("Escape").defaultPrevented, true);
  assert.equal(h.context.saveFailureRecords.length, 0);
  assert.equal(h.context.saveErrorModal.classes.has("hidden"), true);
});

test("close requests also wait for an external filename transaction", () => {
  const h = closeFlowHarness();
  h.context.filenameRenameInProgress = true;
  h.requestClose();
  assert.deepEqual(h.statuses(), ["Finishing filename changes before closing…"]);
  assert.equal(h.quits(), 0);
  assert.equal(h.closeQueued(), true);

  h.fire("filename-rename-finished", { renamed: [] });
  assert.equal(h.context.filenameRenameInProgress, false);
  assert.equal(h.closeQueued(), false, "the finished rename resumes the queued close");
  assert.equal(h.quits(), 1);
});

test("a native quit is declined while the app must stay open, and only then", () => {
  const clean = closeFlowHarness();
  clean.fire("exit-requested");
  assert.equal(clean.quits(), 1);
  assert.equal(clean.declines(), 0);

  const dirty = closeFlowHarness({ tracks: [{ dirty: true }] });
  dirty.fire("exit-requested");
  assert.equal(dirty.promptShown(), true);
  assert.equal(dirty.declines(), 1);
  dirty.fire("exit-requested");
  assert.equal(dirty.declines(), 2, "a repeat behind the open prompt is answered too");
  assert.equal(dirty.quits(), 0);

  const invalid = closeFlowHarness();
  invalid.context.finishActiveEdit = () => false;
  invalid.fire("exit-requested");
  assert.equal(invalid.declines(), 1, "input that cannot be committed keeps the app open");

  for (const flag of ["saveWaiting", "savingChanges", "revertingSelection", "filenameRenameInProgress"]) {
    const busy = closeFlowHarness();
    busy.context[flag] = true;
    busy.fire("exit-requested");
    assert.equal(busy.declines(), 1, flag);
    assert.equal(busy.closeQueued(), true, flag);
    assert.equal(busy.quits(), 0, flag);
  }
});

test("the Rust exit gate and the filename transaction guard stay in place", async () => {
  // FileMutationGuard::new needs a live AppHandle, so no Rust unit test can run
  // the formatter's rename claim. The deferred-exit rule itself is covered by
  // mutation_lifecycle_defers_exit_until_the_active_operation_finishes in session.rs.
  const formatter = await readFile(path.join(projectRoot, "src-tauri", "src", "filename_formatter.rs"), "utf8");
  assert.match(formatter, /FileMutationGuard::new\([\s\S]+?FileMutationKind::FilenameRename/);
});
