import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const styles = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const backend = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const cargo = await readFile(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8");

test("macOS Open uses one native picker for supported audio files and folders", () => {
  assert.match(source, /const isMacOS = navigator\.platform\.startsWith\("Mac"\)/);
  assert.match(source, /if \(isMacOS\) return selectImportPaths\("select_music_paths"/);
  assert.match(source, /if \(key === "o"\) \{ event\.preventDefault\(\); void openMusic\(\); \}/);

  assert.match(backend, /fn select_music_paths_on_macos\(\)[\s\S]+?setCanChooseFiles\(true\)[\s\S]+?setCanChooseDirectories\(true\)[\s\S]+?setAllowsMultipleSelection\(true\)/);
  assert.doesNotMatch(backend, /setAllowedFileTypes|setAllowedContentTypes/);
  assert.match(backend, /fn select_music_paths\(\) -> Result<Option<Vec<String>>, String>/);
  assert.match(cargo, /features = \[[^\]]*"NSOpenPanel"/);
});

test("other platforms keep a simplified chooser and direct empty-state actions", () => {
  const modal = html.match(/<div id="open-modal"[\s\S]+?<\/div><\/div>/)?.[0] || "";

  assert.match(modal, /aria-label="Open music"/);
  assert.match(modal, /id="pick-files">Open files…<\/button>/);
  assert.match(modal, /id="pick-folders">Open folders…<\/button>/);
  assert.doesNotMatch(modal, /<h2|<p|class="primary"|MP3 file/);

  assert.match(html, /id="other-platform-empty-actions" class="empty-actions hidden"[\s\S]+?id="pick-files-empty"[\s\S]+?id="pick-folders-empty"/);
  assert.match(source, /openModal[\s\S]+?if \(isMacOS\)[\s\S]+?showModal\(openModal\)/);
  assert.match(source, /pickFilesEmpty\.onclick = selectFiles/);
  assert.match(source, /pickFoldersEmpty\.onclick = selectFolders/);
  assert.match(source, /selectImportPaths\("select_audio_files"/);
  assert.match(backend, /fn select_audio_files\(\)[\s\S]+?\["mp3", "m4a", "flac"\]/);
});

test("empty state uses Vauta's identity, a clear instruction, and direct local pickers", () => {
  const emptyState = html.match(/<section id="drop-zone"[\s\S]+?<\/section>/)?.[0] || "";

  assert.match(emptyState, /class="empty-mark"><svg viewBox="0 0 100 100" aria-hidden="true">/);
  assert.match(emptyState, /<h1>Drop audio files or folders here<\/h1>/);
  // The supported formats are the only supporting copy on the empty screen.
  assert.deepEqual([...emptyState.matchAll(/<p\b[^>]*>([^<]*)<\/p>/g)].map(match => match[1]), ["Vauta supports MP3, M4A, and FLAC files."]);
  assert.doesNotMatch(emptyState, /empty-privacy|local workspace|Nothing is uploaded/);
  assert.match(emptyState, /id="open-music-empty" class="primary empty-picker-button"/);
  assert.match(emptyState, /id="pick-files-empty" class="empty-picker-button">Open files…</);
  assert.match(emptyState, /id="pick-folders-empty" class="empty-picker-button">Open folders…</);
  assert.doesNotMatch(emptyState, /id="pick-(?:files|folders)-empty" class="primary/);
  assert.match(styles, /\.empty-picker-button \{[^}]*min-width:\s*116px;[^}]*padding:\s*7px 16px;[^}]*font-weight:\s*600;/);
  assert.match(styles, /#other-platform-empty-actions \.empty-picker-button \{[^}]*border-color:\s*var\(--accent\);/);
  assert.match(styles, /\.drop-active \.empty-state \{[^}]*border-color:\s*var\(--accent\);/);
  assert.match(source, /document\.body\.classList\.toggle\("drop-active", \(type === "enter" \|\| type === "over"\) && !blocked\)/);
});

test("native picker requests are guarded against overlapping dialogs", () => {
  assert.match(source, /let nativePickerOpen = false/);
  assert.match(source, /if \(startupRecoveryBlocked \|\| nativePickerOpen\) return/);
  assert.match(source, /finally \{\s+nativePickerOpen = false/);
});
