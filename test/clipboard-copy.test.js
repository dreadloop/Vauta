import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("copying a selection spanning multiple rows is blocked", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const copyHandler = source.match(/window\.addEventListener\("copy",[\s\S]+?\n\}, true\);/)?.[0];

  assert(copyHandler, "copy handler was not found");
  const multiRowBranch = copyHandler.match(/if \(bounds && bounds\.firstRow !== bounds\.lastRow\) \{[\s\S]+?\n  \}/)?.[0];

  assert(multiRowBranch, "multi-row copy guard was not found");
  assert.match(multiRowBranch, /e\.preventDefault\(\)/);
  assert.match(multiRowBranch, /status\("Copying selections across multiple rows is not supported\."\)/);
  assert.match(multiRowBranch, /return/);
  assert(
    copyHandler.indexOf(multiRowBranch) < copyHandler.indexOf('e.clipboardData?.setData("text/plain", selectedText())'),
    "multi-row selections must be rejected before clipboard data is written",
  );
});

test("pasting a horizontal selection repeats it across selected rows", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const pasteHandler = source.match(/window\.addEventListener\("paste",[\s\S]+?\n\}, true\);/)?.[0];

  assert(pasteHandler, "paste handler was not found");
  assert.match(pasteHandler, /const targetRows = \[\.\.\.new Set\(selectedTargets\(\)\.map\(\(\{ row \}\) => row\)\)\]/);
  assert.match(pasteHandler, /matrix\.length === 1[\s\S]+?targetRows\.map\(row => \(\{ row, values: matrix\[0\] \}\)\)/);
  assert.match(pasteHandler, /matrix\.map\(\(values, rowOffset\) => \(\{ row: bounds\.firstRow \+ rowOffset, values \}\)\)/);
});
