import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("copying a selection spanning multiple rows is blocked", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const copyCommand = source.match(/async function copySelection\([\s\S]+?\n\}/)?.[0];

  assert(copyCommand, "copy command was not found");
  const multiRowBranch = copyCommand.match(/if \(bounds && bounds\.firstRow !== bounds\.lastRow\) \{[\s\S]+?\n  \}/)?.[0];

  assert(multiRowBranch, "multi-row copy guard was not found");
  assert.match(multiRowBranch, /status\("Copying selections across multiple rows is not supported\."\)/);
  assert.match(multiRowBranch, /return/);
  assert(
    copyCommand.indexOf(multiRowBranch) < copyCommand.indexOf('clipboardData.setData("text/plain", text)'),
    "multi-row selections must be rejected before clipboard data is written",
  );
  assert.match(source, /void copySelection\(e\.clipboardData\)/);
  assert.match(source, /write_text_to_clipboard/);
});

test("text copy rejects an oversized serialization before writing clipboard data", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const copyCommand = source.match(/async function copySelection\([\s\S]+?\n\}/)?.[0];

  assert(copyCommand, "copy command was not found");
  assert.match(source, /return serializeSelectedText\(state\.tracks, state\.selected, editable, bounds\)/);
  const limitGuard = copyCommand.indexOf("if (!serialized.ok)");
  assert(limitGuard >= 0, "copy must handle a bounded serialization failure");
  assert(limitGuard < copyCommand.indexOf('clipboardData.setData("text/plain", text)'), "copy must reject before browser clipboard writes");
  assert(limitGuard < copyCommand.indexOf('invoke("write_text_to_clipboard", { text })'), "copy must reject before native clipboard writes");
});

test("text pasting delegates behavior to the tested track-state workflow", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const pasteCommand = source.match(/function pasteText\([\s\S]+?\n\}/)?.[0];

  assert(pasteCommand, "text paste command was not found");
  assert.match(pasteCommand, /parseClipboardText\(text\)/);
  assert.match(pasteCommand, /pasteTrackUpdates\(snapshot\.tracks, snapshot\.targets, snapshot\.fields, snapshot\.bounds, matrix\)/);
});
