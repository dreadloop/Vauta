import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("close requests made during a save are handled after it finishes", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const closeHandler = source.match(/function requestAppClose\(\) \{[\s\S]+?\n\}/)?.[0];
  const saveFunction = source.match(/async function saveAll\([\s\S]+?\n\}/)?.[0];

  assert(closeHandler, "close handler was not found");
  assert(saveFunction, "save function was not found");
  assert.match(closeHandler, /if \(savingChanges\) \{[\s\S]+?closeRequestedAfterSave = true;[\s\S]+?Finishing the current save before closing/);
  assert.match(saveFunction, /savingChanges = false;[\s\S]+?continueQueuedClose\(\);/);
  assert.match(source, /function continueQueuedClose\(\) \{[\s\S]+?save-error-modal[\s\S]+?closeRequestedAfterSave = false;[\s\S]+?requestAppClose\(\);/);
  assert.match(source, /close-save-errors[\s\S]+?continueQueuedClose\(\)/);
});
