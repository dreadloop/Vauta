import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("every artwork paste entry point uses the native clipboard pipeline", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const pasteCommand = source.match(/async function pasteSelectionImpl\([\s\S]+?\n\}/)?.[0];

  assert(pasteCommand, "paste command was not found");
  assert.match(pasteCommand, /const path = await invoke\("paste_cover_art_from_clipboard"\)/);
  assert.match(source, /await prepareCoverChange\(coverTracks, "replace"\)/);
  assert.match(pasteCommand, /Processing pasted artwork/);
  assert.doesNotMatch(source, /clipboardImage|Clipboard artwork is larger than 32 MB|save_temp_image_from_bytes/);
  assert.match(source, /const text = clipboardData[\s\S]+?clipboardData\.getData\("text\/plain"\)[\s\S]+?read_text_from_clipboard/);
});

test("artwork paste keeps the tracks selected when the paste began", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const pasteCommand = source.match(/async function pasteSelectionImpl\([\s\S]+?\n\}/)?.[0];

  assert(pasteCommand, "paste command was not found");
  const snapshotIndex = source.indexOf("const snapshot = clipboardSelectionSnapshot()");
  const firstAwaitIndex = source.indexOf('await invoke("paste_cover_art_from_clipboard")');
  assert(snapshotIndex >= 0 && snapshotIndex < firstAwaitIndex, "paste targets must be captured before asynchronous work");
  assert.match(source, /snapshot\.tracks\[row\]/);
  assert.match(source, /state\.tracksById\.get\(track\.id\) === track/);
});
