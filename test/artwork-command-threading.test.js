import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// These commands open native dialogs or hand work to blocking workers, and no unit
// test can observe which thread ran them. The conversion and export results have
// their own Rust tests in artwork.rs; these source checks pin where they run.
test("cover-art dialogs stay asynchronous while native windows are open", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "artwork.rs"), "utf8");

  const picker = source.match(
    /#\[tauri::command\]\npub\(crate\) async fn select_cover_art\(\)[\s\S]+?\n\}/,
  )?.[0];
  assert(picker, "asynchronous cover-art picker command was not found");
  assert.match(picker, /AsyncFileDialog::new\(\)/);
  assert.match(picker, /\.pick_file\(\)[\s\S]*?\.await\b/);
  assert.doesNotMatch(picker, /\bFileDialog::new\(/);

  const exporter = source.match(
    /#\[tauri::command\]\npub\(crate\) async fn extract_cover_art\(source_path: String\)[\s\S]+?\n\}/,
  )?.[0];
  assert(exporter, "asynchronous cover-art export command was not found");
  assert.match(exporter, /AsyncFileDialog::new\(\)/);
  assert.match(exporter, /\.save_file\(\)[\s\S]*?\.await\b/);
  assert.doesNotMatch(exporter, /\bFileDialog::new\(/);
});

test("cover-art decode and export work stays on blocking workers", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "artwork.rs"), "utf8");

  const picker = source.match(
    /#\[tauri::command\]\npub\(crate\) async fn select_cover_art\(\)[\s\S]+?\n\}/,
  )?.[0];
  assert(picker, "asynchronous cover-art picker command was not found");
  assert.match(picker, /spawn_blocking\(move \|\| \{[\s\S]+?read_artwork_file\(path\)\?[\s\S]+?convert_to_jpeg\(&bytes\)\.map\(Some\)/);

  const exporter = source.match(
    /#\[tauri::command\]\npub\(crate\) async fn extract_cover_art\(source_path: String\)[\s\S]+?\n\}/,
  )?.[0];
  assert(exporter, "asynchronous cover-art export command was not found");
  assert.match(exporter, /spawn_blocking\(move \|\| \{[\s\S]+?session_cover_source\(&source_path\)\?[\s\S]+?Ok::<_, String>\(\(source, filter_name, extension\)\)/);
  assert.match(exporter, /spawn_blocking\(move \|\| \{[\s\S]+?export_cover_art_to_path\(source, &destination\)\?/);
});

test("dropped artwork normalization runs entirely on a blocking worker", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "artwork.rs"), "utf8");
  const dropped = source.match(
    /#\[tauri::command\]\npub\(crate\) async fn save_temp_image_from_path\(path: String\)[\s\S]+?\n\}/,
  )?.[0];

  assert(dropped, "asynchronous dropped-image command was not found");
  assert.match(dropped, /spawn_blocking\(move \|\| \{\s*let path = validated_dropped_image_path\(path\)\?;\s*convert_to_jpeg\(&read_artwork_file\(path\)\?\)\s*\}\)/);
  assert.doesNotMatch(dropped, /Dialog/);
});
