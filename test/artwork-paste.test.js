import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("artwork paste uses compact base64 IPC that survives Tauri's fallback transport", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const pasteHandler = source.match(/window\.addEventListener\("paste",[\s\S]+?\n\}, true\);/)?.[0];

  assert(pasteHandler, "paste handler was not found");
  assert.match(source, /reader\.readAsDataURL\(file\)/);
  assert.match(pasteHandler, /invoke\("save_temp_image_from_bytes", \{ data: await fileAsBase64\(file\) \}\)/);
  assert.match(pasteHandler, /await preserveOriginalCovers\(coverTracks\)/);
  assert.doesNotMatch(pasteHandler, /Uint8Array\(/);
  assert.doesNotMatch(pasteHandler, /Array\.from\(/);
  assert.match(pasteHandler, /Processing pasted artwork/);
});

test("artwork paste keeps the tracks selected when the paste began", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const pasteHandler = source.match(/window\.addEventListener\("paste",[\s\S]+?\n\}, true\);/)?.[0];
  const coverPasteBranch = pasteHandler?.match(/if \(activeKey === "coverPath"[\s\S]+?\n    return;\n  \}/)?.[0];

  assert(coverPasteBranch, "cover-art paste branch was not found");
  const snapshotIndex = coverPasteBranch.indexOf("const coverTargetIds");
  const firstAwaitIndex = coverPasteBranch.indexOf("await clipboardImage");
  assert(snapshotIndex >= 0 && snapshotIndex < firstAwaitIndex, "paste targets must be captured before asynchronous work");
  assert.match(coverPasteBranch, /state\.tracks\.filter\(track => coverTargetIds\.has\(track\.id\)\)/);
  assert.equal((coverPasteBranch.match(/selectedTargets\(\)/g) || []).length, 1);
});
