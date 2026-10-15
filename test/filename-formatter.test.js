import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the Vauta toolbar Tools menu opens one Automatic Filename Formatter window", async () => {
  const [html, source, rust] = await Promise.all([
    readFile(path.join(projectRoot, "index.html"), "utf8"),
    readFile(path.join(projectRoot, "main.js"), "utf8"),
    readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8"),
  ]);
  assert.match(html, /id="tools-menu-action"[^>]*aria-label="Tools"[^>]*aria-haspopup="menu"/);
  assert.match(html, /id="tools-menu"[^>]*role="menu"[\s\S]+?data-tool="filename-formatter"[\s\S]+?Automatic Filename Formatter…/);
  assert.doesNotMatch(html, /experimental-badge/);
  assert.match(html, /id="tools-menu-action"[^>]*aria-label="Tools"[\s\S]+?<svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true"><path/);
  assert.match(source, /data-tool="filename-formatter"[\s\S]+?invoke\("open_filename_formatter"\)/);
  assert.doesNotMatch(rust, /SubmenuBuilder::with_id\(app, "tools", "Tools"\)/);
  assert.match(rust, /get_webview_window\("filename-formatter"\)[\s\S]+?window\.set_focus\(\)/);
  assert.match(rust, /WebviewUrl::App\("formatter\.html"\.into\(\)\)/);
  assert.match(rust, /\.title\("Automatic Filename Formatter"\)/);
});

test("the formatter previews automatically and reserves its warning for disk changes", async () => {
  const html = await readFile(path.join(projectRoot, "formatter.html"), "utf8");
  const source = await readFile(path.join(projectRoot, "formatter.js"), "utf8");
  assert.match(html, /id="warning-modal"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /id="warning-modal"[^>]*class="[^"]*hidden/);
  assert.match(html, /id="warning-description">This changes filenames on disk\. Vauta cannot undo these changes\.<\/p>/);
  assert.doesNotMatch(html, /id="(?:experimental-badge|review-names|copy-report)"/);
  assert.doesNotMatch(html, /Build filenames from|Open files use their tags currently saved|Choose music and review the scheme|Nothing has been reviewed/);
  assert.match(html, /id="filename-scheme" value="\{Artist\} - \{Title\}"/);
  for (const field of ["Artist", "Title", "Album", "AlbumArtist", "Genre", "TrackNumber"]) {
    assert.match(html, new RegExp(`data-field="${field}"`));
  }
  assert.match(html, /id="use-open-files"[^>]*>Use files open in Vauta</);
  assert.match(html, /id="add-files"[^>]*>Add files…</);
  assert.match(html, /id="add-folders"[^>]*>Add folders…</);
  assert.match(html, /id="clear-sources"[^>]*>Clear</);
  assert.match(html, /Preview filenames/);
  assert.match(html, /Uses tags saved on disk\./);
  assert.match(html, /id="retry-problems"/);
  assert.match(html, /id="row-context-menu"[^>]*role="menu"/);
  assert.match(html, /id="remove-context-track"[^>]*role="menuitem"/);
  assert.match(source, /"select_audio_files"/);
  assert.match(source, /invoke\("collect_filename_sources"/);
  assert.match(source, /invoke\("request_editor_paths"/);
  assert.match(source, /invoke\("plan_filename_renames"/);
  assert.match(source, /invoke\("apply_filename_rename_plan"/);
});

test("every formatter close route uses the guarded native close command", async () => {
  const [source, rust] = await Promise.all([
    readFile(path.join(projectRoot, "formatter.js"), "utf8"),
    readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8"),
  ]);
  assert.match(source, /async function requestFormatterClose\(\)[\s\S]+?state\.applying[\s\S]+?invoke\("close_filename_formatter"\)/);
  assert.match(source, /onCloseRequested\(event => \{[\s\S]+?event\.preventDefault\(\);[\s\S]+?requestFormatterClose\(\)/);
  assert.doesNotMatch(source, /cancel-warning"\)\.onclick[^\n]*requestFormatterClose/);
  assert.match(rust, /fn close_filename_formatter\([\s\S]+?is_active\(FileMutationKind::FilenameRename\)[\s\S]+?get_webview_window\("filename-formatter"\)[\s\S]+?\.destroy\(\)/);
});

test("open editor tracks synchronize after a committed external rename", async () => {
  const source = await readFile(path.join(projectRoot, "main.js"), "utf8");
  assert.match(source, /listenWithRetry\("formatter-paths-request"[\s\S]+?state\.tracks\.map\(track => track\.path\)/);
  assert.match(source, /listenWithRetry\("filename-rename-started"[\s\S]+?filenameRenameInProgress = true/);
  assert.match(source, /listenWithRetry\("filename-rename-finished"[\s\S]+?applyFilenameRenameMappings/);
  assert.match(source, /if \(filenameRenameInProgress\) \{[\s\S]+?Finishing filename changes before closing/);
});

test("the formatter window is packaged and receives only the existing narrow capability", async () => {
  const config = JSON.parse(await readFile(path.join(projectRoot, "src-tauri", "tauri.conf.json"), "utf8"));
  const capability = JSON.parse(await readFile(path.join(projectRoot, "src-tauri", "capabilities", "default.json"), "utf8"));
  for (const asset of ["../formatter.html", "../formatter.js", "../formatter.css"]) {
    assert(config.build.frontendDist.includes(asset), `${asset} is not packaged`);
  }
  assert(capability.windows.includes("filename-formatter"));
  assert.deepEqual(capability.permissions, ["core:default", "core:window:allow-start-dragging"]);
});
