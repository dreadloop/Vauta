import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const backend = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const cargo = await readFile(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8");

test("macOS Open uses one native picker for MP3 files and folders", () => {
  assert.match(source, /const isMacOS = navigator\.platform\.startsWith\("Mac"\)/);
  assert.match(source, /if \(isMacOS\) return selectImportPaths\("select_music_paths"/);
  assert.match(source, /if \(key === "o"\) \{ event\.preventDefault\(\); void openMusic\(\); \}/);

  assert.match(backend, /fn select_music_paths_on_macos\(\)[\s\S]+?setCanChooseFiles\(true\)[\s\S]+?setCanChooseDirectories\(true\)[\s\S]+?setAllowsMultipleSelection\(true\)/);
  assert.match(backend, /setAllowedFileTypes\(Some\(&allowed_types\)\)/);
  assert.match(backend, /fn select_music_paths\(\) -> Result<Option<Vec<String>>, String>/);
  assert.match(cargo, /features = \[[^\]]*"NSOpenPanel"/);
});

test("other platforms keep a simplified chooser and direct empty-state actions", () => {
  const modal = html.match(/<div id="open-modal"[\s\S]+?<\/div><\/div>/)?.[0] || "";

  assert.match(modal, /aria-label="Open music"/);
  assert.match(modal, /id="pick-files">File\(s\)<\/button>/);
  assert.match(modal, /id="pick-folders">Folder\(s\)<\/button>/);
  assert.doesNotMatch(modal, /<h2|<p|class="primary"|MP3 file/);

  assert.match(html, /id="other-platform-empty-actions" class="empty-actions hidden"[\s\S]+?id="pick-files-empty"[\s\S]+?id="pick-folders-empty"/);
  assert.match(source, /openModal[\s\S]+?if \(isMacOS\)[\s\S]+?showModal\(openModal\)/);
  assert.match(source, /\$\("#pick-files-empty"\)\.onclick = selectFiles/);
  assert.match(source, /\$\("#pick-folders-empty"\)\.onclick = selectFolders/);
});

test("native picker requests are guarded against overlapping dialogs", () => {
  assert.match(source, /let nativePickerOpen = false/);
  assert.match(source, /if \(nativePickerOpen\) return/);
  assert.match(source, /finally \{\s+nativePickerOpen = false/);
});
