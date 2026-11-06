import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// save_tracks and save_tracks_blocking take a live AppHandle (journal directory and
// progress events), so no Rust unit test can run them. These source checks pin the
// threading and progress rules; the staged-save results themselves are covered by
// the save_transaction tests and the desktop save journeys.
test("disk-heavy saving runs outside the Tauri command thread", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "save_transaction.rs"), "utf8");
  const command = source.match(/#\[tauri::command\]\n(?:pub\(crate\) )?async fn save_tracks\([\s\S]+?\n\}/)?.[0];

  assert(command, "asynchronous save command was not found");
  assert.match(command, /tauri::async_runtime::spawn_blocking/);
  assert.match(command, /save_tracks_blocking\(admission\.tracks, job_id, app\.clone\(\)\)/);
});

test("save progress counts only tracks that reached installation", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "save_transaction.rs"), "utf8");
  const saveWorker = source.match(/fn save_tracks_blocking\([\s\S]+?\n\}/)?.[0];

  assert(saveWorker, "blocking save worker was not found");
  assert.match(saveWorker, /let install_total = prepared\.len\(\);/);
  assert.match(saveWorker, /completed: 0,[\s\S]+?total: install_total/);
  assert.match(saveWorker, /completed: installed \+ 1,[\s\S]+?total: install_total/);
  assert.doesNotMatch(saveWorker, /let total = tracks\.len\(\);/);
});

test("save staging runs on bounded worker threads while keeping result order", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "save_transaction.rs"), "utf8");
  const saveWorker = source.match(/fn save_tracks_blocking\([\s\S]+?\n\}/)?.[0];

  assert(saveWorker, "blocking save worker was not found");
  assert.match(saveWorker, /std::thread::scope/);
  assert.match(saveWorker, /std::thread::available_parallelism\(\)[\s\S]+?\.clamp\(1, 8\)/);
  assert.match(saveWorker, /\(0\.\.tracks\.len\(\)\)\.map\(\|_\| None\)\.collect::<Vec<_>>\(\)/);
  assert.match(saveWorker, /results[\s\S]+?\.lock\(\)[\s\S]+?unwrap_or_else\(std::sync::PoisonError::into_inner\)\[index\] = Some\(result\)/);
});
