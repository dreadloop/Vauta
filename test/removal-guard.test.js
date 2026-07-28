import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("context-menu removal uses the guarded removal workflow", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const contextHandler = source.match(/contextMenu\.addEventListener\("click",[\s\S]+?\n\}\);/)?.[0];

  assert(contextHandler, "context-menu click handler was not found");
  assert.match(contextHandler, /action === "remove"\) requestTrackRemoval\(/);
  assert.match(contextHandler, /selectedRows\(\)\.map\(row => state\.tracks\[row\]\)/);
  assert.doesNotMatch(contextHandler, /action === "remove"\) remove(?:Rows|Tracks)/);
});
