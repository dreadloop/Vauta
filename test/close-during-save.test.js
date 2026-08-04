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
  assert.match(source, /function continueQueuedClose\(\) \{[\s\S]+?saveErrorModal\.classList[\s\S]+?closeRequestedAfterSave = false;[\s\S]+?requestAppClose\(\);/);
  assert.match(source, /close-save-errors[\s\S]+?continueQueuedClose\(\)/);
});

test("close requests also wait for an external filename transaction", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const rust = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const formatter = await readFile(path.join(projectRoot, "src-tauri", "src", "filename_formatter.rs"), "utf8");
  const closeHandler = source.match(/function requestAppClose\(\) \{[\s\S]+?\n\}/)?.[0];
  assert.match(closeHandler, /if \(filenameRenameInProgress\) \{[\s\S]+?closeRequestedAfterSave = true;[\s\S]+?Finishing filename changes before closing/);
  assert.match(source, /listen\("filename-rename-finished"[\s\S]+?filenameRenameInProgress = false;[\s\S]+?continueQueuedClose\(\)/);
  assert.match(rust, /filename_rename_active[\s\S]+?exit_after_filename_rename/);
  assert.match(rust, /if mutations\.filename_rename_active\.load\(Ordering::Acquire\)[\s\S]+?exit_after_filename_rename[\s\S]+?return Ok\(\(\)\)/);
  assert.match(formatter, /exit_after_rename\.swap\(false, Ordering::AcqRel\)[\s\S]+?approved[\s\S]+?app\.exit\(0\)/);
});
