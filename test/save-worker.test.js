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

test("installation progress counts only tracks that reached it, and staging reports as preparing", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "save_transaction.rs"), "utf8");
  const saveWorker = source.match(/fn save_tracks_blocking\([\s\S]+?\n\}/)?.[0];

  assert(saveWorker, "blocking save worker was not found");
  assert.match(saveWorker, /let install_total = prepared\.len\(\);/);
  const reports = [...saveWorker.matchAll(/emit_save_progress\(([\s\S]+?)\);/g)].map(match => match[1].replace(/\s+/g, " ").replace(/^ |,? $/g, ""));
  assert.deepEqual(reports, [
    "&app, &job_id, SavePhase::Preparing, completed, tracks.len()",
    "&app, &job_id, SavePhase::Installing, 0, install_total",
    "&app, &job_id, SavePhase::Installing, installed + 1, install_total",
  ]);
});

// The Rust test staging_reports_every_attempt_in_order_and_keeps_results_index_ordered
// covers result order; how many threads run is visible only in the source.
test("save staging runs on bounded worker threads", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "save_transaction.rs"), "utf8");
  const staging = source.match(/fn stage_tracks\([\s\S]+?\n\}/)?.[0];

  assert(staging, "staging worker was not found");
  assert.match(staging, /std::thread::scope/);
  assert.match(staging, /std::thread::available_parallelism\(\)[\s\S]+?\.clamp\(1, 8\)/);
  assert.match(staging, /for _ in 0\.\.worker_count/);
});
