import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-frontend-names.mjs", import.meta.url));

async function scan(t, source) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vauta-names-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "helper.js"), "export function countText(count) { return String(count); }\n");
  const entry = path.join(directory, "entry.js");
  await writeFile(entry, source);
  return spawnSync(process.execPath, [script, entry], { encoding: "utf8" });
}

test("the name scan accepts untyped code whose names are all defined", async t => {
  const result = await scan(t, 'import { countText } from "./helper.js";\nconst box = {};\nbox.label = countText(2);\ndocument.title = box.label;\n');
  assert.equal(result.status, 0, result.stderr);
});

for (const [problem, source, expected] of [
  ["a missing import", "document.title = countText(2);\n", /entry\.js.*countText/],
  ["a missing shorthand value", "export const helpers = { countText };\n", /entry\.js.*countText/],
  ["an import the module does not export", 'import { countTxt } from "./helper.js";\ncountTxt(2);\n', /entry\.js.*countTxt/],
  ["an import of a missing file", 'import { countText } from "./missing.js";\ncountText(2);\n', /entry\.js.*missing\.js/],
  ["a syntax error", "const = 2;\n", /entry\.js/],
]) {
  test(`the name scan reports ${problem}`, async t => {
    const result = await scan(t, source);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  });
}
