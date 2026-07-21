import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("disk-heavy saving runs outside the Tauri command thread", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const command = source.match(/#\[tauri::command\]\nasync fn save_tracks\([\s\S]+?\n\}/)?.[0];

  assert(command, "asynchronous save command was not found");
  assert.match(command, /tauri::async_runtime::spawn_blocking/);
  assert.match(command, /save_tracks_blocking\(tracks, job_id, app\)/);
});
