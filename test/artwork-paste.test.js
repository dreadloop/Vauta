import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("artwork paste sends the image through Tauri's raw binary IPC transport", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const pasteCommand = source.match(/async function pasteSelection\([\s\S]+?\n\}/)?.[0];

  assert(pasteCommand, "paste command was not found");
  assert.match(source, /return await file\.arrayBuffer\(\)/);
  assert.match(pasteCommand, /invoke\("save_temp_image_from_bytes", await clipboardImageBytes\(file\)\)/);
  assert.match(source, /await preserveOriginalCovers\(coverTracks\)/);
  assert.doesNotMatch(source, /readAsDataURL/);
  assert.doesNotMatch(source, /fileAsBase64/);
  assert.doesNotMatch(pasteCommand, /Array\.from\(/);
  assert.match(pasteCommand, /Processing pasted artwork/);
  assert.match(pasteCommand, /paste_cover_art_from_clipboard/);
});

test("the artwork command accepts raw IPC bytes without a Base64 dependency", async () => {
  const backend = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const manifest = await readFile(path.join(projectRoot, "src-tauri", "Cargo.toml"), "utf8");
  const config = JSON.parse(await readFile(path.join(projectRoot, "src-tauri", "tauri.conf.json"), "utf8"));

  assert.match(backend, /async fn save_temp_image_from_bytes\(request: tauri::ipc::Request<'_>\)/);
  assert.match(backend, /artwork_bytes_from_ipc\(request\.body\(\)\)/);
  assert.doesNotMatch(backend, /decode_artwork_base64|BASE64_STANDARD/);
  assert.doesNotMatch(manifest, /^base64\s*=/m);
  assert.match(config.app.security.csp, /connect-src[^;]*\bipc:/);
  assert.match(config.app.security.csp, /connect-src[^;]*http:\/\/ipc\.localhost/);
});

test("artwork paste keeps the tracks selected when the paste began", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const pasteCommand = source.match(/async function pasteSelection\([\s\S]+?\n\}/)?.[0];

  assert(pasteCommand, "paste command was not found");
  const snapshotIndex = pasteCommand.indexOf("const snapshot = clipboardSelectionSnapshot()");
  const firstAwaitIndex = pasteCommand.indexOf("await clipboardImage");
  assert(snapshotIndex >= 0 && snapshotIndex < firstAwaitIndex, "paste targets must be captured before asynchronous work");
  assert.match(source, /snapshot\.tracks\[row\]/);
  assert.match(source, /state\.tracksById\.get\(track\.id\) === track/);
});
