import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// These commands open native dialogs or hand work to blocking workers, and no unit
// test can observe which thread ran them. The conversion and export results have
// their own Rust tests in artwork.rs; these source checks pin where they run.
test("native file dialogs start from the shared async dialog builder", async () => {
  const lib = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const builder = lib.match(/pub\(crate\) fn file_dialog\(window: &tauri::WebviewWindow\) -> rfd::AsyncFileDialog \{[\s\S]+?\n\}/)?.[0];
  assert(builder, "the shared file dialog builder was not found");
  assert.match(builder, /rfd::AsyncFileDialog::new\(\)/);
  assert.match(builder, /#\[cfg\(not\(target_os = "macos"\)\)\]\s*let dialog = dialog\.set_parent\(window\);/);

  // A synchronous command runs on the main thread, and on Linux a dialog there
  // freezes the window until it closes.
  for (const file of ["lib.rs", "import.rs", "artwork.rs"]) {
    const source = await readFile(path.join(projectRoot, "src-tauri", "src", file), "utf8");
    assert.doesNotMatch(source, /\bFileDialog::new\(|rfd::FileDialog|use rfd::/, `${file} must open dialogs through file_dialog`);
  }
  const imports = await readFile(path.join(projectRoot, "src-tauri", "src", "import.rs"), "utf8");
  for (const [command, pick] of [["select_directories", "pick_folders"], ["select_audio_files", "pick_files"]]) {
    const body = imports.match(new RegExp(`#\\[tauri::command\\]\\npub\\(crate\\) async fn ${command}\\(\\s*window: tauri::WebviewWindow,?\\s*\\)[\\s\\S]+?\\n\\}`))?.[0];
    assert(body, `asynchronous ${command} command was not found`);
    assert.match(body, new RegExp(`file_dialog\\(&window\\)[\\s\\S]*?\\.${pick}\\(\\)\\s*\\.await\\b`));
  }
});

test("cover-art dialogs stay asynchronous while native windows are open", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "artwork.rs"), "utf8");

  const picker = source.match(
    /#\[tauri::command\]\npub\(crate\) async fn select_cover_art\(\s*window: tauri::WebviewWindow,?\s*\)[\s\S]+?\n\}/,
  )?.[0];
  assert(picker, "asynchronous cover-art picker command was not found");
  assert.match(picker, /file_dialog\(&window\)/);
  assert.match(picker, /\.pick_file\(\)[\s\S]*?\.await\b/);
  assert.doesNotMatch(picker, /\bFileDialog::new\(/);

  const exporter = source.match(
    /#\[tauri::command\]\npub\(crate\) async fn extract_cover_art\(\s*window: tauri::WebviewWindow,\s*source_path: String,?\s*\)[\s\S]+?\n\}/,
  )?.[0];
  assert(exporter, "asynchronous cover-art export command was not found");
  assert.match(exporter, /file_dialog\(&window\)/);
  assert.match(exporter, /\.save_file\(\)[\s\S]*?\.await\b/);
  assert.doesNotMatch(exporter, /\bFileDialog::new\(/);
});

test("cover-art decode and export work stays on blocking workers", async () => {
  const source = await readFile(path.join(projectRoot, "src-tauri", "src", "artwork.rs"), "utf8");

  const picker = source.match(
    /#\[tauri::command\]\npub\(crate\) async fn select_cover_art\(\s*window: tauri::WebviewWindow,?\s*\)[\s\S]+?\n\}/,
  )?.[0];
  assert(picker, "asynchronous cover-art picker command was not found");
  assert.match(picker, /spawn_blocking\(move \|\| \{[\s\S]+?read_artwork_file\(path\)\?[\s\S]+?convert_to_jpeg\(&bytes\)\.map\(Some\)/);

  const exporter = source.match(
    /#\[tauri::command\]\npub\(crate\) async fn extract_cover_art\(\s*window: tauri::WebviewWindow,\s*source_path: String,?\s*\)[\s\S]+?\n\}/,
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
